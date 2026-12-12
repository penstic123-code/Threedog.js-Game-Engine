// Mesh simplification as pure functions over typed arrays (meshoptimizer passed in), shared by `assets optimize --lod` (assets-lod.mjs, through glTF Transform) and the release
// bake of far stand-ins (`threedog bake --gen`). The runtime never simplifies: the player's machine only reads what the bake wrote.
// Why UVs are weighed: position alone collapses a flat panel whose texture is detailed, which bends the picture on it. It helps, it does not cure: on a real helmet at 20% of the
// triangles a dome pattern came back, a round dial stayed a half moon.

export const UV_WEIGHTS = [0.5, 0.5];   // how much a UV change counts against a position change; the value gltfpack uses

/**
 * Simplify an indexed triangle mesh, weighing its UVs when it has them (they must match the positions one to one). Vertices are not touched; the result is a shorter index list.
 * @param {any} S meshoptimizer's MeshoptSimplifier (ready)
 * @param {{ indices: Uint32Array, positions: Float32Array, stride?: number, uv?: Float32Array | null }} mesh stride: floats per position, default 3
 * @param {number} target index count to aim for @param {number} error largest shape error as a fraction of the mesh size @param {string[]} [flags]
 * @returns {[Uint32Array, number]} the new indices and the error reached
 */
export function simplifyWithAttributes(S, { indices, positions, stride = 3, uv = null }, target, error, flags = []) {
  target = Math.min(indices.length, Math.max(0, Math.round(target / 3) * 3));   // whole triangles: the simplifier asserts it
  if (!uv || uv.length / 2 !== positions.length / stride) return S.simplify(indices, positions, stride, target, error, flags);
  return S.simplifyWithAttributes(indices, positions, stride, uv, 2, UV_WEIGHTS, null, target, error, flags);
}

/**
 * Drop the vertices no triangle uses and renumber the index: what makes a simplified mesh smaller in bytes, not only in triangles.
 * @param {{ position: Float32Array, index: Uint32Array | Uint16Array } & Record<string, Float32Array>} mesh the vertex arrays (position, normal, color, uv ...: items per vertex are length / vertex count) and the index
 * @returns {Record<string, Float32Array | Uint32Array>} the same arrays, compacted
 */
export function compactMesh(mesh) {
  const { index } = mesh, n = mesh.position.length / 3, map = new Int32Array(n).fill(-1);
  let kept = 0;
  const idx = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) { const v = index[i]; if (map[v] < 0) map[v] = kept++; idx[i] = map[v]; }
  const out = { index: idx };
  for (const [k, a] of Object.entries(mesh)) {
    if (k === 'index') continue;
    const item = a.length / n, b = new a.constructor(kept * item);
    for (let v = 0; v < n; v++) if (map[v] >= 0) b.set(a.subarray(v * item, v * item + item), map[v] * item);
    out[k] = b;
  }
  return out;
}
