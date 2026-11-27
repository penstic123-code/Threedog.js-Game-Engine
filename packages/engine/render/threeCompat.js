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
 * @param {any} composer @param {number} width @param {number} height @param {number} pixelRatio
 */
export function syncComposerSize(composer, width, height, pixelRatio) {
  if (composer._pixelRatio !== pixelRatio) composer.setPixelRatio(pixelRatio);
  if (composer._width !== width || composer._height !== height) composer.setSize(width, height);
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

const SCISSOR_CACHE = new WeakMap();

/**
 * @internal Read WebGLRenderer's current drawing scissor box (into `outBox`) and scissor-test flag without per-frame `gl.getParameter(SCISSOR_BOX)` stalls.
 * Seeds once from GL on first borrow, then mirrors every `r.state.scissor` / `setScissorTest` / `enable` / `disable` / `reset` call.
 * @param {any} renderer @param {any} outBox @returns {boolean}
 */
export function readScissorState(renderer, outBox) {
  const gl = renderer?.getContext?.();
  if (!gl || gl.isContextLost?.()) return false;
  const st = renderer.state;
  if (st && typeof st.scissor === 'function' && typeof st.setScissorTest === 'function') {
    let c = SCISSOR_CACHE.get(st);
    if (!c) {
      const b = gl.getParameter(gl.SCISSOR_BOX);
      if (!b) return !!gl.isEnabled(gl.SCISSOR_TEST);
      c = { x: b[0], y: b[1], z: b[2], w: b[3], test: !!gl.isEnabled(gl.SCISSOR_TEST) };
      SCISSOR_CACHE.set(st, c);
      const scCap = gl.SCISSOR_TEST;
      const origScissor = st.scissor, origSetTest = st.setScissorTest, origEnable = st.enable, origDisable = st.disable, origReset = st.reset;
      st.scissor = function (v) {
        const res = origScissor.call(this, v);
        if (v) { c.x = v.x; c.y = v.y; c.z = v.z; c.w = v.w; }
        return res;
      };
      st.setScissorTest = function (on) {
        const res = origSetTest.call(this, on);
        c.test = !!on;
        return res;
      };
      if (typeof origEnable === 'function') {
        st.enable = function (cap) { const res = origEnable.call(this, cap); if (cap === scCap) c.test = true; return res; };
      }
      if (typeof origDisable === 'function') {
        st.disable = function (cap) { const res = origDisable.call(this, cap); if (cap === scCap) c.test = false; return res; };
      }
      if (typeof origReset === 'function') {
        st.reset = function () {
          const res = origReset.call(this);
          c.x = 0; c.y = 0; c.z = gl.canvas?.width ?? c.z; c.w = gl.canvas?.height ?? c.w; c.test = false;
          return res;
        };
      }
    }
    outBox.set(c.x, c.y, c.z, c.w);
    return c.test;
  }
  const b = gl.getParameter(gl.SCISSOR_BOX);
  if (b) outBox.set(b[0], b[1], b[2], b[3]);
  return !!gl.isEnabled(gl.SCISSOR_TEST);
}
