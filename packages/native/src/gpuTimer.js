// The GPU frame time core's adaptive controller reads on native: the whole-frame timestamp the backend resolves (backend.gpuMs, the upscaler's own dispatch included),
// the same interface as core's WebGpuTimer (core/scene/adaptive.js) whose three-timestamp queries do not exist here.
import { WebGpuTimer } from '../../engine/core/scene/adaptive.js';

export class NativeGpuTimer extends WebGpuTimer {
  /** @param {any} renderer @param {(() => boolean) | null} [suspend] true while frame times are not about the picture's load (a data world's auto trial runs its system alone and waits for a readback): no sample is taken */
  constructor(renderer, suspend = null) { super(renderer); this.suspend = suspend; }
  end() {
    const ms = this.r?.backend?.gpuMs;   // about two frames old; null until the first resolves
    this.ms = Number.isFinite(ms) && !this.suspend?.() ? ms : null;
  }
  get supported() { return false; }   // Native pass times live on renderer.frame.describe()
}
