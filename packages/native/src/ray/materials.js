// Ray material parameter table, texture heap binding, and TSL override/diagnostic tracking (split from raytracing.js).
import { warnOnce } from '../../../engine/core/base/validate.js';
import { cloudTermOf } from '../../../engine/render/terms.js';
import { DoubleSide, BackSide } from 'three/src/constants.js';
import { emissiveOf, unlitOf, deriveTslColor, deriveTslScalar } from '../raySceneRules.js';
import { heapOf } from './blas.js';

export const MATERIAL_STRIDE = 96;
const MAT_MAP = 1, MAT_NORMAL = 2, MAT_ROUGH = 4, MAT_METAL = 8, MAT_EMISSIVE = 16, MAT_ALPHA = 32, MAT_DOUBLE = 64, MAT_BACK = 128, MAT_CLOUDS = 256;

/** A texture's heap index (0 = none); initTexture uploads a texture whose needsUpdate is set before its handle is read. */
function texHeap(state, renderer, backend, native, tex) {
  if (!tex) return 0;
  renderer.initTexture(tex);
  const td = backend.get(tex), id = td.id;
  if (state.resources) td.raySnapshot = state.resources;
  if (renderer.renderWorld && (id === undefined || renderer._textures.get(tex).isDefaultTexture ||
      tex.isVideoTexture || tex.isExternalTexture || tex.isRenderTargetTexture || tex.isStorageTexture))
    state.dynamicTexture = true;
  return id === undefined ? 0 : heapOf(state, native, id);
}

/** The resident material table with room for `need` records (capacity doubles); rows already computed this frame are kept. The buffer is uploaded in full next. */
export function growMaterialTable(state, native, need) {
  let cap = Math.max(16, state.matCap);
  while (cap < need) cap *= 2;
  const words = new Uint32Array(cap * (MATERIAL_STRIDE / 4));
  words.set(state.matWords);
  const next = native.createBuffer(cap * MATERIAL_STRIDE, 'structured', MATERIAL_STRIDE);
  if (state.matBufId) { state.heap.delete(state.matBufId); native.release(state.matBufId); }
  state.matBufId = next;
  state.matWords = words;
  state.matCap = cap;
}

// Node slots a ray hit does not read: hit shading copies the standard parameter table (refreshMaterial), so a material that shapes its surface with TSL nodes looks different
// in reflections, GI and probes than on screen. The slots below are lighting-side (the aoMap rule, the environment) and are not part of that surface.
const LIGHTING_SLOTS = new Set(['lightsNode', 'envNode', 'aoNode']);
/** The TSL node slots of `mat` that are set and so ignored by ray hit shading (empty for a material without nodes). Exported for the unit check. */
export function ignoredNodeSlots(mat) {
  const out = [];
  for (const k of Object.keys(mat)) if (k.endsWith('Node') && mat[k] && !LIGHTING_SLOTS.has(k)) out.push(k);
  return out;
}
const IGNORED_LIST_MAX = 20;
/** Derive ray-hit inputs for both offline baking and the live material table. */
export function resolveMatOverrides(mat, mrec) {
  const ud = mat?.userData;
  mrec.hasAlb = false; mrec.ar = 1; mrec.ag = 1; mrec.ab = 1;
  mrec.hasEm = false; mrec.er = 0; mrec.eg = 0; mrec.eb = 0;
  mrec.hasRough = false; mrec.rough = 1;
  mrec.hasMetal = false; mrec.metal = 0;
  mrec.derivedColor = false; mrec.derivedEmissive = false;
  mrec.derivedRoughness = false; mrec.derivedMetalness = false; mrec.derivedEmissiveIntensity = false;
  if (!mat) return;
  if (ud?.rayAlbedo) {
    const a = ud.rayAlbedo;
    if (Array.isArray(a)) { mrec.hasAlb = true; mrec.ar = a[0]; mrec.ag = a[1]; mrec.ab = a[2]; }
    else if (typeof a === 'object' && typeof a.r === 'number') { mrec.hasAlb = true; mrec.ar = a.r; mrec.ag = a.g; mrec.ab = a.b; }
  } else if (mat.colorNode) {
    const c = mat.color;
    const isDefaultWhite = !c || (Math.abs(c.r - 1) < 1e-4 && Math.abs(c.g - 1) < 1e-4 && Math.abs(c.b - 1) < 1e-4);
    const derived = deriveTslColor(mat.colorNode);
    if (derived) {
      mrec.derivedColor = true;
      if (isDefaultWhite && !mat.map) {
        mrec.hasAlb = true; mrec.ar = derived[0]; mrec.ag = derived[1]; mrec.ab = derived[2];
      }
    }
  }
  let derivedEi = null;
  if (typeof ud?.rayEmissiveIntensity !== 'number' && mat.emissiveIntensityNode) {
    const s = deriveTslScalar(mat.emissiveIntensityNode);
    if (s !== null) {
      mrec.derivedEmissiveIntensity = true;
      derivedEi = Math.max(0, s);
    }
  }
  // Cache the synchronized colour, never its product with a live intensity.
  mrec.derivedEi = ud?.rayEmissiveIntensity ?? derivedEi;
  if (Array.isArray(ud?.rayEmissive) || ud?.rayEmissive?.r !== undefined) {
    const e = ud.rayEmissive;
    mrec.hasEm = true;
    mrec.er = e[0] ?? e.r; mrec.eg = e[1] ?? e.g; mrec.eb = e[2] ?? e.b;
  } else if (mat.emissiveNode) {
    const em = mat.emissive;
    const derived = deriveTslColor(mat.emissiveNode);
    if (derived && !mat.emissiveMap && (!em || (em.r < 1e-4 && em.g < 1e-4 && em.b < 1e-4))) {
      mrec.derivedEmissive = true;
      mrec.hasEm = true; mrec.er = derived[0]; mrec.eg = derived[1]; mrec.eb = derived[2];
    }
  }
  if (typeof ud?.rayRoughness === 'number') {
    mrec.hasRough = true; mrec.rough = ud.rayRoughness;
  } else if (mat.roughnessNode) {
    const s = deriveTslScalar(mat.roughnessNode);
    if (s !== null) {
      mrec.derivedRoughness = true;
      if (!mat.roughnessMap) { mrec.hasRough = true; mrec.rough = Math.min(1, Math.max(0.04, s)); }
    }
  }
  if (typeof ud?.rayMetalness === 'number') {
    mrec.hasMetal = true; mrec.metal = ud.rayMetalness;
  } else if (mat.metalnessNode) {
    const s = deriveTslScalar(mat.metalnessNode);
    if (s !== null) {
      mrec.derivedMetalness = true;
      if (!mat.metalnessMap) { mrec.hasMetal = true; mrec.metal = Math.min(1, Math.max(0, s)); }
    }
  }
}

// A fallback or a static estimate is useful for rendering but is not an explicit sync.
const overrideKeys = { colorNode: 'rayAlbedo', roughnessNode: 'rayRoughness', metalnessNode: 'rayMetalness',
  emissiveNode: 'rayEmissive', emissiveIntensityNode: 'rayEmissiveIntensity' };

function describeOverrides(mat, mrec) {
  if (cloudTermOf(mat) === 'game') warnOnce(`ray scene: material "${mat.name || mat.type || mat.uuid}" draws the game's own cloud shadow (engine.gfx.terms.overrideCloudShadow); ray hit shading can run only the engine's built-in one, so its reflections and bounce light have no cloud shadow. Fix: keep the built-in term (tune uCloudShadow, uCloudShadowScale, uWeatherCloud) or accept the difference`, 'native-ray-clouds:' + mat.uuid);
  const slots = ignoredNodeSlots(mat);
  mrec.snapshot = null;
  mrec.hasNodes = slots.length > 0;
  if (!slots.length) return;
  const ud = mat.userData;
  const supplied = ud?.rayAlbedo || ud?.rayEmissive || typeof ud?.rayRoughness === 'number' || typeof ud?.rayMetalness === 'number' || typeof ud?.rayEmissiveIntensity === 'number';
  const derived = mrec.derivedColor || mrec.derivedEmissive || mrec.derivedRoughness || mrec.derivedMetalness || mrec.derivedEmissiveIntensity;
  mrec.source = supplied ? 'userData' : derived ? 'tsl-derived' : null;
  const unsupported = slots.filter(slot => !overrideKeys[slot]);
  if (unsupported.length) warnOnce(`ray scene: material "${mat.name || mat.type || mat.uuid}" uses unsupported surface nodes: ${unsupported.join(', ')}. Rays use the base geometry and standard surface parameters.`, 'native-ray-nodes:' + mat.uuid);
}

// Cache value snapshots only for entries in the bounded preview. Never retain a scene material.
function describeIgnoredMaterial(mat, source) {
  const slots = ignoredNodeSlots(mat), ud = mat.userData;
  const explicit = slot => ud?.[overrideKeys[slot]] != null || (slot === 'colorNode' && unlitOf(mat) && !!ud?.rayEmissive);
  const unsupported = slots.filter(slot => !overrideKeys[slot]);
  const estimated = slots.filter(slot => overrideKeys[slot] && !explicit(slot));
  return { material: mat.name || mat.type || mat.uuid, uuid: mat.uuid, slots, source, synced: !unsupported.length && !estimated.length, unsupported, estimated };
}

export const NO_MATERIAL = {};   // stands in for a mesh without a material: WeakMaps need an object key
// Ray tracing needs the full instance set: gpuCull swaps instanceMatrix for a compacted GPU buffer and keeps the full matrix on mesh.cullSourceMatrix.
export const instMatrixOf = m => m.cullSourceMatrix ?? m.instanceMatrix;
export const instCountOf = m => Math.min(Math.max(0, m.count | 0), instMatrixOf(m) ? instMatrixOf(m).count : 0);

/** The material's record (MATERIAL_STRIDE bytes) recomputed into the scratch area, compared word by word with its row in the resident table, copied only when different.
 *  Called once per used material per frame, so a changed parameter or a swapped texture reaches the rays on the next frame. Returns whether the row changed. */
export function refreshMaterial(state, renderer, backend, native, mat, mrec, k, smpHeapIdx) {
  const version = mat?.userData?.rayVersion | 0;
  if (mrec.ovVer !== version || mrec.matVersion !== mat?.version) {
    resolveMatOverrides(mat, mrec);
    if (mat) describeOverrides(mat, mrec);
    mrec.ovVer = version;
    mrec.matVersion = mat?.version;
  }
  // Called once per active material, including cached rows.
  if (mrec.hasNodes) {
    const { ignoredNodes, diag } = state;
    ignoredNodes.count++;
    if (ignoredNodes.list.length < IGNORED_LIST_MAX) ignoredNodes.list.push(mrec.snapshot ??= describeIgnoredMaterial(mat, mrec.source));
    if (mrec.source && diag.derivedMaterials.length < IGNORED_LIST_MAX) diag.derivedMaterials.push(mrec.snapshot ??= describeIgnoredMaterial(mat, mrec.source));
  }
  const f = state.matScratchF, u = state.matScratchU;
  const c = mat?.color;
  const map = mat?.map, rMap = mat?.roughnessMap, mMap = mat?.metalnessMap, nMap = mat?.normalMap, eMap = mat?.emissiveMap;
  const t0 = texHeap(state, renderer, backend, native, map), t1 = texHeap(state, renderer, backend, native, rMap), t2 = texHeap(state, renderer, backend, native, mMap);
  const t3 = texHeap(state, renderer, backend, native, nMap), t4 = texHeap(state, renderer, backend, native, eMap), t5 = texHeap(state, renderer, backend, native, mat?.alphaMap);
  let flags = 0;
  if (t0) flags |= MAT_MAP;
  if (t3) flags |= MAT_NORMAL;
  if (t1) flags |= MAT_ROUGH;
  if (t2) flags |= MAT_METAL;
  if (t4) flags |= MAT_EMISSIVE;
  if (t5) flags |= MAT_ALPHA;
  if (mat?.side === DoubleSide) flags |= MAT_DOUBLE;
  else if (mat?.side === BackSide) flags |= MAT_BACK;
  // the engine's cloud shadow: the material's hits take it where its pixels do (rtNodes.js _rtCloud); a game's own cloud term is TSL the rays cannot run (describeOverrides says so)
  if (cloudTermOf(mat) === 'engine') flags |= MAT_CLOUDS;
  // an unlit material sends its colour * map (emissiveOf; the map is read as its emissive map) and reflects nothing: base 0 with metalness 1 is no diffuse and F0 = 0.
  // Its map stays the base map too, for the cut-out alpha.
  const unlit = unlitOf(mat);
  if (unlit && t0) flags |= MAT_EMISSIVE;
  if (unlit) { f[0] = 0; f[1] = 0; f[2] = 0; }
  else if (mrec.hasAlb) { f[0] = mrec.ar; f[1] = mrec.ag; f[2] = mrec.ab; }
  else { f[0] = c ? c.r : 1; f[1] = c ? c.g : 1; f[2] = c ? c.b : 1; }
  f[3] = (mat?.alphaTest ?? 0) > 0 ? mat.alphaTest : 0;
  if (mrec.hasEm && (!unlit || !mrec.derivedEmissive)) {
    const ei = mrec.derivedEi !== null ? mrec.derivedEi : mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 1;
    f[4] = mrec.er * ei; f[5] = mrec.eg * ei; f[6] = mrec.eb * ei;
  } else if (unlit && mrec.hasAlb) { f[4] = mrec.ar; f[5] = mrec.ag; f[6] = mrec.ab; }
  else emissiveOf(mat, f, 4, mrec.derivedEi);
  // not `mat?.roughness ?? 1`: the nullish check makes V8 box the double it loads, 16 bytes per material per frame (measured by rt-sync-check with one material per mesh)
  const pbr = !!(mat && (mat.isMeshStandardMaterial || mat.isMeshStandardNodeMaterial));
  f[7] = unlit ? 1 : mrec.hasMetal ? mrec.metal : pbr ? mat.metalness : 0;
  f[8] = mrec.hasRough ? mrec.rough : pbr ? mat.roughness : 1;
  f[9] = mat?.normalScale?.x ?? 1; f[10] = mat?.normalScale?.y ?? 1;
  f[11] = mat?.opacity ?? 1;   // cut-out alpha is opacity * map.a * alphaMap.g, three's diffuse alpha
  // shortcut: one uv transform (repeat/offset of the first present map, no rotation) for all of a material's maps, upgrade when a scene gives maps different transforms
  const tm = map || nMap || rMap || mMap || eMap || mat?.alphaMap;
  f[12] = tm ? tm.repeat.x : 1; f[13] = tm ? tm.repeat.y : 1; f[14] = tm ? tm.offset.x : 0; f[15] = tm ? tm.offset.y : 0;
  u[16] = t0; u[17] = t1; u[18] = t2; u[19] = t3;
  u[20] = unlit ? t0 : t4; u[21] = smpHeapIdx; u[22] = flags; u[23] = t5;
  // compared as words (not floats): a NaN or -0 must neither look changed every frame nor hide a change
  const w = state.matWords, o = k * (MATERIAL_STRIDE / 4);
  for (let i = 0; i < MATERIAL_STRIDE / 4; i++) {
    if (w[o + i] !== u[i]) { w.set(u, o); return true; }
  }
  return false;
}
