// Named shader patches. One way to add shader code to any three.js material: GLSL on WebGLRenderer, the patch's tsl on NodeMaterials (WebGPURenderer).
// A patch says where its code goes (a semantic slot from render/slots.js: 'position', 'color', 'lighting'...; or, as the expert exit,
// a raw `#include <chunk>` anchor with before / after / replace), which uniforms it needs and what makes its
// program unique (cacheKey). Patches stack: the material's own onBeforeCompile runs first (also one the game assigns after the engine
// patched it: the instance accessor keeps both, see patchMaterial), then every patch in the order added,
// and the program cache key joins all of them, so two patches never overwrite each other and differently-parameterised
// materials never share a program. A missing anchor is reported when the patch is added, not discovered as a silent no-op.
// GLSL lives under `glsl`; the TSL version under `tsl`: (ctx) => node per slot, applied by render/fx/patchNodes.tsl.js (loaded with threedog/tsl)
// on a NodeMaterial, and on the node twin WebGPURenderer builds of a classic material (dressNodeTwins below).
import * as THREE from 'three';
import { warnOnce } from '../core/base/validate.js';
import { noteCopy, VERSION } from '../core/engine/copies.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';
import { sameUniform, engineUniformName } from './engineUniforms.js';
import { codedError, coded } from '../core/base/errorHints.js';
import { webgpuPartOrNull, addWebGPURule } from './backend.js';
import { copyTerms } from './terms.js';   // a cycle (terms.js patches materials); only called at run time, never while loading
import { WRAPPED, ensureState, listOf, anchored, missing, CODE, clash, applyGlslPatches, nodePatches, changedClassic, idOf, withProviders, dropShadow, materialPatchSlots, replacePatchCode as swapPatchCode } from './glslPatch.js';
import { markEngineMade, isEngineMade, movesVertices, shadowMaterial } from './materialClone.js';

export { markEngineMade, isEngineMade, movesVertices, materialPatchSlots };

/** @import { Material } from '../types/common' */

const NOT_CARRIED = /^(?:is[A-Z]|_)|^(?:id|uuid|version|type|userData|clippingPlanes)$/;
/** The game's part under engine wrappers (WRAPPED), else the value itself */
const gamePart = v => { while (typeof v === 'function' && v[WRAPPED]) v = v[WRAPPED](); return v; };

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
 * @typedef {{ before?: string, after?: string, replace?: string } | string} PatchCode
 * @typedef {'position' | 'shadowPosition' | 'clipPosition' | 'map' | 'color' | 'normal' | 'roughness' | 'emissive' | 'lightsPars' | 'lightingModel' | 'lighting' | 'output' | 'fogPars' | 'fog'} PatchSlot
 * @typedef {{ name: string, cacheKey?: string | number, uniforms?: Record<string, { value: any }>, shadow?: boolean,
 *   needs?: { data?: string[], patches?: string[] }, conflicts?: string[], slot?: PatchSlot, pars?: string | { vertex?: string, fragment?: string },
 *   glsl?: string | { [slot in PatchSlot]?: string } | { vertex?: Record<string, PatchCode>, fragment?: Record<string, PatchCode> },
 *   tsl?: ((ctx: any) => any) | { [slot in PatchSlot]?: any } }} ShaderPatch
 */

let deriving = false;   // re-entrancy flag, set and cleared inside one synchronous call (never across a frame)
const PROTO_COMPILE = THREE.Material.prototype.onBeforeCompile, PROTO_KEY = THREE.Material.prototype.customProgramCacheKey;

/**
 * Add named shader patches to any material; returns the same material. Stacks with the material's own onBeforeCompile
 * and with earlier patches; a patch with the same name replaces the earlier one. A missing anchor throws (strict) or
 * skips that patch with a one-time warning (strict: false, used for the engine's automatic effects). Composition errors
 * (conflicts, a needed patch missing, a uniform name taken, cacheKey not following the code) throw the same way.
 * @internal games go through applyEffects(material, { patches })
 * @param {Material} material
 * @param {ShaderPatch[]} patches
 * @param {{ strict?: boolean }} [opts]
 * @returns {Material}
 */
export function patchMaterial(material, patches, { strict = true } = {}) {
  const m = /** @type {any} */ (material);
  let list = listOf(m);
  // NodeMaterials take no onBeforeCompile / GLSL program key (three keys them by their nodes): the list alone, turned into nodes below
  if (!list && m.isNodeMaterial) list = ensureState(m).list;
  if (!list) {
    list = ensureState(m).list;
    let game = m.onBeforeCompile, gameKey = Object.hasOwn(m, 'customProgramCacheKey') || (!m.isNodeMaterial && m.customProgramCacheKey !== PROTO_KEY) ? m.customProgramCacheKey : null;
    const own = game !== PROTO_COMPILE;
    const wrapper = function (shader, renderer) { if (game && game !== PROTO_COMPILE) game.call(this, shader, renderer); applyGlslPatches(shader, list, m, renderer); };
    wrapper[WRAPPED] = () => game;
    const key = () => (gameKey ? gameKey.call(m) : game && game !== PROTO_COMPILE ? game.toString() : '') + '|threedog:' + list.map(p => p.name + '=' + (p.cacheKey ?? '')).join(',');
    key[WRAPPED] = () => gameKey;
    if (!patchOn('material-compile-accessor')) { m.onBeforeCompile = wrapper; m.customProgramCacheKey = key; }
    else {
      Object.defineProperty(m, 'onBeforeCompile', { configurable: true, enumerable: own, get: () => wrapper, set(fn) { game = fn; m.needsUpdate = true; } });
      Object.defineProperty(m, 'customProgramCacheKey', { configurable: true, enumerable: false, get: () => key, set(fn) { gameKey = fn; m.needsUpdate = true; } });
    }
    m.addEventListener('dispose', () => dropShadow(m));
  }
  const before = list.slice(), fresh = [];
  try {
    for (const p of deriving ? patches : withProviders(patches, list).map(anchored)) {
      if (m.isNodeMaterial && !deriving && p.tsl == null) throw codedError('shader-patch', `[threedog] patch '${p.name}' has no tsl version; add tsl: (ctx) => ..., or keep this material on WebGLRenderer (${m.type} is a NodeMaterial)`);
      const nodeGap = m.isNodeMaterial && !deriving ? nodePatches(m).gaps(m, p) : '';
      if (nodeGap) {
        if (strict) throw codedError('shader-patch', `[threedog] ${nodeGap}`);
        warnOnce(coded('shader-patch', `[threedog] ${nodeGap}; skipped`));
        continue;
      }
      const bad = deriving ? '' : clash(list, p, fresh, sameUniform);
      if (bad) {
        if (strict) throw codedError('shader-patch', `[threedog] ${bad}`);
        warnOnce(coded('shader-patch', `[threedog] ${bad}; patch '${p.name}' skipped`));
        continue;
      }
      const gaps = missing(m, p);
      if (gaps?.length) {
        const msg = `patch '${p.name}' needs ${gaps.join(', ')}, which ${m.type} does not have`;
        if (strict) throw codedError('shader-patch', msg + '; use a material that has these chunks, or #include the threedog_* chunks in your own shader');
        warnOnce(coded('shader-patch', '[threedog] ' + msg + '; skipped'));
        continue;
      }
      const i = list.findIndex(q => q.name === p.name);
      if (i >= 0) list[i] = p; else list.push(p);
    }
    if (m.isNodeMaterial) nodePatches(m).apply(m, list);
  } catch (e) { list.splice(0, list.length, ...before); for (const k of fresh) CODE.delete(k); throw e; }
  if (!m.isNodeMaterial) changedClassic(m, engineUniformName);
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
function optionsKey(v) {
  let ok = true;
  const s = JSON.stringify(v, (k, x) => {
    if (!ok || x == null || typeof x !== 'object') { if (typeof x === 'function') ok = false; return x; }
    if (k === 'uniforms') { ok = false; return null; }
    if (x.isTexture) return 'tex#' + idOf(x);
    if (x.isColor) return 'c#' + x.getHexString();
    if (x.isVector2 || x.isVector3 || x.isVector4) return x.toArray();
    if (Array.isArray(x) || Object.getPrototypeOf(x) === Object.prototype) return x;
    ok = false; return null;
  });
  return ok ? s : null;
}

/** @internal core/engine/Engine.js, once per WebGPURenderer: dress node twins of classic materials with their patches */
export function dressNodeTwins(r) {
  const lib = r?.library;
  if (!lib || lib._threedogTwins) return;
  const from = lib.fromMaterial.bind(lib);
  lib.fromMaterial = material => {
    const twin = from(material);
    if (!twin || twin === material) return twin;
    const list = listOf(material) ?? [];
    const part = list.length ? nodePatches(material) : webgpuPartOrNull('nodePatches');
    return part ? part.dress(twin, material, list) : twin;
  };
  lib._threedogTwins = true;
}
notePatch('node-twin-dress', "renderer.library.fromMaterial of a WebGPURenderer: the node twin of a classic material gets the material's patches as nodes (render/patches.js)", null,
  { scope: 'engine renderer', lost: 'without it every patched material on WebGPU draws without its picture and without a word (wind, season, cloud shadows, detail, lighting), so it stays' });

addWebGPURule(m => {
  const list = !m.isNodeMaterial ? listOf(m) : null;
  return list?.length ? webgpuPartOrNull('nodePatches')?.problem(m, list) ?? null : null;
});

/**
 * Names of the patches on a material (in order), e.g. ['clouds', 'tint', 'wind']
 * @param {Material} material
 * @returns {string[]}
 * @experimental
 */
export function materialPatches(material) { return (listOf(material) || []).map(p => p.name); }

/**
 * Shader hot reload (render/hotGlsl.js)
 * @internal
 * @param {Material[]} materials @param {string} old @param {string} neu
 * @returns {Material[]}
 */
export function replacePatchCode(materials, old, neu) { return swapPatchCode(materials, old, neu, engineUniformName); }

/**
 * The patches on a material, a copy of the list. @internal modules hand it out as engine.<module>.patches
 * @param {Material} material
 * @returns {ShaderPatch[]}
 */
export function patchesOf(material) { return [...(listOf(material) ?? [])]; }

/**
 * Take the patch named `name` off a material (no-op when absent); returns the material.
 * @internal cascades, shader terms, and the modules that swap one patch
 * @param {Material} material
 * @param {string} name
 * @returns {Material}
 */
export function unpatchMaterial(material, name) {
  const list = listOf(material), i = list ? list.findIndex(p => p.name === name) : -1;
  if (i >= 0) {
    list.splice(i, 1); dropShadow(material); material.needsUpdate = true;
    if (/** @type {any} */ (material).isNodeMaterial) nodePatches(material).apply(material, list); else changedClassic(material, engineUniformName);
  }
  return material;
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
  if (!list?.length || from === to) return to;
  copyTerms(from, to);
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
notePatch('material-compile-accessor', "onBeforeCompile / customProgramCacheKey on each material the engine patches (what applyEffects was asked for, wind, the game's own shader slots): an own get / set, so the game's own hook assigned before or after still runs, then the engine's",
  () => {},
  { scope: 'patched materials', lost: "on materials patched from now on, assigning material.onBeforeCompile replaces the engine's patches (wind, cloud shadow) instead of running before them" });
for (const [prop, kind] of [['customDepthMaterial', 'depth'], ['customDistanceMaterial', 'distance']]) {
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
