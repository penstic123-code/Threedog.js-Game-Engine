// What counts as a lit material, and what adds light a bake already holds: one answer for patches (render/fx/patchNodes.tsl.js), lightmaps and probe sets.

/** Every material of a mesh @param {any} o @returns {any[]} */
export const mats = o => (Array.isArray(o.material) ? o.material : [o.material]);

/**
 * A material that takes light. A classic material has no `lights` flag (that is a ShaderMaterial / NodeMaterial field): the lit classic types are the ones three's node twins light.
 * @param {any} m @returns {boolean}
 */
export const lit = m => (m?.isNodeMaterial ? !!m.lights && !m.isMeshBasicNodeMaterial
  : !!(m?.isMeshLambertMaterial || m?.isMeshPhongMaterial || m?.isMeshStandardMaterial || m?.isMeshToonMaterial));

/** Visible material slots in Three's render-list order, before frustum/depth tests. */
export function* visibleMaterials(object, override) {
  const material = object.material;
  if (!Array.isArray(material)) {
    if (material?.visible) yield override && material.allowOverride ? override : material;
    return;
  }
  for (const group of object.geometry?.groups ?? []) {
    const m = material[group.materialIndex];
    if (m?.visible) yield override && m.allowOverride ? override : m;
  }
}

/** Active sources capable of adding diffuse fill. Grid lights are accounted for separately. */
export const isFill = o => (o.isAmbientLight || o.isHemisphereLight) && o.intensity > 0;

/**
 * Whether the renderer's rays give every pixel all of its indirect light (the native ray path: its host renderer sets `engineGI.perPixel`). There a light map, the
 * stand-ins and the probes are not read at all, so the indirect-owner patch (render/fx/patchNodes.tsl.js) and describe().render.lightmap.onRayPath ask here.
 * @param {any} renderer @returns {boolean}
 */
export const raysOwnIndirect = renderer => !!renderer?.engineGI?.perPixel;
