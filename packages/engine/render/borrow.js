// Renderer state borrow / restore, parallel precompilation, and 3D render-target readback (split from render/backend.js).
// Imports nothing from three at all (mathClasses receives Vector4 and Color from core/engine/Engine.js).
import { isWebGPU, backendName } from './backend.js';
import { canvasViewportOf, readScissorState } from './threeCompat.js';

const STATE = {
  depth: 0,
  math: /** @type {{ Vector4: any, Color: any } | null} */ (null),
  cv: /** @type {any} */ (null),
};

// Borrowing the renderer (design.md 4.5): every engine task that changes renderer state to draw something of its own goes through these, so
// each one puts back the same fields, and puts them back when the draw throws.
// The fields are written out below, not looped over a list: each one has its own getter / setter pair on three's renderers.
// What a task draws into (its own targets, materials, the layers of its own objects) stays the task's to make and free.
/** One saved state per nesting depth, reused: borrows run every frame (auto exposure, soft particles, onRender hooks), so the saved vectors are not made anew each time */
const held = [];

/** @param {{ Vector4: any, Color: any }} classes */
export function mathClasses({ Vector4, Color }) {
  STATE.math = { Vector4, Color };
  STATE.cv = new Vector4();
}

/**
 * Save the renderer state a borrow may change. Pair it with releaseRenderer(s, putBack) in a finally (borrowRenderer does both).
 * Saved: the target with its cube face and mip level, viewport, scissor and scissor test, clear color and alpha, autoClear (and its color / depth /
 * stencil parts), toneMapping and toneMappingExposure, shadowMap.autoUpdate; on WebGPURenderer also the MRT, the render-object function and the
 * opaque / transparent switches and the viewport's minDepth / maxDepth. With scene: its overrideMaterial, background and fog (and WebGPU's backgroundNode and fogNode);
 * with camera: its layers.mask.
 * WebGLRenderer keeps two of each: what was set (getViewport, getScissor, getScissorTest) and what draws (getCurrentViewport and the GL scissor box / test,
 * which a setViewport after binding a target changes and a later setRenderTarget overwrites with the target's own). Both are saved and both come back.
 * clean: true (WebGPU) then sets what three's RendererUtils.resetRendererState sets (no MRT, no render-object function, clear 0x000000 / 1, every autoClear
 * part on, opaque and transparent on), for a quad drawn inside a node frame that must not inherit the scene pass's MRT.
 * @param {any} r @param {{ scene?: any, camera?: any, clean?: boolean }} [o] @returns {any}
 */
export function holdRenderer(r, { scene = null, camera = null, clean = false } = {}) {
  const V = /** @type {any} */ (STATE.math).Vector4;   // null only when the engine core was never loaded: nothing can hand this file a renderer then
  const s = held[STATE.depth] ??= { viewport: new V(), scissor: new V(), color: new (/** @type {any} */ (STATE.math).Color)(), current: new V(), box: new V() };
  s.depth = STATE.depth++; s.r = r; s.scene = scene; s.camera = camera;
  s.target = r.getRenderTarget(); s.face = r.getActiveCubeFace(); s.mip = r.getActiveMipmapLevel();
  r.getViewport(s.viewport); r.getScissor(s.scissor); s.scissorTest = r.getScissorTest();
  r.getClearColor(s.color); s.alpha = r.getClearAlpha();
  s.autoClear = r.autoClear; s.autoColor = r.autoClearColor; s.autoDepth = r.autoClearDepth; s.autoStencil = r.autoClearStencil;
  s.toneMapping = r.toneMapping; s.exposure = r.toneMappingExposure; s.shadowAuto = r.shadowMap.autoUpdate;
  s.gpu = isWebGPU(r);
  if (s.gpu) {
    s.mrt = r.getMRT(); s.objectFn = r.getRenderObjectFunction(); s.opaque = r.opaque; s.transparent = r.transparent;
    // Vector4.copy (getViewport) drops the depth range, and setViewport(vector) puts 0..1 back: read via threeCompat (no public getter)
    const v = canvasViewportOf(r); s.minDepth = v?.minDepth ?? 0; s.maxDepth = v?.maxDepth ?? 1;
  } else {
    r.getCurrentViewport(s.current);
    s.boxTest = readScissorState(r, s.box);
  }
  if (scene) { s.override = scene.overrideMaterial; s.background = scene.background; s.bgNode = scene.backgroundNode; s.fog = scene.fog; s.fogNode = scene.fogNode; }
  if (camera) s.layers = camera.layers.mask;
  if (clean) {
    if (s.gpu) { r.setMRT(null); r.setRenderObjectFunction(null); r.opaque = r.transparent = true; }
    r.setClearColor(0x000000, 1); r.autoClear = r.autoClearColor = r.autoClearDepth = r.autoClearStencil = true;
  }
  return s;
}

/**
 * End a hold: putBack writes every saved field back; false only lets the slot go (an onRender hook that returned keeps what it left).
 * Order on WebGLRenderer: the set values, then the target (which draws with its own viewport / scissor), then the drawing area as it was.
 * @param {any} s @param {boolean} [putBack]
 */
export function releaseRenderer(s, putBack = true) {
  STATE.depth = s.depth;
  const { r, scene, camera } = s;
  if (putBack) putBackState(s, r, scene, camera);
  s.r = s.scene = s.camera = s.target = s.mrt = s.objectFn = s.override = s.background = s.bgNode = s.fog = s.fogNode = null;   // a slot keeps no scene alive between borrows
}

/**
 * Run draw() with the renderer borrowed: whatever draw changes of the fields holdRenderer lists is put back afterwards, also when it throws.
 * Returns what draw returns. Plain three.js equivalent: save each field, try { draw } finally { set each one back }.
 * @template T @param {any} r @param {() => T} draw @param {{ scene?: any, camera?: any, clean?: boolean }} [o] @returns {T}
 */
export function borrowRenderer(r, draw, o) {
  const s = holdRenderer(r, o);
  try { return draw(); } finally { releaseRenderer(s); }
}

/** @param {any} s @param {any} r @param {any} scene @param {any} camera */
function putBackState(s, r, scene, camera) {
  if (scene) {
    scene.overrideMaterial = s.override; scene.background = s.background; scene.fog = s.fog;
    // only where it was changed: a WebGL scene gets no such property. fogNode is the fog WebGPURenderer draws (render/fogLook.js), so a pass that
    // turned it off and threw would otherwise leave scene.fog back but the fog gone for good
    if (scene.backgroundNode !== s.bgNode) scene.backgroundNode = s.bgNode;
    if (scene.fogNode !== s.fogNode) scene.fogNode = s.fogNode;
  }
  if (camera) camera.layers.mask = s.layers;
  r.toneMapping = s.toneMapping; r.toneMappingExposure = s.exposure; r.shadowMap.autoUpdate = s.shadowAuto;
  r.setClearColor(s.color, s.alpha);
  r.autoClear = s.autoClear; r.autoClearColor = s.autoColor; r.autoClearDepth = s.autoDepth; r.autoClearStencil = s.autoStencil;
  if (s.gpu) { r.setMRT(s.mrt); r.setRenderObjectFunction(s.objectFn); r.opaque = s.opaque; r.transparent = s.transparent; }
  const v = s.viewport;
  r.setViewport(v.x, v.y, v.z, v.w, s.gpu ? s.minDepth : 0, s.gpu ? s.maxDepth : 1); r.setScissor(s.scissor); r.setScissorTest(s.scissorTest);
  r.setRenderTarget(s.target, s.face, s.mip);
  if (s.gpu) return;   // WebGPURenderer draws a target with the target's own viewport: the set values above are all it keeps
  // the drawing viewport differs from the target's own only when setViewport ran after the bind: running it again gives the same rounding;
  // otherwise (an ArrayCamera's sub-viewport left mid-render) only the GL viewport can be put back
  if (!r.getCurrentViewport(STATE.cv).equals(s.current)) { r.setViewport(v); if (!r.getCurrentViewport(STATE.cv).equals(s.current)) r.state.viewport(s.current); }
  r.state.scissor(s.box); r.state.setScissorTest(s.boxTest);   // three's GL state cache: no GL call when already equal
}

/**
 * Run draw() with every renderer.render(scene, camera) in it turned into renderer.compileAsync(scene, camera) at the render target set at that
 * moment, and resolve (with draw's result) once all those programs are ready. Why: code that draws through three itself (PMREMGenerator, the
 * post chain's fullscreen passes) compiles each program synchronously in its first real render, one after the other (start() measured ~410 ms
 * for the room map and ~130 ms for nine post passes on a real GPU); compileAsync hands them all to the browser's parallel compile
 * (KHR_parallel_shader_compile on WebGL) together with the scene's, so the real render afterwards finds them linked. Nothing is drawn: only
 * target switches and clears happen, so call it where the output is drawn again before anyone sees it. The renderer's own render (or a
 * game's wrapper of it) is put back even when draw throws. WebGLRenderer only: WebGPURenderer's compileAsync calls share one precompile
 * state and break when they overlap (measured: "_precompilationState is null").
 * @template T @param {any} r @param {() => T} draw @returns {Promise<T>}
 */
export function compileThrough(r, draw) {
  const own = Object.hasOwn(r, 'render'), real = r.render, jobs = [];
  r.render = (scene, camera) => { const j = r.compileAsync(scene, camera); j.catch(() => {}); jobs.push(j); };   // handled at once: if a later pass throws, Promise.all below is never reached and a rejection would be unhandled
  let out;
  try { out = draw(); } finally { if (own) r.render = real; else delete r.render; }
  return Promise.all(jobs).then(() => out);
}

/**
 * The pixels of one layer of a 3D render target, RGBA, row 0 first as the target's writer meant it. Float32Array on WebGLRenderer; on WebGPURenderer
 * whatever its readback gives for the target's type, with rows padded to its copy alignment (use length / h as the row stride).
 * Why the flip: WebGPURenderer's node shaders count rows from the top, and on its WebGL2 backend readPixels counts from the bottom, so without
 * it a probe bake on that backend came back upside down.
 * @param {any} r @param {any} rt @param {number} w @param {number} h @param {number} layer @returns {Promise<any>}
 */
export async function readLayer(r, rt, w, h, layer) {
  if (isWebGPU(r)) {
    const px = await r.readRenderTargetPixelsAsync(rt, 0, 0, w, h, 0, layer);
    if (backendName(r) === 'webgpu') return px;
    const out = new /** @type {any} */ (px.constructor)(px.length), row = px.length / h;
    for (let y = 0; y < h; y++) out.set(px.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
    return out;
  }
  const px = new Float32Array(w * h * 4);
  // on WebGL the layer is chosen by what is attached, readRenderTargetPixels has no layer argument
  borrowRenderer(r, () => { r.setRenderTarget(rt, layer); r.readRenderTargetPixels(rt, 0, 0, w, h, px); });
  return px;
}
