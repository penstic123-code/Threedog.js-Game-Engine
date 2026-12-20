// The one owner of "which meshes and which surfaces the rays see", imported by raytracing.js (scene collection, instance table), emitters.js (emitter table)
// and the path tracer, so every ray effect and the shadow map apply the same rule.
import { isDrawOnly } from '../../engine/core/scene/drawOnly.js';
// three-free imports only: entries import this before register.js has mapped three (examples/single-three-check.mjs walks them)
import { isBatched } from '../../engine/core/stream/batchedMark.js';
import { RESERVED_LAYERS } from '../../engine/render/layers.js';
import { lit } from '../../engine/render/lit.js';

const BATCHED_BIT = (1 << RESERVED_LAYERS.batched) >>> 0;
const onBatchedLayerOnly = obj => {
  const m = obj.layers?.mask;
  return m !== undefined && (m & BATCHED_BIT) !== 0 && (m & ~BATCHED_BIT) === 0;
};

/** Instance mask bits (the TLAS instance mask; the shadow ray's mask is RAY_MASK_SHADOW, GI and reflection rays use 0xFF): every instance carries ALL,
 *  an instance whose mesh has castShadow carries SHADOW too. The mask is the ray-side twin of three's `mesh.castShadow`, which the shadow map respects. */
export const RAY_MASK_ALL = 1, RAY_MASK_SHADOW = 2;

export const XF_FROM = [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14];   // three's column-major matrixWorld element behind each of the 12 row-major 3x4 numbers

/** Whether a material lets light through instead of blocking it: transmissive glass, or blended `transparent` without an alpha-test cut-out.
 *  A cut-out (`transparent` + `alphaTest > 0`: leaf cards, fences) is a solid surface with holes and does block, its holes come from the alpha test.
 *  Rays and the bake skip see-through surfaces so a window passes sunlight. */
export function isSeeThrough(m) {
  return !!m && (m.transmission > 0 || (m.transparent && !(m.alphaTest > 0)));
}

/** Whether rays see this object: a visible mesh with a 3-component position and a surface that is not see-through, not a batched or far-held original.
 *  The one place that decides it: the scene collection and anything that lists "the meshes rays see" ask here.
 *  Skinned and morphing meshes are in, traced in their posed shape (raytracing.js deform pass).
 *  shortcut: BatchedMesh (its merged local geometry would sit at the object matrix as phantom occluders) and an InstancedMesh with per-instance morph weights
 *  (morphTexture: every instance a different shape, the deform pass makes one) are left out, upgrade when a scene needs them as occluders (per-instance BLAS). */
export function isRayMesh(obj) {
  // a batched or far-held original (engine.gfx.batching, hlod, assets.lod): its batch or proxy carries it into the rays, the original itself is not drawn and would be a second copy
  if (!obj.isMesh || isDrawOnly(obj) || isBatched(obj) || onBatchedLayerOnly(obj) || obj.geometry?.attributes?.position?.itemSize !== 3) return false;
  if (obj.isBatchedMesh || (obj.isInstancedMesh && obj.morphTexture)) return false;
  return !isSeeThrough(Array.isArray(obj.material) ? obj.material[0] : obj.material);
}

/** The TLAS instance word: bit 0 = non-opaque (alpha-test candidates reach the any-hit test), bits 8-15 = the instance mask. */
export function instanceFlagsOf(mesh, alphaTest) {
  return (alphaTest ? 1 : 0) | ((RAY_MASK_ALL | (mesh.castShadow ? RAY_MASK_SHADOW : 0)) << 8);
}

/** The radiance a material emits, emissive colour * emissiveIntensity, written as three floats at out[o]. Shared by the material table row (the value rays add on a hit)
 *  and anything that weighs emissive meshes, so both read one number. A material without an emissive colour writes 0.
 *  An unlit material (MeshBasicMaterial and the other types three draws without scene light, render/lit.js) shows its colour whatever lights it, so that colour is
 *  the radiance it sends: rays read it as emission, and it reflects nothing (unlitOf). Read as a lit surface instead, an HDR colour (a flame of 10 scene units) is an
 *  albedo above 1 that multiplies every bounce through it. */
export function emissiveOf(mat, out, o) {
  if (unlitOf(mat)) { const c = mat.color; out[o] = c ? c.r : 0; out[o + 1] = c ? c.g : 0; out[o + 2] = c ? c.b : 0; return; }
  const em = mat?.emissive, ei = mat?.emissiveIntensity ?? 1;
  out[o] = em ? em.r * ei : 0; out[o + 1] = em ? em.g * ei : 0; out[o + 2] = em ? em.b * ei : 0;
}

/** Whether rays read this material as unlit: it sends its own colour (emissiveOf) and reflects no light. The one test rays use, render/lit.js's answer. */
export const unlitOf = mat => !!mat && !lit(mat);
