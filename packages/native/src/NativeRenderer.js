// three's common Renderer on the native backend, with the same node library WebGPURenderer uses.
import Renderer from 'three/src/renderers/common/Renderer.js';
import StandardNodeLibrary from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import { reflectionViews, clipReflection } from './scene/reflection.js';
import NativeBackend from './NativeBackend.js';
import { usesReceiverPlane } from '../../engine/render/shadowBlur.tsl.js';
import { copyCoverage, framePassOf } from '../../engine/render/passCompile.js';
import { activeGuideHandler } from '../../engine/render/backend.js';
import { hasDirectAttributes } from '../../engine/render/staticGeometry.js';
import { smoothSheet, thinSheet } from './lighting.js';
import { MeshBasicMaterial } from 'three/src/materials/MeshBasicMaterial.js';
import { Object3D } from 'three/src/core/Object3D.js';
import { ShadowBaseNode } from 'three/webgpu';
import { Frame } from './frame.js';
import { installRaytracingLibrary } from './raytracing.js';
import { resetRTUniforms } from './rtNodes.js';
import { installDrawingPipeline } from './scene/NativeDrawingPipeline.js';
import { MeshRuns, canUseRuns } from './scene/meshRuns.js';
import { visibleOpaque } from './scene/visibleOpaque.js';
import { stockCascade } from './scene/cascadeReuse.js';
import { RecordTable, checkRecordInternals } from './scene/records.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { notePatch } from '../../engine/core/scene/threePatches.js';
import { NATIVE_TONE } from './picturePolicy.js';
import * as Constants from 'three/src/constants.js';
import { native } from './addon.js';
import { pngFromPixels } from '../../tools/lib/pngBuild.mjs';
import { assertSingleThreeScene, assertSingleThreeObject } from './singleThreeGuard.js';

const { onBeforeRender, onAfterRender, onBeforeShadow, onAfterShadow } = Object3D.prototype;
const stockShadows = new WeakMap();

// r188 installs its own renderObject function for each shadow. Test the
// actual cached function, never a name or a user-writable shadowType tag.
function stockShadow(r, scene, camera, fn) {
  if (!scene.overrideMaterial?.isShadowPassMaterial || !fn) return false;
  const prior = stockShadows.get(fn);
  if (prior?.renderer === r && prior.shadow.camera === camera) return true;
  // A different list owner can still invoke Three's already verified
  // handler. Do not consult an old gather for an unknown callback.
  if (r.drawingPipeline !== r._nativeDrawing) return false;
  const g = r._nativeDrawing._gathers.get(scene);
  for (let i = 0; g && i < g.workCount; ++i) {
    if (!g.workLight[i]) continue;
    const shadow = g.work[i].shadow;
    if (shadow?.camera === camera && ShadowBaseNode.prototype.getShadowRenderObjectFunction(r, shadow) === fn) {
      stockShadows.set(fn, { renderer: r, shadow });
      return true;
    }
  }
  // The scene contains only the source light. Managed split cameras and
  // their stock handlers are owned by its current cascade node. Revalidate
  // the owner (including sibling hooks) instead of caching its dispatch.
  const node = g && stockCascade(g, camera);
  return !!node && ShadowBaseNode.prototype.getShadowRenderObjectFunction(r, node.shadow) === fn;
}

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
    this._nestedDraws = this._nestedTriangles = 0;
    this._nativeView = 0;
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
    const timer = this._nativeDrawing.resident.timer;
    const views = this._worldViews;
    if (!timer && !views) return this._submitObjects(list, camera, scene, lights, passId);
    const previous = timer?.enter('submit');
    try {
      if (views?.submit(list, camera, scene, lights, passId)) return;
      return this._submitObjects(list, camera, scene, lights, passId);
    } finally { timer?.enter(previous); }
  }
  _residentDispatch(scene, camera) {
    if (this.renderObject !== super.renderObject || this._currentRenderBundle || this._detailView ||
        this.records.inCallback || this._currentSourceMaterial !== null) return false;
    const dispatch = this._currentRenderObjectFunction;
    if (this._nativeView === 2 && activeGuideHandler(this, scene, dispatch)) return true;
    if (this._handleObjectFunction !== NativeRenderer.prototype._renderObjectDirect) return false;
    return scene.overrideMaterial === null ? dispatch === super.renderObject :
      this._getShadowNodes === super._getShadowNodes && stockShadow(this, scene, camera, dispatch);
  }
  _submitObjects(list, camera, scene, lights, passId, capture, first = 0) {
    if (!this.records.enabled || this.records.probe || this.backend._stream.step)
      return super._renderObjects(list, camera, scene, lights, passId);
    const dispatch = this._currentRenderObjectFunction;
    const nativeList = this.drawingPipeline === this._nativeDrawing;
    const guide = nativeList && this._nativeView === 2 && activeGuideHandler(this, scene, dispatch);
    const ordinary = NativeRenderer.prototype._renderObjectDirect;
    if (this._currentRenderBundle || camera.isArrayCamera ||
        (this._handleObjectFunction !== ordinary && (!guide || this._handleObjectFunction !== guide))) {
      // A custom handler may re-enter _renderObjectDirect inside Three's loop.
      const t = this.records, prior = t.inCallback;
      t.inCallback = true;
      try { return super._renderObjects(list, camera, scene, lights, passId); }
      finally { t.inCallback = prior; t.barrier(); }
    }
    // An alternate pipeline owns its list. Keep Three's dispatch and order,
    // including the same per-hook replay boundary as our own list.
    // A partial interval was already projected against the entire view in
    // C++. Never run a second visibility pass on just the uncovered slots.
    if (!capture?.partial && nativeList && this._nativeView === 1 && dispatch === super.renderObject && this.renderObject === super.renderObject &&
        this._currentSourceMaterial === null && !this.records.inCallback) {
      list = visibleOpaque(this, list, camera, scene, passId, lights);
      if (capture) capture.visible = list;
    }
    const shadow = dispatch !== super.renderObject && stockShadow(this, scene, camera, dispatch);
    const scan = nativeList && this._nativeDrawing.policy.runs && dispatch === super.renderObject &&
      this.renderObject === super.renderObject && canUseRuns(this, list, scene) ? { skipTo: 0, singleTo: 0 } : null;
    const stats = this._nativeDrawing.stats;
    const collected = !capture?.partial && nativeList && this._nativeDrawing.policy.resident !== false && this._nativeDrawing.policy.replay && this.backend._stream.spans &&
      !this.backend._compileScope && (dispatch === super.renderObject || shadow || guide) ? this._nativeDrawing._gathers.get(scene) : null;
    const gather = collected?.epoch === this._renderEpoch ? collected : null;
    // The immediate ordinary draw can consume a required representative
    // found during preflight. This slot belongs to this call, never a scene.
    const directSeed = gather?.db && dispatch === super.renderObject ? { leader: null } : null;
    for (let i = 0, end = list.length, boundary = -1; i < end;) {
      // Recheck the dispatch and override after any preceding callback.
      // Ordinary opaque meshes need neither per-item renderObject dispatch,
      // material edits nor hooks. Keep their original position in the list.
      const item = list[i];
      if (nativeList && this._shadowEntry?.active && this._shadowEntry.region.skip.has(item.object)) {
        this.frame.views.shadowSkippedCasters++;
        ++i;
        continue;
      }
      const direct = nativeList && end > 1 && scene.overrideMaterial === null && this._currentSourceMaterial === null &&
        this.renderObject === super.renderObject && this._currentRenderObjectFunction === super.renderObject &&
        this._handleObjectFunction === NativeRenderer.prototype._renderObjectDirect;
      const run = scan && direct ? this._meshRuns.take(this, list, i, scan, camera) : null;
      if (capture && run) (capture.runs ??= new Map()).set(first + i, run);
      const o = run ?? item.object, m = run?.material ?? item.material;
      // Three can call geometry.getAttribute during the first bind or
      // revalidation. The accessor can re-enter rendering or remove itself.
      const ordinaryObject = o.onBeforeRender === onBeforeRender && o.onAfterRender === onAfterRender &&
        hasDirectAttributes(o.geometry);
      if (direct && o.isMesh && !m.transparent && !m.isShadowPassMaterial && !m.isMeshPhysicalMaterial &&
          ordinaryObject) {
        let leader;
        if (directSeed && !run && i !== boundary) {
          directSeed.leader = null;
          const n = this.records.trySpan(list, i, scan, camera, scene, lights, passId, gather, null, directSeed);
          // The first unconsumed entry just ended this sequence. It can
          // still lead an instance run or use its ordinary record.
          if (n) { stats.plain += n; i += n; boundary = i; continue; }
          leader = directSeed.leader;
        }
        stats.plain++;
        this._queueObject(o, m, scene, camera, lights, item.group, item.clippingContext, passId, leader);
      } else {
        const fn = this._currentRenderObjectFunction;
        const guideDraw = guide && fn === dispatch && activeGuideHandler(this, scene, fn) === guide;
        if ((this._handleObjectFunction === ordinary || (guideDraw && this._handleObjectFunction === guide)) &&
            this.renderObject === super.renderObject && ordinaryObject &&
            (guideDraw || fn === super.renderObject || (shadow && fn === dispatch && o.onBeforeShadow === onBeforeShadow && o.onAfterShadow === onAfterShadow))) {
          this._currentRenderObjectFunction(o, scene, camera, item.geometry, m, item.group, lights, item.clippingContext, passId);
          // Run the real override at the head. RecordTable checks whether
          // later sources produce the same coverage and pipeline state.
          if (gather?.db && fn === dispatch && (guideDraw || (shadow && o.castShadow === true && this._getShadowNodes === super._getShadowNodes)) &&
              i + 1 < end && this._currentRenderObjectFunction === dispatch &&
              this.renderObject === super.renderObject && this._handleObjectFunction === (guideDraw ? guide : ordinary) &&
              scene.overrideMaterial && !this.records.inCallback) {
            i += this.records.trySpan(list, i + 1, null, camera, scene, lights, passId, gather, scene.overrideMaterial);
          }
        } else {
          // Install the boundary before invoking user code. A callback may
          // remove itself, draw several objects, start a nested render or throw.
          const t = this.records, prior = t.inCallback;
          t.inCallback = true;
          try { this._currentRenderObjectFunction(o, scene, camera, item.geometry, m, item.group, lights, item.clippingContext, passId); }
          finally { t.inCallback = prior; t.barrier(); }
        }
      }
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
    this._queueObject(object, material, scene, camera, lightsNode, group, clippingContext, passId);
  }
  _queueObject(object, material, scene, camera, lightsNode, group, clippingContext, passId, leader) {
    this.drawnAt.set(object, this.info.frame);
    if (this._detailView) {
      const schedule = this._nativeDrawing.secondary;
      object = schedule.detail.select(this, schedule, object, camera, scene, group);
    }
    const t = this.records;
    const replay = this._nativeDrawing.policy.replay;
    if (!replay || !t.enabled || this.backend._stream.step) {
      const rec = t.beforeBypass(object, material, lightsNode, passId, replay);
      let completed = false;
      try {
        super._renderObjectDirect(object, material, scene, camera, lightsNode, group, clippingContext, passId);
        completed = true;
      } finally {
        if (rec) t.afterBypass(rec, completed);
      }
      return;
    }
    if (t.tryFast(object, material, camera, lightsNode, group, clippingContext, passId, leader)) return;
    const guard = t.guardAttributes(object, material);
    if (guard) t.inCallback = true;
    try {
      const rec = t.beforeSlow();   // held across the draw: a nested render inside it uses the same table
      if (t.prepare(rec, scene, camera, group, clippingContext, passId)) return;
      super._renderObjectDirect(object, material, scene, camera, lightsNode, group, clippingContext, passId);
      if (t.enabled) t.capture(rec, object, material, lightsNode, group, clippingContext, passId);
    } finally {
      if (guard) { t.inCallback = false; t.barrier(); }
    }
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
    this.backend._trackRenderPipelines(this._pipelines);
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
    this._reflectionViews ??= reflectionViews(this._nodes.nodeFrame, this._nativeDrawing.secondary, this._nodes);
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
    const timer = this._nativeDrawing.resident.timer;
    if (!timer) return this._openFrame(deltaTime);
    const previous = timer.enter('frameStart');
    try { return this._openFrame(deltaTime); } finally { timer.enter(previous); }
  }
  _openFrame(deltaTime) {
    this.backend.beginFrame();
    this._nativeDrawing.retireDetached(this);
    if (!this._worldViews?.world.engine?.host.nativeFrames) {
      this._nativeDrawing.secondary.detail.retire(this.info.frame);
      this._meshRuns.reset(this.frame.views.deferredReflections > 0);
    }
    this.frame.update();
    super.updateFrame(deltaTime);
    this._worldViews?.beginFrame();
    this.onFrame?.(this.info.frame);
  }
  // r188 does not unwind beginCompute when a node hook, PSO or dispatch throws.
  compute(nodes, size = null) {
    if (!this._initialized) return super.compute(nodes, size);
    const frame = this._nodes.nodeFrame, id = frame.renderId;
    const calls = this.info._calls.length, outer = this.backend._computeScope;
    try {
      return super.compute(nodes, size);
    } catch (error) {
      if (this.backend._computeScope !== outer) this.backend._abortCompute();
      frame.renderId = id;
      if (this.info._calls.length > calls) {
        try { this.inspector.finishCompute(this.backend.getTimestampUID(nodes)); } catch { /* preserve original */ }
        this.info.finishCompute();
      }
      throw error;
    }
  }
  /** Draws only. The ray-traced scene (TLAS, light table) is not touched here: its one owner calls updateRaytracingScene(renderer, scene) once per frame
   *  (engine.js host.render; low-level loops call it themselves), so a second scene drawn into a render target cannot replace the main scene's.
   *  A program that never calls beginFrame (three's render-on-demand examples) still gets frames: each top-level render to the screen opens one, so
   *  frame-driven nodes and the ray noise move instead of freezing on the first frame. Once beginFrame was called the caller owns frame boundaries, and
   *  several screen renders in one frame (split screen, an overlay) stay one frame. Renders inside a render (passes) and into render targets never open one.
   *  An outside rAF clock (setAnimationLoop under a real clock, the scoreboard's) advances node frames itself. */
  render(scene, camera) {
    if (this._worldViews?.world.engine?.host.nativeFrames)
      throw new Error('The native game owns the screen. Use a standalone renderer for manual render().');
    if (!this.framesDriven && this._initialized && this._currentRenderContext === null && this.getRenderTarget() === null && this._animation.getContext() === frameClock) {
      this._startFrame();
      this.autoFrames++;
    }
    if (this._renderDepth === 0) {
      // Offscreen-only, on-demand renderers never call _startFrame.
      if (!this.framesDriven && this.getRenderTarget() !== null) {
        this._nativeDrawing.retireDetached(this);
        this._meshRuns.reset();
      }
      assertCameraFinite(camera);   // a NaN camera draws only the background and no error: name it at the one top-level entry
      // Native validates during collection and projection. A custom drawing pipeline owns its iteration.
      if (this.drawingPipeline === this._nativeDrawing) {
        assertSingleThreeObject(camera);
        assertSingleThreeObject(scene);
      } else assertSingleThreeScene(scene, camera);
    }
    let shadow = null;
    if (this._renderDepth && scene.overrideMaterial?.isShadowPassMaterial &&
        this.drawingPipeline === this._nativeDrawing && this.renderObject === super.renderObject &&
        this._handleObjectFunction === NativeRenderer.prototype._renderObjectDirect) {
      const pipe = this._nativeDrawing;
      shadow = pipe.cascades.before(this, scene, camera, pipe._gathers.get(scene));
      if (shadow === true) {
        pipe.secondary.depthReady(this, true);
        return;
      }
    }
    const world = this.drawingPipeline === this._nativeDrawing && scene.matrixWorldAutoUpdate === true ?
      this._nativeDrawing.worldFor(scene) : null;
    if (this._renderDepth++ === 0) {
      this._renderEpoch++;
      this._nestedDraws = this._nestedTriangles = 0;
    }
    const previousDetail = this._detailView;
    const previousView = this._nativeView;
    const previousShadowEntry = this._shadowEntry;
    this._shadowEntry = shadow || null;
    try {
      world?.intercept(scene);
      const view = this._reflectionViews?.get(camera);
      const depthPass = scene.overrideMaterial?.isShadowPassMaterial;
      const schedule = this._nativeDrawing.secondary;
      this._detailView = !!(depthPass || view?.active) && schedule.detailView(this, scene, camera, view, depthPass);
      // Count each nested render exactly once, including a shadow inside a
      // reflection. The guide can use the very same camera as the main pass.
      // Identify its target by identity, never by a game-visible label.
      const v = this.frame.views, info = this.info.render;
      const before = info.drawCalls - this._nestedDraws;
      const triangles = info.triangles - this._nestedTriangles;
      const mirror = view?.active === true;
      const pass = mirror || depthPass ? null : framePassOf(this);
      const target = pass && this.getRenderTarget();
      const main = pass && pass.scene === scene && pass.camera === camera && pass.renderTarget === target;
      const guide = pass?._matrixGuide;
      const ao = guide && guide.scene === scene && guide.camera === camera && guide.renderTarget === target;
      // Keep GPU timer buckets aligned with the draw counters. The GPU
      // can publish these a few frames later (addon/framestats.cpp).
      this._nativeView = mirror ? 4 : depthPass ? 3 : main ? 1 : ao ? 2 : 0;
      if (mirror) this._renderMirror(scene, camera, view, schedule);
      else super.render(scene, camera);
      const calls = info.drawCalls - this._nestedDraws - before;
      const faces = info.triangles - this._nestedTriangles - triangles;
      this._nestedDraws += calls;
      this._nestedTriangles += faces;
      if (mirror) {
        v.reflectionDraws += calls; v.reflectionTriangles += faces;
        return;
      }
      if (depthPass) {
        v.shadowDraws += calls; v.shadowTriangles += faces;
        schedule.depthReady(this);
      } else if (main) {
        v.mainDraws += calls; v.mainTriangles += faces;
      } else if (ao) {
        v.aoGuideDraws += calls; v.aoGuideTriangles += faces;
      }
      if (shadow) {
        shadow.valid = shadow.accepted && shadow.view.sameViewState(this.backend);
        if (shadow.active) {
          v.shadowRegionViews++;
          v.shadowSavedTiles += shadow.region.retained;
        }
        shadow.region = null;
      }
      if (this._renderDepth === 1 && this._mirrorFailure) throw this._mirrorFailure.error;
    } finally {
      this._nativeView = previousView;
      this._shadowEntry = previousShadowEntry;
      this._detailView = previousDetail;
      world?.restore(scene);
      if (--this._renderDepth === 0) this._mirrorFailure = null;
    }
  }
  // r188 restores the reflector's material, target and recursion guard only after
  // render returns. Finish its failed pass here, then report the original error
  // after the enclosing render (or a standalone NodeFrame update) has unwound.
  _renderMirror(scene, camera, view, schedule) {
    const frame = this._nodes.nodeFrame;
    const id = frame.renderId, depth = this._callDepth, passes = this.backend._passDepth;
    const context = this._currentRenderContext, bundle = this._currentRenderBundle;
    const render = this._currentRenderObjectFunction, handle = this._handleObjectFunction;
    const calls = this.info._calls.length;
    try {
      const history = schedule.mirror(this, scene, camera, view);
      if (history === true) return;
      super.render(scene, camera);
      if (history && !view.failure && !this._mirrorFailure) schedule.mirrorReady(this, history);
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
    this._worldViews?.dispose();
    this.frame.dispose();
    this._nativeDrawing.secondary.dispose();
    this._meshRuns.dispose();
    if (_rtOwner === this) this.raytracing = null;
    // The backend may already have acquired a shared device when Three's init fails.
    this._disposingPromise = super.dispose().finally(() => {
      this._nativeDrawing.disposeScenes();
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
