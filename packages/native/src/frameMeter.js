import { writeFileSync } from 'node:fs';

// startup.js owns these counters even when the dev facade isn't installed.
// In headless runs draw may be null.
export function startupTimings(engine) {
  const record = engine._runtime?.startup;
  return record ? { phases: record.phases, initParts: record.initParts, compileParts: record.compileParts } : null;
}

// A final-frame snapshot hides periodic work. Only report an exact cadence:
// at least three peaks, no missed cycles, and no extra peaks. A draw count
// alone cannot tell which pass caused the difference.
function drawCadence(samples) {
  const counts = samples.map(s => s.draws);
  if (!counts.every(Number.isFinite)) return null;
  counts.sort((a, b) => a - b);
  const medianDraws = counts[Math.floor((counts.length - 1) / 2)];
  const peakDraws = counts.at(-1);
  if (peakDraws <= medianDraws) return null;
  const peaks = [], other = [];
  let first, periodFrames;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.draws !== peakDraws) { other.push(s.ms); continue; }
    if (!peaks.length) first = i;
    else if (peaks.length === 1) periodFrames = i - first;
    else if (i !== first + peaks.length * periodFrames) return null;
    peaks.push(s.ms);
  }
  if (peaks.length < 3 || first >= periodFrames || first + peaks.length * periodFrames < samples.length) return null;
  const mean = times => +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(3);
  return { periodFrames, medianDraws, peakDraws, peakFrames: peaks.length, peakFrameMeanMs: mean(peaks), otherFrameMeanMs: mean(other) };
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
    const f = engine.renderer.frame.describe(true);
    lastFrame = f.scene;
    // Engine resets Three's counters at the frame boundary, so these include
    // nested passes and instancing. Replay counts describe the record path
    // only. Read both here rather than adding work to individual draws.
    const render = engine.renderer.info?.render;
    if (start !== undefined) samples.push({ ms: now - start, gpu: f.gpuMs, memory: f.memory, draws: render?.drawCalls ?? (f.scene?.fast + f.scene?.js),
      mergedDraws: f.scene?.mergedDraws, trimmedInstances: f.scene?.trimmedInstances, initialBufferReads: f.graph?.initialBufferReads,
      drawCalls: render?.drawCalls, triangles: render?.triangles, replay: f.scene?.fast, js: f.scene?.js });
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
      workload: {
        drawsMedian: pct('drawCalls', .5), drawsP95: pct('drawCalls', .95),
        trianglesMedian: pct('triangles', .5), trianglesP95: pct('triangles', .95),
        mergedDrawsMedian: pct('mergedDraws', .5), mergedDrawsP95: pct('mergedDraws', .95),
        trimmedInstancesMedian: pct('trimmedInstances', .5), trimmedInstancesP95: pct('trimmedInstances', .95),
        initialBufferReadsMedian: pct('initialBufferReads', .5), initialBufferReadsP95: pct('initialBufferReads', .95),
        replayMedian: pct('replay', .5), replayP95: pct('replay', .95),
        jsMedian: pct('js', .5), jsP95: pct('js', .95),
      },
      drawCadence: drawCadence(samples),
      lastFrame, batching: batching ? { enabled: batching.enabled, ...batching.stats } : null,
      warm, intervals: samples.length, frameMedianMs: pct('ms',.5), frameP95Ms: pct('ms',.95),
      frameP99Ms: pct('ms',.99), frameMaxMs: pct('ms',1), framesOver100Ms: samples.filter(s => s.ms > 100).length,
      gpuMedianMs: pct('gpu',.5), gpuP95Ms: pct('gpu',.95),
      processCpuMsPerFrame: (used.user+used.system)/1000/samples.length,
      peakTrackedMB: mem.length ? Math.max(...mem.map(m=>m.renderTargetMB+m.textureMB+m.bufferMB)) : null,
      aliasViolationsAtStart: violations, aliasViolationsAtEnd: last?.aliasViolations };
    writeFileSync(file, JSON.stringify(result,null,2));
    const d = result.drawCadence;
    if (d && d.peakFrameMeanMs > d.otherFrameMeanMs && d.peakDraws >= 1.25 * d.medianDraws) {
      console.warn(`[threedog] Every ${d.periodFrames} frames: ${d.peakDraws} draws (median ${d.medianDraws}), ${d.peakFrameMeanMs} ms vs ${d.otherFrameMeanMs} ms. Check periodic shadow and capture passes in the frame graph.`);
    }
  }
  return {take, save};
}
