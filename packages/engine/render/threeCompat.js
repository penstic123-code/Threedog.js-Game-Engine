// Three.js 0.187 compatibility layer: centralizes internal/private Three.js field access and shadow autoUpdate coordination.
// Upgrading three.js should only require adjusting this file (alongside render/backend.js for WebGL/WebGPU counters).
// Imports nothing from three so both WebGL and threedog/tsl bundles can share it without pulling WebGLRenderer into TSL.
import { codedError } from '../core/base/errorHints.js';

/**
 * @internal Enable or disable automatic shadow-map redraw for a single three.js light.
 * When re-enabling (or when `redraw: true`), also flags `needsUpdate = true` so the next frame redraws immediately.
 * @param {any} light
 * @param {boolean} enabled
 * @param {{ redraw?: boolean }} [opts]
 */
export function setLightShadowAutoUpdate(light, enabled, { redraw = enabled } = {}) {
  const s = light?.shadow;
  if (!s) return;
  s.autoUpdate = !!enabled;
  if (redraw) s.needsUpdate = true;
}

/**
 * @internal WebGPURenderer internal node frame (available after init()).
 * @param {any} renderer
 */
export function nodeFrameOf(renderer) {
  return renderer?._nodes?.nodeFrame ?? null;
}

/**
 * @internal Start WebGPURenderer's internal animation tick so frameId advances before the first manual draw.
 * @param {any} renderer
 */
export function startRendererAnimation(renderer) {
  renderer?._animation?.start?.();
}

/**
 * @internal WebGPURenderer canvas target internal viewport (holds minDepth / maxDepth not copied by getViewport()).
 * @param {any} renderer
 */
export function canvasViewportOf(renderer) {
  return renderer?.getCanvasTarget?.()?._viewport ?? null;
}

/**
 * @internal Initialize a three.js CSMShadowNode with an explicit camera and renderer before its first setup.
 * @param {any} node @param {any} camera @param {any} renderer
 */
export function initCascadeShadowNode(node, camera, renderer) {
  node._init({ camera, renderer });
}

/**
 * @internal Put a camera's projection in the renderer's clip space (coordinate system, reversed depth), as render() does to the camera it draws with.
 * Why: a camera this renderer has not drawn yet still has three's WebGL default, and a node that reads its projectionMatrix in the renderer's clip space
 * (the cascades' split) gets another frustum.
 * @param {any} renderer @param {any} camera
 */
export function prepareCamera(renderer, camera) {
  renderer._updateCamera(camera, false);
}

/**
 * @internal Per-cascade child shadow nodes owned by a CSMShadowNode (empty before first build).
 * @param {any} node @returns {any[]}
 */
export function cascadeShadowNodesOf(node) {
  return node?._shadowNodes ?? [];
}

/**
 * @internal A light's shadow map, only once it has been drawn and while it is not disposed; else null.
 * Why: three's ShadowNode frees its map when the node is reset (castShadow off, a resize through a new node, light.dispose) but leaves light.shadow.map
 * pointing at the freed target. A pass that binds that texture afterwards makes three upload it again, and nothing ever frees it a second time (one
 * leaked map per size change). The renderer's texture data is there from the map's first draw to its disposal, so that is the test.
 * @param {any} renderer @param {any} shadow a LightShadow @returns {any}
 */
export function drawnShadowMap(renderer, shadow) {
  const map = shadow?.map;
  if (!renderer || !map?.depthTexture) return null;
  const data = renderer._textures;
  if (typeof data?.has !== 'function') {
    // three sets _textures in init() (native's NativeRenderer extends it and gets the same one): before that no map was drawn; after it, a missing store means
    // three renamed it. Answering "drawn" then would silently bring the freed-map leak back, so it stops with the name of the one place to adjust
    if (renderer._initialized === false) return null;
    throw codedError('render-three-store', 'threeCompat.drawnShadowMap: the renderer has no _textures.has(texture) (three.js changed its texture store); adjust this function in render/threeCompat.js');
  }
  return data.has(map.depthTexture) ? map : null;
}

/**
 * @internal Already-built NodeBuilderState of a three.js RenderObject without triggering a new build.
 * @param {any} renderObject
 */
export function nodeBuilderStateOf(renderObject) {
  return renderObject?._nodeBuilderState ?? null;
}

/**
 * @internal First raw input of a TSL fog(color, factor) node.
 * @param {any} fogNode
 */
export function fogNodeColorInput(fogNode) {
  return fogNode?.rawInputs?.[0] ?? null;
}

/**
 * @internal Wrap a WebGPU backend's resolveOccludedAsync to ignore errors accepted by `shouldIgnore`.
 * @param {any} backend @param {(err: any) => boolean} shouldIgnore @returns {boolean}
 */
export function wrapOcclusionReadback(backend, shouldIgnore) {
  const read = backend?.resolveOccludedAsync;
  if (typeof read !== 'function') return false;
  backend.resolveOccludedAsync = function (context) {
    return read.call(this, context).catch(err => {
      if (shouldIgnore(err)) return;
      throw err;
    });
  };
  return true;
}

