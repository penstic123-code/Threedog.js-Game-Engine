// profiler.* control methods: opt-in zero-overhead-when-off ring buffer, percentiles, CPU/GPU separation, memory & passes.
import { native } from '../addon.js';

const CONCURRENCY_NOTE = 'CPU and GPU execute concurrently across frames in flight; do not sum cpuMs and gpuMs to compute total frame time. CPU intervals measure consecutive before-draw callbacks. GPU durations are the latest completed asynchronous timestamps and may repeat or include warmup frames.';

function statsOf(values, intervals = false) {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  const n = clean.length;
  if (n === 0) return { count: 0 };
  clean.sort((a, b) => a - b);
  const sum = clean.reduce((a, b) => a + b, 0);
  const pct = p => clean[Math.min(n - 1, Math.floor(p * (n - 1)))];
  const r = v => +v.toFixed(3);
  return {
    count: n,
    mean: r(sum / n),
    median: r(pct(0.5)),
    min: r(clean[0]),
    max: r(clean[n - 1]),
    p95: r(pct(0.95)),
    p99: r(pct(0.99)),
    ...(intervals ? { onePercentLowFps: +(1000 / pct(0.99)).toFixed(1) } : {}),
  };
}

export function registerProfilerMethods(reg, engine) {
  let active = false;
  let hook = null;
  let maxFrames = 4096;
  let ring = [];
  let lastT = 0;

  function sample() {
    const now = performance.now(); // measure
    const frameMs = lastT > 0 ? now - lastT : 0;
    lastT = now;
    const fs = engine.renderer?.frame?.describe?.() ?? null;
    const gpuMs = engine.renderer?.backend?.gpuMs ?? null;
    const draws = fs?.passes ? fs.passes.reduce((a, p) => a + (p.draws || 0), 0) : 0;
    const dispatches = fs?.passes ? fs.passes.reduce((a, p) => a + (p.dispatches || 0), 0) : 0;
    const entry = {
      frame: engine.renderCount ?? 0,
      frameMs: +frameMs.toFixed(3),
      gpuMs: typeof gpuMs === 'number' ? +gpuMs.toFixed(3) : null,
      draws,
      dispatches,
      flushes: fs?.flushes ?? 0,
      flushAndWait: fs?.flushAndWait ?? 0,
      handles: fs?.memory?.handles ?? 0,
      jsHeapMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
    };
    ring.push(entry);
    if (ring.length > maxFrames) ring.shift();
  }

  function start(cap = 4096) {
    maxFrames = cap;
    ring = [];
    lastT = 0;
    if (!hook) hook = engine.onBeforeDraw(sample);
    active = true;
  }

  function stop() {
    hook?.remove();
    hook = null;
    active = false;
  }

  reg.onDispose(stop);

  reg.register('profiler.status', {
    summary: 'Profiler state and latest frame summary.',
    handler: () => ({
      active,
      recordedFrames: ring.length,
      maxFrames,
      latestGpuMs: engine.renderer?.backend?.gpuMs ?? null,
      note: CONCURRENCY_NOTE,
    }),
  });

  reg.register('profiler.start', {
    summary: 'Start recording per-frame timings into the engine-side ring buffer.',
    mutates: true,
    params: { maxFrames: { type: 'number', integer: true, min: 60, max: 16384 } },
    handler({ maxFrames: cap = 4096 }) { start(cap); return { active: true, maxFrames }; },
  });

  reg.register('profiler.stop', {
    summary: 'Stop recording (removes hook for zero overhead).',
    mutates: true,
    handler() { stop(); return { active: false, recordedFrames: ring.length }; },
  });

  reg.register('profiler.capture', {
    summary: 'Record N stepped frames and return aggregated CPU/GPU statistics. Replaces the current recording.',
    mutates: true,
    advances: true,
    params: { frames: { type: 'number', integer: true, min: 1, max: 600 }, warmup: { type: 'number', integer: true, min: 0, max: 120 } },
    async handler({ frames = 30, warmup = 5 }) {
      const wasActive = active;
      if (warmup > 0) await reg.invoke('engine.step', { frames: warmup });
      start(Math.max(frames + 8, 60));
      try {
        await reg.invoke('engine.step', { frames });
        const summary = summarizeRing(ring);
        return { frames, warmup, ...summary, note: CONCURRENCY_NOTE };
      } finally {
        if (!wasActive) stop();
      }
    },
  });

  reg.register('profiler.frameLog', {
    summary: 'Read or clear recorded per-frame entries from the frame log (optional sinceFrame, clear:false by default). Set clear:true to erase all entries after reading.',
    mutates: true,
    params: { sinceFrame: { type: 'number', integer: true, min: 0 }, limit: { type: 'number', integer: true, min: 1, max: 2048 }, clear: { type: 'boolean' } },
    handler({ sinceFrame = 0, limit = 256, clear = false }) {
      const items = ring.filter(r => r.frame > sinceFrame).slice(-limit);
      const summary = summarizeRing(ring);
      if (clear) ring = [];
      return { count: items.length, summary, items, note: CONCURRENCY_NOTE };
    },
  });

  reg.register('profiler.summary', {
    summary: 'Aggregated percentiles (mean/median/p95/p99/1% low) and spikes.',
    handler: () => ({ active, ...summarizeRing(ring), note: CONCURRENCY_NOTE }),
  });

  reg.register('profiler.passes', {
    summary: 'Per-pass GPU/draw breakdown from the native render graph.',
    handler() {
      const fs = engine.renderer?.frame?.describe?.() ?? {};
      return { passes: fs.passes ?? [], culled: fs.culled ?? [], otherMs: fs.otherMs ?? null, barriers: fs.barriers ?? null, note: CONCURRENCY_NOTE };
    },
  });

  reg.register('profiler.drawCalls', {
    summary: 'Draw call counts and fast-path record table hit rate.',
    handler() {
      const fs = engine.renderer?.frame?.describe?.() ?? {};
      const passes = fs.passes ?? [];
      return {
        totalDraws: passes.reduce((a, p) => a + (p.draws || 0), 0),
        totalDispatches: passes.reduce((a, p) => a + (p.dispatches || 0), 0),
        flushes: fs.flushes ?? 0,
        flushAndWait: fs.flushAndWait ?? 0,
        dynRes: fs.dynRes ?? null,
        records: fs.scene ?? null,
        rendererInfo: engine.renderer?.info?.render ?? null,
      };
    },
  });

  reg.register('profiler.cpu', {
    summary: 'Profile frame spikes, slow jobs, modules and objects with the CPU performance profiler. See frame interval stats and module timings when available. Enable engine.dev.profile(true) before sampling jobs. Object triangle estimates are not GPU timings. See profiler.gpu for passes.',
    async handler() {
      const core = engine.describe?.().perf ?? null;
      let hotspots = null;
      if (engine.dev?.inspect?.perf) {
        await engine.dev.loadTools();
        const { modules, jobs, objects } = engine.dev.inspect.perf({ top: 8 });
        hotspots = { modules, jobs, objects, scope: 'Module times per frame and synchronous job step ms from the last 64 steps. Source mesh triangles are estimates, not GPU timings. A draw stamp can belong to any pass.' };
      }
      return { frameMs: statsOf(ring.map(r => r.frameMs).filter(v => v > 0), true), core, hotspots, note: CONCURRENCY_NOTE };
    },
  });

  reg.register('profiler.gpu', {
    summary: 'Profile GPU frame time and per-pass timing (async timestamp query, ~2 frame lag).',
    handler() {
      const fs = engine.renderer?.frame?.describe?.() ?? {};
      const topPasses = [...(fs.passes ?? [])]
        .filter(p => typeof p.selfMs === 'number')
        .sort((a, b) => b.selfMs - a.selfMs)
        .slice(0, 10)
        .map(p => ({ name: p.name, kind: p.kind, selfMs: +p.selfMs.toFixed(3), gpuMs: +(p.gpuMs ?? p.selfMs).toFixed(3), draws: p.draws ?? 0 }));
      return { latestGpuMs: engine.renderer?.backend?.gpuMs ?? null, gpuMs: statsOf(ring.map(r => r.gpuMs)), topPasses, note: CONCURRENCY_NOTE };
    },
  });

  reg.register('profiler.memory', {
    summary: 'Profile memory usage including JS heap, RSS, DXGI VRAM budget and native handle counts.',
    handler() {
      const mem = process.memoryUsage();
      const vram = typeof native.queryVideoMemory === 'function' ? native.queryVideoMemory() : null;
      const fs = engine.renderer?.frame?.describe?.() ?? {};
      return {
        jsMB: {
          rss: +(mem.rss / 1048576).toFixed(1),
          heapUsed: +(mem.heapUsed / 1048576).toFixed(1),
          heapTotal: +(mem.heapTotal / 1048576).toFixed(1),
          external: +(mem.external / 1048576).toFixed(1),
        },
        vram,
        native: fs.memory ?? null,
      };
    },
  });

  reg.register('profiler.resources', {
    summary: 'Live three.js and native GPU resource counts.',
    handler: () => ({
      three: engine.renderer?.info?.memory ?? null,
      native: engine.renderer?.frame?.describe?.()?.memory ?? null,
      assets: engine.describe?.().assets ?? null,
    }),
  });
}

function summarizeRing(ring) {
  const frameMs = ring.map(r => r.frameMs).filter(v => v > 0);
  const gpuMs = ring.map(r => r.gpuMs).filter(v => typeof v === 'number');
  const spikes = [...ring].filter(r => r.frameMs > 0).sort((a, b) => b.frameMs - a.frameMs).slice(0, 5);
  return {
    samples: ring.length,
    cpuFrameMs: statsOf(frameMs, true),
    gpuFrameMs: statsOf(gpuMs),
    worstFrames: spikes,
  };
}
