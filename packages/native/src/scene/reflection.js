// r188 ReflectorNode owns the mirrored pose, target, draw and texture. Its camera is a
// clone (including the source's manual matrix flags) and its oblique projection assumes
// forward depth. Adapt only this renderer's virtual cameras. No global Three changes.
import ReflectorNode from 'three/src/nodes/utils/ReflectorNode.js';
import { Node, NodeUpdateType } from 'three/webgpu';
import { Vector4 } from 'three/src/math/Vector4.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Plane } from 'three/src/math/Plane.js';
import { notePatch } from '../../../engine/core/scene/threePatches.js';

notePatch('native-reflector-camera', 'Native NodeFrame tracks reflector cameras for oblique clipping and schedules eligible secondary views before their shadow transforms change.', null,
  { scope: 'NativeRenderer', lost: 'Required for manual source matrices and reversed depth.' });

const settings = new WeakMap();
const installed = new WeakMap();

// r188 NodeFrame.updateBeforeNode leaves the old id in the map if a
// node asks to retry. Check the actual id instead of assuming a leader
// completed the update. A user-defined reference is itself observable.
export function beforeSettled(r, list) {
  if (!list.length) return true;
  const nodes = r._nodes, frame = nodes.nodeFrame, init = installed.get(frame);
  if (init?.nodes !== nodes || nodes.updateBefore !== init.before || nodes.getNodeFrameForRender !== init.forRender ||
      nodes.getNodeFrame !== init.getFrame || !frame.updateBeforeMap || frame.updateBeforeNode !== init.dispatch) return false;
  const secondary = r._nativeDrawing.secondary;
  for (const n of list) {
    if (n.updateReference !== Node.prototype.updateReference || n.getUpdateBeforeType !== Node.prototype.getUpdateBeforeType ||
        (n.textureNode instanceof ReflectorNode && n.textureNode.reflector === n) ||
        (n.isEngineCascade && secondary.shadowEpoch !== r._renderEpoch) ||
        (n.isShadowBaseNode && secondary.level)) return false;
    const seen = frame.updateBeforeMap.get(n);
    if (n.updateBeforeType === NodeUpdateType.RENDER) {
      if (!seen || seen.renderId !== frame.renderId) return false;
    } else if (n.updateBeforeType !== NodeUpdateType.FRAME || !seen || seen.frameId !== frame.frameId) return false;
  }
  return true;
}

// Each texture (including its depth clone) shares the same reflector pass.
// Borrow the scene, layer selector and set. No scene graph or material edits.
export function setReflectionView(mirror, options = null) {
  if (!(mirror instanceof ReflectorNode)) throw new TypeError('setReflectionView expects a TSL.reflector');
  if (options === null) { settings.delete(mirror.reflector); mirror.reflector.needsUpdate=true; return; }
  const { scene, layers, exclude } = options;
  if ((scene != null && !scene.isScene) || (layers != null && !Number.isInteger(layers.mask)) ||
      (exclude != null && !(exclude instanceof Set))) {
    throw new TypeError('setReflectionView expects a Scene, Layers and Set of excluded objects');
  }
  settings.set(mirror.reflector, { scene, layers, exclude });
  mirror.reflector.needsUpdate=true;
}

// Read only at descriptor publication. Preserve the exact authored mix in
// linear light. No arbitrary user node is evaluated by the resident renderer.
export function frameReflection(node, scene, slots) {
  const direct=node instanceof ReflectorNode;
  if (!direct && node?.method!=='mix') return null;
  const first=!direct && node.aNode instanceof ReflectorNode;
  const view=direct?node:first?node.aNode:node.bNode;
  if (!(view instanceof ReflectorNode)) return null;
  const base=direct?null:(first?node.bNode:node.aNode)?.value;
  const amount=direct?1:node.cNode?.value;
  if ((!direct && !base?.isColor) || !Number.isFinite(amount)) return null;
  const {target,resolutionScale}=view.reflector;
  const cfg=settings.get(view.reflector);
  if ((cfg?.scene && cfg.scene!==scene) || !slots.has(target)) return null;
  return {key:view.reflector,slot:slots.get(target),scale:Math.min(1,Math.max(.125,resolutionScale??1)),
    mask:cfg?.layers ? cfg.layers.mask>>>0 : null, layers:cfg?.layers,
    exclude:cfg?.exclude, mix:[...(base??[0,0,0]),first?1-amount:amount]};
}

export function reflectionViews(frame, secondary, nodes) {
  const views = new WeakMap();
  const update = frame.updateBeforeNode;
  frame.updateBeforeNode = function (node) {
    if (node.isEngineCascade) {
      const result = update.call(this, node);
      secondary.cascades(this, node);
      return result;
    }
    if (node.isShadowBaseNode && secondary.level && secondary.hold(this, node)) return;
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
    view.node = node;
    view.target = node.target;
    if (node.bounces === false && this.material) secondary.mirrorMaterials.add(this.material);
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
  // The renderer may come from the prebuilt Three bundle. Capture its own
  // manager once during init. A second deep import has different prototypes.
  if (nodes) installed.set(frame, { nodes, dispatch: frame.updateBeforeNode, before: nodes.updateBefore,
    forRender: nodes.getNodeFrameForRender, getFrame: nodes.getNodeFrame });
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
