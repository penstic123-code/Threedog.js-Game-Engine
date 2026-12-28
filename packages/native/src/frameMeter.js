import { writeFileSync } from 'node:fs';

// startup.js owns these counters even when the dev facade isn't installed.
// In headless runs draw may be null.
export function startupTimings(engine) {
  const record = engine._runtime?.startup;
  return record ? { phases: record.phases, initParts: record.initParts } : null;
}

// Measurements from submitted frames, not screenshot readback. GPU timestamps lag the CPU.
export function meter(engine, warm, sky = null) {
  const samples = [];
  let cpu, used, start, violations, lastFrame;
  const take = i => {
    if (i < warm) return;
    const now = performance.now();
    if (cpu) used = process.cpuUsage(cpu);
    else cpu = process.cpuUsage();
    const f = engine.renderer.frame.describe();
    lastFrame = f.scene;
    if (start !== undefined) samples.push({ ms: now - start, gpu: f.gpuMs, memory: f.memory });
    else violations = f.memory?.aliasViolations;
    start = now;
  };
  function save(file) {
    if (samples.length < 1) throw Error("No measured frames");
    const pct = (key, q) => {
      const a = samples.map(s => s[key]).filter(Number.isFinite).sort((a,b) => a-b);
      return a.length ? +a[Math.ceil(q*a.length)-1].toFixed(3) : null;
    };
    const mem = samples.filter(s => s.memory).map(s => s.memory);
    const last = mem.at(-1);
    const batching = engine.gfx?.batching;
    const result = { sky: sky ?? engine.gfx?.sky?.light?.describe?.()?.model ?? null, upscale: engine.quality.describe().levers.upscaleMode, adapter: engine.quality.caps.adapter, path: engine.quality.describe().path,
      sun: engine.inspectLighting?.().attribution?.sun,
      startup: startupTimings(engine),
      lastFrame, batching: batching ? { enabled: batching.enabled, ...batching.stats } : null,
      warm, intervals: samples.length, frameMedianMs: pct('ms',.5), frameP95Ms: pct('ms',.95),
      frameP99Ms: pct('ms',.99), frameMaxMs: pct('ms',1), framesOver100Ms: samples.filter(s => s.ms > 100).length,
      gpuMedianMs: pct('gpu',.5), gpuP95Ms: pct('gpu',.95),
      processCpuMsPerFrame: (used.user+used.system)/1000/samples.length,
      peakTrackedMB: mem.length ? Math.max(...mem.map(m=>m.renderTargetMB+m.textureMB+m.bufferMB)) : null,
      aliasViolationsAtStart: violations, aliasViolationsAtEnd: last?.aliasViolations };
    writeFileSync(file, JSON.stringify(result,null,2));
  }
  return {take, save};
}
