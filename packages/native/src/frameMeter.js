import { writeFileSync } from 'node:fs';

// Measurements from submitted frames, not screenshot readback. GPU timestamps lag the CPU.
export function meter(engine, warm, sky = null) {
  const samples = [];
  let cpu, start, violations;
  const take = i => {
    if (i < warm) return;
    const now = performance.now(), f = engine.renderer.frame.describe();
    if (start !== undefined) samples.push({ ms: now - start, gpu: f.gpuMs, memory: f.memory });
    else { cpu = process.cpuUsage(); violations = f.memory?.aliasViolations; }
    start = now;
  };
  function save(file) {
    if (samples.length < 1) throw Error("No measured frames");
    const used = process.cpuUsage(cpu);
    const pct = (key, q) => {
      const a = samples.map(s => s[key]).filter(Number.isFinite).sort((a,b) => a-b);
      return a.length ? +a[Math.ceil(q*a.length)-1].toFixed(3) : null;
    };
    const mem = samples.filter(s => s.memory).map(s => s.memory);
    const last = mem.at(-1);
    const result = { sky: sky ?? engine.describe().sky?.model ?? null, upscale: engine.quality.describe().levers.upscaleMode, adapter: engine.quality.caps.adapter, path: engine.quality.describe().path,
      warm, intervals: samples.length, frameMedianMs: pct('ms',.5), frameP95Ms: pct('ms',.95),
      gpuMedianMs: pct('gpu',.5), gpuP95Ms: pct('gpu',.95),
      processCpuMsPerFrame: (used.user+used.system)/1000/samples.length,
      peakTrackedMB: mem.length ? Math.max(...mem.map(m=>m.renderTargetMB+m.textureMB+m.bufferMB)) : null,
      aliasViolationsAtStart: violations, aliasViolationsAtEnd: last?.aliasViolations };
    writeFileSync(file, JSON.stringify(result,null,2));
  }
  return {take, save};
}
