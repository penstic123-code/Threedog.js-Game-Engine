// Named shader patches. One way to add TSL shader code to any three.js material on WebGPURenderer (NodeMaterials directly, or classic materials
// via their node twin in dressNodeTwins). A patch says where its code goes (a semantic slot from render/slots.js: 'position', 'color', 'lighting'...),
// which uniforms it needs, and its `tsl` function(s) applied by render/fx/patchNodes.tsl.js.
import * as THREE from 'three/webgpu';
import { closest, warnOnce } from '../core/base/validate.js';
import { noteCopy, VERSION } from '../core/engine/copies.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';
import { sameUniform, engineUniformName } from './engineUniforms.js';
import { codedError, coded } from '../core/base/errorHints.js';
import { addWebGPURule } from './backend.js';
import { hookRendererMethod } from './rendererHooks.js';
import * as nodePatches from './fx/patchNodes.tsl.js';
import { toAnchors } from './slots.js';
import { copyTerms } from './terms.js';   // a cycle (terms.js patches materials); only called at run time, never while loading
import { ensureState, listOf, dropShadow, movesVertices, shadowMaterial } from './materialClone.js';

/** @internal */
export { markEngineMade, isEngineMade, movesVertices } from './materialClone.js';

/** @import { Material } from '../types/common' */

/** An engine wrapper put on a material instance carries this key: returns the game's part it wraps. @internal */
const WRAPPED = Symbol.for('threedog.patchWrapper');
const NOT_CARRIED = /^(?:is[A-Z]|_)|^(?:id|uuid|version|type|userData|clippingPlanes)$/;
/** The game's part under engine wrappers (WRAPPED), else the value itself */
const gamePart = v => { while (typeof v === 'function' && v[WRAPPED]) v = v[WRAPPED](); return v; };

// A list read back from a material (engine.<module>.patches) comes through applyEffects a second time: already placed, it stays as it is.
const ANCHORED = new WeakSet();
const anchored = p => { if (ANCHORED.has(p)) return p; const a = toAnchors(p); ANCHORED.add(a); return a; };

const DATA = ['instancing', 'instancingColor', 'vertexColors', 'skinning', 'batching'];

/** Validate whether patch p can join list; returns '' or an error description */
function clash(list, p) {
  for (const d of p.needs?.data || []) if (!DATA.includes(d)) {
    const near = closest(d, DATA);
    return `patch '${p.name}' needs.data names '${d}', which is not a program input; use ${DATA.join(' | ')}` + (near ? ` (did you mean '${near}'?)` : '');
  }
  const others = list.filter(q => q.name !== p.name);
  for (const q of others) if (p.conflicts?.includes(q.name) || q.conflicts?.includes(p.name))
    return `patches '${q.name}' and '${p.name}' cannot be combined on one material; keep one of them, or use two materials`;
  for (const n of p.needs?.patches || []) if (!others.some(q => q.name === n))
    return `patch '${p.name}' needs patch '${n}' on the material first; put '${n}' before it in the patches list, or fix why '${n}' was skipped`;
  for (const q of others) for (const u in p.uniforms || {}) if (q.uniforms?.[u] && !sameUniform(q.uniforms[u], p.uniforms[u]))
    return `patches '${q.name}' and '${p.name}' both bring a uniform named '${u}'; rename one (prefix it with the patch name), or share engine.gfx.uniforms.${u}`;
  return '';
}

/** The TSL side of a classic material: its nodes follow the list (rebuilt on the next read) */
const NODE_KEY = 'threedogNodeKey';
const IDS = new WeakMap();
let nextId = 0;   // page-wide: monotonic id per uniform / TSL fn across materials
const idOf = o => { let i = IDS.get(o); if (i === undefined) IDS.set(o, i = ++nextId); return i; };
const tslFunctions = t => typeof t === 'function' ? [t] : t && typeof t === 'object' ? Object.values(t).flatMap(tslFunctions) : [];

function changedClassic(m) {
  nodePatches.invalidate(m, () => listOf(m) ?? []);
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

/**
 * The patches on a material with the TSL slots they target (engine.dev.inspect.materials)
 * @internal
 * @param {Material} material
 * @returns {{ name: string, slots: string[] }[]}
 */
export function materialPatchSlots(material) {
  return (listOf(material) || []).map(p => ({ name: p.name, slots: p.tsl && typeof p.tsl === 'object' ? Object.keys(p.tsl) : [] }));
}

/**
 * Clone a material keeping engine shader patches and instance hooks (`material.clone()` drops them).
 * @template {Material} M @param {M} from @returns {M}
 */
export function cloneMaterial(from) {
  const to = /** @type {any} */ (from.clone());
  for (const k of Object.getOwnPropertyNames(from)) {
    if (NOT_CARRIED.test(k) || Object.hasOwn(to, k)) continue;
    const d = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(from, k)), raw = d.get ? d.get.call(from) : d.value;
    if (d.get && !raw?.[WRAPPED]) continue;
    const v = gamePart(raw);
    if (v != null && v !== to[k]) to[k] = v;
  }
  return /** @type {M} */ (copyPatches(from, to));
}

/**
 * @typedef {'position' | 'shadowPosition' | 'clipPosition' | 'map' | 'color' | 'normal' | 'roughness' | 'emissive' | 'lighting' | 'output'} PatchSlot
 * @typedef {{ name: string, cacheKey?: string | number, uniforms?: Record<string, { value: any }>, shadow?: boolean,
 *   needs?: { data?: string[], patches?: string[] }, conflicts?: string[], slot?: PatchSlot,
 *   tsl?: ((ctx: any) => any) | { [slot in PatchSlot]?: any } }} ShaderPatch
 */

let deriving = false;   // re-entrancy flag, set and cleared inside one synchronous call (never across a frame)

/**
 * Add named shader patches to any material; returns the same material. Stacks with earlier patches; a patch with the same name
 * replaces the earlier one. Composition errors (conflicts, a needed patch missing, a uniform name taken) throw (strict) or skip
 * with a one-time warning (strict: false).
 * @internal games go through applyEffects(material, { patches })
 * @param {Material} material
 * @param {ShaderPatch[]} patches
 * @param {{ strict?: boolean }} [opts]
 * @returns {Material}
 */
export function patchMaterial(material, patches, { strict = true } = {}) {
  const m = /** @type {any} */ (material);
  let list = listOf(m);
  if (!list) {
    list = ensureState(m).list;
    if (!m.isNodeMaterial) m.addEventListener('dispose', () => dropShadow(m));
  }
  const before = list.slice();
  try {
    for (const p of deriving ? patches : patches.map(anchored)) {
      if (!deriving && p.tsl == null) throw codedError('shader-patch', `[threedog] patch '${p.name}' has no tsl version; add tsl: (ctx) => ... (recipes/22-shaders.md)`);
      const nodeGap = !deriving ? nodePatches.gaps(m, p) : '';
      if (nodeGap) {
        if (strict) throw codedError('shader-patch', `[threedog] ${nodeGap}`);
        warnOnce(coded('shader-patch', `[threedog] ${nodeGap}; skipped`));
        continue;
      }
      const bad = deriving ? '' : clash(list, p);
      if (bad) {
        if (strict) throw codedError('shader-patch', `[threedog] ${bad}`);
        warnOnce(coded('shader-patch', `[threedog] ${bad}; patch '${p.name}' skipped`));
        continue;
      }
      const i = list.findIndex(q => q.name === p.name);
      if (i >= 0) list[i] = p; else list.push(p);
    }
    if (m.isNodeMaterial) nodePatches.apply(m, list);
  } catch (e) { list.splice(0, list.length, ...before); throw e; }
  if (!m.isNodeMaterial) changedClassic(m);
  dropShadow(m);
  m.needsUpdate = true;
  return m;
}

/**
 * @internal One patch object per (owner, kind, options): materials made from the same spec share one patch and threedogNodeKey.
 * @template T @param {object | null} owner @param {string} kind @param {any} opts @param {() => T} make @returns {T}
 */
export function sharedPatch(owner, kind, opts, make) {
  const key = optionsKey(opts);
  if (key == null) return make();
  const o = owner ?? SHARED_PAGE;
  let t = SHARED.get(o);
  if (!t) SHARED.set(o, t = new Map());
  const k = kind + ':' + key;
  let p = t.get(k);
  if (!p) t.set(k, p = make());
  return p;
}
const SHARED = new WeakMap(), SHARED_PAGE = {};
// Normalize before JSON can call Color.toJSON (clamped sRGB) or serialize a texture's entire image.
function optionsKey(v) {
  let share = true;
  function encode(x) {
    if (x == null || typeof x !== 'object') {
      if (typeof x === 'function') share = false;
      return x;
    }
    if (x.isTexture) return ['texture', idOf(x)];
    if (x.isColor) return ['color', x.r, x.g, x.b];
    if (x.isVector2 || x.isVector3 || x.isVector4) return ['vector', ...x.toArray()];
    if (Array.isArray(x)) return ['array', ...x.map(encode)];
    if (Object.getPrototypeOf(x) !== Object.prototype || x.uniforms != null) {
      share = false;
      return null;
    }
    return Object.entries(x).map(([key, value]) => [key, encode(value)]);
  }
  const data = encode(v);
  return share ? JSON.stringify(data) : null;
}

/** @internal core/engine/Engine.js, once per WebGPURenderer: dress node twins of classic materials with their patches */
export function dressNodeTwins(r, signal) {
  const lib = r?.library;
  hookRendererMethod(TWIN_HOOKS, lib, 'fromMaterial', signal, r, from => material => {
    const twin = from.call(lib, material);
    if (!twin || twin === material) return twin;
    const list = listOf(material) ?? [];
    return nodePatches.dress(twin, material, list);
  });
}
const TWIN_HOOKS = new WeakMap();
notePatch('node-twin-dress', "renderer.library.fromMaterial of a WebGPURenderer: the node twin of a classic material gets the material's patches as nodes (render/patches.js)", null,
  { scope: 'engine renderer', lost: 'without it every patched material on WebGPU draws without its picture and without a word (wind, season, cloud shadows, detail, lighting), so it stays' });

addWebGPURule(m => {
  const list = !m.isNodeMaterial ? listOf(m) : null;
  return list?.length ? nodePatches.problem(m, list) : null;
});

/**
 * Names of the patches on a material (in order), e.g. ['clouds', 'tint', 'wind']
 * @param {Material} material
 * @returns {string[]}
 * @experimental
 */
export function materialPatches(material) { return (listOf(material) || []).map(p => p.name); }

/**
 * The patches on a material, a copy of the list. @internal modules hand it out as engine.<module>.patches
 * @param {Material} material
 * @returns {ShaderPatch[]}
 */
export function patchesOf(material) { return [...(listOf(material) ?? [])]; }

/**
 * Take the patch named `name` off a material (no-op when absent); returns the material.
 * @internal shader terms, and the modules that swap one patch
 * @param {Material} material
 * @param {string} name
 * @returns {Material}
 */
export function unpatchMaterial(material, name) {
  const list = listOf(material), i = list ? list.findIndex(p => p.name === name) : -1;
  if (i >= 0) {
    restorePatches(material, list.filter((_, index) => index !== i));
  }
  return material;
}

/** @internal Replace the full ordered list after a removal or a failed effects edit. */
export function restorePatches(m, next) {
  const list = listOf(m);
  if (!list || (list.length === next.length && list.every((p, i) => next[i] === p))) return;
  if (m.isNodeMaterial) nodePatches.apply(m, next);
  list.splice(0, list.length, ...next);
  if (!m.isNodeMaterial) changedClassic(m);
  dropShadow(m);
  m.needsUpdate = true;
}

/**
 * Give `to` the patches of `from` (`material.clone()` drops them). Returns `to`.
 * @internal a copy made from `from` goes through cloneMaterial, which calls this; alone it gives the patches to another material
 * @param {Material} from
 * @param {Material} to
 * @returns {Material}
 */
export function copyPatches(from, to) {
  const list = listOf(from);
  if (from === to) return to;
  copyTerms(from, to);
  if (!list?.length) return to;
  deriving = true;
  try { return patchMaterial(to, list, { strict: false }); } finally { deriving = false; }
}

function deriveShadow(base, moving) {
  deriving = true;
  try { return patchMaterial(base, moving, { strict: false }); } finally { deriving = false; }
}

{ const w = noteCopy({ version: VERSION, url: import.meta.url }); if (w) warnOnce(w); }
{
  /** @type {[string, PropertyDescriptor | undefined][]} */
  const before = ['customDepthMaterial', 'customDistanceMaterial'].map(p => [p, Object.getOwnPropertyDescriptor(THREE.Mesh.prototype, p)]);
  notePatch('shadow-accessors', 'Mesh.prototype.customDepthMaterial / customDistanceMaterial: an unassigned one returns the moving shadow of a wind-patched material',
    () => { for (const [p, d] of before) { if (d) Object.defineProperty(THREE.Mesh.prototype, p, d); else delete THREE.Mesh.prototype[p]; } },
    { lost: 'meshes with wind or another vertex-moving patch cast a still shadow' });
}
if (patchOn('shadow-accessors')) for (const [prop, kind] of [['customDepthMaterial', 'depth'], ['customDistanceMaterial', 'distance']]) {
  const own = Symbol.for('threedog.' + prop);
  Object.defineProperty(THREE.Mesh.prototype, prop, {
    configurable: true,
    get() {
      if (Object.hasOwn(this, own)) return this[own];
      const m = Array.isArray(this.material) ? this.material.find(movesVertices) : this.material;
      return movesVertices(m) && !m.isNodeMaterial ? shadowMaterial(m, kind, deriveShadow) : undefined;
    },
    set(v) { if (v === undefined) delete this[own]; else this[own] = v; },
  });
}
