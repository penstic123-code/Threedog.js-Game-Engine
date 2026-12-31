// Geometry and upload guards shared by retained depth and automatic visibility.
import { Box3, Vector3 } from 'three/webgpu';
import { hasDirectAttributes } from '../../../engine/render/staticGeometry.js';
const bounds = new WeakMap();
const instances = new WeakMap(), center = new Vector3(), size = new Vector3();

// Take absolute values before multiplying view and projection. Large
// opposing translations can cancel in double precision but not in shaders.
export function magnitude(out, matrix) {
  for (let i = 0; i < 16; ++i) {
    const v = Math.abs(matrix.elements[i]);
    if (!(v < 1e10)) return false;
    out.elements[i] = v;
  }
  return true;
}

function support(m, k, x, y, z) {
  return Math.abs(m[k]) * x + Math.abs(m[k+4]) * y + Math.abs(m[k+8]) * z + Math.abs(m[k+12]);
}

// Use absolute products before cancellation. The uploaded float32 matrices
// can differ by metres even for a small camera-relative translation. Allow
// 32 float32 epsilons for conversion and the instance, model, view and
// projection dot products. Keep intermediate magnitudes below overflow.
const error = 32 * 2 ** -23;
export function clipRoundoff(out, matrix, absoluteVP, box) {
  const m = matrix.elements, a = absoluteVP.elements;
  if (m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) return false;
  const min = Math.max(1, box.magnitude ?? 0);
  const x = Math.max(min, -box.min.x, box.max.x), y = Math.max(min, -box.min.y, box.max.y), z = Math.max(min, -box.min.z, box.max.z);
  const u = support(m, 0, x, y, z), v = support(m, 1, x, y, z), t = support(m, 2, x, y, z);
  if (!(Math.max(u, v, t, x, y, z) < 1e10)) return false;
  out.set(error * support(a, 0, u, v, t), error * support(a, 1, u, v, t),
    error * support(a, 2, u, v, t), error * support(a, 3, u, v, t));
  return true;
}

function packed(a, width) {
  return a?.isBufferAttribute && !a.isInterleavedBufferAttribute && !a.isFloat16BufferAttribute &&
    !a.isGLBufferAttribute && !a.isStorageBufferAttribute && !a.isStorageInstancedBufferAttribute &&
    !a.normalized && a.itemSize === width && a.array instanceof Float32Array &&
    Number.isSafeInteger(a.count) && a.count > 0 && a.count * width === a.array.length;
}

// Match r188's maximum squared distance, using the actual upload. When
// building bounds for a range query, collect both in the same vertex walk.
const point = new Vector3();
function radialBounds(data, c, box) {
  let radiusSq = 0;
  for (let i = 0; i < data.length; i += 3) {
    point.fromArray(data, i);
    if (box) box.expandByPoint(point);
    radiusSq = Math.max(radiusSq, point.distanceToSquared(c));
  }
  return { x: c.x, y: c.y, z: c.z, radius: Math.sqrt(radiusSq) };
}

// A game can supply a stale or deliberately small culling sphere. Only use
// bounds proven by the actual immutable input. Unknown geometry covers all
// tiles. The normal BufferAttribute.needsUpdate upload contract still applies.
export function positionBounds(a, sphere = null) {
  if (!packed(a, 3) || a.isInstancedBufferAttribute) return null;
  let b = bounds.get(a);
  if (!b || b.version !== a.version || b.array !== a.array || b.count !== a.count) {
    // The upload consumes the typed view, not overridable getX/Y/Z methods.
    const box = new Box3(), { min, max } = box;
    const radial = sphere ? radialBounds(a.array, sphere.center, box) : null;
    if (!sphere) box.setFromArray(a.array);
    const finite = Number.isFinite(min.x + min.y + min.z + max.x + max.y + max.z);
    b = { version: a.version, array: a.array, count: a.count, box: finite ? box : null, radial };
    bounds.set(a, b);
  }
  return b.box;
}

// Instance rejection uses the geometry sphere, independently of the
// author's object-level culling sphere. Do not repair either in place.
export function containsPositions(a, sphere) {
  const box = positionBounds(a, sphere);
  if (!box || !Number.isFinite(sphere.radius)) return false;
  const b = bounds.get(a), c = sphere.center, p = b.radial;
  if (p && p.x === c.x && p.y === c.y && p.z === c.z) return sphere.radius >= p.radius;
  // Other users may have cached just a box. Test its farthest corner
  // first. Only a tighter sphere needs the vertex distances.
  const x = Math.max(c.x - box.min.x, box.max.x - c.x);
  const y = Math.max(c.y - box.min.y, box.max.y - c.y);
  const z = Math.max(c.z - box.min.z, box.max.z - c.z);
  if (sphere.radius >= Math.sqrt(x*x + y*y + z*z)) return true;
  // Avoid rescanning a static stream for continually changing custom
  // centres. The standard recomputed sphere uses the box centre.
  if (p && !box.getCenter(center).equals(c)) return false;
  b.radial = radialBounds(a.array, c, null);
  return sphere.radius >= b.radial.radius;
}

// Cache in mesh space. A moved parent, a new view or another moving
// caster cannot invalidate the instance stream. Include mirrored scales
// and shear by projecting each local box on the three destination axes.
export function meshBounds(o, sphere = null) {
  if (!hasDirectAttributes(o.geometry)) return null;
  const b = positionBounds(o.geometry.attributes.position, sphere);
  if (!b || !o.isInstancedMesh) return b;
  const a = o.instanceMatrix, n = o.count;
  if (!packed(a, 16) || !a.isInstancedBufferAttribute || a.meshPerAttribute !== 1 ||
      !Number.isInteger(n) || n <= 0 || n > a.count) return null;
  const prev = instances.get(a);
  if (prev && prev.b === b && prev.version === a.version && prev.array === a.array && prev.n === n) return prev.box;
  const m = a.array, box = new Box3(), min = box.min, max = box.max;
  let magnitude = 0;
  b.getCenter(center); b.getSize(size).multiplyScalar(.5);
  for (let j = 0; j < n * 16; j += 16) {
    if (m[j+3] !== 0 || m[j+7] !== 0 || m[j+11] !== 0 || m[j+15] !== 1) return null;
    for (let axis = 0; axis < 3; ++axis) {
      const k = j + axis, x = m[k], y = m[k+4], z = m[k+8];
      const c = x*center.x + y*center.y + z*center.z + m[k+12];
      const r = Math.abs(x)*size.x + Math.abs(y)*size.y + Math.abs(z)*size.z;
      magnitude = Math.max(magnitude, r + Math.abs(x*center.x) + Math.abs(y*center.y) + Math.abs(z*center.z) + Math.abs(m[k+12]));
      min.setComponent(axis, Math.min(min.getComponent(axis), c-r));
      max.setComponent(axis, Math.max(max.getComponent(axis), c+r));
    }
  }
  // A large instance translation may nearly cancel the vertex position.
  // Retain the pre-cancellation magnitude for conservative raster padding.
  if (!Number.isFinite(magnitude)) return null;
  box.magnitude = magnitude;
  instances.set(a, { b, array: a.array, n, version: a.version, box });
  return box;
}

// Complete stock Basic/Standard texture inputs. A deferred upload is
// observable even when all the fragments would fail the depth test.
const maps = ['map', 'lightMap', 'aoMap', 'emissiveMap', 'bumpMap', 'normalMap', 'displacementMap',
  'roughnessMap', 'metalnessMap', 'alphaMap', 'envMap', 'specularMap'];
export function textureCallback(m) {
  for (let i = 0; i < maps.length; ++i) {
    const t = m[maps[i]];
    if (t && (t.onUpdate || t.isVideoTexture || t.isExternalTexture)) return true;
  }
  return false;
}
