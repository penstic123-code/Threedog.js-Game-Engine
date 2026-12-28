// RenderObject clips the draw range to available elements. BLAS and emitter sampling
// both read complete triangles starting at that same element, including non-indexed data.
export const geometryStart = g => Math.max(0, g?.drawRange?.start ?? 0);
export function geometryEnd(g) {
  const limit = g?.index?.count ?? g?.attributes?.position?.count ?? 0;
  // Keep the numeric range unboxed in the per-mesh triangle count.
  const { start = 0, count = Infinity } = g?.drawRange ?? {};
  return Math.min(limit, start + count);
}

export function geometryTriCount(geom) {
  return Math.max(0, Math.floor((geometryEnd(geom) - geometryStart(geom)) / 3));
}

/** Whether a material lets light through instead of blocking it: transmissive glass, or blended `transparent` without an alpha-test cut-out.
 *  A cut-out (`transparent` + `alphaTest > 0`: leaf cards, fences) is a solid surface with holes and does block, its holes come from the alpha test.
 *  Rays and the bake skip see-through surfaces so a window passes sunlight. */
export function isSeeThrough(m) {
  return !!m && (m.transmission > 0 || (m.transparent && !(m.alphaTest > 0)));
}


// Match the bake even when slots are hidden before a later load.
// Ray opt-outs still receive indirect light.
export function receiverSurfaces(mesh) {
  const g = mesh.geometry, slots = mesh.material;
  const start = geometryStart(g), end = geometryEnd(g);
  const ranges = [], indices = new Set();
  function add(m, slot, from, to) {
    const count = Math.floor((to - from) / 3) * 3;
    if (!m?.visible || isSeeThrough(m) || count < 3) return;
    ranges.push([from, count]);
    indices.add(slot);
  }
  if (Array.isArray(slots)) {
    for (const group of g.groups) {
      const i = group.materialIndex;
      add(slots[i], i, Math.max(start, group.start), Math.min(end, group.start + group.count));
    }
  } else add(slots, 0, start, end);
  return { ranges, slots: [...indices] };
}
