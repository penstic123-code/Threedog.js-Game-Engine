// profiler.* control methods: opt-in zero-overhead-when-off ring buffer, percentiles, CPU/GPU separation, memory & passes.
import { native } from '../addon.js';
import { inspectOptimizations } from '../scene/optimizationReport.js';
import { acceptedBytes, measureFrames } from '../frameMeter.js';
import { statsOf } from '../scene/renderMeter.js';

const CONCURRENCY_NOTE = 'CPU and GPU execute concurrently. Frame intervals cover consecutive before-draw callbacks. Raw GPU observations and draw totals refer to gpuFrame and may repeat or include warmup frames. Summaries include complete GPU serials only, once per measured frame.';

export function registerProfilerMethods(reg, engine) {
  let active = false;
  let hook = null;
  let maxFrames = 4096;
  let ring = [];
  let lastT, previousSerial, previousRealtime, previousStepped, previousWork, observerMs;

  function sample() {
    const now = performance.now(); // measure
    const frameMs = lastT === undefined ? 0 : now - lastT;
    lastT = now;
    const fs = engine.renderer?.frame?.sample?.();
    const work = engine._runtime?.workBudget;
    const snapshot = work?.sample?.();
    const entry = {
      frame: engine.renderCount ?? 0,
      frameMs, recordingFrame: previousSerial ?? null,
      realtime: previousRealtime ?? null, stepped: previousStepped ?? null,
      work: previousWork ?? null, textureUploadBytes: acceptedBytes(previousWork, snapshot), observerMs,
      gpuFrame: fs?.frame ?? null, gpuMs: fs?.gpuMs ?? null, gpuViewsMs: fs?.gpuViewsMs ?? null,
      draws: fs?.draws ?? null, dispatches: fs?.dispatches ?? null,
      flushes: fs?.flushes ?? 0,
      flushAndWait: fs?.flushAndWait ?? 0,
      handles: fs?.handles ?? fs?.memory?.handles ?? null,
      jsHeapMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
    };
    previousSerial = fs?.recordingFrame;
    previousRealtime = work?.realtime;
    previousStepped = work?.stepped;
    previousWork = snapshot;
    ring.push(entry);
    if (ring.length > maxFrames) ring.shift();
    observerMs = performance.now() - now;
  }

  function clearLog() {
    ring = [];
    lastT = previousSerial = previousRealtime = previousStepped = previousWork = observerMs = undefined;
  }

  function start(cap = 4096) {
    maxFrames = cap;
    clearLog();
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
      const measured = measureRing(ring);
      const items = ring.filter(r => r.frame > sinceFrame).slice(-limit).map(row => aligned(row, measured.gpu));
      const summary = summarizeRing(ring, measured);
      if (clear) clearLog();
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

  reg.register('profiler.optimizations', {
    summary: 'Inspect automatic rendering optimizations to diagnose FPS drops, optimize slow frames and explain native scene sync, fallback, disabled culling, draw replay and batching. Read the latest frame without advancing. CLI only: append --report after.bench.json [--before before.bench.json] to read files offline. See --schema optimizations.',
    handler() { return inspectOptimizations(engine); },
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
      const { gpuStats, measurement } = measureRing(ring);
      return { latestGpuMs: engine.renderer?.backend?.gpuMs ?? null, gpuMs: gpuStats, measurement, topPasses, note: CONCURRENCY_NOTE };
    },
  });

  reg.register('profiler.memory', {
    summary: 'Profile memory usage including JS heap, RSS, DXGI VRAM budget and native handle counts.',
    handler() {
      const mem = process.memoryUsage();
      const vram = typeof native.queryVideoMemory === 'function' ? native.queryVideoMemory(true) : null;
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

function measureRing(ring) {
  return measureFrames(ring.filter(r => r.frameMs > 0));
}

function aligned(row, gpu) {
  return { ...row, alignedGpuMs: gpu.get(row.recordingFrame)?.gpuMs ?? null };
}

function summarizeRing(ring, { gpu, gpuStats, measurement } = measureRing(ring)) {
  const frameMs = ring.map(r => r.frameMs).filter(v => v > 0);
  const spikes = [...ring].filter(r => r.frameMs > 0).sort((a, b) => b.frameMs - a.frameMs).slice(0, 5);
  return {
    samples: ring.length,
    cpuFrameMs: statsOf(frameMs, true),
    gpuFrameMs: gpuStats, measurement,
    worstFrames: spikes.map(row => aligned(row, gpu)),
  };
}
