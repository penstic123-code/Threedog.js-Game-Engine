// lib/simplify.mjs: the pure simplifier the LOD tool and the release bake of far stand-ins share. A flat grid has a lot to give up; the result must be shorter, compact to fewer vertices
// with every index valid, and a mesh with UVs goes through the UV-weighted path.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ROOT } from '../paths.mjs';
import { simplifyWithAttributes, compactMesh } from '../lib/simplify.mjs';

export const name = 'simplify: a grid loses triangles, compacts to fewer vertices, indices stay valid (with and without UVs)';

export async function run({ check }) {
  const { MeshoptSimplifier: S } = createRequire(resolve(ROOT, 'package.json'))('meshoptimizer');
  await S.ready;
  const N = 24, positions = new Float32Array((N + 1) ** 2 * 3), uv = new Float32Array((N + 1) ** 2 * 2), idx = [];
  for (let z = 0; z <= N; z++) for (let x = 0; x <= N; x++) { const v = z * (N + 1) + x; positions.set([x, 0, z], v * 3); uv.set([x / N, z / N], v * 2); }
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) { const a = z * (N + 1) + x, b = a + 1, c = a + N + 1, d = c + 1; idx.push(a, c, b, b, c, d); }
  const indices = Uint32Array.from(idx);
  for (const withUv of [false, true]) {
    const [out] = simplifyWithAttributes(S, { indices, positions, uv: withUv ? uv : null }, Math.floor(indices.length * 0.2), 0.05);
    check(`${withUv ? 'with' : 'without'} UVs: the index list is much shorter (${indices.length} -> ${out.length})`, out.length < indices.length * 0.5 && out.length % 3 === 0);
    const c = compactMesh({ position: positions, uv, index: out });
    check(`${withUv ? 'with' : 'without'} UVs: compaction keeps fewer vertices and every index points at one`, c.position.length < positions.length * 0.5 && c.uv.length / 2 === c.position.length / 3 && c.index.every(i => i < c.position.length / 3));
  }
}
