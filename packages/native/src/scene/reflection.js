// r188 ReflectorNode owns the mirrored pose, target, draw and texture. Its camera is a
// clone (including the source's manual matrix flags) and its oblique projection assumes
// forward depth. Adapt only this renderer's virtual cameras. No global Three changes.
import ReflectorNode from 'three/src/nodes/utils/ReflectorNode.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Plane } from 'three/src/math/Plane.js';
import { notePatch } from '../../../engine/core/scene/threePatches.js';

notePatch('native-reflector-camera', 'Native NodeFrame tracks the camera used by each Three reflector for oblique clipping.', null,
  { scope: 'NativeRenderer', lost: 'Required for manual source matrices and reversed depth.' });

const settings = new WeakMap();

// Each texture (including its depth clone) shares the same reflector pass.
// Borrow the scene, layer selector and set. No scene graph or material edits.
export function setReflectionView(mirror, options = null) {
  if (!(mirror instanceof ReflectorNode)) throw new TypeError('setReflectionView expects a TSL.reflector');
  if (options === null) { settings.delete(mirror.reflector); return; }
  const { scene, layers, exclude } = options;
  if ((scene != null && !scene.isScene) || (layers != null && !Number.isInteger(layers.mask)) ||
      (exclude != null && !(exclude instanceof Set))) {
    throw new TypeError('setReflectionView expects a Scene, Layers and Set of excluded objects');
  }
  settings.set(mirror.reflector, { scene, layers, exclude });
}

export function reflectionViews(frame) {
  const views = new WeakMap();
  const update = frame.updateBeforeNode;
  frame.updateBeforeNode = function (node) {
    if (!(node.textureNode instanceof ReflectorNode) || node.textureNode.reflector !== node) return update.call(this, node);
    const camera = node.getVirtualCamera(this.camera);
    const options = settings.get(node);
    camera.matrixAutoUpdate = camera.matrixWorldAutoUpdate = true;
    camera.layers.mask = (options?.layers ?? this.camera.layers).mask;
    let view = views.get(camera);
    if (!view) {
      view = { source: this.camera, target: node.target };
      views.set(camera, view);
    }
    const scene = this.scene;
    view.active = true;
    view.exclude = options?.exclude;
    this.scene = options?.scene ?? scene;
    try {
      const result = update.call(this, node);
      if (view.failure) {
        throw view.failure.error;
      }
      return result;
    } finally {
      view.active = false;
      view.failure = null;
      this.scene = scene;
      view.exclude = undefined;
    }
  };
  return views;
}

const plane = new Plane(), axis = new Vector3(), point = new Vector3(), corner = new Vector4();

// After Renderer._updateCamera has selected the depth convention, before frustum culling.
// Map the mirror plane to z=w (near) and the opposite far corner to z=0. Unproject
// that corner with the actual mirrored lens so orthographic and off-axis views work too.
export function clipReflection(camera, view) {
  const { projectionMatrix: lens, projectionMatrixInverse: inv } = camera;
  const m = lens.copy(view.source.projectionMatrix).elements;
  m[8] *= -1;
  m[12] *= -1;
  inv.copy(lens).invert();
  const world = view.target.matrixWorld;
  plane.setFromNormalAndCoplanarPoint(axis.set(0, 0, 1).transformDirection(world), point.setFromMatrixPosition(world));
  plane.applyMatrix4(camera.matrixWorldInverse);
  const n = plane.normal;
  corner.set(Math.sign(n.x), Math.sign(n.y), 0, 1).applyMatrix4(inv);
  const d = n.dot(corner) + plane.constant * corner.w;
  if (d <= 1e-8) return;
  m[2] = m[3] - n.x / d;
  m[6] = m[7] - n.y / d;
  m[10] = m[11] - n.z / d;
  m[14] = m[15] - plane.constant / d;
  inv.copy(lens).invert();
}
