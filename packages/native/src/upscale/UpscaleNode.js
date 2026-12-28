// Temporal upscaling TSL node (AMD FidelityFX FSR 3 + NVIDIA Streamline DLSS) for three.js PostProcessing / RenderPipeline.
// Mirrors three's TRAANode: delegates internal resolution to PassNode.setResolutionScale(), MRT velocity to VelocityNode,
// and Halton camera jitter to a temporary camera crop via OnBeforeRenderPipeline / OnAfterRenderPipeline.
import Node from 'three/src/nodes/core/Node.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';
import { HalfFloatType, FloatType, RGBAFormat } from 'three/src/constants.js';
import { DataTexture } from 'three/src/textures/DataTexture.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Matrix4 } from 'three/src/math/Matrix4.js';
import { RenderTarget } from 'three/src/core/RenderTarget.js';
import { passTexture, mrt, output, velocity, OnBeforeRenderPipeline, OnAfterRenderPipeline } from 'three/tsl';
import { slFrameConstants, isCameraCut, verticalFov } from '../slCamera.js';
import { getRtFeature } from '../gi/registry.js';
import { ensureNativeRt } from '../gi/rtLoader.js';
import { haltonSequence } from 'three/addons/math/Halton.js';
import { codedError } from '../../../engine/core/base/errorHints.js';

export const QUALITY_RATIOS = Object.freeze({
  native: 1,
  quality: 1.5,
  balanced: 1.7,
  performance: 2.0,
});

function qualityRatio(name) {
  if (typeof name !== 'string' || !Object.hasOwn(QUALITY_RATIOS, name)) {
    throw codedError('native-upscale-quality', `expected native, quality, balanced or performance, got '${String(name)}'`);
  }
  return QUALITY_RATIOS[name];
}

// Pipeline replacement may retire the previous owner or roll back the new one.
const lodOwners = new WeakMap();

/** The scene pass outputs the upscaler needs (colour + velocity, or the Ray Reconstruction guides), plus the caller's own `extra` outputs.
 *  The caller sets them on its scene pass (Quality, bin/shot.mjs, bin/uplag.mjs): upscale() does not set an MRT itself. */
export function upscaleMRT(mode, extra = {}) {
  if (mode === 'dlss-rr') {
    ensureNativeRt('dlss-rr');
    return getRtFeature('rrGuides').rrGuideMRT(extra);
  }
  return mrt({ output, velocity, ...extra });
}

const _haltonOffsets = haltonSequence(2, 3, 32);
const _size = new Vector2();
const _viewToWorld = new Matrix4();

const DEFAULT_FRAME_MS = 1000 / 60;

/** Render size of a preset at a display size: PassNode.setResolutionScale(1 / ratio) floors width * scale, and the camera view offset and the prebuilt DLSS sizes must match it exactly. */
export const renderSizeOf = (ratio, w, h) => [Math.max(1, Math.floor(w * (1 / ratio))), Math.max(1, Math.floor(h * (1 / ratio)))];

export class UpscaleNode extends Node {
  static get type() { return 'UpscaleNode'; }

  /** @param {{mode?: string, quality?: string, color?: object, prebuild?: string[], exposure?: object | number}} opts prebuild: the presets the caller will switch between (Quality passes its ladder's), whose DLSS features are built on the first frame instead of mid-game;
   *  exposure: what the caller multiplies the upscaled picture by afterwards, handed to DLSS / FSR 3 as their exposure input in place of their own auto exposure (the
   *  meaning they give it, with the SDK sources: addon/upscale_dlss.cpp, addon/upscale_fsr3.cpp). A 1x1 texture node read in its first channel (Quality hands in the
   *  engine's metered exposure, exposureCore.js) or a constant multiplier; default 1, the caller applies none. DLSS-RR takes no exposure input and ignores it. */
  constructor(passNode, { mode = 'fsr3', quality = 'quality', color = null, prebuild = [], exposure = 1 } = {}) {
    super('vec4');
    if (mode !== 'fsr3' && mode !== 'dlss' && mode !== 'dlss-rr') {
      throw codedError('native-upscale-mode', `expected 'fsr3', 'dlss' or 'dlss-rr', got '${mode}'`);
    }
    this.ratio = qualityRatio(quality);
    this._prebuild = prebuild.map(qualityRatio);
    this.isUpscaleNode = true;
    this.updateBeforeType = NodeUpdateType.FRAME;
    this.passNode = passNode;
    // color: 场景色之后、放大之前的合成节点（AO / SSGI 在渲染分辨率合成进去）；没有就直接放大场景通道的 output。场景通道的 MRT 由调用方预先设好（upscaleMRT）
    this.colorNode = color;
    this.mode = mode;
    this.quality = quality;
    if (exposure?.isTextureNode) this.exposureNode = exposure;
    else if (typeof exposure === 'number' && exposure > 0) {
      // a constant still reaches the upscaler as a texture: neither SDK takes the exposure as a plain number
      this.exposureNode = null;
      this._exposureConst = new DataTexture(new Float32Array([exposure, 0, 0, 1]), 1, 1, RGBAFormat, FloatType);
      this._exposureConst.needsUpdate = true;
    } else throw codedError('native-upscale-exposure', `expected a 1x1 texture node or a multiplier > 0, got ${exposure?.constructor?.name ?? JSON.stringify(exposure)}`);

    this._jitterIndex = 0;
    this._warmed = false;   // the first dispatch builds the features of every preset in `prebuild` (see updateBefore)
    this._jitterX = 0;
    this._jitterY = 0;
    this._reset = true;

    this._originalProjectionMatrix = new Matrix4();
    this._sampleCamera = null;
    this._sampleView = { enabled: true, fullWidth: 1, fullHeight: 1, offsetX: 0, offsetY: 0, width: 1, height: 1 };
    this._originalView = null;
    this._velocityNode = null;
    this._camPose = { has: false, pos: new Vector3(), fwd: new Vector3() };
    this._tmpPos = new Vector3();
    this._tmpFwd = new Vector3();

    this._outputTarget = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
    this._outputTarget.texture.name = 'UpscaleNode.output';
    this._textureNode = passTexture(this, this._outputTarget.texture);
  }

  getTextureNode() { return this._textureNode; }

  /** This frame's camera jitter in render pixels (what the upscaler was told); frame generation passes the same to Streamline. */
  get jitter() { return [this._jitterX, this._jitterY]; }

  /** Switch quality preset at runtime (render resolution only: no shader change). The pass resizes on its next update; the upscaler restarts its history. */
  setQuality(quality) {
    const ratio = qualityRatio(quality);
    if (quality === this.quality) return;
    this.quality = quality;
    this.ratio = ratio;
    this.passNode.setResolutionScale(1 / this.ratio);
    this._applyLodBias();
    this._reset = true;
  }

  /** The scene is drawn at 1 / ratio of the display size: without a negative texture LOD bias every material texture (normal maps first) is read from mips chosen for the
   *  lower resolution, and no upscaler can bring back detail the samples never held. NVIDIA / AMD guides: log2(render / display) - 1, so the jittered samples of several
   *  frames fill the display's texel density. Follows the ratio: the backend re-picks every sampler when it changes. */
  _applyLodBias() {
    const backend = this._backend;
    if (lodOwners.get(backend)?.nodes.at(-1) === this) backend.textureLodBias = -Math.log2(this.ratio) - 1;
  }

  _releaseBackend() {
    const backend = this._backend;
    if (!backend) return;
    this._backend = null;
    const owners = lodOwners.get(backend);
    if (owners) {
      owners.nodes.splice(owners.nodes.indexOf(this), 1);
      if (owners.nodes.length) owners.nodes.at(-1)._applyLodBias();
      else {
        lodOwners.delete(backend);
        backend.textureLodBias = owners.initial;
      }
    }
    if (this._warmed) {
      this._warmed = false;
      backend.upscaleOwners?.delete(this.id);
      backend.native?.releaseUpscaleOwner(this.id);
    }
  }

  /** Drop the temporal history on the next dispatch (Quality calls it when the lighting jumped: a light switched, the sun moved at once), so the old light does not linger. */
  resetHistory() { this._reset = true; }

  setViewOffset(width, height) {
    if (this._sampleCamera) this.clearViewOffset();
    const camera = this.passNode.camera;
    this._sampleCamera = camera;
    this._originalView = camera.view;
    camera.updateProjectionMatrix();
    this._originalProjectionMatrix.copy(camera.projectionMatrix);
    if (this._velocityNode) this._velocityNode.setProjectionMatrix(this._originalProjectionMatrix);

    const [renderW, renderH] = renderSizeOf(this.ratio, width, height);
    const jitter = _haltonOffsets[this._jitterIndex];
    const ox = jitter[0] - 0.5;
    const oy = jitter[1] - 0.5;
    this._jitterX = -ox;
    this._jitterY = -oy;

    // setViewOffset would overwrite the lens aspect with the rounded render size.
    // A subpixel step is relative to the project's visible crop, not the full sensor.
    const v = this._sampleView;
    const crop = camera.view?.enabled ? camera.view : null;
    v.fullWidth = crop?.fullWidth ?? renderW;
    v.fullHeight = crop?.fullHeight ?? renderH;
    v.width = crop?.width ?? renderW;
    v.height = crop?.height ?? renderH;
    v.offsetX = (crop?.offsetX ?? 0) + ox * v.width / renderW;
    v.offsetY = (crop?.offsetY ?? 0) + oy * v.height / renderH;
    camera.view = v;
    camera.updateProjectionMatrix();
  }

  clearViewOffset() {
    const camera = this._sampleCamera;
    if (!camera) return;
    this._sampleCamera = null;
    camera.view = this._originalView;
    this._originalView = null;
    camera.updateProjectionMatrix();
    if (this._velocityNode) this._velocityNode.setProjectionMatrix(null);
    this._jitterIndex = (this._jitterIndex + 1) % _haltonOffsets.length;
  }

  setup(builder) {
    const { renderer } = builder;
    if (!this.passNode.getMRT()) throw codedError('native-upscale-mrt', 'upscale() needs the scene pass MRT set by the caller (upscaleMRT(mode, extra), see UpscaleNode.js)');
    if (this.mode === 'dlss-rr') {
      ensureNativeRt('dlss-rr');
      for (const name of getRtFeature('rrGuides').RR_GUIDES) {
        if (!this.passNode.getMRT().has(name)) throw codedError('native-upscale-mrt', `dlss-rr needs MRT output '${name}' on the scene pass (see upscale/rrGuides.js)`);
        this.passNode.getTextureNode(name).build(builder);
      }
    }

    this.passNode.setResolutionScale(1 / this.ratio);
    this._velocityNode = builder.context.velocity !== undefined ? builder.context.velocity : velocity;

    // Build pass outputs so PassNode.updateBefore() runs before UpscaleNode.updateBefore()
    this.passNode.getTextureNode('output').build(builder);
    this.passNode.getTextureNode('depth').build(builder);
    this.passNode.getTextureNode('velocity').build(builder);
    this.colorNode?.build(builder);   // 合成通道排在场景通道之后、本节点之前更新
    // 曝光贴图同样在本节点之前更新：自动曝光在放大前量完这一帧，放大器拿到的就是画面随后乘上的那个值，而不是上一帧的
    this.exposureNode?.build(builder);

    if (builder.renderPipeline && !builder.context.renderPipelineState.viewOffsetOwner) {
      builder.context.renderPipelineState.viewOffsetOwner = this;
      OnBeforeRenderPipeline(() => {
        const size = renderer.getDrawingBufferSize(_size);
        this.setViewOffset(size.width, size.height);
      });
      OnAfterRenderPipeline(() => {
        this.clearViewOffset();
      });
    }

    const { backend } = renderer;
    if (backend !== this._backend) {
      this._releaseBackend();
      this._backend = backend;
      if (backend?.textureLodBias !== undefined) {
        const owners = lodOwners.get(backend) ?? { initial: backend.textureLodBias, nodes: [] };
        owners.nodes.push(this);
        lodOwners.set(backend, owners);
        this._applyLodBias();
      }
    }
    return this._textureNode;
  }

  updateBefore(frame) {
    const { renderer } = frame;
    if (!renderer?.backend?.isNativeBackend) {
      throw codedError('native-upscale-backend', 'UpscaleNode requires NativeBackend');
    }
    const backend = renderer.backend;
    const feature = this.mode === 'dlss-rr' ? 'dlssRR' : this.mode;
    let info = renderer.info?.upscale ?? backend.upscaleInfo;
    if (info?.[feature] === 'unknown') info = backend.probeUpscale({ [feature]: true });
    if (info?.[feature] !== true) {
      throw codedError(`native-${this.mode}-unsupported`, `adapter "${backend.adapter}" (${info?.reason || 'not supported'})`);
    }
    const size = renderer.getDrawingBufferSize(_size);
    const displayW = size.width;
    const displayH = size.height;

    const resized = this._outputTarget.width !== displayW || this._outputTarget.height !== displayH;
    if (resized) {
      this._outputTarget.setSize(displayW, displayH);
      this._reset = true;
    }
    // Ensure output GPU texture exists at display resolution before native compute dispatch
    renderer.initRenderTarget(this._outputTarget);

    const colorTex = this.colorNode ? this.colorNode.value : this.passNode.getTexture('output');
    const depthTex = this.passNode.getTexture('depth');
    const velTex = this.passNode.getTexture('velocity');
    const outTex = this._outputTarget.texture;

    const renderW = depthTex.width;   // 渲染分辨率以场景通道的深度为准（合成目标按同一比例取整）
    const renderH = depthTex.height;
    const colorId = backend.get(colorTex).id;
    const depthId = backend.get(depthTex).id;
    const velId = backend.get(velTex).id;
    const outId = backend.get(outTex).id;

    let expTex = this.exposureNode?.value;
    if (!expTex) { expTex = this._exposureConst; if (!backend.has(expTex)) renderer.initTexture(expTex); }
    const exposureId = backend.get(expTex).id;

    const camera = this.passNode.camera;
    // A newly compiled pipeline may register its before callback after this frame began.
    if (!this._sampleCamera) {
      this._originalProjectionMatrix.copy(camera.projectionMatrix);
      this._jitterX = this._jitterY = 0;
    }

    if (this.mode === 'fsr3') {
      // 帧间隔取 three 节点帧的 deltaTime（beginFrame/动画循环每帧推进，唯一来源）；第一帧（reset，没有上一帧）用 60fps 默认，
      // 钳到 [1,100] ms 防暂停/断点后一帧超大 dt 把时域累积冲掉。DLSS 的 Streamline 常量里没有帧时间，无需处理。
      camera.getWorldPosition(this._tmpPos);
      camera.getWorldDirection(this._tmpFwd);
      const reset = isCameraCut(this._camPose, this._tmpPos, this._tmpFwd) || this._reset;
      const frameTimeMs = reset ? DEFAULT_FRAME_MS : Math.min(100, Math.max(1, frame.deltaTime * 1000));
      backend.native.upscaleFsr3({
        color: colorId, depth: depthId, velocity: velId, output: outId, exposure: exposureId,
        renderWidth: renderW, renderHeight: renderH,
        displayWidth: displayW, displayHeight: displayH,
        owner: this.id,   // one FSR3 context (history) per owner, like DLSS
        jitterX: this._jitterX, jitterY: this._jitterY,
        near: camera.near, far: camera.far, fovY: verticalFov(this._originalProjectionMatrix),
        depthInverted: renderer.reversedDepthBuffer === true,   // FSR 按此建上下文（FFX_UPSCALE_ENABLE_DEPTH_INVERTED）：深度方向跟渲染器
        frameTimeMs,
        reset,
      });
    } else {
      // Camera history is local to this renderer. Streamline owns the shared device's frame sequence.
      const sl = slFrameConstants(renderer, camera, this._originalProjectionMatrix, this.jitter, this._reset);

      backend.native.upscaleDlss({
        color: colorId, depth: depthId, velocity: velId, output: outId,
        ...(this.mode === 'dlss' ? { exposure: exposureId } : {}),
        renderWidth: renderW, renderHeight: renderH,
        displayWidth: displayW, displayHeight: displayH,
        frameIndex: renderer.info.frame,   // compatibility with addons that require an explicit index
        owner: this.id,   // DLSS keeps its history per (owner, render size): two pipelines of the same size must not share one
        // first frame: build the features of the presets the caller will switch between now (DLSS keeps one per render size, ~0.1-0.5 s each to build),
        // so a later setQuality does not build one mid-game. Not on a resize: that already builds the new size's feature, warming the rest there would multiply the resize hitch
        ...(!this._warmed ? { warm: this._prebuild.map(ratio => renderSizeOf(ratio, displayW, displayH)) } : {}),
        ...(this.mode === 'dlss-rr' ? {
          albedo: backend.get(this.passNode.getTexture('albedo')).id,
          specularAlbedo: backend.get(this.passNode.getTexture('specularAlbedo')).id,
          normalRoughness: backend.get(this.passNode.getTexture('normalRoughness')).id,
          worldToCameraView: Array.from(camera.matrixWorldInverse.elements),
          cameraViewToWorld: Array.from(_viewToWorld.copy(camera.matrixWorldInverse).invert().elements),
        } : {}),
        ...sl,
      });
    }

    this._reset = false;
    this._warmed = true;
    backend.upscaleOwners.add(this.id);
  }

  dispose() {
    this.clearViewOffset();
    super.dispose();
    // the native upscalers keep per-owner state (DLSS viewports and features, the FSR3 context): free what this node made
    this._releaseBackend();
    this._outputTarget.dispose();
    this._exposureConst?.dispose();
  }
}

export const upscale = (passNode, options) => new UpscaleNode(passNode, options);
