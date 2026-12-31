// Stabilize only the engine's stand-in directional lights. Three still owns
// the fit, the texel grid and the actual shadow render. Keeping an already
// covered volume prevents sub-texel changes to its near plane on every step.
import { Box3, Matrix4, Quaternion, Vector3 } from 'three/webgpu';
import { Inputs } from './cascadeReuse.js';
import { meshBounds } from './opaqueInputs.js';

const identity = new Matrix4(), world = new Matrix4();
const temp = new Box3(), depth = new Box3(), shift = new Vector3(), pt = new Vector3();
const aim = new Matrix4(), rotation = new Quaternion(), unit = new Vector3(1, 1, 1);
function expand(box, o) {
  const matrix = o.matrixWorld, a = matrix.elements, b = meshBounds(o);
  if (!b || a[3] !== 0 || a[7] !== 0 || a[11] !== 0 || a[15] !== 1) return false;
  temp.copy(b).applyMatrix4(matrix);
  box.union(temp);
  // Numeric snapshots only: a long-lived shadow map must not retain meshes.
  const j = box.used++;
  const part = box.parts[j] ??= { center: new Vector3(), extent: new Vector3(), sphere: new Vector3() };
  temp.getCenter(part.center);
  temp.getSize(part.extent).multiplyScalar(.5);
  part.radius = null;
  let scale = Math.max(1, b.magnitude ?? 0);
  const x = Math.max(scale, Math.abs(b.min.x), Math.abs(b.max.x));
  const y = Math.max(scale, Math.abs(b.min.y), Math.abs(b.max.y));
  const z = Math.max(scale, Math.abs(b.min.z), Math.abs(b.max.z));
  for (let i = 0; i < 3; i++) scale = Math.max(scale,
    Math.abs(a[i])*x + Math.abs(a[i+4])*y + Math.abs(a[i+8])*z + Math.abs(a[i+12]));
  box.scale = Math.max(box.scale, x, y, z, scale);
  if (o.frustumCulled) {
    // C++ (like Three) tests a transformed sphere, which the author can
    // supply. Keep enough margin that even a smaller sphere cannot cull
    // a relevant part of this box in either fit.
    const sphere = o.boundingSphere ?? o.geometry.boundingSphere;
    if (!sphere || sphere.radius < 0) return false;
    const p = part.sphere.copy(sphere.center).applyMatrix4(matrix);
    const { min, max } = temp;
    const distance = Math.hypot(Math.max(p.x-min.x, max.x-p.x), Math.max(p.y-min.y, max.y-p.y),
      Math.max(p.z-min.z, max.z-p.z));
    part.radius = sphere.radius * matrix.getMaxScaleOnAxis();
    box.slack = Math.max(box.slack, distance - part.radius);
    box.scale = Math.max(box.scale, Math.abs(p.x), Math.abs(p.y), Math.abs(p.z), part.radius);
  }
  return true;
}

// Refit once per changed caster set, never per cascade. User-supplied
// bounding spheres and boxes can be smaller than the uploaded geometry.
function volume(input, g) {
  if (input.fitVersion === input.generation) return input.fitValid ? input.volume : null;
  input.fitVersion = input.generation;
  input.fitValid = false;
  const box = (input.volume ??= new Box3()).makeEmpty();
  box.slack = 0;
  box.scale = 1;
  box.parts ??= [];
  box.used = 0;
  for (const i of input.indices) if (!expand(box, g.objects[i])) return null;
  box.parts.length = box.used;
  if (box.isEmpty() || !(box.scale < 1e10) || !Number.isFinite(box.slack)) return null;
  input.fitValid = true;
  return box;
}

// A world box can straddle a depth plane far outside the map. Restrict
// the possible light-space z by each world-axis slab, for the entire
// union of the two shadow footprints. In world axis i, a point satisfies
// |Rix*x + Riy*y + Riz*z + Ti - center[i]| <= extent[i].
function clippedDepth(part, a, cx, cy, rx, ry, lo, hi, error, near, far, pad) {
  for (let i = 0; i < 3; ++i) {
    const z = a[i+8];
    if (Math.abs(z) < 1e-6) continue;
    const mid = (part.center.getComponent(i) - a[i+12] - a[i]*cx - a[i+4]*cy) / z;
    const radius = (part.extent.getComponent(i) + Math.abs(a[i])*rx + Math.abs(a[i+4])*ry + error) / Math.abs(z);
    lo = Math.max(lo, mid-radius);
    hi = Math.min(hi, mid+radius);
  }
  return lo > hi || (lo >= far + pad && hi <= near - pad);
}

// Only reached when the aggregate box is inconclusive. Separate geometry
// support from Three's (possibly authored) sphere used to select the draw.
function pieces(box, cam, delta, pad, error, sliceInside) {
  const a = cam.matrixWorld.elements, inv = cam.matrixWorldInverse;
  const left = cam.left + Math.min(0, delta.x) - pad, right = cam.right + Math.max(0, delta.x) + pad;
  const bottom = cam.bottom + Math.min(0, delta.y) - pad, top = cam.top + Math.max(0, delta.y) + pad;
  const far = -cam.far + Math.max(0, delta.z), near = -cam.near + Math.min(0, delta.z);
  for (const part of box.parts) {
    const c = pt.copy(part.center).applyMatrix4(inv), e = part.extent;
    const x = Math.abs(a[0])*e.x + Math.abs(a[1])*e.y + Math.abs(a[2])*e.z;
    const y = Math.abs(a[4])*e.x + Math.abs(a[5])*e.y + Math.abs(a[6])*e.z;
    if (c.x+x < left || c.x-x > right || c.y+y < bottom || c.y-y > top) continue;
    const z = Math.abs(a[8])*e.x + Math.abs(a[9])*e.y + Math.abs(a[10])*e.z;
    if (c.z+z < -cam.far + Math.min(0, delta.z) - pad || c.z-z > -cam.near + Math.max(0, delta.z) + pad) continue;
    if (!sliceInside && !(c.x-x >= cam.left + Math.max(0, delta.x) + pad &&
        c.x+x <= cam.right + Math.min(0, delta.x) - pad && c.y-y >= cam.bottom + Math.max(0, delta.y) + pad &&
        c.y+y <= cam.top + Math.min(0, delta.y) - pad)) return false;
    if (!(c.z-z >= far + pad && c.z+z <= near - pad) &&
        !clippedDepth(part, a, (left+right)/2, (bottom+top)/2, (right-left)/2, (top-bottom)/2,
          c.z-z, c.z+z, error, near, far, pad)) return false;
    if (part.radius !== null) {
      const p = pt.copy(part.sphere).applyMatrix4(inv), r = part.radius - error;
      if (!(p.x+r >= cam.left + Math.max(0, delta.x) && p.x-r <= cam.right + Math.min(0, delta.x) &&
          p.y+r >= cam.bottom + Math.max(0, delta.y) && p.y-r <= cam.top + Math.min(0, delta.y) &&
          p.z+r >= far && p.z-r <= near)) return false;
    }
  }
  return true;
}

// A hand-edited inverse or inherited shear invalidates the rigid frame
// used by the slab equations. Test both rotation and inverse translation.
function rigid(camera) {
  const m = camera.matrixWorld.elements, inv = camera.matrixWorldInverse.elements;
  if (m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1 ||
      inv[3] !== 0 || inv[7] !== 0 || inv[11] !== 0 || inv[15] !== 1) return false;
  const size = Math.max(1, Math.abs(m[12]), Math.abs(m[13]), Math.abs(m[14]));
  if (!(size < 1e10)) return false;
  for (let i = 0; i < 3; ++i) {
    for (let j = 0; j < 3; ++j) if (!(Math.abs(m[i+4*j] - inv[j+4*i]) < 1e-10)) return false;
  }
  const product = world.multiplyMatrices(camera.matrixWorld, camera.matrixWorldInverse).elements;
  for (let i = 0; i < 15; ++i) {
    if (!(Math.abs(product[i] - identity.elements[i]) < 1e-10 * (i < 12 ? 1 : size))) return false;
  }
  return true;
}

// Test BOTH the desired and previous volume. An unchanged sun direction
// makes these parallel boxes. The near/far planes must include the caster
// envelope. The orthographic footprint must contain the whole receiver
// slice (including r188's overlap at each split) OR every possible blocker.
function covered(node, i, c, l, box, state) {
  const s = l.shadow, cam = s.camera, inv = cam.matrixWorldInverse;
  if (!cam.isOrthographicCamera || cam.zoom !== 1 || cam.view?.enabled || !cam.matrixAutoUpdate ||
      cam.parent || !cam.matrixWorldAutoUpdate || !c.isPerspectiveCamera || cam.pivot || !cam.scale.equals(unit) ||
      !rigid(cam) || !rigid(c) || !pt.setFromMatrixPosition(cam.matrixWorld).equals(state.pos)) return false;
  const { left, right, top, bottom, near, far } = cam;
  if (!(right > left && top > bottom && far > near && s.mapSize.x > 0 && s.mapSize.y > 0) ||
      !aim.makeOrthographic(left, right, top, bottom, near, far, cam.coordinateSystem, cam.reversedDepth).equals(cam.projectionMatrix)) return false;
  // These are the two lookAt rotations Three will generate. Reject changes
  // larger than roundoff instead of guessing a common axis from the sun.
  const a = cam.matrixWorld.elements;
  for (let j = 0; j < 2; j++) {
    const pos = j ? l.position : state.pos, target = j ? l.target.position : state.target;
    rotation.setFromRotationMatrix(aim.lookAt(pos, target, cam.up));
    aim.compose(pos, rotation, unit);
    for (let k = 0; k < 12; k++) if (!(Math.abs(aim.elements[k] - a[k]) < 1e-10)) return false;
  }
  const eye = c.matrixWorld.elements;
  const magnitude = Math.max(box.scale, Math.abs(a[12]), Math.abs(a[13]), Math.abs(a[14]),
    Math.abs(eye[12]), Math.abs(eye[13]), Math.abs(eye[14]),
    Math.abs(l.position.x), Math.abs(l.position.y), Math.abs(l.position.z), far, right-left, top-bottom);
  if (!(magnitude < 1e10)) return false;
  const error = magnitude * 64 * 2 ** -23;
  const pad = error + Math.abs(s.bias) * (far-near) + Math.abs(s.normalBias) +
    (Math.max(1, Math.abs(s.radius))*2 + 3) * Math.max((right-left)/s.mapSize.x, (top-bottom)/s.mapSize.y);
  const p = c.projectionMatrix.elements;
  if (!(p[0] > 0 && p[5] > 0) || !p.every(Number.isFinite) ||
      p[1] || p[3] || p[4] || p[7] || p[11] !== -1 || p[12] || p[13] || p[15]) return false;
  const delta = shift.copy(l.position).applyMatrix4(inv);
  const x0 = left + Math.max(0, delta.x) + pad, x1 = right + Math.min(0, delta.x) - pad;
  const y0 = bottom + Math.max(0, delta.y) + pad, y1 = top + Math.min(0, delta.y) - pad;
  const z0 = -far + Math.max(0, delta.z) + pad, z1 = -near + Math.min(0, delta.z) - pad;
  depth.copy(box).applyMatrix4(inv);
  const slack = box.slack;
  const whole = depth.min.z >= z0 + slack && depth.max.z <= z1 - slack &&
    depth.min.x >= x0 + slack && depth.max.x <= x1 - slack && depth.min.y >= y0 + slack && depth.max.y <= y1 - slack;
  const first = i ? node.breaks[i-1] : 0, last = node.breaks[i];
  const range = Math.min(node.maxFar, node.camera.far) - node.camera.near;
  if (!(range > 0 && first >= 0 && first < last && last <= 1)) return false;
  const overlap = node.fade ? 0.125 : 0;
  const start = Math.max(0, first - overlap * first * first);
  // r188 clamps only the last cascade. Other splits can overlap past
  // maxFar when an author supplies a narrow last interval.
  const end = i === node.breaks.length - 1 ? last : last + overlap * last * last;
  world.multiplyMatrices(inv, c.matrixWorld);
  let sliceInside = true;
  for (let j = 0; j < 8; ++j) {
    const d = node.camera.near + (j & 4 ? end : start) * range;
    pt.set(((j & 1 ? 1 : -1) + p[8]) * d / p[0], ((j & 2 ? 1 : -1) + p[9]) * d / p[5], -d).applyMatrix4(world);
    if (!(pt.z >= z0 && pt.z <= z1)) return false;
    if (!(pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1)) sliceInside = false;
  }
  return whole || pieces(box, cam, delta, pad, error, sliceInside);
}

export class CascadeFit {
  constructor() { this.states = new WeakMap(); }

  // Called after the CSM's updateBefore and before ShadowNode calculates
  // its matrices. Never hold an old texture against a newly moved camera.
  place({ renderer: r, scene, camera: c }, node, g, cut, filter) {
    const source = node.light;
    if (!source.matrixAutoUpdate || !source.matrixWorldAutoUpdate || !source.target.matrixAutoUpdate ||
        !source.target.matrixWorldAutoUpdate || !scene.matrixWorld.equals(identity) || scene.overrideMaterial || !node.camera ||
        !node.breaks || node.light.shadow.needsUpdate || r.shadowMap.needsUpdate) return;
    let box;
    for (let i = 0; i < node.lights.length; ++i) {
      const l = node.lights[i], s = l.shadow;
      if (!s.autoUpdate || s.needsUpdate || l.parent !== scene || l.target.parent !== scene ||
          !l.matrixAutoUpdate || !l.matrixWorldAutoUpdate || !l.target.matrixAutoUpdate || !l.target.matrixWorldAutoUpdate ||
          (s.filterNode && s.filterNode !== filter)) continue;
      let state = this.states.get(l);
      if (!state) {
        state = { key: new Inputs(), pos: new Vector3(), target: new Vector3(), frame: -1 };
        this.states.set(l, state);
      }
      const k = state.key, prev = k.generation;
      k.begin();
      k.add(node); k.add(node.camera); k.add(node.light); k.add(node.lightMargin);
      k.matrix(source.matrixWorld); k.matrix(source.target.matrixWorld);
      k.add(source.position.x); k.add(source.position.y); k.add(source.position.z);
      k.add(s.camera); k.matrix(s.camera.projectionMatrix);
      k.add(s.map); k.add(s.mapSize.x); k.add(s.mapSize.y); k.add(s.filterNode); k.add(r.shadowMap.type);
      const consecutive = k.finish() === prev && state.frame === r.info.frame - 1;
      state.frame = r.info.frame;
      if (consecutive && !cut && !state.pos.equals(l.position) && state.pos.equals(s.camera.position)) {
        if (box === undefined) {
          const input = r._nativeDrawing.cascades.inputsFor(g, false);
          box = input ? volume(input, g) : null;
        }
        if (box && covered(node, i, c, l, box, state)) {
          l.position.copy(state.pos); l.target.position.copy(state.target);
          l.updateMatrixWorld(); l.target.updateMatrixWorld();
          r.frame.views.anchoredCascades++;
          continue;
        }
      }
      state.pos.copy(l.position);
      state.target.copy(l.target.position);
    }
  }
}
