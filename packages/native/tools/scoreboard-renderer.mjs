// Scoreboard WebGPURenderer replacement: subclasses NativeRenderer with fixed 640x360 headless size
// and hooks into the scoreboard's deterministic frame clock.
import NativeRenderer from '../src/NativeRenderer.js';
import { NoToneMapping } from 'three/src/constants.js';

// 记分板固定 640x360；scoreboard-native.mjs --size 只给测帧时间换分辨率
const [WIDTH, HEIGHT] = globalThis.__scoreboardSize || [640, 360];

export class ScoreboardWebGPURenderer extends NativeRenderer {
  constructor(params = {}) {
    // The example's own canvas goes straight to NativeRenderer. Most examples pass none (three's WebGPURenderer makes one itself): then the shim's DOM canvas
    // stands in, since examples hand renderer.domElement to OrbitControls and friends, which need ownerDocument and the rest of an element.
    // three's `context` option has no meaning on this backend.
    const { context: _ctx, ...rest } = params || {};
    rest.canvas ??= globalThis.document?.createElement('canvas');
    super({ ...rest, width: WIDTH, height: HEIGHT, warp: !!globalThis.__SCOREBOARD_WARP });
    // stands in for three's WebGPURenderer, whose default curve is none: the examples are written against that, not the engine's Neutral default
    this.toneMapping = NoToneMapping;
    this._scoreboardInitialized = false;
    if (!globalThis.__scoreboardRenderers) globalThis.__scoreboardRenderers = [];
    globalThis.__scoreboardRenderers.push(this);
    if (this._animation && globalThis.__scoreboardFrameClock) {
      this._animation.setContext(globalThis.__scoreboardFrameClock);
    }
  }

  setSize(w, h, _updateStyle) {
    const rw = w > 0 ? Math.min(WIDTH, Math.max(1, Math.round(w))) : WIDTH;
    const rh = h > 0 ? Math.min(HEIGHT, Math.max(1, Math.round(h))) : HEIGHT;
    return super.setSize(rw, rh, false);
  }

  setPixelRatio(_v) {
    return super.setPixelRatio(1);
  }

  async init() {
    if (this._scoreboardInitialized) return this;
    await super.init();
    this._scoreboardInitialized = true;
    if (globalThis.__scoreboardFrameClock) {
      this._animation.setContext(globalThis.__scoreboardFrameClock);
    }
    return this;
  }

  render(scene, camera) {
    globalThis.__scoreboardRenderCount = (globalThis.__scoreboardRenderCount || 0) + 1;
    return super.render(scene, camera);
  }
}
