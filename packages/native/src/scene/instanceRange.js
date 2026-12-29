import { Frustum, Matrix4, Mesh, StaticDrawUsage } from 'three/webgpu';
import { framePassOf } from '../../../engine/render/passCompile.js';
import { listOf } from '../../../engine/render/materialClone.js';

const frustum = new Frustum(), clip = new Matrix4(), span = { first: 0, count: 0 };
const meshTest = Mesh.prototype.intersectsFrustum;
// Never linearly scan an entire large instance field on the JS thread.
// Beyond these ends full GPU clipping still applies, preserving every ID.
const MAX_PER_END = 1024;

// Test a sphere transformed by an instance matrix against planes in mesh
// space. Its support along n is radius * |M^T n|, also for shear. Keep the
// boundary and non-affine matrices. No inverse, sorting or instance copies.
function outside(a, i, sphere) {
  const b = i * 16;
  if (a[b + 3] !== 0 || a[b + 7] !== 0 || a[b + 11] !== 0 || a[b + 15] !== 1) return false;
  const c = sphere.center, r = sphere.radius;
  const x = a[b] * c.x + a[b + 4] * c.y + a[b + 8] * c.z + a[b + 12];
  const y = a[b + 1] * c.x + a[b + 5] * c.y + a[b + 9] * c.z + a[b + 13];
  const z = a[b + 2] * c.x + a[b + 6] * c.y + a[b + 10] * c.z + a[b + 14];
  for (let j = 0; j < 6; j++) {
    const p = frustum.planes[j], n = p.normal;
    const d = n.x * x + n.y * y + n.z * z + p.constant;
    if (d >= 0) continue;
    const u = n.x * a[b] + n.y * a[b + 1] + n.z * a[b + 2];
    const v = n.x * a[b + 4] + n.y * a[b + 5] + n.z * a[b + 6];
    const w = n.x * a[b + 8] + n.y * a[b + 9] + n.z * a[b + 10];
    if (d < -r * Math.sqrt(u * u + v * v + w * w) - 1e-5 * (1 + Math.abs(p.constant))) return true;
  }
  return false;
}

// Scratch result consumed immediately by the direct draw or its replay.
// Only trim the ends. Keeping gaps costs some vertices but guarantees a
// single draw with the same instance IDs, order, colours and motion data.
export function instanceRange(ro, vertices, count) {
  const o = ro.object, m = ro.material, c = ro.camera;
  const a = o.instanceMatrix, g = ro.geometry;
  if (count < 8 || vertices < 384 || !o.frustumCulled || o.intersectsFrustum !== meshTest ||
      o.occlusionTest || c.isArrayCamera || ro.renderer._currentRenderBundle !== null ||
      a.usage !== StaticDrawUsage || a.isStorageInstancedBufferAttribute || a.isStorageBufferAttribute ||
      a.meshPerAttribute !== 1 || !(a.array instanceof Float32Array) ||
      a.itemSize !== 16 || a.count < count || g.isInstancedBufferGeometry || !g.boundingSphere ||
      g.attributes.position?.isStorageBufferAttribute || o.morphTexture || g.morphAttributes.position || m.displacementMap || ro._sourceMaterial?.displacementMap ||
      ro._sourceMaterial?.isNodeMaterial || listOf(ro._sourceMaterial ?? m)?.length || m.positionNode || m.vertexNode ||
      (m.isNodeMaterial && !m.isShadowPassMaterial && m !== framePassOf(ro.renderer)?._matrixGuide?.overrideMaterial)) return null;
  clip.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse).multiply(o.matrixWorld);
  frustum.setFromProjectionMatrix(clip, c.coordinateSystem, c.reversedDepth);
  let first = 0, end = count;
  const limit = Math.min(count, MAX_PER_END);
  while (first < limit && outside(a.array, first, g.boundingSphere)) first++;
  const stop = Math.max(first, count - MAX_PER_END);
  while (end > stop && outside(a.array, end - 1, g.boundingSphere)) end--;
  span.first = first;
  span.count = end - first;
  return span;
}
