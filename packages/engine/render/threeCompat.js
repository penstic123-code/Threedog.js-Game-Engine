// Three.js 0.187 compatibility layer: centralizes internal/private Three.js field access and shadow autoUpdate coordination.
// Upgrading three.js should only require adjusting this file (alongside render/backend.js for WebGL/WebGPU counters).
// Imports nothing from three so both WebGL and threedog/tsl bundles can share it without pulling WebGLRenderer into TSL.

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
 * @internal Per-cascade child shadow nodes owned by a CSMShadowNode (empty before first build).
 * @param {any} node @returns {any[]}
 */
export function cascadeShadowNodesOf(node) {
  return node?._shadowNodes ?? [];
}

/**
 * @internal Already-built NodeBuilderState of a three.js RenderObject without triggering a new build.
 * @param {any} renderObject
 */
export function nodeBuilderStateOf(renderObject) {
  return renderObject?._nodeBuilderState ?? null;
}

/**
 * @internal Keep an EffectComposer's internal pixel ratio and CSS dimensions aligned with the renderer.
 * The composer is named c, as in postWebGL.js: it is the EffectComposer's own ratio written here, not the renderer's (tests/specs/pixel-size.mjs tells the two apart by that name).
 * @param {any} c @param {number} width @param {number} height @param {number} pixelRatio
 */
export function syncComposerSize(c, width, height, pixelRatio) {
  if (c._pixelRatio !== pixelRatio) c.setPixelRatio(pixelRatio);
  if (c._width !== width || c._height !== height) c.setSize(width, height);
}

/**
 * @internal First opaque object in WebGLRenderer's internal render list for a scene (where WebGLBackground places its background mesh).
 * @param {any} renderer @param {any} scene
 */
export function firstOpaqueObject(renderer, scene) {
  return renderer?.renderLists?.get(scene, 0)?.opaque?.[0]?.object ?? null;
}

/**
 * @internal Whether a three.js Pass is an SMAAPass (identified by its internal edges render target, surviving minification).
 * @param {any} pass @returns {boolean}
 */
export function isSmaaPass(pass) {
  return Boolean(pass?._edgesRT);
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

