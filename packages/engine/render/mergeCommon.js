// Merge geometries that came from different meshes: hlod proxies, a many-material model made into one vegetation species.
import { BufferAttribute } from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Unpack quantized / normalized / interleaved attributes (e.g. from Meshopt KHR_mesh_quantization) into plain Float32Array
 * BufferAttributes in place so applyMatrix4() never clamps world positions and multi-mesh merges keep shared UVs.
 * @param {import('three/webgpu').BufferGeometry} geo
 * @returns {import('three/webgpu').BufferGeometry}
 */
function dequantizeGeometry(geo) {
  for (const name of Object.keys(geo.attributes)) {
    const a = geo.attributes[name];
    if (!a.isInterleavedBufferAttribute && a.array instanceof Float32Array && !a.normalized) continue;
    const size = a.itemSize, count = a.count, out = new Float32Array(count * size);
    for (let i = 0; i < count; i++) {
      const o = i * size;
      out[o] = a.getX(i);
      if (size > 1) out[o + 1] = a.getY(i);
      if (size > 2) out[o + 2] = a.getZ(i);
      if (size > 3) out[o + 3] = a.getW(i);
      for (let k = 4; k < size; k++) out[o + k] = a.getComponent(i, k);
    }
    geo.setAttribute(name, new BufferAttribute(out, size, false));
  }
  return geo;
}

/**
 * Flip triangle winding (synthesizing an index buffer when unindexed) and negate `tangent.w`
 * after baking a negative-determinant (mirrored) transform into vertex positions.
 * @param {import('three/webgpu').BufferGeometry} geo
 * @returns {import('three/webgpu').BufferGeometry}
 */
function flipMirroredWinding(geo) {
  if (!geo.index) geo.setIndex(Array.from({ length: geo.attributes.position.count }, (_, i) => i));
  const index = geo.index.array;
  for (let i = 0; i + 2 < index.length; i += 3) {
    const tmp = index[i + 1]; index[i + 1] = index[i + 2]; index[i + 2] = tmp;
  }
  const tangent = geo.attributes.tangent;
  if (tangent?.itemSize === 4) {
    for (let i = 0; i < tangent.count; i++) tangent.setW(i, -tangent.getW(i));
  }
  return geo;
}

/**
 * Clone `geo`, unpack quantized/interleaved/normalized attributes to Float32 FIRST so world/node
 * translations never overflow or clamp normalized Int16 buffers, and apply `matrix`.
 * @param {import('three/webgpu').BufferGeometry} geo
 * @param {import('three/webgpu').Matrix4 | null} [matrix]
 * @param {{ flipMirrored?: boolean }} [opts]
 * @returns {import('three/webgpu').BufferGeometry}
 */
export function cloneTransformedGeometry(geo, matrix = null, { flipMirrored = false } = {}) {
  const out = dequantizeGeometry(geo.clone());
  if (matrix) {
    out.applyMatrix4(matrix);
    if (flipMirrored && matrix.determinant() < 0) flipMirroredWinding(out);
  }
  return out;
}

/** The attribute names every geometry has: what mergeCommon keeps @param {import('three/webgpu').BufferGeometry[]} geos @returns {string[]} */
export const commonAttributes = geos => Object.keys(geos[0].attributes).filter(n => {
  const a = geos[0].attributes[n];   // same layout too: three refuses to merge a vec2 with a vec3 uv, or a normalized Uint8 color with a Float32 one
  return geos.every(g => { const b = g.attributes[n]; return b && b.itemSize === a.itemSize && b.normalized === a.normalized && b.array?.constructor === a.array?.constructor; });
});

/**
 * One geometry from geometries the caller owns (clones): only the attributes all of them have stay, no morph targets, and an index only if
 * all have one. The inputs are spent: they are changed, then disposed.
 * @param {import('three/webgpu').BufferGeometry[]} geos @param {boolean} [groups] one group per input
 * @returns {import('three/webgpu').BufferGeometry}
 */
export function mergeCommon(geos, groups = false) {
  for (const g of geos) dequantizeGeometry(g);
  const names = commonAttributes(geos);
  const indexed = geos.every(g => g.index);
  const ready = geos.map(g => {
    const h = indexed || !g.index ? g : g.toNonIndexed();
    for (const n of Object.keys(h.attributes)) if (!names.includes(n)) h.deleteAttribute(n);
    h.morphAttributes = {};
    return h;
  });
  const out = mergeGeometries(ready, groups);
  for (const g of new Set([...geos, ...ready])) g.dispose();
  if (!out) throw codedError('engine-misuse', `mergeCommon: three could not merge these geometries (kept attributes: ${names.join(', ') || 'none'}); their position layouts or index types differ`);
  return out;
}
