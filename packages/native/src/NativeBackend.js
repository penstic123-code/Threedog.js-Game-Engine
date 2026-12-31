// three.js backend over the native addon (NVRHI / D3D12). Modeled on three/src/renderers/webgpu/WebGPUBackend.js (0.188.0).
// Reuses three's own helpers where they do not touch a GPU device: WebGPUUtils (formats / sample data), WebGPUAttributeUtils.getVertexBufferLayout,
// WebGPUPipelineUtils state mapping, getFormat, and the cache-key functions of WebGPUBackend. The addon speaks WebGPU descriptor *vocabulary* (strings) only.
import { borrowRenderer } from '../../engine/render/backend.js';
import Backend from 'three/src/renderers/common/Backend.js';
import { AttributeType } from 'three/src/renderers/common/Constants.js';
import { offGBuffer, thinSheet } from './lighting.js';
import WebGPUBackend from 'three/src/renderers/webgpu/WebGPUBackend.js';
import WebGPUUtils from 'three/src/renderers/webgpu/utils/WebGPUUtils.js';
import WebGPUAttributeUtils from 'three/src/renderers/webgpu/utils/WebGPUAttributeUtils.js';
import WebGPUPipelineUtils from 'three/src/renderers/webgpu/utils/WebGPUPipelineUtils.js';
import { getFormat } from 'three/src/renderers/webgpu/utils/WebGPUTextureUtils.js';
import HLSLNodeBuilder from './HLSLNodeBuilder.js';
import {
  Compatibility, UVMapping, RepeatWrapping, MirroredRepeatWrapping,
  NearestFilter, NearestMipmapNearestFilter, NearestMipmapLinearFilter, LinearMipmapLinearFilter,
  NeverCompare, LessCompare, EqualCompare, LessEqualCompare, GreaterCompare, GreaterEqualCompare, AlwaysCompare, NotEqualCompare,
  FloatType, HalfFloatType, UnsignedIntType, IntType, UnsignedShortType, ShortType, ByteType,
  MaterialBlending, NoBlending,
} from 'three/src/constants.js';
import { native, isDeviceLost } from './addon.js';
import { requireUiCapture } from './ui.js';
import { CommandStream, DRAW_INDEXED, DRAW_INDEX16, DRAW_SLICE, DRAW_FIRST_INSTANCE, matchesDraw, textureGenerationValid } from './CommandStream.js';
import { instanceRange, finishRange } from './scene/instanceRange.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { validIndex, indexFormat, indexUpload, indexReadback } from './indexBuffer.js';
import { disposeRaytracing } from './raytracing.js';
import { nodeOwner } from '../../engine/render/shaderErrors.js';

// A failed upload must not publish a valid-looking GPU handle to Three or BLAS.
function uploadBuffer(id, array) {
  try { native.writeBuffer(id, 0, array); }
  catch (error) { native.release(id); throw error; }
  return id;
}

function rejectReadback(read, error) {
  // A failed poll may already have lost its ticket. Still settle the caller
  // with the original failure and leave other tickets free to complete.
  try { native.cancelReadback(read.ticket); } catch { /* ticket or device gone */ }
  read.reject(error);
}

function releaseFrame(frame) {
  if (frame.color !== null) native.release(frame.color);
  if (frame.msaaColor !== null) native.release(frame.msaaColor);
  if (frame.depth !== null) native.release(frame.depth);
}

// Match nativeEnvEnabled in addon/device.cpp, including named debug modes such as clobber.
const enabled = value => !!value && value !== '0';
const samplerWrap = { [RepeatWrapping]: 'repeat', [MirroredRepeatWrapping]: 'mirror-repeat' };
const filter = f => (f === NearestFilter || f === NearestMipmapNearestFilter || f === NearestMipmapLinearFilter ? 'nearest' : 'linear');
const mip = f => (f === NearestMipmapLinearFilter || f === LinearMipmapLinearFilter ? 'linear' : 'nearest');
const COMPARE = {
  [NeverCompare]: 'never', [LessCompare]: 'less', [EqualCompare]: 'equal', [LessEqualCompare]: 'less-equal',
  [GreaterCompare]: 'greater', [GreaterEqualCompare]: 'greater-equal', [AlwaysCompare]: 'always', [NotEqualCompare]: 'not-equal',
};


/** DXC's own error without the HLSL it echoes (that is the long part; the log keeps the full error as .cause) */
const compilerText = e => String(e?.message ?? e).split('\n--- HLSL')[0].split('\n').filter(Boolean).slice(0, 4).join(' | ').slice(0, 1500);

function flipRows(src, w, h) {
  const row = src.length / h, out = new src.constructor(src.length);
  for (let y = 0; y < h; y++) out.set(src.subarray((h - 1 - y) * row, (h - y) * row), y * row);
  return out;
}

/** Bytes a texture takes in video memory, from its WebGPU format name: BC blocks exact, other formats by their per-texel size (full mip chain counted as given by `levels`) */
const FIXED_TEXEL_BYTES = { 'depth32float-stencil8': 8, stencil8: 1, rgb9e5ufloat: 4 };   // 不能靠名字里的数字推的：带模板的深度、模板、RGB9E5（打包的 32 位）
const BLOCK_BYTES = { 'bc1-rgba-unorm': 8, 'bc1-rgba-unorm-srgb': 8, 'bc4-r-unorm': 8, 'bc4-r-snorm': 8 };   // other bc* formats: 16 per 4x4 block
const mipSize = (size, level) => Math.max(1, size >> level);
const mipDepth = (data, level) => data.dimension === '3d' ? mipSize(data.depth, level) : data.depth || 1;

function textureByteSize(data) {
  const { format, width, height, levels } = data;
  const bc = /^bc\d/.test(format);
  const texel = bc ? 0 : FIXED_TEXEL_BYTES[format] ?? (/32float|32uint|32sint/.test(format) ? (/^rgba/.test(format) ? 16 : /^rg/.test(format) ? 8 : 4) : /16/.test(format) ? (/^rgba/.test(format) ? 8 : /^rg/.test(format) ? 4 : 2) : /^r8|^depth16/.test(format) ? 1 : /^rg8/.test(format) ? 2 : 4);   // shortcut: depth24plus / packed formats counted as 4 B, upgrade when a budget needs them exact
  let sum = 0;
  for (let i = 0; i < levels; i++) {
    const lw = mipSize(width, i), lh = mipSize(height, i);
    const slice = bc ? Math.ceil(lw / 4) * Math.ceil(lh / 4) * (BLOCK_BYTES[format] ?? 16) : lw * lh * texel;
    sum += slice * (data.dimension === 'cube' ? 6 : mipDepth(data, i));
  }
  return sum;
}

/** Anything three asks of us that native does not implement stops here with the method's name. */
const unsupported = what => { throw codedError('native-unimplemented', `NativeBackend: ${what} not implemented`); };

/** Open windows by window id -> the backend that owns it. Window 0 (the first one) is the engine's; events of the others go to their renderer (routeWindowEvent). */
const windowOwners = new Map();

/** Hand an event of window `ev.window` (pollEvents tags window and mouse events with it) to the renderer that owns that window: renderer.onWindowEvent(ev).
 *  The window's owner decides what a resize or a close means (setSize, destroy); an event of a window nobody owns any more is dropped. */
export function routeWindowEvent(ev) {
  windowOwners.get(ev.window)?.renderer?.onWindowEvent?.(ev);
}

export default class NativeBackend extends Backend {
  constructor(parameters = {}) {
    super(parameters);
    this.isNativeBackend = true;
    this.isWebGPUBackend = true;
    this.compatibilityMode = false;
    this.parameters.outputType = 1009; // UnsignedByteType: canvas format bgra8unorm, as Chrome's preferred format
    // Expose WebGPU device limits and adapter metadata expected by 3.x render helpers and TSL limit checks.
    this.device = {
      features: new Set(['texture-compression-bc', 'float32-filterable', 'rg11b10ufloat-renderable', 'depth32float-stencil8']),   // D3D12 always has D32_FLOAT_S8X24 (three picks it for a stencil buffer under reversed depth)
      limits: {
        maxComputeWorkgroupsPerDimension: 65535,
        maxStorageBufferBindingSize: 2147483644,
        maxBufferSize: 2147483648,
        maxColorAttachments: 8,
        maxColorAttachmentBytesPerSample: 128,
        maxSampledTexturesPerShaderStage: 128,
        maxSamplersPerShaderStage: 64,
        maxVertexBuffers: 8,
        maxVertexAttributes: 16,
      },
      adapterInfo: null,
    };
    this.utils = new WebGPUUtils(this);
    this.attributeUtils = new WebGPUAttributeUtils(this);
    this.pipelineUtils = new WebGPUPipelineUtils(this);
    this._materialAnisotropy = 1;
    this._lodBias = 0;   // textureLodBias below
    this.capabilities = { getMaxAnisotropy: () => 16, getUniformBufferLimit: () => 65536 };
    this._samplers = new Map();
    this._cameraIndexBufs = [];
    this._frame = null;   // default framebuffer {color, depth, width, height}
    this._stream = new CommandStream(native);
    this._stream.step = enabled(process.env.THREEDOG_NATIVE_DEBUG);
    this._computeScope = null;
    this._requiredCompute = null;
    this._stream.onPassAbandoned = () => {
      // C++ only pops a render pass at the top of the graph stack.
      if (this._passDepth > (this._computeScope?.passes ?? 0)) this._passDepth--;
    };
    this._stream.onUniformRejected = owner => {
      const b = owner.uniformBinding;
      b?.onUniformRejected?.();
      if (b.isUniformsGroup) b.values.fill(NaN);
      if (b.groupNode) this.renderer?._nodes?.groupsData?.delete([b.groupNode, b]);
    };
    this._passDepth = 0;
    /** pipelines DXC or D3D12 refused since the fault exit last took them (faults.js drains this once a frame) */
    this.shaderFaults = [];
    this._vbScratch = [];
    this._groupScratch = [];
    this._texReallocGen = 0;   // Legacy groups rebuild descriptors lazily on any texture or sampler change.
    this._samplerGeneration = 0; // Resident allocations already track individual texture releases.
    this._lastDrawRo = null;   // 上一次简单路径 draw 的 RenderObject 与它的 DRAW 字（src/scene/records.js 登记用）
    this._lastDrawWords = new Uint32Array(64);   // DRAW 字在 draw 时当场拷出来：流在 _sync()/flush 后会复位重写，不能存流里的偏移
    this._lastDrawLen = 0;
    this._lastPacket = null;
    this.textureBytes = 0;
    this.textureUploadBytes = 0;
    this._markers = this._stream.step || enabled(process.env.THREEDOG_NATIVE_DRED);   // 每个 dispatch / pass 打 DRED 标记，设备丢失时报出卡在哪
    this._readbacks = [];   // 异步回读：{ ticket, out, resolve, reject }，每帧开头查一次
    this._readbackTimer = null;
    /** Ids of upscale nodes that made native upscaler state (DLSS viewports and features, FSR3 contexts) through this backend and have not been disposed.
     *  A pipeline's dispose does not reach its nodes, so a window closed with renderer.dispose() would keep that state (VRAM) until the device goes: dispose() frees it. @type {Set<number>} */
    this.upscaleOwners = new Set();
    /** The window this backend presents to (openWindow), null when headless or not yet opened. @type {number | null} */
    this.windowId = null;
    this._deviceRef = false;
    this._disposed = false;
    this._pendingPipelines = new Set();
    this.pipelineWork = { requested: 0, synchronous: 0, published: 0, failed: 0, discarded: 0, maxReadyFrames: 0 };
    this.unreadyDraws = 0;
    this._compileScope = null;
  }

  get deviceGen() {
    return native.gpuValidationReceipt?.(false)?.deviceGen ?? 0;
  }

  /** Create an isolated compile-attribution scope for candidate post or material verification. */
  createCompileScope(id = 0) {
    const self = this;
    return {
      id,
      faults: [],
      pipelines: new Set(),
      promises: [],
      deviceLost: null,
      failed: false,
      released: false,
      release() {
        if (this.released) return;
        this.released = true;
        for (const pipeline of this.pipelines) {
          // Backend.get creates a record even if teardown already removed it.
          if (self.has(pipeline)) self.get(pipeline).waitScopes?.delete(this);
        }
      },
      async waitAll() {
        if (this.promises.length) await Promise.all(this.promises.splice(0));
        if (this.deviceLost) throw this.deviceLost;
        return this;
      },
    };
  }

  // Only the synchronous offscreen draw borrows the renderer. Async PSOs already
  // carry their own scope into waitAll(). Other frames must never inherit it.
  withCompileScope(scope, fn) {
    const previous = this._compileScope;
    this._compileScope = scope;
    const r = this.renderer, node = r._nodes?.nodeFrame;
    const onFrame = r.onFrame, frame = r.info.frame, frameId = node?.frameId, renderId = node?.renderId;
    const xr = r.xr?.enabled, space = r.outputColorSpace;
    const render = { ...r.info.render }, compute = { ...r.info.compute };
    try {
      r.onFrame = null;
      return borrowRenderer(r, () => {
        r.setScissorTest(false);
        return fn(scope);
      }, { clean: true });
    } finally {
      this._compileScope = previous;
      r.onFrame = onFrame;
      // info.calls is the monotonic render id used by Three's node caches.
      Object.assign(r.info.render, render);
      Object.assign(r.info.compute, compute);
      r.info.frame = frame;
      if (node) { node.frameId = frameId; node.renderId = renderId; }
      if (r.xr && xr !== undefined) r.xr.enabled = xr;
      if (r.outputColorSpace !== space) r.outputColorSpace = space;
    }
  }

  /** Verify every pipeline captured by scope exists with a non-null native PSO handle and zero attributed faults. */
  verifyScopePipelines(scope, { requirePipelines = false, release = true } = {}) {
    if (!scope) return { ok: false, reason: 'missing-scope', faults: [], missing: [] };
    try {
      if (scope.deviceLost) throw scope.deviceLost;
      // Only a live backend can distinguish a missing PSO from normal teardown.
      if (this._disposed) return { ok: false, reason: 'disposed', faults: [], missing: [] };
      if (scope.faults.length > 0) return { ok: false, reason: 'compile-fault', faults: [...scope.faults], missing: [] };
      if (requirePipelines && scope.pipelines.size === 0) {
        return { ok: false, reason: 'no-pipelines-verified', faults: [], missing: [] };
      }
      const missing = [];
      for (const pipeline of scope.pipelines) {
        const d = this.get(pipeline);
        if (!d || d.disposed || d.failedFault || d.pipeline === undefined || d.pipeline === null) {
          missing.push(pipeline);
        }
      }
      if (missing.length > 0) return { ok: false, reason: 'empty-pso', faults: [...scope.faults], missing };
      return { ok: true, reason: null, faults: [], missing: [] };
    } finally {
      if (release) scope.release?.();
    }
  }

  async init(renderer) {
    await super.init(renderer);
    this.native = native;
    this.adapter = native.init(!!this.parameters.warp, !!this.parameters.windowed, {
      streamline: !!this.parameters.streamline,
      frameGen: !!this.parameters.frameGen,
    });
    this._deviceRef = true;   // native.init counts users of the one device; this backend gives its count back once (dispose)
    this.device.adapterInfo = { description: this.adapter || '' };
    this.raytracingSupported = native.queryRaytracing();
    // Pure read-only snapshot of vendor upscaler capabilities: unprobed features stay 'unknown' until explicitly requested.
    this._upscaleSnapshot = { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' };
  }
  // renderer.dispose() 走到这里：整条 C++ 拆除（WebView、交换链、窗口、设备），重复 dispose 无害
  dispose() {
    this._disposed = true;
    this._stream.dispose();
    this._compileScope = null;
    for (const pData of this._pendingPipelines) {
      pData.disposed = true;
      pData.pendingOwners = null;
    }
    this._pendingPipelines.clear();
    if (this._readbackTimer !== null) {
      (globalThis.__realClearTimeout || clearTimeout)(this._readbackTimer);
      this._readbackTimer = null;
    }
    // the owner of a pending read is waiting on it: closing a window must end it with an error, not leave the await hanging
    const pending = this._readbacks;
    this._readbacks = [];
    // the staging buffers belong to the device: with another window still on it they would stay until the device goes
    for (const r of pending) rejectReadback(r, codedError('native-readback-disposed', 'NativeBackend disposed before the readback finished'));
    super.dispose?.();
    disposeRaytracing(this);
    // the default framebuffer and the sampler cache are this backend's own: with another renderer still on the device (a second window) nothing else would free them
    if (this._frame) {
      releaseFrame(this._frame);
      this._frame = null;
    }
    for (const id of this._samplers.values()) native.release(id);
    this._samplers.clear();
    for (const id of this._cameraIndexBufs) native.release(id);
    this._cameraIndexBufs.length = 0;
    for (const owner of this.upscaleOwners) native.releaseUpscaleOwner(owner);
    this.upscaleOwners.clear();
    // a window other than 0 closes with its renderer; window 0 closes with the device, at the last shutdown
    if (this.windowId !== null) {
      windowOwners.delete(this.windowId);
      if (this.windowId !== 0) native.destroyWindow(this.windowId);
      this.windowId = null;
    }
    // once only: a second dispose must not take another renderer's count (the device would go while that renderer still draws)
    if (this._deviceRef) { this._deviceRef = false; native.shutdown(); }
  }
  /** Pure read-only snapshot of vendor upscaler capabilities (never triggers DLL load or Streamline init). */
  get upscaleInfo() {
    return { ...(this._upscaleSnapshot ?? { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' }) };
  }
  /** Explicitly probe only the requested vendor upscaler features (idempotent: already-probed features never re-init). */
  probeUpscale({ fsr3 = false, dlss = false, dlssRR = false } = {}) {
    const snap = this._upscaleSnapshot ?? (this._upscaleSnapshot = { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' });
    const needFsr = !!fsr3 && snap.fsr3 === 'unknown';
    const needDlss = !!dlss && snap.dlss === 'unknown';
    const needRR = !!dlssRR && snap.dlssRR === 'unknown';
    if (needFsr || needDlss || needRR) {
      const res = native.queryUpscale({ fsr3: needFsr, dlss: needDlss, dlssRR: needRR, probe: true });
      this._upscaleSnapshot = {
        fsr3: res.fsr3,
        dlss: res.dlss,
        dlaa: res.dlaa,
        dlssRR: res.dlssRR,
        reason: res.reason || '',
      };
      if (this.renderer?.info) this.renderer.info.upscale = { ...this._upscaleSnapshot };
    }
    return { ...this._upscaleSnapshot };
  }

  get coordinateSystem() { return 2001; } // WebGPUCoordinateSystem
  beginFrame() {
    native.beginFrame();
    this._stream.beginFrame();
    this._passDepth = 0;
    if (this._readbacks.length) this._pollReadbacks();
  }
  _pollReadbacks() {
    if (!this._readbacks.length) return;
    this._readbacks = this._readbacks.filter(r => {
      try {
        if (!native.readbackPoll(r.ticket, new Uint8Array(r.out))) return true;
      } catch (error) {
        rejectReadback(r, error);
        return false;
      }
      r.resolve(r.out);
      return false;
    });
    if (this._readbacks.length) this._scheduleReadbackPoll();
  }
  _scheduleReadbackPoll() {
    if (this._readbackTimer !== null || !this._readbacks.length) return;
    const sched = globalThis.__realSetTimeout || setTimeout;
    const h = sched(() => {
      this._readbackTimer = null;
      if (this._readbacks.length) this._pollReadbacks();
    }, 4);
    h?.unref?.();
    this._readbackTimer = h;
  }
  getContext() { return null; }
  hasFeature(name) { return this.device.features.has(name); }
  hasCompatibility(name) { return name === Compatibility.TEXTURE_COMPARE; }
  /** Open the window and its swapchain (windowed mode). The window may come out at another size than asked for (DPI, monitor limits): returns the real size
   *  and the window id. The first window of the process is window 0 (the engine's); each later renderer that opens one gets its own window and swapchain on the
   *  same device, so textures, meshes and pipelines are shared. Frame generation and the WebView UI stay on window 0. */
  openWindow(title, width, height) {
    const size = native.createWindow(title, width, height);
    const w = size.width || width, h = size.height || height;
    this.windowId = size.id;
    windowOwners.set(size.id, this);
    native.createSwapChain(w, h, size.id);
    this._swapSize = [w, h];
    return { width: w, height: h, id: size.id };
  }
  /** three calls this when the renderer's size changes: the swapchain follows the drawing buffer (the one place it is resized) */
  updateSize() {
    if (!this._swapSize) return;
    const { x, y } = this.getDrawingBufferSize();
    if (x === this._swapSize[0] && y === this._swapSize[1]) return;
    native.resizeSwapChain(x, y, this.windowId);
    this._swapSize = [x, y];
  }

  // 流里有 draw/dispatch 还没执行时先执行掉：下面这些原生调用（写缓冲、拷贝、读回、开新 pass）要排在它们之后。
  // 只有 uniform 写入在流里时不用 flush，它们跟着后面的 draw/dispatch 一起过界。
  // Resource retirement also crosses this boundary. A later object callback
  // may dispose a handle referenced by earlier, still undecoded commands.
  // Only decode the queue here. Native fences own the actual GPU lifetime.
  _sync() { if (this._stream.pendingGpu) this._stream.flush(); }

  updateViewport(ctx) {
    if (this._passDepth === 0) throw codedError('native-outside-pass', 'setViewport outside render pass');
    this._observePass?.(ctx, null);
    const v = ctx.viewportValue;
    this._stream.viewport(v.x, v.y, v.width, v.height);
  }
  updateScissor(ctx) {
    if (this._passDepth === 0) throw codedError('native-outside-pass', 'setScissor outside render pass');
    this._observePass?.(ctx, null);
    const s = ctx.scissorValue;
    this._stream.scissor(s.x, s.y, s.width, s.height);
  }
  getDrawingBufferSize() { return super.getDrawingBufferSize(); }
  createNodeBuilder(object, renderer) { return new HLSLNodeBuilder(object, renderer); }
  needsRenderUpdate(ro) {
    const need = WebGPUBackend.prototype.needsRenderUpdate.call(this, ro);
    const d = this.get(ro), ref = ro.material.stencilRef ?? 0;
    if (d._stencilRef !== ref) { d._stencilRef = ref; return true; }
    return need;
  }
  getRenderCacheKey(ro) {
    const k = WebGPUBackend.prototype.getRenderCacheKey.call(this, ro);
    return ro.material.stencilWrite ? `${k}|sr:${ro.material.stencilRef ?? 0}` : k;
  }

  // ---- programs: HLSL (from HLSLNodeBuilder) -> DXIL (DXC SM 6.6, in the addon)
  // A program DXC refuses is kept as `failed`, not thrown: this call does not know whose program it is, and a throw in the middle of a pass would leave the pass open.
  // The pipeline that uses it knows (createRenderPipeline) and files it in `shaderFaults` with the material and mesh named; that pipeline then draws nothing,
  // and the fault exit (faults.js) swaps the material for a stand-in before the next frame.
  createProgram(program) {
    const d = this.get(program);
    try { d.id = native.createShader(program.code, 'main', program.stage); } catch (e) { if (isDeviceLost(e)) throw e; d.failed = e; }
  }
  destroyProgram(program) {
    const d = this.get(program);
    if (d.id !== undefined) { this._sync(); native.release(d.id); }
    this.delete(program);
  }

  // ---- buffers
  _buffer(attribute, kind) {
    const data = this.get(attribute);
    if (data.id !== undefined) return;
    if (kind === 'vertex' && attribute.itemSize > 1 && attribute.itemSize * attribute.array.BYTES_PER_ELEMENT % 4 !== 0) unsupported('vertex attributes whose item size is not a multiple of 4 bytes');
    const index = kind === 'index';
    if (index && !validIndex(attribute)) unsupported('index layout (use scalar, non-normalized Uint8, Uint16 or Uint32 BufferAttribute)');
    const array = index ? indexUpload(attribute.array) : attribute.array;
    const id = uploadBuffer(native.createBuffer(array.byteLength, kind), array);
    if (index) {
      data.indexBytes = attribute.array.BYTES_PER_ELEMENT;
      data.indexLength = attribute.count;
    }
    data.id = id;
  }
  // 存储缓冲本体只是字节；着色器用的是视图（_storageView），步长与读写方式由着色器声明给出
  // 与 three 的 WebGPU 后端同一规矩：itemSize 3 的存储属性补成 4（WGSL 存储里 vec3 步长 16），并把补好的数组与 itemSize 写回属性，
  // 之后 CPU 侧读写、回读都是补齐后的布局。updateAttribute 直接写这份已补齐的数组，不再补第二次
  _storageBuffer(a, isIndirect) {
    const data = this.get(a);
    if (data.id !== undefined) return;
    if (a.itemSize === 3 && (a.isStorageBufferAttribute || a.isStorageInstancedBufferAttribute)) {
      const padded = new a.array.constructor(a.count * 4);
      for (let i = 0; i < a.count; i++) padded.set(a.array.subarray(i * 3, i * 3 + 3), i * 4);
      a.array = padded;
      a.itemSize = 4;
    }
    data.id = uploadBuffer(native.createStorageBuffer(a.array.byteLength, isIndirect), a.array);
  }
  // WebGPU 的绑定布局里存储缓冲分 read-only-storage / storage 两种，元素步长来自 WGSL 类型；这里一一对应成 SRV / UAV 视图，
  // 按（读写方式, 步长）缓存在属性上。binding.readOnly / binding.elemStride 由 HLSLNodeBuilder 在声明时写好
  _storageView(attribute, binding) {
    const data = this.get(this.getBufferAttribute(attribute));
    const key = (binding.readOnly ? 'r' : 'w') + binding.elemStride;
    const views = data.views || (data.views = new Map());
    let id = views.get(key);
    if (id === undefined) views.set(key, id = native.createStorageView(data.id, !binding.readOnly, binding.elemStride));
    return id;
  }
  // Early SRV reads precede the first compute binding. Register ownership with Three
  // before allocating the view, so attribute.dispose() works even if setup fails.
  _storageReadView(attr, elemStride) {
    this.renderer._attributes.update(attr, AttributeType.STORAGE);
    return this._storageView(attr, { readOnly: true, elemStride });
  }
  _storageReadIndex(attr, elemStride) {
    return native.getHeapIndex(this._storageReadView(attr,elemStride));
  }
  createAttribute(a) { this._buffer(a, 'vertex'); }
  createIndexAttribute(a) { this._buffer(a, 'index'); }
  createStorageAttribute(a) { this._storageBuffer(a, false); }
  createIndirectStorageAttribute(a) { this._storageBuffer(a, true); }
  // 与 WebGPU 一样只写 updateRanges 覆盖的区间：其余部分可能是 GPU 每帧算出来的（例如共享剔除缓冲里的 gpuTransform 段），整块写会用 CPU 旧值盖掉
  updateAttribute(a) {
    this._sync();
    const attr = this.getBufferAttribute(a);
    const { id, indexBytes, indexLength } = this.get(attr);
    const array = attr.array;
    if (indexBytes && (!validIndex(attr) || indexBytes !== array.BYTES_PER_ELEMENT || indexLength !== attr.count))
      unsupported('changing index layout or length in place (replace the index attribute)');
    const ranges = attr.updateRanges;
    if (ranges.length === 0) {
      native.writeBuffer(id, 0, indexBytes === 1 ? indexUpload(array) : array);
      return;
    }
    const bpe = array.BYTES_PER_ELEMENT;
    for (const r of ranges) {
      if (indexBytes === 1) {
        native.writeBuffer(id, r.start * 4, indexUpload(array.subarray(r.start, r.start + r.count)));
        continue;
      }
      // writeBuffer 要 4 字节对齐（Uint8/Uint16 数组的区间向外取整到 4 字节）
      const byteStart = Math.floor(r.start * bpe / 4) * 4;
      const byteEnd = Math.min(array.byteLength, Math.ceil((r.start + r.count) * bpe / 4) * 4);
      native.writeBuffer(id, byteStart, new Uint8Array(array.buffer, array.byteOffset + byteStart, byteEnd - byteStart));
    }
    attr.clearUpdateRanges();
  }
  destroyAttribute(a) {
    const data = this.get(a);
    // Retiring an instance proxy does not retire buffers from unrelated
    // views or the original hierarchy used by DDGI.
    if (data.raySnapshot) data.raySnapshot.valid = false;
    if (data.viewReaders) for (const reader of data.viewReaders) reader.invalidateResource(data);
    this._sync();
    if (data.views) for (const id of data.views.values()) native.release(id);
    native.release(data.id);
    this.delete(a);
  }
  createUniformBuffer(ub) {
    const data = this.get(ub);
    if (data.id === undefined) {
      data.uniformCapacity = ub.byteLength;
      data.id = native.createBuffer(data.uniformCapacity, 'uniform');
      data.uniformBinding = ub;
    }
  }
  destroyUniformBuffer(ub) {
    // updateBinding only queues a write into the command stream, and compileAsync queues them outside any frame (the stream runs at the next endPass).
    // When the frame then replaces a compiled render object, three destroys its bindings before that: a queued write to a released buffer is a
    // corrupt stream. Run what is queued first (same as _sync).
    if (this._stream.pos > 0) this._stream.flush();
    const data = this.get(ub);
    if (data.viewReaders) for (const reader of data.viewReaders) reader.invalidateResource(data);
    native.release(data.id);
    data.id = data.uniformBinding = undefined;
    this.delete(ub);
  }

  // ---- textures (2D, 2D-Array, Cube, 3D, Compressed BC, Storage textures with mipmaps, render targets, depth textures)
  _texDim(texture, options = {}) {
    if (texture.isCubeTexture === true || texture.isCompressedCubeTexture === true) return { dimension: 'cube', depth: 6 };
    if (texture.is3DTexture === true || texture.isData3DTexture === true || texture.isStorage3DTexture === true) {
      return { dimension: '3d', depth: options.depth ?? texture.image?.depth ?? 1 };
    }
    if (texture.isArrayTexture === true || texture.isDataArrayTexture === true || texture.isCompressedArrayTexture === true || texture.isStorageArrayTexture === true || (texture.isDepthTexture === true && (options.depth ?? texture.image?.depth ?? 1) > 1)) {
      return { dimension: '2d-array', depth: options.depth ?? texture.image?.depth ?? 1 };
    }
    return { dimension: '2d', depth: 1 };
  }
  _extractPixels(img, fallbackW, fallbackH) {
    if (!img?.data) return null;
    return { pixels: img.data, w: img.width ?? fallbackW, h: img.height ?? fallbackH };
  }
  /** Fast-clear value of a depth texture (D3D12 optimized clear): the far depth three clears to each frame, 0 with reversed depth, else 1; a mismatch takes the slow clear */
  _farDepth() { return this.renderer.reversedDepthBuffer === true ? 0 : 1; }
  createTexture(texture, options = {}) {
    const fmt = texture.internalFormat || options.format || getFormat(texture, this.device);
    if (/^(astc|etc2|eac)-/.test(fmt)) unsupported(`texture format '${fmt}'`);
    const { width, height, levels = 1 } = options;
    const { dimension, depth } = this._texDim(texture, options);
    const isCompressed = texture.isCompressedTexture === true || texture.isCompressedArrayTexture === true;
    const isStorage = texture.isStorageTexture === true;
    const isRT = (texture.isDepthTexture === true || texture.isRenderTargetTexture === true || texture.isFramebufferTexture === true) && !isCompressed;
    this._allocateTexture(this.get(texture), { width, height, levels, format: fmt, dimension, depth, storage: isStorage, isRT });
  }
  // Three replaces an async placeholder without calling destroyTexture. Native
  // owns each placeholder, so keep its lifetime identical to a streamed resize.
  _allocateTexture(data, { width, height, levels, format, dimension, depth, storage, isRT = false }) {
    const replacing = data.id !== undefined;
    if (replacing) this._sync();
    const id = native.createTexture(width, height, format, isRT, levels, { dimension, depth, storage, clearDepth: this._farDepth() });
    let uavId;
    try { if (storage) uavId = native.createTextureUav(id, 0); }
    catch (err) { native.release(id); throw err; }
    if (replacing) {
      this._releaseTexture(data);
      this._texReallocGen++;
    }
    Object.assign(data, { id, uavId, width, height, levels, format, dimension, depth, storage });
    this.textureBytes += (data.bytes = textureByteSize(data)) - (data.countedBytes ?? 0);
    data.countedBytes = data.bytes;
  }
  createDefaultTexture(texture) {
    const { dimension, depth } = this._texDim(texture);
    this._allocateTexture(this.get(texture), { width: 1, height: 1, levels: 1, format: getFormat(texture, this.device),
      dimension, depth: Math.max(1, depth), storage: texture.isStorageTexture === true });
  }
  _writeTexture(id, width, height, data, mip, slice) {
    const bytes = native.writeTexture(id, width, height, data, mip, slice);
    if (this.textureUploadBytes !== null)
      this.textureUploadBytes = Number.isSafeInteger(bytes) ? this.textureUploadBytes + bytes : null;
  }
  updateTexture(texture, options = {}) {
    this.renderer._nativeDrawing?.written(texture, true);
    const data = this.get(texture);
    if (texture.isRenderTargetTexture || texture.isDepthTexture || texture.isFramebufferTexture) return;
    this._sync();
    if (texture.isCompressedTexture || texture.isCompressedArrayTexture) {
      if (texture.isCompressedCubeTexture && Array.isArray(texture.image)) {
        for (let f = 0; f < 6; f++) {
          const mips = texture.image[f]?.mipmaps || [];
          for (let i = 0; i < mips.length; i++) this._writeTexture(data.id, mips[i].width, mips[i].height, mips[i].data, i, f);
        }
      } else if (texture.isCompressedArrayTexture) {
        const depth = texture.image?.depth ?? data.depth ?? 1;
        for (let i = 0; i < texture.mipmaps.length; i++) {
          const m = texture.mipmaps[i];
          const sliceBytes = m.data.byteLength / depth;
          for (let s = 0; s < depth; s++) {
            const view = new Uint8Array(m.data.buffer, m.data.byteOffset + s * sliceBytes, sliceBytes);
            this._writeTexture(data.id, m.width, m.height, view, i, s);
          }
        }
      } else {
        // A streamed texture (assets/stream.js) changes its top level in place: a different size or level count is a new GPU texture, bind groups are rebuilt
        const top = texture.mipmaps[0];
        if (data.dimension === '2d' && (top.width !== data.width || top.height !== data.height || texture.mipmaps.length !== data.levels)) {
          this._allocateTexture(data, { width: top.width, height: top.height, levels: texture.mipmaps.length,
            format: data.format, dimension: '2d', depth: 1, storage: false });
        }
        for (let i = 0; i < texture.mipmaps.length; i++) {
          const m = texture.mipmaps[i];
          this._writeTexture(data.id, m.width, m.height, m.data, i, 0);
        }
      }
      return;
    }
    if (texture.isCubeTexture && Array.isArray(texture.image)) {
      // level 0 取 texture.image，手动 mip（texture.mipmaps 是每级一个 CubeTexture）取 mipmaps[j].image，写到 level j+1，同 three 的 _copyCubeMapToTexture
      const levelsFaces = [texture.image, ...(texture.mipmaps || []).map(m => m.image)];
      for (let lvl = 0; lvl < levelsFaces.length; lvl++) {
        for (let f = 0; f < 6; f++) {
          const faceImg = levelsFaces[lvl][f];
          const src = faceImg?.isDataTexture ? faceImg.image : faceImg;
          const ext = this._extractPixels(src, data.width >> lvl, data.height >> lvl);
          if (!ext || !ext.w || !ext.h) throw codedError('native-texture-data', `updateTexture cube level ${lvl} face ${f} missing pixels`);
          const buf = texture.flipY ? flipRows(ext.pixels, ext.w, ext.h) : ext.pixels;
          this._writeTexture(data.id, ext.w, ext.h, buf, lvl, f);
        }
      }
      return;
    }
    if (texture.isArrayTexture || texture.isDataArrayTexture) {
      const image = options.image ?? texture.image;
      const ext = this._extractPixels(image, options.width, options.height);
      if (!ext || !ext.w || !ext.h) throw codedError('native-texture-data', 'updateTexture array texture missing pixels');
      const depth = image?.depth ?? options.depth ?? data.depth ?? 1;
      const sliceLen = ext.pixels.length / depth;
      for (let s = 0; s < depth; s++) {
        const sub = ext.pixels.subarray(s * sliceLen, (s + 1) * sliceLen);
        const buf = texture.flipY ? flipRows(sub, ext.w, ext.h) : sub;
        this._writeTexture(data.id, ext.w, ext.h, buf, 0, s);
      }
      return;
    }
    if (texture.mipmaps?.length > 0) {
      for (let i = 0; i < texture.mipmaps.length; i++) {
        const m = texture.mipmaps[i];
        const ext = this._extractPixels(m, m?.width, m?.height);
        if (!ext) unsupported('non-buffer mipmap textures');
        this._writeTexture(data.id, ext.w, ext.h, texture.flipY ? flipRows(ext.pixels, ext.w, ext.h) : ext.pixels, i, 0);
      }
      return;
    }
    const image = options.image ?? texture.image;
    const ext = this._extractPixels(image, options.width, options.height);
    if (ext?.pixels) {
      const { w, h } = ext;
      const pixels = ext.pixels;
      if (!w || !h) throw codedError('native-texture-data', 'updateTexture zero dimensions');
      if (data.dimension === '2d' && (w !== data.width || h !== data.height)) {
        this._allocateTexture(data, { width: w, height: h, levels: options.levels ?? data.levels ?? 1,
          format: data.format, dimension: '2d', depth: 1, storage: data.storage });
      }
      const buf = (texture.flipY && data.dimension === '2d') ? flipRows(pixels, w, h) : pixels;
      this._writeTexture(data.id, w, h, buf, 0, 0);
    } else if (image) unsupported('image-element textures');
  }
  // 存储贴图的 UAV 视图：第 0 级读写视图建贴图时就有（uavId），其余（别的 mip、只读）用到时建，按 (mip, 只读) 缓存。
  // 只读视图让图知道着色器只读它（HLSLNodeBuilder 写的 binding.readOnly），连续只读之间不放 UAV 屏障
  _textureUav(td, mip, readOnly) {
    if (mip === 0 && !readOnly) return td.uavId ??= native.createTextureUav(td.id, 0);
    const views = td.uavViews ??= new Map();
    const key = mip * 2 + (readOnly ? 1 : 0);
    let id = views.get(key);
    if (id === undefined) views.set(key, id = native.createTextureUav(td.id, mip, readOnly));
    return id;
  }
  _releaseTexture(td) {
    if (td.raySnapshot) td.raySnapshot.valid = false;
    if (td.viewReaders) for (const reader of td.viewReaders) reader.invalidateResource(td);
    this.renderer?.records?.invalidateInspection?.();
    this._sync();
    if (td.msaaId !== undefined) native.release(td.msaaId);
    if (td.uavId !== undefined) native.release(td.uavId);
    if (td.uavViews) for (const id of td.uavViews.values()) native.release(id);
    if (td.id !== undefined) native.release(td.id);
    td.id = td.msaaId = td.uavId = td.uavViews = undefined;
  }
  destroyTexture(texture) {
    this.renderer._nativeDrawing?.written(texture);
    const d = this.get(texture);
    this._releaseTexture(d);
    this.textureBytes -= d.countedBytes ?? 0;
    this.delete(texture);
  }
  generateMipmaps(texture) {
    const data = this.get(texture);
    if (data.levels <= 1) return;
    if (texture.isCompressedTexture || texture.isCompressedArrayTexture) return;
    if (texture.isDepthTexture) unsupported('generateMipmaps for depth texture');
    if (data.format === 'rgb9e5ufloat') unsupported('generateMipmaps for rgb9e5ufloat (not renderable or storage: give the mip levels in texture.mipmaps)');
    this._sync();
    native.generateMipmaps(data.id);
  }
  copyTextureToTexture(srcTexture, dstTexture, srcRegion = null, dstPosition = null, srcLevel = 0, dstLevel = 0) {
    this.renderer._nativeDrawing?.written(dstTexture);
    const srcData = this.get(srcTexture), dstData = this.get(dstTexture);
    if (srcData.id === undefined || dstData.id === undefined) throw codedError('native-resource-not-ready', 'copyTextureToTexture texture not initialized');
    this._sync();
    let srcX = 0, srcY = 0, srcZ = 0;
    let srcWidth = mipSize(srcData.width, srcLevel), srcHeight = mipSize(srcData.height, srcLevel), srcDepth = mipDepth(srcData, srcLevel);
    if (srcRegion !== null) {
      srcX = srcRegion.min.x; srcY = srcRegion.min.y;
      srcWidth = srcRegion.max.x - srcRegion.min.x; srcHeight = srcRegion.max.y - srcRegion.min.y;
      if (srcRegion.isBox3 === true) { srcZ = srcRegion.min.z; srcDepth = srcRegion.max.z - srcRegion.min.z; }
      else srcDepth = 1;
    }
    const dstX = dstPosition ? dstPosition.x : 0;
    const dstY = dstPosition ? dstPosition.y : 0;
    const dstZ = dstPosition ? (dstPosition.z || 0) : 0;
    native.copyTexture({
      src: srcData.id, dst: dstData.id,
      srcX, srcY, srcZ, dstX, dstY, dstZ,
      width: srcWidth, height: srcHeight, depth: srcDepth,
      srcLevel, dstLevel,
    });
    if (dstLevel === 0 && dstTexture.generateMipmaps === true && dstTexture.mipmapsAutoUpdate === true) {
      this.generateMipmaps(dstTexture);
    }
  }
  copyFramebufferToTexture(texture, renderContext, rectangle) {
    this.renderer._nativeDrawing?.written(texture);
    this._sync();
    let srcId;
    const samples = this.utils.getSampleCountRenderContext(renderContext);
    if (renderContext.renderTarget) {
      const srcTex = texture.isDepthTexture ? renderContext.depthTexture : renderContext.textures[0];
      const sd = this.get(srcTex);
      srcId = (samples > 1 && sd.msaaId !== undefined && !texture.isDepthTexture) ? sd.msaaId : sd.id;
    } else {
      if (!this._frame) throw codedError('native-before-first-render', 'copyFramebufferToTexture called before first render');
      srcId = texture.isDepthTexture ? this._frame.depth : (this._frame.samples > 1 && this._frame.msaaColor !== null ? this._frame.msaaColor : this._frame.color);
    }
    const dstData = this.get(texture);
    const dstId = dstData.id;
    if (srcId === undefined || dstId === undefined) throw codedError('native-resource-not-ready', 'copyFramebufferToTexture texture not initialized');
    native.copyTexture({
      src: srcId, dst: dstId,
      srcX: rectangle.x, srcY: rectangle.y, srcZ: 0,
      dstX: 0, dstY: 0, dstZ: 0,
      width: rectangle.z, height: rectangle.w, depth: 1,
      srcLevel: 0, dstLevel: 0,
      // pass 打开时 WebGPU 先结束 pass 再拷贝（WebGPUBackend copyFramebufferToTexture）：原生端照样把 pass 已画的部分
      // 先交出去，拷贝排在它后面；pass 外的拷贝跟别的活一样按录制顺序排
      framebuffer: this._passDepth > 0,
    });
    // 下面的 mip 生成在 pass 打开时同样提前到 pass 剩下的部分前面，但排在已经交出的拷贝之后，读到的是拷贝好的内容
    if (texture.generateMipmaps === true && texture.mipmapsAutoUpdate !== false && dstData.levels > 1) {
      this.generateMipmaps(texture);
    }
  }
  async copyTextureToBuffer(texture, x, y, width, height, faceIndex = 0) {
    const td = this.get(texture);
    if (td.id === undefined) throw codedError('native-resource-not-ready', 'copyTextureToBuffer texture not initialized');
    this._sync();
    const buf = native.readTexture(td.id, width, height, { x, y, width, height, arraySlice: faceIndex || 0, raw: true });
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    if (texture.type === FloatType) return new Float32Array(ab);
    if (texture.type === HalfFloatType || texture.type === UnsignedShortType) return new Uint16Array(ab);
    if (texture.type === ShortType) return new Int16Array(ab);
    if (texture.type === UnsignedIntType) return new Uint32Array(ab);
    if (texture.type === IntType) return new Int32Array(ab);
    if (texture.type === ByteType) return new Int8Array(ab);
    return new Uint8Array(ab);
  }
  /**
   * 异步回读：拷贝作为渲染图里的一个 readback 节点随本帧提交，不让 CPU 等 GPU；GPU 跑完后兑现（beginFrame 或后台轮询）。
   * @returns {Promise<ArrayBuffer>}
   */
  readBufferAsync(attribute, offset = 0, byteLength = -1) {
    const attr = this.getBufferAttribute(attribute);
    const data = this.get(attr);
    if (data.id === undefined) throw codedError('native-resource-not-ready', 'readBufferAsync attribute not uploaded');
    const bytes = byteLength === -1 ? attr.array.byteLength - offset : byteLength;
    this._sync();
    const scale = data.indexBytes === 1 ? 4 : 1;
    const ticket = native.readBufferAsync(data.id, offset * scale, bytes * scale);
    const p = new Promise((resolve, reject) => this._readbacks.push({ ticket, out: new ArrayBuffer(bytes * scale), resolve, reject }));
    this._scheduleReadbackPoll();
    return scale === 1 ? p : p.then(indexReadback);
  }
  async getArrayBufferAsync(attribute, target = null, offset = 0, count = -1) {
    if (target !== null && target.isReadbackBuffer) unsupported('ReadbackBuffer');
    const attr = this.getBufferAttribute(attribute);
    const data = this.get(attr);
    if (data.id === undefined) throw codedError('native-resource-not-ready', 'getArrayBufferAsync attribute not uploaded');
    const byteLength = count === -1 ? attr.array.byteLength - offset : count;
    // render pass 打开时（如 MeshletDrawingPipeline._readCounters 在阴影 pass 后发起的不等待回读）不能同步提交切开外层 pass：
    // 走图的异步 readback 节点（按嵌套提前排到外层 pass 之前，与 WebGPU 独立拷贝编码器同序），随本帧提交兑现。
    // pass 外直接 await getArrayBufferAsync 的调用方（compute 后立刻回读、不再跑下一帧）照常同步提交回读，此时图栈为空（flushOpen=0）。
    if (this._passDepth > 0) {
      const ab = await this.readBufferAsync(attr, offset, byteLength);
      if (target === null) return ab;
      new Uint8Array(target, 0, byteLength).set(new Uint8Array(ab));
      return target;
    }
    this._sync();
    const scale = data.indexBytes === 1 ? 4 : 1;
    const out = target && scale === 1 ? target : new ArrayBuffer(byteLength * scale);
    native.readBuffer(data.id, offset * scale, byteLength * scale, new Uint8Array(out, 0, byteLength * scale));
    if (scale === 1) return out;
    const bytes = indexReadback(out);
    if (target === null) return bytes;
    new Uint8Array(target, 0, byteLength).set(new Uint8Array(bytes));
    return target;
  }

  /** Mip LOD bias on material textures, set by the upscaler (UpscaleNode) to -log2(ratio) - 1 for its render ratio, 0 without one. Samplers carry it (updateSampler),
   *  so a change makes groups with samplers re-pick them the next time they are used. */
  get textureLodBias() { return this._lodBias; }
  set textureLodBias(v) {
    if (v === this._lodBias) return;
    this._lodBias = v;
    ++this._samplerGeneration;
    this._texReallocGen++;
  }

  set materialAnisotropy(value) {
    if (this._materialAnisotropy === value) return;
    this._materialAnisotropy = value;
    ++this._samplerGeneration;
    this._texReallocGen++;
  }
  get materialAnisotropy() { return this._materialAnisotropy; }
  get historyRevision() { return native.historyRevision?.(); }

  updateSampler(binding) {
    return this._resolveSampler(binding, false);
  }

  // A draw-record guard must not change the sampler before Three sees a miss.
  _resolveSampler(binding, keyOnly, cache = this._samplers) {
    const t = binding.texture;
    const isCmp = t.isDepthTexture === true && t.compareFunction !== null && t.compareFunction !== undefined && binding.textureNode?.isSampleCompare?.() === true;
    const depthNoCmp = t.isDepthTexture === true && !isCmp;
    const magFilter = depthNoCmp ? 'nearest' : filter(t.magFilter);
    const minFilter = depthNoCmp ? 'nearest' : filter(t.minFilter);
    const mipmapFilter = depthNoCmp ? 'nearest' : mip(t.minFilter);
    // Texture authors retain point filtering, explicit anisotropy, and data / pass samplers.
    const surface = t.mapping === UVMapping && !t.isDepthTexture && !t.isRenderTargetTexture && !t.isStorageTexture
      && !t.isCubeTexture && !t.isData3DTexture && !t.isDataArrayTexture && (t.generateMipmaps || t.mipmaps?.length > 1);
    const taps = t.anisotropy > 1 ? t.anisotropy : surface ? this._materialAnisotropy : 1;
    const maxAnisotropy = magFilter === 'linear' && minFilter === 'linear' && mipmapFilter === 'linear' ? Math.min(taps, 16) : 1;
    const compare = isCmp ? COMPARE[t.compareFunction] : null;
    // an upscaler renders at a lower resolution, so mip selection must look at the display's texel density (negative bias): only on material textures (not render targets, whose mips the post passes read on purpose)
    const mipBias = this.textureLodBias !== 0 && mipmapFilter === 'linear' && !depthNoCmp && !isCmp && !t.isRenderTargetTexture && !t.isStorageTexture ? this.textureLodBias : 0;
    // Dynamic texture contents change every view without changing the sampler.
    // Compare the resolved descriptor, including renderer policy and depth mode.
    const d = this.get(binding), last = d.resolvedSampler;
    const u = t.wrapS, v = t.wrapT, w = t.wrapR || 0;
    if (last && last.minFilter === minFilter && last.magFilter === magFilter &&
        last.mipmapFilter === mipmapFilter && last.u === u && last.v === v && last.w === w &&
        last.maxAnisotropy === maxAnisotropy && last.compare === compare && last.mipBias === mipBias) {
      if (!keyOnly) d.samplerGen = this._texReallocGen;
      return last.key;
    }
    const key = [minFilter, magFilter, mipmapFilter, u, v, w, maxAnisotropy, compare || '', mipBias].join();
    if (keyOnly) return key;
    let id = cache.get(key);
    if (id === undefined) {
      id = native.createSampler({
        addressModeU: samplerWrap[u] ?? 'clamp-to-edge', addressModeV: samplerWrap[v] ?? 'clamp-to-edge', addressModeW: samplerWrap[w] ?? 'clamp-to-edge',
        magFilter, minFilter, mipmapFilter, maxAnisotropy, compare, mipBias,
      });
      cache.set(key, id);
    }
    d.resolvedSampler = { minFilter, magFilter, mipmapFilter, u, v, w, maxAnisotropy, compare, mipBias, key };
    d.sampler = id;
    d.samplerGen = this._texReallocGen;
    return key;
  }
  destroySampler() {}

  // ---- bindings: SM 6.6 bindless cached per BindGroup (Uint32Array of native handles -> copied into the command stream)
  _buildBindGroup(bindGroup) {
    const bindings = bindGroup.bindings;
    const n = bindings.length;
    const gd = this.get(bindGroup);
    let ids = gd.ids;
    let uniformsOnly = true;
    if (!ids || ids.length !== n) ids = gd.ids = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const b = bindings[i];
      if (b.isUniformBuffer) {
        const d = this.get(b);
        ids[i] = d.id;
        continue;
      }
      uniformsOnly = false;
      if (b.isStorageBuffer) {
        ids[i] = this._storageView(b.attribute, b);
      } else if (b.isSampledTexture) {
        const td = this.get(b.texture);
        if (b.store) {
          ids[i] = this._textureUav(td, b.mipLevel || 0, b.readOnly === true);
        } else {
          ids[i] = td.id;
        }
      } else if (b.isSampler) {
        // made under another filter, mip residency or LOD bias: three only asks again when the texture's version changes, so re-pick it here (key and sampler)
        if (this.get(b).samplerGen !== this._texReallocGen) b.samplerKey = this.updateSampler(b);
        ids[i] = this.get(b).sampler;
      } else {
        unsupported('binding kind ' + b.constructor.name);
      }
    }
    gd.reallocGen = uniformsOnly ? null : this._texReallocGen;
    return gd;
  }
  _getBindGroup(bindGroup) {
    const gd = this.get(bindGroup);
    return gd.ids !== undefined && textureGenerationValid(gd, this) ? gd : this._buildBindGroup(bindGroup);
  }
  createBindings(bindGroup) { this._buildBindGroup(bindGroup); }
  updateBindings(bindGroup) { this._buildBindGroup(bindGroup); }
  updateBinding(binding) {
    const d = this.get(binding);
    this._stream.uniform(d.id, binding.buffer, d);
  }
  deleteBindGroupData(bindGroup) { this.delete(bindGroup); }

  // ---- pipelines
  // r188 reuses PSOs without calling createRenderPipeline. Its isReady()
  // check suppresses draw() for both pending and failed PSOs. Observe the
  // shared lookup, which also covers compileAsync and prepared leaders.
  _trackRenderPipelines(pipelines) {
    const get = pipelines.getForRender;
    pipelines.getForRender = (ro, promises = null) => {
      const pipeline = get.call(pipelines, ro, promises);
      if (promises || this._compileScope) this._pipelineForUse(pipeline, ro, promises);
      return pipeline;
    };
    const ready = pipelines.isReady;
    pipelines.isReady = ro => {
      const ok = ready.call(pipelines, ro);
      // A fast-path comparison can precede the normal lookup. Only the
      // final readiness decision skips the draw and invalidates history.
      if (!ok && !this._compileScope) {
        this.unreadyDraws++;
        if (ro.pipeline) this._pipelineForUse(ro.pipeline, ro);
      }
      return ok;
    };
  }

  _attachCompileScope(pipeline, scope) {
    const pData = this.get(pipeline);
    if (!pData.waitScopes) pData.waitScopes = new Set();
    if (scope) {
      if (pData.waitScopes.has(scope)) return pData;
      pData.waitScopes.add(scope);
      scope.pipelines.add(pipeline);
      if (pData.failedFault && !scope.faults.includes(pData.failedFault)) {
        scope.faults.push(pData.failedFault);
        scope.failed = true;
      }
      if (pData.pending && pData.pendingPromise) scope.promises.push(pData.pendingPromise);
    } else {
      pData.hasLiveCaller = true;
    }
    return pData;
  }

  /** A pipeline that could not be made: it stays without a PSO (draw / compute skip it) and routes faults to its attributed candidate scopes or global shaderFaults. */
  _pipelineFailed(pipeline, cause, ro = null, passName = '', scope = null) {
    const pData = this.get(pipeline);
    pData.pipeline = undefined;
    const owner = ro ? nodeOwner(ro) : `compute pass '${passName || 'unnamed'}'`;
    const err = Object.assign(codedError('native-shader-failed', `${owner}: ${compilerText(cause)}`), { compilerError: cause, renderObject: ro, pipeline });
    pData.failedFault = err;
    pData.reported = new WeakSet();
    const scopes = new Set(pData.waitScopes ?? []);
    if (scope) scopes.add(scope);
    for (const s of scopes) {
      if (!s.faults.includes(err)) s.faults.push(err);
      s.failed = true;
    }
    // Live rendering faults always reach global shaderFaults; candidate-only scopes never pollute or truncate global shaderFaults.
    if (pData.hasLiveCaller || scopes.size === 0) this._reportLiveFault(pData, ro);
    if (pData.pendingOwners) for (const owner of pData.pendingOwners.values()) this._reportLiveFault(pData, owner);
  }

  // Three may reuse a failed verification PSO without calling create*Pipeline
  // again. Report the actual live owner once, never the old offscreen proxy.
  _pipelineForUse(pipeline, ro = null, promises = null) {
    const scope = this._compileScope;
    const data = scope ? this._attachCompileScope(pipeline, scope) : this.get(pipeline);
    if (data.pending) {
      if (promises && !promises.includes(data.pendingPromise)) promises.push(data.pendingPromise);
      if (!scope && ro) {
        const owners = data.pendingOwners ??= new Map();
        if (!owners.has(ro.material)) owners.set(ro.material, ro);
      }
    }
    if (!scope && data.failedFault) this._reportLiveFault(data, ro);
    return data.pipeline;
  }

  _reportLiveFault(data, ro) {
    const err = data.failedFault, key = ro?.material ?? err.pipeline;
    if (data.reported.has(key)) return;
    data.reported.add(key);
    this.shaderFaults.push(ro && err.renderObject !== ro
      ? Object.assign(codedError('native-shader-failed', `${nodeOwner(ro)}: ${compilerText(err.compilerError)}`),
        { compilerError: err.compilerError, renderObject: ro, pipeline: err.pipeline })
      : err);
  }

  createRenderPipeline(ro, promises = null) {
    const { object, material, geometry, pipeline, context } = ro;
    const scope = this._compileScope;
    const pData = this._attachCompileScope(pipeline, scope);
    if (pData.pending && pData.pendingPromise) {
      if (Array.isArray(promises)) promises.push(pData.pendingPromise);
      return;
    }
    const failed = [pipeline.vertexProgram, pipeline.fragmentProgram].map(p => p && this.get(p).failed).find(Boolean);
    if (failed) return this._pipelineFailed(pipeline, failed, ro, '', scope);
    const u = this.pipelineUtils, utils = this.utils;
    const sampleCount = utils.getSampleCountRenderContext(context);
    const alphaFactor = f => f === 'src' ? 'src-alpha' : f === 'one-minus-src' ? 'one-minus-src-alpha' : f === 'dst' ? 'dst-alpha' : f === 'one-minus-dst' ? 'one-minus-dst-alpha' : f;
    const fixBlend = b => b && b.alpha ? { color: b.color, alpha: { ...b.alpha, srcFactor: alphaFactor(b.alpha.srcFactor), dstFactor: alphaFactor(b.alpha.dstFactor) } } : b;
    const materialBlending = material.blending !== NoBlending && (material.blending !== 1 || material.transparent !== false) ? fixBlend(u._getBlending(material)) : undefined;
    const writeMask = u._getColorWriteMask(material);
    const mrt = context.mrt ?? null;
    const sheet = thinSheet(material, mrt);
    const targets = (context.textures ?? [null]).map(t => {
      let blend = materialBlending;
      if (t !== null && mrt !== null) {
        const blendMode = mrt.getBlendMode(t.name);
        if (blendMode.blending === MaterialBlending) blend = materialBlending;
        else if (blendMode.blending !== NoBlending) blend = fixBlend(u._getBlending(blendMode));
        else blend = undefined;
      }
      // a pass whose guides must describe the opaque surface (Quality marks the scene pass's MRT under ReSTIR, lighting.js offGBuffer): a blended draw that leaves the depth
      // to the surface behind leaves its guides too, only 'output' takes its colour
      const tintChannel = mrt?.opaqueGuides && (t?.name === 'f0' || t?.name === 'albedo' || t?.name === 'specularAlbedo');
      const sheetMask = sheet && tintChannel;
      if (material.isSheetFilter) {
        const multiply = { operation: 'add', srcFactor: 'zero', dstFactor: 'src' };
        const keep = { operation: 'add', srcFactor: 'zero', dstFactor: 'one' };
        const blend = tintChannel ? { color: keep, alpha: { ...multiply, dstFactor: 'src-alpha' } } : { color: multiply, alpha: keep };
        return { format: utils.getTextureFormatGPU(t), blend, writeMask: t.name === 'output' || tintChannel ? writeMask : 0 };
      }
      const skip = t !== null && t.name !== 'output' && !sheetMask && (sheet || (mrt?.opaqueGuides === true && offGBuffer(material)));
      if (sheetMask) {
        blend = {
          color: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' },
        };
      }
      if (sheet && t?.name === 'output') {
        const over = { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
        blend = { color: over, alpha: over };
      }
      return { format: t ? utils.getTextureFormatGPU(t) : utils.getPreferredCanvasFormat(), blend, writeMask: skip ? 0 : writeMask };
    });
    const depthFormat = context.depth ? utils.getCurrentDepthStencilFormat(context) : null;
    const rev = this.renderer.reversedDepthBuffer === true;
    let stencil;
    if (material.stencilWrite === true) {
      const face = {
        compare: u._getStencilCompare(material),
        failOp: u._getStencilOperation(material.stencilFail),
        depthFailOp: u._getStencilOperation(material.stencilZFail),
        passOp: u._getStencilOperation(material.stencilZPass),
      };
      stencil = {
        readMask: material.stencilFuncMask,
        writeMask: material.stencilWriteMask,
        ref: material.stencilRef ?? 0,
        front: face,
        back: face,
      };
    }
    const desc = {
      vs: this.get(pipeline.vertexProgram).id, fs: pipeline.fragmentProgram ? this.get(pipeline.fragmentProgram).id : null,
      vertexBuffers: this.attributeUtils.getVertexBufferLayout(ro), targets, depthFormat, sampleCount,
      depthWrite: material.depthWrite && !sheet, depthCompare: u._getDepthCompare(material),
      depthBias: material.polygonOffset ? (rev ? -material.polygonOffsetUnits : material.polygonOffsetUnits) : 0,
      depthBiasSlopeScale: material.polygonOffset ? (rev ? -material.polygonOffsetFactor : material.polygonOffsetFactor) : 0,
      alphaToCoverage: material.alphaToCoverage === true,
      stencil,
      primitive: u._getPrimitiveState(object, geometry, material),
    };
    this._submitPipeline(pipeline, pData, ro, desc, promises, scope);
  }
  createComputePipeline(pipeline, _bindings = null, promises = null) {
    const scope = this._compileScope;
    const pData = this._attachCompileScope(pipeline, scope);
    if (pData.pending && pData.pendingPromise) {
      if (Array.isArray(promises)) promises.push(pData.pendingPromise);
      return;
    }
    const failed = this.get(pipeline.computeProgram).failed;
    if (failed) return this._pipelineFailed(pipeline, failed, null, pipeline.computeProgram.name, scope);
    const csId = this.get(pipeline.computeProgram).id;
    this._submitPipeline(pipeline, pData, null, csId, promises, scope);
  }

  // Resident descriptors have no Three RenderObject or recoverable fallback.
  // Share dispatch, device generations, cancellation and timing counters.
  _residentPipeline(input, deferred=false) {
    const data={resident:true};
    const promises=deferred?[]:null;
    this._submitPipeline(null,data,true,input,promises,null);
    if (!data.pendingPromise) return data.pipeline;
    return data.pendingPromise.then(()=>{
      if (!data.pipeline) throw Error('Native pipeline retired during preparation');
      return data.pipeline;
    });
  }

  _submitPipeline(pipeline, data, ro, input, promises, scope) {
    const asyncCreate = ro ? native.createPipelineAsync : native.createComputePipelineAsync;
    const deferred = Array.isArray(promises) && typeof asyncCreate === 'function';
    const generation = deferred ? this.deviceGen : 0;
    // One submission per actual compiler invocation, shared owners never
    // re-enter here. Ready denotes a usable handle, not GPU completion.
    const work = this.pipelineWork;
    work.requested++;
    if (!deferred) work.synchronous++;
    const fail = error => {
      work.failed++;
      if (data.resident) throw error;
      if (isDeviceLost(error)) {
        for (const s of data.waitScopes) s.deviceLost = error;
        throw error;
      }
      this._pipelineFailed(pipeline, error, ro, ro ? '' : pipeline.computeProgram.name, scope);
    };
    // The addon validates descriptors synchronously, even for deferred compilation.
    let result;
    try {
      result = deferred ? asyncCreate.call(native, input) : ro ? native.createPipeline(input) : native.createComputePipeline(input);
    } catch (error) { return fail(error); }
    data.failedFault = null;
    if (!deferred) { data.pipeline = result; work.published++; return; }

    data.disposed = false;
    data.pending = true;
    data.requestFrame = this.renderer?.info?.frame ?? 0;
    this._pendingPipelines.add(data);
    const finish = made => {
      data.pending = false;
      data.pendingPromise = null;
      this._pendingPipelines.delete(data);
      if (generation && this.deviceGen !== generation) { work.discarded++; return false; }
      if (!data.disposed && !this._disposed) return true;
      work.discarded++;
      if (made !== undefined) {
        try { native.release(made); } catch { /* device already shut down */ }
      }
      return false;
    };
    const pending = result.then(
      made => {
        data.pendingOwners = null;
        if (finish(made)) {
          data.pipeline = made;
          work.published++;
          work.maxReadyFrames = Math.max(work.maxReadyFrames, (this.renderer?.info?.frame ?? 0) - data.requestFrame);
        }
      },
      error => {
        try { if (finish()) fail(error); }
        finally { data.pendingOwners = null; }
      },
    );
    data.pendingPromise = pending;
    promises.push(pending);
    if (scope) scope.promises.push(pending);
  }
  destroyPipeline(p) {
    const d = this.get(p);
    if (d.viewReaders) for (const reader of d.viewReaders) reader.invalidateResource(d);
    d.disposed = true;
    d.pendingOwners = null;
    if (d.pipeline !== undefined) {
      this._sync();
      native.release(d.pipeline);
      d.pipeline = undefined;
    }
    this.delete(p);
  }

  // ---- passes
  _target(ctx) {
    const samples = this.utils.getSampleCountRenderContext(ctx);
    if (ctx.textures !== null) {
      if (samples > 1) {
        const colors = ctx.textures.map(t => {
          const td = this.get(t);
          if (td.msaaId === undefined || td.msaaSamples !== samples) {
            if (td.msaaId !== undefined) native.release(td.msaaId);
            td.msaaId = native.createTexture(td.width, td.height, td.format, true, 1, { dimension: td.dimension, depth: td.depth, sampleCount: samples });
            td.msaaSamples = samples;
          }
          return td.msaaId;
        });
        const resolveColors = ctx.textures.map(t => this.get(t).id);
        let depth = null, resolveDepth = null;
        if (ctx.depth) {
          const dd = this.get(ctx.depthTexture);
          if (dd.msaaId === undefined || dd.msaaSamples !== samples) {
            if (dd.msaaId !== undefined) native.release(dd.msaaId);
            dd.msaaId = native.createTexture(dd.width, dd.height, dd.format, true, 1, { dimension: dd.dimension, depth: dd.depth, sampleCount: samples, clearDepth: this._farDepth() });
            dd.msaaSamples = samples;
          }
          depth = dd.msaaId;
          resolveDepth = dd.id;
        }
        return { colors, resolveColors, depth, resolveDepth };
      }
      return { colors: ctx.textures.map(t => this.get(t).id), resolveColors: null, depth: ctx.depth ? this.get(ctx.depthTexture).id : null, resolveDepth: null };
    }
    const w = ctx.width, h = ctx.height;
    if (!this._frame || this._frame.width !== w || this._frame.height !== h || this._frame.samples !== samples) {
      if (this._frame) {
        const previous = this._frame;
        this._frame = null;
        releaseFrame(previous);
      }
      const colorFmt = this.utils.getPreferredCanvasFormat();
      const depthFormat = this.utils.getCurrentDepthStencilFormat({ depth: true, depthTexture: null, stencil: ctx.stencil });
      const frame = { width: w, height: h, samples, color: null, msaaColor: null, depth: null };
      try {
        // These attachments outlive a graph. Present, subsequent views
        // and readback can use them after any intermediate submission.
        frame.color = native.createTexture(w, h, colorFmt, true, 1, { external: true });
        if (samples > 1) frame.msaaColor = native.createTexture(w, h, colorFmt, true, 1, { external: true, sampleCount: samples });
        frame.depth = native.createTexture(w, h, depthFormat, true, 1, { external: true, sampleCount: samples, clearDepth: this._farDepth() });
      } catch (error) {
        releaseFrame(frame);
        throw error;
      }
      this._frame = frame;
    }
    return {
      colors: [samples > 1 ? this._frame.msaaColor : this._frame.color],
      resolveColors: samples > 1 ? [this._frame.color] : null,
      depth: ctx.depth ? this._frame.depth : null,
    };
  }
  _ensureCameraIndexBufs(camera) {
    // The uniform stores only the eye index. All cameras on this backend can share it.
    const buffers = this._cameraIndexBufs;
    while (buffers.length < camera.cameras.length) {
      const index = new Uint32Array([buffers.length, 0, 0, 0]);
      buffers.push(uploadBuffer(native.createBuffer(index.byteLength, 'uniform'), index));
    }
    return buffers;
  }
  _passDesc(ctx, { clearColor = ctx.clearColor, clearDepth = ctx.clearDepth, clearStencil = ctx.clearStencil } = {}) {
    const { colors, resolveColors, depth, resolveDepth } = this._target(ctx);
    const c = ctx.clearColorValue ?? this.getClearColor();
    let clearColors = null;
    if (clearColor) {
      const mrt = this.renderer.getMRT();
      clearColors = colors.map((_, idx) => {
        const mrtClear = ctx.textures && mrt ? mrt.getClearColor(ctx.textures[idx]?.name) : null;
        if (mrtClear !== null && mrtClear !== undefined) return [mrtClear.r, mrtClear.g, mrtClear.b, mrtClear.a ?? 1];
        return idx === 0 ? [c.r, c.g, c.b, c.a] : [0, 0, 0, 1];
      });
    }
    const isArrayLayerCam = !!(ctx.camera?.isArrayCamera && ctx.camera.cameras.length > 0 && ((ctx.depthTexture?.image?.depth || 1) > 1 || (ctx.textures?.[0]?.image?.depth || 1) > 1));
    const vp = ctx.viewportValue;
    const useScissor = ctx.scissor ?? (ctx.renderTarget?.scissorTest === true);
    const sc = ctx.scissorValue ?? ctx.renderTarget?.scissor;
    return {
      isArrayLayerCam,
      desc: {
        colors, resolveColors, clearColors, depth, resolveDepth,
        clearDepth: clearDepth && depth !== null ? (ctx.clearDepthValue ?? this.renderer.getClearDepth()) : null,
        clearStencil: clearStencil && depth !== null ? (ctx.clearStencilValue ?? this.renderer.getClearStencil()) : null,
        clearSlices: isArrayLayerCam ? ctx.camera.cameras.length : 1,
        viewport: vp ? [vp.x, vp.y, vp.width, vp.height] : [0, 0, ctx.width, ctx.height],
        scissor: useScissor && sc ? [sc.x, sc.y, sc.width, sc.height] : null,
        mipLevel: ctx.activeMipmapLevel || 0,
        arraySlice: ctx.activeCubeFace || 0,
      },
    };
  }
  beginRender(ctx) {
    const pipe = this.renderer._nativeDrawing;
    pipe?.written(ctx.depthTexture ?? ctx.renderTarget?.depthTexture);
    if (ctx.textures) for (const t of ctx.textures) pipe?.written(t);
    this._sync();
    if (ctx.camera?.isArrayCamera && ctx.camera.cameras.length > 0) this._ensureCameraIndexBufs(ctx.camera);
    const ctxData = this.get(ctx);
    ctxData.occIndex = 0;
    ctxData.occObjects = [];
    const { desc, isArrayLayerCam } = this._passDesc(ctx);
    this._observePass?.(ctx, desc);
    ctxData.isArrayLayerCam = isArrayLayerCam;
    if (this._markers) native.debugMarker(`pass ${ctx.renderTarget?.texture?.name || (ctx.renderTarget ? 'rt' : 'canvas')} ${ctx.width}x${ctx.height}`);
    desc.name = ctx.renderTarget?.name || ctx.renderTarget?.texture?.name || (ctx.renderTarget ? 'rt' : 'canvas');
    desc.nativeView = this.renderer._nativeView ?? 0;
    const entry = this.renderer._shadowEntry;
    // A secondary view can skip a future pass only after the graph
    // confirms that this target has independent, persistent storage.
    const history = desc.nativeView === 3 ? pipe?.secondary?.depth.get(ctx.depthTexture) :
      desc.nativeView === 4 && ctx.textures?.length === 1 ? pipe?.secondary?.targets.get(ctx.textures[0]) : null;
    if (desc.nativeView === 4 && history) desc.retainColor = true;
    if ((entry || history) && desc.nativeView === 3 && (!entry || entry.depthId === desc.depth) && desc.clearDepth !== null && !desc.scissor) {
      // Three may request a stencil clear even for a pure depth attachment.
      // Never discard an actual stencil plane or retain a partial viewport.
      const format = ctx.depthTexture && this.get(ctx.depthTexture).format;
      if (format === 'depth24plus' || format === 'depth32float' || format === 'depth16unorm') {
        desc.clearStencil = null;
        desc.retainDepth = true;
        if (entry?.region) desc.depthRegions = entry.region.rects;
      }
    }
    const retained = native.beginPass(desc);
    if (history) history.accepted = retained === true;
    if (entry) {
      entry.accepted = retained === true;
      entry.active = entry.accepted && !!desc.depthRegions;
    }
    this._passDepth++;
  }
  finishRender(ctx) {
    const ctxData = ctx ? this.get(ctx) : null;
    const occCount = ctxData?.occIndex || 0;
    try {
      this._stream.flush(true);   // 剩下的命令随 endPass 一起过界
    } finally {
      if (this._passDepth > 0) this._passDepth--;
    }
    if (occCount > 0) {
      const vis = native.resolveOcclusionQueries(occCount);
      const occSet = new Set();
      for (let i = 0; i < occCount; i++) {
        if (vis[i] === 0) occSet.add(ctxData.occObjects[i]);
      }
      ctxData.occluded = occSet;
    }
    if (ctx?.textures !== null && ctx?.textures !== undefined) {
      for (let i = 0; i < ctx.textures.length; i++) {
        const t = ctx.textures[i];
        if (t.generateMipmaps === true && t.mipmapsAutoUpdate === true) {
          this.generateMipmaps(t);
        }
      }
    }
  }
  clear(color, depth, stencil, renderTargetContext = null) {
    const pipe = this.renderer._nativeDrawing;
    if (depth) pipe?.written(renderTargetContext?.depthTexture ?? renderTargetContext?.renderTarget?.depthTexture);
    if (color && renderTargetContext?.textures) for (const t of renderTargetContext.textures) pipe?.written(t);
    this._sync();
    let ctx = renderTargetContext;
    if (ctx === null) {
      const size = this.getDrawingBufferSize();
      const ct = this.renderer._canvasTarget;
      ctx = {
        textures: null, width: size.x, height: size.y,
        depth: this.renderer.depth, stencil: this.renderer.stencil, sampleCount: this.renderer.samples,
        clearColorValue: this.getClearColor(),
        clearDepthValue: this.renderer.getClearDepth(),
        clearStencilValue: this.renderer.getClearStencil(),
        scissor: ct?.scissorTest === true,
        scissorValue: ct?.scissor,
      };
    }
    const { desc } = this._passDesc(ctx, { clearColor: !!color, clearDepth: !!depth, clearStencil: !!stencil });
    native.beginPass(desc);
    native.endPass();
  }
  setScissorTest() {}
  getClearColor() { return super.getClearColor(); }

  // bind group 句柄数组（每组 Uint32Array）收进复用的数组，交给命令流拼接
  _collectGroups(bindGroups) {
    const out = this._groupScratch;
    out.length = bindGroups.length;
    for (let i = 0; i < bindGroups.length; i++) out[i] = this._getBindGroup(bindGroups[i]).ids;
    return out;
  }
  _collectVbs(vbs) {
    const out = this._vbScratch;
    out.length = vbs.length;
    for (let k = 0; k < vbs.length; k++) out[k] = this.get(vbs[k]).id;
    return out;
  }

  _emitDraw(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, count, instanceCount, first, firstInstance, hasFirstInst, arraySlice, hasSlice, vp, overrideGroup, overrideId) {
    const flags = indexFlags | (hasSlice ? DRAW_SLICE : 0) | (hasFirstInst ? DRAW_FIRST_INSTANCE : 0);
    const overrideIdx = overrideGroup ? bindGroups.indexOf(overrideGroup) : -1;
    this._stream.draw(flags, psoId, count, instanceCount, first, firstInstance, arraySlice, indexBuf, vp ?? null,
      this._collectVbs(vbs), vbs.length, this._collectGroups(bindGroups), bindCount, overrideIdx, overrideId);
  }

  _emitDrawIndirect(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, indirectBuffer, indirectOffset) {
    this._stream.drawIndirect(indexFlags, psoId, indirectBuffer, indirectOffset, indexBuf,
      this._collectVbs(vbs), vbs.length, this._collectGroups(bindGroups), bindCount);
  }

  draw(ro, info) {
    if (this._passDepth === 0) throw codedError('native-outside-pass', 'draw outside render pass');
    const params = ro.getDrawParameters();
    if (params === null) return;
    const psoId = this._pipelineForUse(ro.pipeline, ro);
    if (psoId === undefined) return;   // its pipeline failed (shaderFaults): nothing to draw it with until the fault exit swaps the material
    const vbs = ro.getVertexBuffers();
    const index = ro.getIndex();
    const indexBuf = index ? this.get(index).id : 0;
    const indexFlags = index ? (indexFormat(index.array) === 'uint16' ? DRAW_INDEXED | DRAW_INDEX16 : DRAW_INDEXED) : 0;
    const bindGroups = ro.getBindings();
    let bindCount = 0;
    for (let i = 0; i < bindGroups.length; i++) bindCount += bindGroups[i].bindings.length;

    if (ro.object.isBatchedMesh) {
      const obj = ro.object;
      const starts = obj._mergedDrawStarts;
      const counts = obj._mergedDrawCounts;
      const instanceCounts = obj._mergedDrawInstanceCounts;
      const drawCount = obj._mergedDrawCount;
      const bpe = obj._multiDrawBytesPerElement || 1;
      let firstInstance = 0;
      for (let i = 0; i < drawCount; i++) {
        const ic = instanceCounts[i];
        const first = index ? Math.floor(starts[i] / bpe) : starts[i];
        this._emitDraw(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, counts[i], ic, first, firstInstance, true, 0, false, null, null, 0);
        info.update(obj, counts[i], ic);
        firstInstance += ic;
      }
      return;
    }

    const { vertexCount, instanceCount, firstVertex } = params;
    if (ro.camera.isArrayCamera && ro.camera.cameras.length > 0) {
      const cameras = ro.camera.cameras;
      const indexBufs = this._ensureCameraIndexBufs(ro.camera);
      const cameraIndex = ro.getBindingGroup('cameraIndex');
      const rt = ro.context.renderTarget;
      const pr = (rt === null || rt.isPostProcessingRenderTarget === true) ? this.renderer.getPixelRatio() : 1;
      const frustumArray = ro.context.frustumArray;
      const ctxData = this.get(ro.context);
      const useArraySlice = !!ctxData.isArrayLayerCam;
      const vpScratch = { x: 0, y: 0, z: 0, w: 0 };
      for (let i = 0; i < cameras.length; i++) {
        const sub = cameras[i];
        if (!ro.object.layers.test(sub.layers)) continue;
        if (ro.camera.perCameraFrustumCulled !== false && ro.object.frustumCulled !== false && !ro.object.intersectsFrustum(frustumArray.getFrustum(i))) continue;
        let vp = null;
        if (sub.viewport) {
          vpScratch.x = Math.floor(sub.viewport.x * pr);
          vpScratch.y = Math.floor(sub.viewport.y * pr);
          vpScratch.z = Math.floor(sub.viewport.width * pr);
          vpScratch.w = Math.floor(sub.viewport.height * pr);
          vp = vpScratch;
        }
        this._emitDraw(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, vertexCount, instanceCount, firstVertex, 0, false, useArraySlice ? i : 0, useArraySlice, vp, cameraIndex, indexBufs[i]);
        info.update(ro.object, vertexCount, instanceCount);
      }
      return;
    }

    const ctxData = this.get(ro.context);
    let occIdx = -1;
    if (ro.object.occlusionTest === true && ctxData.occIndex < 1024) {
      occIdx = ctxData.occIndex++;
      ctxData.occObjects[occIdx] = ro.object;
      this._stream.beginOcclusion(occIdx);
    }
    const indirect = ro.getIndirect();
    if (indirect !== null) {
      const indirectBuffer = this.get(indirect).id;
      const off = ro.getIndirectOffset();
      if (Array.isArray(off)) {
        for (let i = 0; i < off.length; i++) {
          this._emitDrawIndirect(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, indirectBuffer, off[i]);
        }
      } else {
        this._emitDrawIndirect(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, indirectBuffer, off);
      }
      if (occIdx >= 0) {
        this._stream.endOcclusion(occIdx);
      }
      return;
    }
    const range = instanceRange(ro, vertexCount, instanceCount);
    const drawn = range?.count ?? instanceCount, start = range?.first ?? 0;
    const table = this.renderer.records;
    if (occIdx < 0 && table?.enabled && this.renderer._nativeDrawing?.policy?.replay !== false && !table.probe && !this._stream.step) {
      this._lastPacket = this._stream.direct(this.get(ro), indexFlags, psoId, vertexCount, drawn, firstVertex,
        start, indexBuf, this._collectVbs(vbs), this._collectGroups(bindGroups), bindCount, range);
      this._lastDrawRo = ro;
    } else {
      // The independent Three path also supplies the probe's reference DRAW.
      const from = this._stream.pos;
      this._emitDraw(psoId, vbs, indexBuf, indexFlags, bindGroups, bindCount, vertexCount, drawn, firstVertex, start, start !== 0, 0, false, null, null, 0);
      if (occIdx < 0 && table?.probe && this._stream.pos > from) {
        const len = this._stream.pos - from;
        if (this._lastDrawWords.length < len) this._lastDrawWords = new Uint32Array(len * 2);
        this._lastDrawWords.set(this._stream.u32.subarray(from, this._stream.pos));
        this._lastDrawLen = len;
        this._lastPacket = null;
        this._lastDrawRo = ro;
      } else if (occIdx < 0 && !this._stream.step && !table?.probe) {
        // A reference draw can confirm an existing layout, never create
        // one. Compare the actual handles collected for the ordinary DRAW.
        const prior = this.get(ro).drawPacket;
        if (prior && matchesDraw(prior.draw, indexFlags, psoId, vertexCount, firstVertex, indexBuf,
            this._vbScratch, this._groupScratch, bindCount)) {
          this._lastPacket = prior;
          this._lastDrawRo = ro;
        }
      }
    }
    if (occIdx >= 0) {
      this._stream.endOcclusion(occIdx);
    }
    if (range) finishRange(range, ro.renderer, info, ro.object, vertexCount, instanceCount);
    else if (drawn > 0) info.update(ro.object, vertexCount, drawn);
  }

  beginCompute(computeNodes) {
    // The failed group may have an unsubmitted suffix. Keep earlier commands outside it.
    if (this._stream.pos) this._stream.flush();
    const first = Array.isArray(computeNodes) ? computeNodes[0] : computeNodes;
    const name = typeof first?.name === 'string' && first.name ? first.name : 'compute';   // 注意 node.label 是个已弃用的方法，不是名字
    const token = native.beginNode(Array.isArray(computeNodes) && computeNodes.length > 1 ? `${name} +${computeNodes.length - 1}` : name, true);
    this._computeScope = { token, passes: this._passDepth, parent: this._computeScope };
  }
  compute(computeGroup, computeNode, bindings, pipeline, dispatchSize = null) {
    if (dispatchSize === null) dispatchSize = computeNode.dispatchSize || computeNode.count;
    const indirect = dispatchSize?.isIndirectStorageBufferAttribute ? dispatchSize : null;
    const indirectId = indirect ? this.get(indirect).id : undefined;
    // 0,0,0 tells the shader the counts are in the argument buffer (HLSLNodeBuilder: numWorkgroups); a direct dispatch is never 0 wide and still runs
    if (indirectId !== undefined) dispatchSize = [0, 0, 0];
    if (typeof dispatchSize === 'number') {
      const count = dispatchSize;
      const data = this.get(computeNode);
      if (data.dispatchSize === undefined || data.count !== count) {
        data.count = count;
        const wg = computeNode.workgroupSize;
        let size = wg[0];
        for (let i = 1; i < wg.length; i++) size *= wg[i];
        const dispatchCount = Math.ceil(count / size);
        const maxDim = this.device.limits.maxComputeWorkgroupsPerDimension;
        data.dispatchSize = dispatchCount > maxDim
          ? [maxDim, Math.ceil(dispatchCount / maxDim), 1]
          : [dispatchCount, 1, 1];
      }
      dispatchSize = data.dispatchSize;
    }
    const psoId = this._pipelineForUse(pipeline);
    if (psoId === undefined) {
      // Propagate through NativeRenderer's existing compute-group abort.
      // Nested effects have their own group and retain fault isolation.
      if (this._requiredCompute === computeGroup && computeGroup != null) {
        const data = this.get(pipeline);
        throw data.failedFault ?? codedError('data-world-gpu',
          `Cannot dispatch compute '${computeNode.name || computeNode.id}': pipeline is ${data.pending ? 'pending' : 'unavailable'}`);
      }
      return;
    }
    let total = 0;
    for (let i = 0; i < bindings.length; i++) total += bindings[i].bindings.length;
    if (this._markers) {
      this._sync(); // DRED can be on without single stepping. Keep the preceding dispatch before this marker.
      native.debugMarker(`compute ${computeNode.name || computeNode.id}`, true);
    }
    const groups = this._collectGroups(bindings);
    if (indirect) {
      // the argument buffer's read-only view, one slot after the shader's own bindings: the shader reads the real group counts from it
      const d = this.get(indirect);
      groups.push(d.argsSlot ??= new Uint32Array([this._storageView(indirect, { readOnly: true, elemStride: 4 })]));
      total++;
    }
    this._stream.dispatch(
      psoId,
      dispatchSize[0], indirect ? 0 : dispatchSize[1] || 1, indirect ? 0 : dispatchSize[2] || 1,
      indirectId ?? 0, groups, total,
    );
  }
  finishCompute() {
    this._sync();   // 这一组的 dispatch 先执行完，节点才结束
    native.endNode();
    this._computeScope = this._computeScope.parent;
  }
  _abortCompute() {
    const scope = this._computeScope;
    if (this._stream.pos) this._stream.discard();
    this._computeScope = scope.parent;
    try {
      if (native.abortNode) native.abortNode(scope.token);
      else native.endNode(); // Older addons can only close the already decoded prefix.
    } catch { /* preserve the original compute failure */ }
  }
  isOccluded(renderContext, object) {
    const ctxData = this.get(renderContext);
    return !!(ctxData.occluded && ctxData.occluded.has(object));
  }
  /** 最近读到的一帧的整帧 GPU 毫秒（约 2 帧前的结果，不等 GPU）；还没有则 null */
  get gpuMs() { return native.frameGpuMs(); }
  /** describe().frame：这一帧的 pass 表（读写、GPU 时间）、显存、同步次数 */

  /** Present the default framebuffer to the swapchain (windowed mode only) */
  present(vsync) {
    if (!this._frame) throw codedError('native-before-first-render', 'present called before first render');
    native.present(this._frame.color, vsync, this.windowId);
  }
  /** The shot tool: RGBA8 pixels of the default framebuffer */
  readFramebuffer() {
    if (!this._frame) throw codedError('native-before-first-render', 'readFramebuffer called before first render');
    requireUiCapture();
    return native.readTexture(this._frame.color, this._frame.width, this._frame.height, { compositeUI: true });
  }
}
