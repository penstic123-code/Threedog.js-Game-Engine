// NVIDIA DLSS Frame Generation + Reflex facade (engine.frameGen) over Streamline SDK.
// 帧生成没有自己的管线：画面照常由画质管线（engine.quality）画，帧生成只在画完之后给 SL 打标签，深度和速度取自那条管线的场景 pass，
// 所以开着帧生成 AO、GI、超分也都在。打标签是渲染图里的一个原生节点（addon/framegen.cpp 的 framegen-tags），describe().frame 里能看到它读谁。
// 游戏自己画（engine.draw）时，把它的场景 pass 交给 enable({ scenePass })。
import { native } from './addon.js';
import { slFrameConstants } from './slCamera.js';
import { codedError } from '../../engine/core/base/errorHints.js';

export class NativeFrameGen {
  constructor(engine) {
    this._engine = engine;
    this._enabled = false;
    this._reflex = false;
    this._frames = 1;
    this._width = 0;
    this._height = 0;
    this._scenePass = null;   // 游戏交过来的场景 pass（engine.draw 时）；否则用画质管线的
    this._mvecW = 0;          // 交给 SL 的深度 / 速度尺寸：超分换档时跟着变
    this._mvecH = 0;
    this._reset = true;
  }

  get active() { return this._enabled || this._reflex; }
  get enabled() { return this._enabled; }

  describe({ probe = false } = {}) {
    const q = native.queryFrameGen(!!probe);
    return {
      supported: q.supported,
      probed: !!q.probed,
      requiresRestart: !!q.requiresRestart,
      reason: q.reason,
      adapter: q.adapter,
      hasSwapChain: q.hasSwapChain,
      enabled: q.enabled,
      frames: q.frames,
      maxFrames: q.maxFrames,
      reflex: q.reflex,
      reflexAvailable: q.reflexAvailable,
      status: q.status,
      statusCode: q.statusCode,
      presentedFrames: q.presentedFrames,
      vramMB: +q.vramMB.toFixed(1),
    };
  }

  enable({ frames = 2, scenePass = null } = {}) {
    const e = this._engine;
    const res = native.setFrameGen({
      enabled: true,
      frames,
      width: e.width,
      height: e.height,
    });
    this._scenePass = scenePass;
    this._mvecW = e.width;
    this._mvecH = e.height;
    this._enabled = true;
    this._reflex = res.reflex;
    this._frames = res.frames;
    this._width = e.width;
    this._height = e.height;
    this._reset = true;
    return this.describe();
  }

  disable() {
    if (!this._enabled) return this.describe();
    const state = native.setFrameGen({ enabled: false });
    this._reflex = state.reflex;
    this._enabled = false;
    this._frames = 1;
    this._scenePass = null;
    return this.describe();
  }

  reflex(on, { boost = true } = {}) {
    this._reflex = native.setReflex(!!on, !!boost);
    return this.describe();
  }

  /** Streamline issues one token for frame generation and upscaling. Pass the renderer
   *  index for older addons that still require the explicit frame number. @internal */
  beginFrame() {
    if (!this.active) return;
    native.frameGenBeginFrame(this._engine.renderer.info.frame);
  }

  _mark(stage) {
    if (!this.active) return;
    native.frameGenMark(stage);
  }

  /** The draw of one frame with Reflex's markers around it (host.render in engine.js; the SL token comes from beginFrame, presenting from host.present). @internal */
  drawFrame(scene, camera, draw) {
    this._beginSubmit();
    try { this._render(scene, camera, draw); }
    finally { this._mark('renderEnd'); }
  }

  _beginSubmit() {
    this._mark('simEnd');
    this._mark('renderStart');
  }

  _render(scene, camera, draw) {
    draw(scene, camera);
    if (!this._enabled) return;

    const e = this._engine;
    const q = e.draw ? null : e.quality;
    const scenePass = this._scenePass ?? q?.scenePass;
    if (!scenePass) {
      // 画质管线第一帧前才搭好（prepare）；游戏自己画又没交场景 pass 就没有深度和速度可给
      if (e.draw || !e.quality) throw codedError('native-framegen-input', 'frameGen: engine.draw owns the picture, pass its scene pass: frameGen.enable({ scenePass })');
      return;
    }
    if (!scenePass.getMRT()?.has('velocity')) throw codedError('native-framegen-input', 'frameGen: the scene pass has no velocity MRT output (frame generation needs motion vectors)');
    const backend = e.renderer.backend;
    const depthTex = scenePass.getTexture('depth');
    const velTex = scenePass.getTexture('velocity');
    const depthId = backend.get(depthTex)?.id;
    const velId = backend.get(velTex)?.id;
    const hudlessId = backend._frame?.color;
    if (depthId === undefined || velId === undefined || hudlessId === undefined) return;   // 场景 pass 还没画过
    const width = backend._frame.width;
    const height = backend._frame.height;
    // 深度和速度在场景 pass 的渲染分辨率（开了超分比输出小）：尺寸变了（超分换档、改窗口）重设 SL 的选项
    this._applyOptions(width, height, depthTex.width, depthTex.height);
    // 超分给相机加了抖动，深度跟着抖：告诉 SL
    const up = q?.upscaler;

    // 画质管线从它自己的相机画（每帧从游戏相机拷位姿，quality.js _syncCamera）：深度和速度是那台相机的，帧常量也取它
    const cam = q?.prepared ? q.camera : camera;
    cam.updateMatrixWorld();
    // 帧常量和超分共用同一份（slCamera.js）：抖动和 reset 都在里面，帧生成自己的 reset（刚开 / 改尺寸）并进去
    const sl = slFrameConstants(e.renderer, cam, cam.projectionMatrix, up ? up.jitter : [0, 0], this._reset);

    native.frameGenSetTags({
      depth: depthId,
      velocity: velId,
      hudless: hudlessId,
      width,
      height,
      mvecWidth: this._mvecW,
      mvecHeight: this._mvecH,
      ...sl,
    });

    this._reset = false;
  }

  _resize(width, height) {
    if (this._enabled) this._applyOptions(width, height, this._mvecW, this._mvecH);
  }

  _applyOptions(width, height, mvecWidth, mvecHeight) {
    if (width === this._width && height === this._height && mvecWidth === this._mvecW && mvecHeight === this._mvecH) return;
    native.setFrameGen({ enabled: true, frames: this._frames, width, height, mvecWidth, mvecHeight });
    this._width = width;
    this._height = height;
    this._mvecW = mvecWidth;
    this._mvecH = mvecHeight;
    this._reset = true;
  }
}
