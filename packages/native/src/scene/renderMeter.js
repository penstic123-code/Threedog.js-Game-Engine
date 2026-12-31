// Optional --bench timers. A material can recursively render a shadow or a
// reflection. Charge elapsed wall time only to the innermost active stage.
// No synchronizing timestamp, GPU query or per-object clock read.
export const stages = Object.freeze(['world', 'collect', 'project', 'submit', 'rays', 'frameStart', 'drawOther', 'present', 'stepOther']);

export class RenderMeter {
  constructor() {
    this.time = Object.fromEntries(stages.map(name => [name, 0]));
    this.active = null;
    this.last = 0;
  }

  enter(name) {
    const before = this.active, now = performance.now();
    if (before) this.time[before] += now - this.last;
    this.last = now;
    this.active = name;
    return before;
  }

  take() {
    const t = { ...this.time };
    for (const name of stages) this.time[name] = 0;
    return t;
  }
}

// Shared nearest-rank rule. Keep full precision through selection.
export function percentile(sorted, p) {
  return sorted.length ? +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3) : null;
}

export function statsOf(values, intervals = false) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) return { count };
  const result = { count, mean: +(sorted.reduce((a, b) => a + b, 0) / count).toFixed(3),
    median: percentile(sorted, .5), min: +sorted[0].toFixed(3), max: percentile(sorted, 1),
    p95: percentile(sorted, .95), p99: percentile(sorted, .99) };
  if (intervals) result.onePercentLowFps = +(1000 / sorted[Math.ceil(.99 * count) - 1]).toFixed(1);
  return result;
}

export function stageTimings(samples) {
  if (!samples.length || !samples[0].stages) return null;
  const report = {};
  for (const name of stages) {
    const ms = samples.map(s => s.stages[name]).sort((a, b) => a-b);
    report[name] = { medianMs: percentile(ms, .5), p95Ms: percentile(ms, .95), p99Ms: percentile(ms, .99), maxMs: percentile(ms, 1) };
  }
  return report;
}

// World-space motion confirms what the measured intervals actually saw.
// Ignore temporal jitter: only the view transform is observed.
export class CameraMotion {
  constructor() {
    this.previous = new Float64Array(16);
    this.samples = this.moved = this.distance = 0;
    this.start = null;
  }

  take(camera) {
    const m = camera?.matrixWorld?.elements, p = this.previous;
    if (!m || m.length !== 16) return;
    if (this.samples++) {
      const d = Math.hypot(m[12]-p[12], m[13]-p[13], m[14]-p[14]);
      this.distance += d;
      let turn = false;
      for (let j = 0; j < 12; ++j) if (Math.abs(m[j]-p[j]) > 1e-6) { turn = true; break; }
      if (d > 1e-6 || turn) this.moved++;
    } else this.start = [m[12], m[13], m[14]];
    p.set(m);
  }

  describe() {
    if (!this.samples) return null;
    return { intervals: this.samples - 1, moving: this.moved, distance: +this.distance.toFixed(4),
      start: this.start, end: [...this.previous.slice(12,15)] };
  }
}
