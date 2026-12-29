// three's common Renderer on the native backend, with the same node library WebGPURenderer uses.
import Renderer from 'three/src/renderers/common/Renderer.js';
import StandardNodeLibrary from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import { reflectionViews, clipReflection } from './scene/reflection.js';
import NativeBackend from './NativeBackend.js';
import { usesReceiverPlane } from '../../engine/render/shadowBlur.tsl.js';
import { copyCoverage } from '../../engine/render/passCompile.js';
import { smoothSheet, thinSheet } from './lighting.js';
import { MeshBasicMaterial } from 'three/src/materials/MeshBasicMaterial.js';
import { Frame } from './frame.js';
import { installRaytracingLibrary } from './raytracing.js';
import { resetRTUniforms } from './rtNodes.js';
import { installDrawingPipeline } from './scene/NativeDrawingPipeline.js';
import { MeshRuns, canUseRuns } from './scene/meshRuns.js';
import { RecordTable, checkRecordInternals } from './scene/records.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { notePatch } from '../../engine/core/scene/threePatches.js';
import { NATIVE_TONE } from './picturePolicy.js';
import * as Constants from 'three/src/constants.js';
import { native } from './addon.js';
import { pngFromPixels } from '../../tools/lib/pngBuild.mjs';
import { assertSingleThreeScene, assertSingleThreeObject } from './singleThreeGuard.js';

// What three's Renderer needs from the "page" to run in Node: a canvas-shaped object (width/height/style) and nothing else.
// The native backend never reads pixels from it; the shot tool reads the backend's own framebuffer.
// Provide a non-DOM canvas box matching 3.x canvasBox, placeUI, and page.js expectations.
const makeCanvas = (width, height) => {
  const listeners = new Map();
  const c = {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    clientLeft: 0,
    clientTop: 0,
    offsetLeft: 0,
    offsetTop: 0,
    isConnected: false,
    parentElement: null,
    style: { setProperty() {}, removeProperty() {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: c.clientWidth, height: c.clientHeight, right: c.clientWidth, bottom: c.clientHeight }),
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function' || opts?.signal?.aborted) return;
      let set = listeners.get(type);
      if (!set) listeners.set(type, set = new Set());
      const entry = opts?.once ? ev => { set.delete(entry); fn(ev); } : fn;
      if (opts?.once) entry._orig = fn;
      set.add(entry);
      opts?.signal?.addEventListener('abort', () => set.delete(entry), { once: true });
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) if (entry === fn || entry._orig === fn) set.delete(entry);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev?.type);
      if (!set) return true;
      for (const fn of [...set]) fn(ev);
      return true;
    },
  };
  return c;
};

/** Throws when the camera's position or world matrix is not finite (every mesh culls away, the frame is background only) @param {any} camera */
function assertCameraFinite(camera) {
  camera.updateWorldMatrix(true, false);   // this frame's matrix, so a NaN in a parent shows now and not a frame late; only the camera's own chain, and only at the top-level render
  const p = camera.position, e = camera.matrixWorld.elements;
  if (Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) && e.every(Number.isFinite)) return;
  throw codedError('native-camera-not-finite', `camera "${camera.name || camera.type}" has a non-finite position (${p.x}, ${p.y}, ${p.z}) or world matrix; nothing can be drawn`);
}

/** Animation's frame clock: render() calls start() once, and we drive frames ourselves, so rAF only hands back an id */
const frameClock = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };

/** The renderer whose ray tracing is on. The ray uniforms (rtNodes.js getRTUniforms) are one set per process, shared by every compiled material,
 *  so two ray-traced renderers would overwrite each other's TLAS and light indices: the second one is refused instead. */
let _rtOwner = null;

notePatch('native-attribute-create-fail', "Attributes.update of the NativeRenderer's own attribute store (this instance only): a buffer create that throws drops the attribute's half-made entry (src/NativeRenderer.js _dropFailedAttributes)", null,
  { scope: 'engine renderer', lost: "after a create failed (a lost device) the geometry's dispose throws inside three, and the engine's shutdown after a fatal error stops halfway" });

export default class NativeRenderer extends Renderer {
  constructor({ width, height, warp = false, windowed = false, canvas, toneMapping = Constants[NATIVE_TONE], ...rest } = {}) {
    const dom = canvas || makeCanvas(width, height);
    super(new NativeBackend({ ...rest, canvas: dom, warp, windowed }), rest);
    // Read the pure 3D framebuffer without WebView2 overlay so Photo.take() matches browser canvas.toDataURL().
    if (!dom.toDataURL) {
      dom.toDataURL = (_type = 'image/png') => {
        const b = this.backend;
        if (!b?._frame) return 'data:image/png;base64,';
        const rgba = native.readTexture(b._frame.color, b._frame.width, b._frame.height);
        return 'data:image/png;base64,' + pngFromPixels(b._frame.width, b._frame.height, rgba).toString('base64');
      };
    }
    this.isWebGPURenderer = true;
    this.library = new StandardNodeLibrary();
    installRaytracingLibrary(this.library);
    this._raytracing = null;
    /** True once a caller owns frame boundaries (the first beginFrame(), or the engine loop, which opens them with freshFrame): render() then never opens one. */
    this.framesDriven = false;
    this.frameAutoUpdate = false;   // D3D12 submits on an explicit frame boundary, not on first render.
    /** Called after every node-frame advance with the new frame number (info.frame): the engine's frame generation hands Streamline its frame token here. @type {((frame: number) => void) | null} */
    this.onFrame = null;
    /** Events of this renderer's own window when it is not window 0 (resize, close, focus, blur, mouse; NativeBackend.js routeWindowEvent): the owner resizes
     *  (setSize) or closes (dispose) it. Window 0's events go to the engine. @type {((ev: object) => void) | null} */
    this.onWindowEvent = null;
    this.autoFrames = 0;          // frames render() opened because nobody called beginFrame (three examples' render-on-demand); 0 in engine runs
    // Which indirect light the engine runs, written by Quality._setupGI (null: none, three's own lighting, the raster path): { set: 'rays', perPixel }.
    // perPixel: the per-pixel ray-traced GI wheel (wheels/rtGI.js, every tier of the ray path). The lighting model in raytracing.js reads it.
    this.engineGI = null;
    // render 深度与最外层 render 纪元：嵌套在同一次最外层 render 里的 pass 复用一份场景采集（src/scene/NativeDrawingPipeline.js）
    this._renderDepth = 0;
    this._renderEpoch = 0;
    this._nativeDrawing = installDrawingPipeline(this);
    /** Frame id (info.frame) each object was last drawn in, any pass (engine/render/backend.js drawStamps; the Animator's off-screen test). Stamped before the fast road, which skips onBeforeRender. */
    this.drawnAt = new WeakMap();
    this._meshRuns = new MeshRuns();
    this.records = new RecordTable(this);   // 绘制记录的捷径（src/scene/records.js），见 _renderObjectDirect
    this.frame = new Frame(this);   // 渲染图的 JS 入口：节点开关、describe().frame（src/frame.js）
    // The bare renderer and the browser reference share the same curve.
    this.toneMapping = toneMapping;
    this.setSize(width, height, false);
  }
  /** The window's pixel ratio stays 1: the render resolution is the upscaler preset's (Quality reads the renderScale share from the engine's render.pixelRatio), so a ratio written by the settings row or
   *  adaptive quality must not scale the drawing buffer a second time. */
  setPixelRatio(_value = 1) {}
  /** Keep non-DOM client dimensions aligned with drawing buffer size for 3.x canvasBox. */
  setSize(width, height, updateStyle = false) {
    if (this.domElement) {
      this.domElement.clientWidth = width;
      this.domElement.clientHeight = height;
    }
    const result = super.setSize(width, height, updateStyle);
    this.onSurfaceResize?.(width, height);
    return result;
  }
  _renderObjects(list, camera, scene, lights, passId = null) {
    if (this.renderObject !== super.renderObject || !canUseRuns(this, list, scene, camera))
      return super._renderObjects(list, camera, scene, lights, passId);
    const scan = { skipTo: 0, singleTo: 0 };
    for (let i = 0; i < list.length;) {
      // A previous object's callback may have installed an override mid-pass.
      const item = list[i], run = scene.overrideMaterial ? null : this._meshRuns.take(this, list, i, scan);
      this._currentRenderObjectFunction(run ?? item.object, scene, camera, item.geometry, run?.material ?? item.material, item.group, lights, item.clippingContext, passId);
      i += run ? run.count : 1;
    }
  }
  // three 逐 RenderObject 的绘制（three 构造时把它存成 _handleObjectFunction，阴影 pass 的过滤函数也经 renderObject 走到这里）：
  // 稳态下走绘制记录的捷径（src/scene/records.js：原生侧拷 uniform 组、写矩阵、重放 DRAW），否则照常走 three 原路径并登记
  _renderObjectDirect(object, material, scene, camera, lightsNode, group, clippingContext, passId) {
    // Three maps a front-facing surface to the exit face in its temporary shadow material.
    // At a wall joint that exit can coincide with the receiver. PCF then admits light along
    // the joint. Capture the nearer surface of an opaque shell. Never edit the source or
    // replace an explicit shadowSide (including authored one-sided leaves).
    if (material.isShadowPassMaterial) {
      const source = this._currentSourceMaterial;
      // r188 forwards a map's alpha to the shadow pass but omits the source opacity.
      // The shadow material is shared. Reset coverage for every subsequent caster.
      if (source) copyCoverage(material, source);
      const shell = source?.shadowSide === null && source.side === Constants.FrontSide && !material.transparent &&
          !source.alphaTest && !source.alphaHash && !source.transmission;
      // Sampling the entry depth also exposes the receiver to its own shadow.
      // Cover the PCF footprint in depth *per triangle*, including zero-bias
      // project lights. This material is reused, so reset all three fields.
      material.polygonOffset = shell;
      // The hardware slope is max(|dz/dx|, |dz/dy|). A unit PCF disk
      // reaches sqrt(2) along that slope, the nearest depth texel another
      // half step in each axis. A receiver-plane filter already corrects
      // the disk per tap, so only the depth texel footprint remains there.
      material.polygonOffsetFactor = shell ? (usesReceiverPlane(camera) ? 1 : 1 + Math.SQRT2) : 0;
      material.polygonOffsetUnits = shell ? 2 : 0;
      if (shell) material.side = Constants.DoubleSide;
    }
    if (thinSheet(material, this.getMRT())) {
      const { r, g, b } = material.color;
      const peak = Math.max(r, g, b);
      // Filter the existing background before adding this pane's reflection. A scalar
      // blend alone loses the tint. Neutral sheets still take just one draw.
      if (peak > 0 && (r !== g || g !== b)) {
        this._sheetFilters ??= new WeakMap();
        let filter = this._sheetFilters.get(material);
        if (!filter) {
          filter = new MeshBasicMaterial({ fog: false, toneMapped: false, depthWrite: false });
          filter.isSheetFilter = true;
          this._sheetFilters.set(material, filter);
          material.addEventListener('dispose', () => filter.dispose());
        }
        filter.color.copy(material.color).multiplyScalar(1 / peak);
        filter.side = material.side;
        filter.depthTest = material.depthTest;
        filter.depthFunc = material.depthFunc;
        super._renderObjectDirect(object, filter, scene, camera, lightsNode, group, clippingContext, passId);
      }
    }
    this.drawnAt.set(object, this.info.frame);
    const t = this.records;
    if (t.tryFast(object, material, camera, lightsNode, group, clippingContext, passId)) return;
    const rec = t.beforeSlow();   // held across the draw: a nested render inside it uses the same table
    super._renderObjectDirect(object, material, scene, camera, lightsNode, group, clippingContext, passId);
    if (t.enabled) t.capture(rec, object, material, lightsNode, group, clippingContext, passId);
  }
  /** @internal Free three's cached render objects (their uniform buffers, bindings, pipeline use) last drawn from `camera`. three keeps a render object until its
   *  material or object is disposed, keyed by the render context (the target) it was drawn into: a pipeline that goes away with its own targets and camera
   *  (Quality.dispose) would otherwise leave one per game mesh behind, for the renderer's whole life. Records (scene/records.js) hang on ro.onDispose and go with them. */
  releaseRenderObjectsOf(camera) {
    const ros = this._objects?._renderObjects;
    if (ros) for (const ro of [...ros]) if (ro.camera === camera) ro.dispose();
  }
  get raytracing() { return this._raytracing; }
  set raytracing(cfg) {
    const on = !!(cfg && (cfg.shadows || cfg.reflections || cfg.probes));
    if (on && this.backend.adapter !== undefined && !this.backend.raytracingSupported) {
      throw codedError('native-raytracing-unsupported', `DXR 1.1 (RayQuery) is not supported on adapter "${this.backend.adapter}"`);
    }
    if (on && _rtOwner && _rtOwner !== this) {
      throw codedError('native-raytracing-second-renderer', 'NativeRenderer: ray tracing is already on in another renderer of this process; the ray uniforms are shared, so only one renderer may trace rays. Dispose the other renderer or turn its ray tracing off (renderer.raytracing = null) first');
    }
    if (on) _rtOwner = this;
    else if (_rtOwner === this) {
      _rtOwner = null;
      resetRTUniforms();   // only the owner can release the shared bindless indices
    }
    this._raytracing = cfg ? { shadows: !!cfg.shadows, reflections: !!cfg.reflections, probes: !!cfg.probes, sunAngularSize: cfg.sunAngularSize || 0 } : null;
  }
  // Three also calls init() while disposing. Install our node and attribute hooks once.
  init() { return this._nativeInit ??= this._initNative(); }
  async _initNative() {
    await super.init();
    checkRecordInternals(this);
    // RenderObject reduces numeric properties to zero/nonzero. A pane and a frosted
    // surface can both have nonzero roughness but require different shaders and blending.
    const programKey = this._nodes.getCustomProgramCacheKey.bind(this._nodes);
    this._nodes.getCustomProgramCacheKey = (material, scene) => {
      const key = programKey(material, scene);
      return material.isSheetFilter ? key + '|sheetFilter' : smoothSheet(material) ? key + '|smoothSheet' : key;
    };
    this._animation.setContext(frameClock);
    this.info.raytracing = { supported: this.backend.raytracingSupported, adapter: this.backend.adapter };
    // Plain data snapshot (never a side-effecting enumerable getter): updated only when probeUpscale() is explicitly requested.
    this.info.upscale = { ...this.backend.upscaleInfo };
    // exact texture memory of the live textures (BC by block); non-enumerable because three's Info.reset() zeroes every enumerable field of `memory`
    Object.defineProperty(this.info.memory, 'textureBytes', { configurable: true, enumerable: false, get: () => this.backend.textureBytes });
    this._dropFailedAttributes();
    this._reflectionViews ??= reflectionViews(this._nodes.nodeFrame);
    if (this._raytracing) this.raytracing = this._raytracing;
    return this;
  }
  /** three's Attributes.update makes the attribute's entry before the backend creates its buffer, and fills in the dispose token only after: when the
   *  create throws (createBuffer on a lost device) a half entry stays, and the geometry's dispose later hands three's FinalizationRegistry an undefined
   *  token, which throws and stopped the shutdown after a fatal error halfway. A failed create drops its half entry, so the next draw tries again and a
   *  dispose finds nothing to unregister. */
  _dropFailedAttributes() {
    const attrs = this._attributes, update = attrs.update;
    attrs.update = function (attribute, type) {
      try { return update.call(this, attribute, type); }
      catch (e) { if (this.data.get(attribute)?.version === undefined) this.data.delete(attribute); throw e; }
    };
  }
  _updateCamera(camera, useXRCamera) {
    const current = super._updateCamera(camera, useXRCamera);
    const view = this._reflectionViews?.get(current);
    if (view && current.reversedDepth) clipReflection(current, view);
    return current;
  }
  /** Submit the previous command list once, then let Three advance nodes, timers and statistics. */
  updateFrame(deltaTime) {
    if (!this.initialized) return super.updateFrame(deltaTime);
    this.framesDriven = true;
    this._startFrame(deltaTime);
  }
  beginFrame() { this.updateFrame(); }
  _startFrame(deltaTime) {
    this.backend.beginFrame();
    this._meshRuns.reset();
    this.frame.update();
    super.updateFrame(deltaTime);
    this.onFrame?.(this.info.frame);
  }
  /** Draws only. The ray-traced scene (TLAS, light table) is not touched here: its one owner calls updateRaytracingScene(renderer, scene) once per frame
   *  (engine.js host.render; low-level loops call it themselves), so a second scene drawn into a render target cannot replace the main scene's.
   *  A program that never calls beginFrame (three's render-on-demand examples) still gets frames: each top-level render to the screen opens one, so
   *  frame-driven nodes and the ray noise move instead of freezing on the first frame. Once beginFrame was called the caller owns frame boundaries, and
   *  several screen renders in one frame (split screen, an overlay) stay one frame. Renders inside a render (passes) and into render targets never open one.
   *  An outside rAF clock (setAnimationLoop under a real clock, the scoreboard's) advances node frames itself. */
  render(scene, camera) {
    if (!this.framesDriven && this._initialized && this._currentRenderContext === null && this.getRenderTarget() === null && this._animation.getContext() === frameClock) {
      this._startFrame();
      this.autoFrames++;
    }
    if (this._renderDepth === 0) {
      // Offscreen-only, on-demand renderers never call _startFrame.
      if (!this.framesDriven && this.getRenderTarget() !== null) this._meshRuns.reset();
      assertCameraFinite(camera);   // a NaN camera draws only the background and no error: name it at the one top-level entry
      // Native validates during collection and projection. A custom drawing pipeline owns its iteration.
      if (this.drawingPipeline === this._nativeDrawing) {
        assertSingleThreeObject(camera);
        assertSingleThreeObject(scene);
      } else assertSingleThreeScene(scene, camera);
    }
    if (this._renderDepth++ === 0) this._renderEpoch++;
    try {
      const view = this._reflectionViews?.get(camera);
      if (view?.active) return this._renderMirror(scene, camera, view);
      super.render(scene, camera);
      if (this._renderDepth === 1 && this._mirrorFailure) throw this._mirrorFailure.error;
    } finally {
      if (--this._renderDepth === 0) this._mirrorFailure = null;
    }
  }
  // r188 restores the reflector's material, target and recursion guard only after
  // render returns. Finish its failed pass here, then report the original error
  // after the enclosing render (or a standalone NodeFrame update) has unwound.
  _renderMirror(scene, camera, view) {
    const frame = this._nodes.nodeFrame;
    const id = frame.renderId, depth = this._callDepth, passes = this.backend._passDepth;
    const context = this._currentRenderContext, bundle = this._currentRenderBundle;
    const render = this._currentRenderObjectFunction, handle = this._handleObjectFunction;
    const calls = this.info._calls.length;
    try {
      super.render(scene, camera);
    } catch (error) {
      if (this._renderDepth === 1) view.failure = { error };
      else this._mirrorFailure ??= { error };
      const failed = this._currentRenderContext;
      if (this.backend._passDepth > passes) this.backend.finishRender(failed);
      if (this._callDepth > depth) {
        this.lighting.finishRender(scene);
        this._callDepth = depth;
      }
      if (this.info._calls.length > calls) {
        if (failed && failed !== context) this.inspector.finishRender(this.backend.getTimestampUID(failed));
        this.info.finishRender();
      }
      frame.renderId = id;
      this._currentRenderContext = context;
      this._currentRenderBundle = bundle;
      this._currentRenderObjectFunction = render;
      this._handleObjectFunction = handle;
    }
  }
  dispose() {
    if (this._disposingPromise) return this._disposingPromise;
    this.frame.dispose();
    this._meshRuns.dispose();
    if (_rtOwner === this) this.raytracing = null;
    // The backend may already have acquired a shared device when Three's init fails.
    this._disposingPromise = super.dispose().finally(() => {
      if (_rtOwner === this) this.raytracing = null;
      if (this.backend._deviceRef && !this.backend._disposed) this.backend.dispose();
    });
    return this._disposingPromise;
  }
  /** Present the rendered framebuffer to the swapchain (windowed mode) */
  present(vsync) { this.backend.present(vsync); }
  /** RGBA8 pixels of what render() drew */
  readPixels() { return this.backend.readFramebuffer(); }
}
