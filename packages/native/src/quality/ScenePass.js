import PassNode from 'three/src/nodes/display/PassNode.js';
import { Layers, Matrix4, Object3D } from 'three/webgpu';
import { codedError } from '../../../engine/core/base/errorHints.js';

// A guide may run object callbacks, including custom matrix updates under
// invisible parents. Check again each frame, never freeze game-owned nodes.
const { updateMatrixWorld, updateMatrix, onBeforeRender, onAfterRender } = Object3D.prototype;
function plainTree(o) {
  if (o.updateMatrixWorld !== updateMatrixWorld || o.updateMatrix !== updateMatrix ||
      o.onBeforeRender !== onBeforeRender || o.onAfterRender !== onAfterRender ||
      o.matrixWorldNeedsUpdate || o.isLOD || o.isSkinnedMesh || o.isBone) return false;
  const children = o.children;
  for (let i = 0; i < children.length; i++) if (!plainTree(children[i])) return false;
  return true;
}

// A post effect may sample this pass but cannot change its attachment or AO contract.
export class ScenePass extends PassNode {
  constructor(scene, camera, samples = 0) {
    super(PassNode.COLOR, scene, camera, { samples });
  }
  updateBefore(frame) {
    const r = frame.renderer, scene = this.scene;
    const g = r._renderDepth > 0 && r.drawingPipeline === r._nativeDrawing &&
      r._nativeDrawing?._gathers.get(scene);
    if (!g || g.epoch !== r._renderEpoch || g.matrixGuideId == null ||
        g.matrixGuideId !== this._matrixGuide?.id || scene.matrixWorldAutoUpdate !== true ||
        !plainTree(scene)) return super.updateBefore(frame);
    g.matrixGuideId = null;
    scene.matrixWorldAutoUpdate = false;
    try { return super.updateBefore(frame); }
    finally { scene.matrixWorldAutoUpdate = true; }
  }
  // The camera can have a temporary crop, reversed projection and different layers
  // at submission. Copy only what unprojection needs, without creating an Object3D.
  _captureView(ctx, desc) {
    const c = ctx.camera;
    if (!desc || c !== this.camera || c.isArrayCamera || desc.mipLevel || desc.arraySlice || desc.depth == null)
      return null;
    const v = this._drawView ??= {
      matrixWorld: new Matrix4(), matrixWorldInverse: new Matrix4(),
      projectionMatrix: new Matrix4(), projectionMatrixInverse: new Matrix4(),
      layers: new Layers(),
    };
    v.matrixWorld.copy(c.matrixWorld);
    v.matrixWorldInverse.copy(c.matrixWorldInverse);
    v.projectionMatrix.copy(c.projectionMatrix);
    v.projectionMatrixInverse.copy(c.projectionMatrixInverse);
    v.isPerspectiveCamera = c.isPerspectiveCamera;
    v.isOrthographicCamera = c.isOrthographicCamera;
    v.coordinateSystem = c.coordinateSystem;
    v.reversedDepth = c.reversedDepth;
    v.layers.mask = c.layers.mask;
    v.width = ctx.width;
    v.height = ctx.height;
    v.viewport = desc.viewport;
    v.scissor = desc.scissor;
    v.depthId = desc.resolveDepth ?? desc.depth;
    return v;
  }
  // PassNode lazily creates unknown textures. Only the host can extend the MRT.
  getTexture(name) {
    const layout = this.getMRT();
    if (layout && name !== 'depth' && name !== 'output' && !Object.hasOwn(layout.outputNodes, name))
      throw codedError('native-post-conflict', 'Undeclared scene texture ' + String(name) + '. Use needsBuffers and ctx.buffer(name).');
    return super.getTexture(name);
  }
  setMRT(layout) {
    if (this.getMRT()) throw codedError('native-post-conflict', 'Quality owns scenePass MRT. Declare needsBuffers on the effect.');
    return super.setMRT(layout);
  }
  get contextNode() { return this._sceneContext ?? null; }
  set contextNode(value) {
    if (this._sceneContext) throw codedError('native-post-conflict', 'Quality owns scenePass.contextNode. Use quality.sceneColor for a custom color stage.');
    this._sceneContext = value;
  }
  dispose() {
    this._matrixGuide = null;
    this._sceneContext = null;
    super.dispose();
  }
}
