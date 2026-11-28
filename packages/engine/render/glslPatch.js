// GLSL shader patch state, composition validation, uniform deduplication, and anchor injection (split from render/patches.js).
import * as THREE from 'three';
import { closest, DEV, warnOnce } from '../core/base/validate.js';
import { EFFECTS, PROVIDED_BY } from './effects.js';
import { resolveUniform } from './engineUniforms.js';
import { SLOTS, SLOT_NAMES, toAnchors } from './slots.js';
import { coded } from '../core/base/errorHints.js';
import { webgpuPart, webgpuPartOrNull } from './backend.js';

/** @import { Material } from '../types/common' */

/** An engine wrapper put on a material instance carries this key: returns the game's part it wraps. @internal */
export const WRAPPED = Symbol.for('threedog.patchWrapper');

// Single per-material patch record (not userData: that gets JSON-cloned and exported to glTF): { list, shadows }
const MAT_STATE = new WeakMap();
const stateOf = m => MAT_STATE.get(m);
export const ensureState = m => { let s = MAT_STATE.get(m); if (!s) MAT_STATE.set(m, s = { list: [], shadows: null }); return s; };
export const listOf = m => MAT_STATE.get(m)?.list;

// A list read back from a material (engine.<module>.patches) comes through applyEffects a second time: already placed, it stays as it is.
const ANCHORED = new WeakSet();
export const anchored = p => { if (ANCHORED.has(p)) return p; const a = toAnchors(p); ANCHORED.add(a); return a; };

const LIB = {
  MeshBasicMaterial: 'basic', MeshLambertMaterial: 'lambert', MeshPhongMaterial: 'phong', MeshStandardMaterial: 'standard',
  MeshPhysicalMaterial: 'physical', MeshToonMaterial: 'toon', MeshMatcapMaterial: 'matcap', MeshDepthMaterial: 'depth',
  MeshDistanceMaterial: 'distance', MeshNormalMaterial: 'normal', PointsMaterial: 'points', SpriteMaterial: 'sprite',
};

function sourceOf(m, stage) {
  if (m.isShaderMaterial) return m[stage + 'Shader'];
  const id = LIB[m.type];
  return id ? THREE.ShaderLib[id][stage + 'Shader'] : null;
}

/** Anchors the patch needs that the material's shader lacks ([] = fits; null = unknown material, checked at compile time) */
export function missing(m, p) {
  const out = [];
  for (const stage of ['vertex', 'fragment']) {
    const src = sourceOf(m, stage);
    if (src == null) return null;
    for (const k in p.glsl?.[stage] || {}) if (k !== 'pars' && !src.includes(`#include <${k}>`)) {
      const slot = SLOT_NAMES.find(n => SLOTS[n].stage === stage && SLOTS[n].anchor === k);
      out.push(`${stage} <${k}>` + (slot ? ` (slot '${slot}')` : ''));
    }
  }
  return out;
}

export const CODE = new Map();   // name=cacheKey -> GLSL text, to catch a cacheKey that does not follow the code
const EXCLUSIVE = SLOT_NAMES.filter(n => SLOTS[n].exclusive).map(n => `slot=${n}\n`);
const replaced = p => ['vertex', 'fragment'].flatMap(st => Object.entries(p.glsl?.[st] || {}).filter(([, c]) => typeof c === 'object' && (c.replace != null || EXCLUSIVE.some(m => (c.before ?? '').includes(m)))).map(([k]) => st + k));
const DATA = ['instancing', 'instancingColor', 'vertexColors', 'skinning', 'batching'];

/** Validate whether patch p can join list; returns '' or an error description */
export function clash(list, p, fresh, sameUniform) {
  for (const d of p.needs?.data || []) if (!DATA.includes(d)) {
    const near = closest(d, DATA);
    return `patch '${p.name}' needs.data names '${d}', which is not a program input; use ${DATA.join(' | ')}` + (near ? ` (did you mean '${near}'?)` : '');
  }
  const others = list.filter(q => q.name !== p.name);
  for (const q of others) if (p.conflicts?.includes(q.name) || q.conflicts?.includes(p.name))
    return `patches '${q.name}' and '${p.name}' cannot be combined on one material; keep one of them, or use two materials`;
  for (const n of p.needs?.patches || []) if (!others.some(q => q.name === n))
    return `patch '${p.name}' needs patch '${n}' on the material first; put '${n}' before it in the patches list (the built-in 'world' is added by the engine), or fix why '${n}' was skipped`;
  for (const q of others) for (const u in p.uniforms || {}) if (q.uniforms?.[u] && !sameUniform(q.uniforms[u], p.uniforms[u]))
    return `patches '${q.name}' and '${p.name}' both bring a uniform named '${u}'; rename one (prefix it with the patch name), or share engine.uniforms.${u}`;
  const mine = replaced(p);
  for (const q of others) if (replaced(q).some(k => mine.includes(k)))
    return `patches '${q.name}' and '${p.name}' both replace one chunk; keep one, or add code before / after it`;
  const key = p.name + '=' + (p.cacheKey ?? ''), code = JSON.stringify(p.glsl ?? {}).replace(/\/\/ threedog:(begin|end)[^\\"]*/g, '');
  if (CODE.has(key) && CODE.get(key) !== code)
    return `patch '${p.name}' produced different GLSL under the same cacheKey '${p.cacheKey ?? ''}'; put every value that changes the code into cacheKey`;
  if (!CODE.has(key)) { CODE.set(key, code); fresh?.push(key); }
  return '';
}

// Shared declarations appear once per stage, handling both single (`uniform float uTime;`) and comma-separated declarations (`uniform float uA, uB;`).
const DECL = /\buniform\s+((?:(?:lowp|mediump|highp)\s+)?\w+)\s+([^;{}]+);/g;
const DECL_ITEM = /^\s*(\w+)(\s*\[[^\]]*\])?\s*$/;
const OWN_INC = /#include\s+<(threedog_\w+)>/g;

function sharedOnce(pars, src) {
  const expander = (seen = new Set()) => function expand(code) {
    return code.replace(OWN_INC, (all, name) => {
      if (seen.has(name)) return '';
      seen.add(name);
      const chunk = THREE.ShaderChunk[name];
      return chunk == null ? all : expand(chunk);
    });
  };
  // the material's own source is only scanned (three resolves it), with its own chunk set: a statement chunk included inside main() must not
  // hide a global one from the pars
  const uniforms = new Set();
  for (const m of expander()(src).matchAll(DECL)) {
    const items = m[2].split(',').map(s => DECL_ITEM.exec(s));
    if (items.every(Boolean)) for (const it of items) uniforms.add(it[1]);
  }
  const expand = expander();
  return pars.map(code => expand(code).replace(DECL, (all, type, names) => {
    const parts = names.split(',').map(s => DECL_ITEM.exec(s));
    if (!parts.every(Boolean)) return all;
    const kept = [];
    for (const p of parts) {
      if (uniforms.has(p[1])) continue;
      uniforms.add(p[1]);
      kept.push(p[1] + (p[2] ?? ''));
    }
    return kept.length === parts.length ? all : kept.length ? `uniform ${type} ${kept.join(', ')};` : '';
  }));
}

export function applyGlslPatches(shader, list, m, renderer) {
  for (const p of list) for (const d of p.needs?.data || []) if (!shader[d]) {
    warnOnce(coded('shader-patch', `[threedog] patch '${p.name}' needs '${d}', which this mesh does not provide (e.g. 'instancing' needs an InstancedMesh, 'vertexColors' needs material.vertexColors and a color attribute)`), `patch-data\0${m.uuid}:${p.name}:${d}`);
  }
  for (const stage of ['vertex', 'fragment']) {
    const key = stage + 'Shader', pars = [], at = new Map();
    for (const p of list) {
      for (const u in p.uniforms) shader.uniforms[u] = resolveUniform(p.uniforms[u], renderer);
      for (const [k, code] of Object.entries(p.glsl?.[stage] || {})) {
        if (k === 'pars') { pars.push(code); continue; }
        const slot = at.get(k) || at.set(k, { before: [], after: [], replace: null }).get(k);
        if (typeof code === 'string') slot.after.push(code);
        else { if (code.before) slot.before.push(code.before); if (code.after) slot.after.push(code.after); if (code.replace != null) slot.replace = code.replace; }
      }
    }
    let src = shader[key];
    for (const [k, { before, after, replace }] of at) {
      const inc = `#include <${k}>`;
      if (!src.includes(inc)) {
        warnOnce(coded('shader-patch', `[threedog] shader patch anchor ${inc} not found in ${m.type}; add it to your shader or #include the threedog_* chunks by hand (see render/patches.js)`));
        continue;
      }
      src = src.replace(inc, () => [...before, replace ?? inc, ...after].join('\n'));
    }
    shader[key] = sharedOnce(pars, src).join('\n') + '\n' + src;
  }
}

/** The TSL side (render/fx/patchNodes.tsl.js registers it when threedog/tsl loads, so this file never imports three/tsl) */
export function nodePatches(m) {
  return webgpuPart('nodePatches', `patches on ${m.type}`);
}

/** The TSL side of a classic material: its nodes follow the list (rebuilt on the next read) when threedog/tsl is loaded; WebGL games skip it */
const NODE_KEY = 'threedogNodeKey';
const IDS = new WeakMap();
let nextId = 0;   // page-wide: monotonic id per uniform / TSL fn across materials
export const idOf = o => { let i = IDS.get(o); if (i === undefined) IDS.set(o, i = ++nextId); return i; };
const tslFunctions = t => typeof t === 'function' ? [t] : t && typeof t === 'object' ? Object.values(t).flatMap(tslFunctions) : [];

export function changedClassic(m, engineUniformName) {
  webgpuPartOrNull('nodePatches')?.invalidate(m, () => listOf(m) ?? []);
  if (!Object.hasOwn(m, NODE_KEY)) {
    Object.defineProperty(m, NODE_KEY, {
      configurable: true,
      enumerable: true,
      get() {
        const ids = [];
        for (const p of listOf(m) ?? []) {
          for (const u in p.uniforms ?? {}) if (!engineUniformName(p.uniforms[u])) ids.push(idOf(p.uniforms[u]));
          for (const f of tslFunctions(p.tsl)) ids.push(idOf(f));
        }
        return ids.join('.');
      },
    });
  }
}

// A patch reading a varying that an engine patch brings (vThreedogWorld comes from 'world') without declaring needs would fail compiling with an undeclared identifier; insert its provider automatically.
const reads = (p, name) => new RegExp(`\\b${name}\\b`).test(JSON.stringify([p.glsl ?? '', p.pars ?? '']));
/** patches with every engine patch they read from (by needs.patches or by the varyings their code uses) inserted before them, once */
export function withProviders(patches, list) {
  const out = [], have = n => list.some(q => q.name === n) || out.some(q => q.name === n);
  for (const p of patches) {
    for (const [varying, prov] of Object.entries(PROVIDED_BY)) {
      if (p.name === prov || have(prov)) continue;
      const declared = !!p.needs?.patches?.includes(prov);
      if (!declared && !reads(p, varying)) continue;
      out.push(EFFECTS[prov]());
      if (DEV && !declared) warnOnce(`[threedog] patch '${p.name}' reads ${varying}: the engine added the '${prov}' patch that provides it. Say so in the patch with needs: { patches: ['${prov}'] } (recipes/43)`);
    }
    out.push(p);
  }
  return out;
}

/** Drop cached derived depth/distance shadow materials when patches change or the material disposes */
export function dropShadow(material) {
  const s = stateOf(material);
  if (!s?.shadows) return;
  for (const k in s.shadows) s.shadows[k]?.dispose();
  s.shadows = null;
}

/**
 * The patches on a material with the slots (or raw anchors) their code goes into, read from the threedog:begin markers (engine.inspect.materials)
 * @internal
 * @param {Material} material
 * @returns {{ name: string, slots: string[] }[]}
 */
export function materialPatchSlots(material) {
  return (listOf(material) || []).map(p => ({ name: p.name, slots: [...new Set([...JSON.stringify(p.glsl ?? {}).matchAll(/threedog:begin patch=\S+ slot=([\w.-]+)/g)].map(m => m[1]))] }));
}

let hotRev = 0;   // page-wide: monotonic cacheKey bump across shader hot reloads
/**
 * Shader hot reload (render/hotGlsl.js): swap the GLSL text `old` for `neu` inside the patches of these materials. A changed patch gets a new cacheKey
 * (else three.js would reuse the program compiled from the old text), and every material carrying it recompiles. Returns the materials changed.
 * @internal
 * @param {Material[]} materials @param {string} old @param {string} neu @param {(m: any) => string} [engineUniformName]
 * @returns {Material[]}
 */
export function replacePatchCode(materials, old, neu, engineUniformName = () => null) {
  const changed = new Set(), seen = new Set();
  const swap = (o, k, depth = 0) => {
    const v = o[k];
    if (typeof v === 'string') { if (!v.includes(old)) return false; o[k] = v.replaceAll(old, neu); return true; }
    if (depth >= 3 || !v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return false;
    let hit = false;
    for (const kk of Object.keys(v)) if (kk !== 'uniforms' && swap(v, kk, depth + 1)) hit = true;
    return hit;
  };
  for (const m of materials) for (const p of listOf(m) || []) {
    if (seen.has(p)) continue;
    seen.add(p);
    const hit = ['glsl', 'pars', 'shadowVertex'].map(k => swap(p, k)).some(Boolean);
    if (hit) { p.cacheKey = `${String(p.cacheKey ?? '').replace(/~hot\d+$/, '')}~hot${++hotRev}`; changed.add(p); }
  }
  const out = materials.filter(m => (listOf(m) || []).some(p => changed.has(p)));
  for (const m of out) { dropShadow(m); m.needsUpdate = true; if (!(/** @type {any} */ (m).isNodeMaterial)) changedClassic(m, engineUniformName); }
  return out;
}
