import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { optimizationReport } from './scene/optimizationReport.js';
import { RenderMeter, stageTimings, CameraMotion, percentile, statsOf } from './scene/renderMeter.js';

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

// A per-view median and the frame median can come from different frames.
// Sum the very same samples before computing shares. No per-object hooks.
const views = ['main', 'aoGuide', 'shadow', 'reflection'];
function viewTotals(samples) {
  const totals = { draws: 0, triangles: 0 };
  for (const view of [...views, 'other']) totals[view] = { draws: 0, triangles: 0 };
  for (const sample of samples) {
    let draws = sample.drawCalls, tris = sample.triangles;
    if (!Number.isFinite(draws) || !Number.isFinite(tris)) return null;
    totals.draws += draws;
    totals.triangles += tris;
    for (const view of views) {
      const d = sample[view + 'Draws'], t = sample[view + 'Triangles'];
      if (!(d >= 0 && t >= 0)) return null;
      totals[view].draws += d; totals[view].triangles += t;
      draws -= d; tris -= t;
    }
    if (draws < 0 || tris < -1e-6) return null;
    totals.other.draws += draws; totals.other.triangles += Math.max(0, tris);
  }
  for (const view of [...views, 'other']) {
    const v = totals[view];
    v.trianglePercent = totals.triangles ? +(100 * v.triangles / totals.triangles).toFixed(2) : null;
  }
  return totals;
}

function graphCounter(rows, key) {
  const values = rows.map(s => s.graph?.[key]);
  if (!values.length || !values.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  values.sort((a, b) => a - b);
  return { median: percentile(values, .5), p95: percentile(values, .95) };
}

export function acceptedBytes(previous, current) {
  const a = previous?.textureUploadBytesTotal, b = current?.textureUploadBytesTotal;
  return Number.isSafeInteger(a) && a >= 0 && Number.isSafeInteger(b) && b >= a ? b - a : null;
}

const stages = ['record', 'compile', 'replay'];
// Only compare completed GPU frames from the measured CPU interval. A
// polled frame may repeat, or initially be visible as a partial segment.
// Keep the final observation for each serial without forcing a readback.
export function measureFrames(samples) {
  const measured = new Set(), published = new Map(), graph = new Map(), gpu = new Map();
  let gpuRepeated = 0, gpuOutside = 0, gpuIncomplete = 0, gpuUnidentified = 0;
  for (const s of samples) {
    if (Number.isSafeInteger(s.recordingFrame)) measured.add(s.recordingFrame);
    if (Number.isSafeInteger(s.cpuFrame) && s.cpuMs) graph.set(s.cpuFrame, s);
    if (Number.isSafeInteger(s.gpuFrame)) {
      if (published.has(s.gpuFrame)) gpuRepeated++;
      published.set(s.gpuFrame, s);
    } else if (Number.isFinite(s.gpuMs)) gpuUnidentified++;
  }
  const keys = [...views, 'other'];
  for (const [frame, s] of published) {
    const times = s.gpuViewsMs;
    if (!measured.has(frame)) gpuOutside++;
    else if (!Number.isFinite(s.gpuMs) || s.gpuMs < 0 || !times ||
        !keys.every(key => Number.isFinite(times[key]) && times[key] >= 0)) gpuIncomplete++;
    else gpu.set(frame, s);
  }
  for (const [frame, row] of graph) {
    if (!measured.has(frame) || !stages.every(k => row.cpuMs[k] >= 0 && Number.isFinite(row.cpuMs[k]))) graph.delete(frame);
  }
  const state = key => samples.length && typeof samples[0][key] === 'boolean' &&
    samples.every(s => s[key] === samples[0][key]) ? samples[0][key] : null;
  const complete = [...gpu.values()];
  const measurement = { percentile: 'nearest-rank', gpu: 'complete-serial', gpuFrames: gpu.size,
    gpuRepeated, gpuOutside, gpuIncomplete, gpuUnidentified, measuredSerials: measured.size,
    realtime: state('realtime'), stepped: state('stepped'),
    textureUploadBytes: samples.length && samples.every(s => Number.isSafeInteger(s.textureUploadBytes))
      ? samples.reduce((sum, s) => sum + s.textureUploadBytes, 0) : null,
    observerMs: statsOf(samples.map(s => s.observerMs)) };
  return { gpu, graph, complete, gpuStats: statsOf(complete.map(s => s.gpuMs)), measurement };
}

function timedFrames({ complete, graph }) {
  const keys = [...views, 'other'], cpu = [...graph.values()];
  const gpuViews = complete.length ? { frames: complete.length } : null;
  if (gpuViews) for (const key of ['total', ...keys])
    gpuViews[key] = timing(complete.map(s => key === 'total' ? s.gpuMs : s.gpuViewsMs[key]));
  const graphCpu = cpu.length ? { frames: cpu.length, counters: {} } : null;
  if (graphCpu) {
    for (const key of stages) graphCpu[key] = timing(cpu.map(s => s.cpuMs[key]));
    const sampled=cpu.filter(s=>Number.isFinite(s.cpuMs.sceneEncode));
    if(sampled.length) {
      const detail=graphCpu.recordDetail={frames:sampled.length};
      for(const key of ['sceneEncode','sceneDraw','sceneBind','otherRecord','record'])
        detail[key]=timing(sampled.map(s=>s.cpuMs[key]));
    }
    for (const key of ['ops', 'indirectVisits', 'geometryProbes', 'geometryRestores',
      'readBindingHits', 'initialBufferReads', 'barrierBatches', 'barrierStates']) {
      graphCpu.counters[key] = graphCounter(cpu, key);
    }
  }
  return { graphCpu, gpuViews, gpuPasses: timedPasses(complete) };
}

function timing(values) {
  const n = values.length;
  values.sort((a, b) => a - b);
  return { meanMs: +(values.reduce((sum, t) => sum + t, 0) / n).toFixed(3),
    medianMs: percentile(values, .5), p95Ms: percentile(values, .95) };
}

// Merge equal labels in one view and frame. The mean includes zeros on
// frames where this pass did not run. Keep the full label out of object
// keys since both project and built-in nodes supply names.
function timedPasses(complete) {
  if (!complete.length) return null;
  const totals = new Map();
  let unassigned = 0;
  for (const s of complete) {
    const names = s.gpuPassNames, times = s.gpuPassTimes;
    if (!names?.length || times?.length !== 2 * names.length) return null;
    let covered = 0;
    for (let i = 0; i < names.length; ++i) {
      const view = views[times[2*i]-1] ?? 'other', name = names[i], ms = times[2*i+1];
      if (typeof name !== 'string' || !Number.isFinite(ms) || ms < 0) return null;
      const key = view + '/' + name;
      let entry = totals.get(key);
      if (!entry) totals.set(key, entry = { name, view, activeFrames: 0, total: 0, last: -1 });
      if (entry.last !== s.gpuFrame) { entry.last = s.gpuFrame; entry.activeFrames++; }
      entry.total += ms;
      covered += ms;
    }
    unassigned += Math.max(0, s.gpuMs - covered);
  }
  const frames = complete.length;
  const top = [...totals.values()].sort((a,b) => b.total - a.total).slice(0, 16)
    .map(({ name, view, activeFrames, total }) => ({ name, view, activeFrames, meanMs: +(total / frames).toFixed(3) }));
  return { frames, top, unassignedMeanMs: +(unassigned / frames).toFixed(3) };
}

// Measurements from submitted frames, not screenshot readback. GPU timestamps lag the CPU.
export function meter(engine, warm, sky = null) {
  const samples = [];
  const resident = engine.renderer?._nativeDrawing?.resident;
  const timer = resident ? (resident.timer = new RenderMeter()) : null;
  const motion = new CameraMotion();
  // Record the measured 16-component world poses in order, excluding
  // projection jitter. No project paths, inputs or save data in the digest.
  const route = createHash('sha256');
  let width, height, preset, changed = false;
  const deviceSamples=[];
  // Opening the driver monitor can take tens of milliseconds. Do it once
  // before warmup, outside the measured intervals, and disclose its cost.
  const deviceStart=performance.now();
  const monitor=engine.renderer?.frame?._sampleDevice?.();
  const deviceSetupMs=monitor ? performance.now()-deviceStart : null;
  let nextSample=monitor?0:Infinity;
  let cpu, used, start, violations, lastFrame, priorWait, priorWork, observerMs;
  const take = i => {
    if (i < warm) return;
    const now = performance.now();
    if (cpu) used = process.cpuUsage(cpu);
    else cpu = process.cpuUsage();
    const f = engine.renderer.frame.describe(true, true);
    // This read happens after the boundary. Only the following interval
    // pays its cost. Index zero starts immediately after warmup.
    if(now>=nextSample) {
      const sample=engine.renderer.frame._sampleDevice();
      if(sample) deviceSamples.push({interval:start===undefined?0:samples.length+1, ...sample});
      nextSample=now+500;
    }
    const stages = timer?.take();
    const priorSamples = motion.samples;
    motion.take(engine.camera ?? engine.quality?.camera);
    if (motion.samples > priorSamples) route.update(motion.previous);
    if (start === undefined) {
      width = engine.width; height = engine.height; preset = engine.gfx?.quality?.preset;
    } else if (engine.width !== width || engine.height !== height || engine.gfx?.quality?.preset !== preset) changed = true;
    // Measure only the device's frame-slot wait. GPU timestamps are
    // asynchronous and cannot be subtracted from this frame's wall time.
    const wait = f.slotWaitTotalMs;
    const slotWait = Number.isFinite(wait) && wait >= priorWait ? wait - priorWait : null;
    priorWait = wait;
    lastFrame = f.scene;
    // Engine resets Three's counters at the frame boundary, so these include
    // nested passes and instancing. Replay counts describe the record path
    // only. Read both here rather than adding work to individual draws.
    const render = engine.renderer.info?.render;
    const budget = engine._runtime?.workBudget, work = budget?.sample?.();
    if (start !== undefined) samples.push({ ms: now - start, gpuMs: f.gpuMs, slotWait, memory: f.memory,
      frame: engine.renderCount ?? null, realtime: budget?.realtime, stepped: budget?.stepped,
      work, textureUploadBytes: acceptedBytes(priorWork, work),
      scene: f.scene, stages, draws: render?.drawCalls ?? (f.scene?.fast + f.scene?.js),
      recordingFrame: f.recordingFrame ?? f.cpuFrame, cpuFrame: f.cpuFrame, cpuMs: f.cpuMs,
      gpuFrame: f.frame, gpuViewsMs: f.gpuViewsMs, gpuPassNames: f.gpuPassNames, gpuPassTimes: f.gpuPassTimes,
      mergedDraws: f.scene?.mergedDraws, trimmedInstances: f.scene?.trimmedInstances, graph: f.graph,
      nativeDraws: f.scene?.nativeDraws, nativeLists: f.scene?.nativeLists, templateBuilds: f.scene?.templateBuilds,
      prepared: f.scene?.prepared, plain: f.scene?.plain, worldFallbacks: f.scene?.worldFallbacks,
      reusedCascades: f.scene?.reusedCascades,
      deferredCascades: f.scene?.deferredCascades, reusedReflections: f.scene?.reusedReflections,
      deferredReflections: f.scene?.deferredReflections, detailDraws: f.scene?.detailDraws,
      mainDraws: f.scene?.mainDraws, mainTriangles: f.scene?.mainTriangles,
      aoGuideDraws: f.scene?.aoGuideDraws, aoGuideTriangles: f.scene?.aoGuideTriangles,
      shadowDraws: f.scene?.shadowDraws, shadowTriangles: f.scene?.shadowTriangles,
      reflectionDraws: f.scene?.reflectionDraws, reflectionTriangles: f.scene?.reflectionTriangles,
      sceneWalks: f.scene?.sceneWalks, worldUpdates: f.scene?.worldUpdates, rayWalks: f.scene?.rayWalks,
      reusedWorlds: f.scene?.reusedWorlds,
      velocityMerged: f.scene?.velocityMerged,
      extraSpans: f.scene?.extraSpans,
      trimmedTriangles: f.scene?.trimmedTriangles,
      nativeSorts: f.scene?.nativeSorts, skippedNonCasters: f.scene?.skippedNonCasters,
      reusedCulls: f.scene?.reusedCulls,
      reusedSurfaceRanges: f.scene?.reusedSurfaceRanges,
      drawCalls: render?.drawCalls, triangles: render?.triangles, replay: f.scene?.fast, js: f.scene?.js, observerMs });
    else violations = f.memory?.aliasViolations;
    priorWork = work;
    start = now;
    // This observation contributes to the next consecutive interval.
    observerMs = performance.now() - now;
  };
  function save(file) {
    if (resident?.timer === timer && timer) resident.timer = null;
    if (samples.length < 1) throw Error("No measured frames");
    const pct = (key, q) => {
      const a = samples.map(s => s[key]).filter(Number.isFinite).sort((a,b) => a-b);
      return percentile(a, q);
    };
    const mem = samples.filter(s => s.memory).map(s => s.memory);
    const last = mem.at(-1);
    const batching = engine.gfx?.batching;
    const quality = engine.quality.describe();
    const measured = measureFrames(samples);
    const { gpu, graph, gpuStats, measurement } = measured;
    const times = timedFrames(measured);
    measurement.deviceSetupMs=deviceSetupMs;
    measurement.deviceSamples=deviceSamples;
    const rawFrames = samples.map(s => ({ frame: s.frame, cpuSerial: s.recordingFrame ?? null, ms: s.ms,
      gpuMs: gpu.get(s.recordingFrame)?.gpuMs ?? null, gpuViewsMs: gpu.get(s.recordingFrame)?.gpuViewsMs ?? null,
      graphCpuMs: graph.get(s.recordingFrame)?.cpuMs ?? null,
      observedGpuSerial: s.gpuFrame ?? null, observedGpuMs: s.gpuMs ?? null,
      realtime: s.realtime ?? null, stepped: s.stepped ?? null,
      observerMs: s.observerMs, slotWait: s.slotWait, stages: s.stages, work: s.work ?? null,
      textureUploadBytes: s.textureUploadBytes }));
    // Older plugins have no CPU serial. Keep their unaligned legacy fields only in that case.
    const reads = times.graphCpu ? times.graphCpu.counters.initialBufferReads :
      samples.some(s => Number.isSafeInteger(s.cpuFrame)) ? null : graphCounter(samples, 'initialBufferReads');
    const result = { sky: sky ?? engine.gfx?.sky?.light?.describe?.()?.model ?? null, upscale: quality.levers.upscaleMode, adapter: engine.quality.caps.adapter, path: quality.path,
      conditions: {
        route: motion.samples === samples.length + 1 ? route.copy().digest('hex') : null,
        resolution: width > 0 && height > 0 ? width + 'x' + height : null, preset: preset ?? null, changed,
        headless: engine._runtime?.headless ?? null, adaptive: engine.view?.adaptive?.on ?? null,
        upscalePreset: quality.levers.upscalePreset ?? null,
      },
      sun: engine.inspectLighting?.().attribution?.sun,
      startup: startupTimings(engine),
      optimizations: optimizationReport(engine.renderer, samples.map(sample => sample.scene), engine),
      cameraMotion: motion.describe(),
      measurement, rawFrames,
      renderThread: stageTimings(samples),
      // Preserve paired CPU evidence. GPU timestamps in a live sample
      // can refer to an older frame and are reported separately.
      slowFrames: samples.map((s, i) => i).sort((i, j) => samples[j].ms - samples[i].ms)
        .slice(0, 8).map(i => {
          const s = samples[i], c = s.scene;
          return { interval: i, ...rawFrames[i], ms: +s.ms.toFixed(3),
            stages: s.stages && Object.fromEntries(Object.entries(s.stages).map(([key, ms]) => [key, +ms.toFixed(3)])),
            slotWait: s.slotWait, draws: s.draws, shadows: s.shadowDraws, reusedCascades: s.reusedCascades,
            jsChecks: c?.jsDrawChecks, admission: c?.registrationDrawChecks, uploads: c?.uniformUploadBytes,
            residentHits: c?.uniformResidentHits, world: c?.renderWorld };
        }),
      viewTotals: viewTotals(samples),
      ...times,
      workload: {
        drawsMedian: pct('drawCalls', .5), drawsP95: pct('drawCalls', .95),
        trianglesMedian: pct('triangles', .5), trianglesP95: pct('triangles', .95),
        mergedDrawsMedian: pct('mergedDraws', .5), mergedDrawsP95: pct('mergedDraws', .95),
        trimmedInstancesMedian: pct('trimmedInstances', .5), trimmedInstancesP95: pct('trimmedInstances', .95),
        initialBufferReadsMedian: reads?.median ?? null, initialBufferReadsP95: reads?.p95 ?? null,
        replayMedian: pct('replay', .5), replayP95: pct('replay', .95),
        jsMedian: pct('js', .5), jsP95: pct('js', .95),
        preparedMedian: pct('prepared', .5), preparedP95: pct('prepared', .95),
        plainMedian: pct('plain', .5), plainP95: pct('plain', .95),
        reusedCascadesMedian: pct('reusedCascades', .5), reusedCascadesP95: pct('reusedCascades', .95),
        deferredCascadesMedian: pct('deferredCascades', .5), deferredCascadesP95: pct('deferredCascades', .95),
        reusedReflectionsMedian: pct('reusedReflections', .5), reusedReflectionsP95: pct('reusedReflections', .95),
        deferredReflectionsMedian: pct('deferredReflections', .5), deferredReflectionsP95: pct('deferredReflections', .95),
        detailDrawsMedian: pct('detailDraws', .5), detailDrawsP95: pct('detailDraws', .95),
        mainDrawsMedian: pct('mainDraws', .5), mainDrawsP95: pct('mainDraws', .95),
        mainTrianglesMedian: pct('mainTriangles', .5), mainTrianglesP95: pct('mainTriangles', .95),
        aoGuideDrawsMedian: pct('aoGuideDraws', .5), aoGuideDrawsP95: pct('aoGuideDraws', .95),
        aoGuideTrianglesMedian: pct('aoGuideTriangles', .5), aoGuideTrianglesP95: pct('aoGuideTriangles', .95),
        shadowDrawsMedian: pct('shadowDraws', .5), shadowDrawsP95: pct('shadowDraws', .95),
        shadowTrianglesMedian: pct('shadowTriangles', .5), shadowTrianglesP95: pct('shadowTriangles', .95),
        reflectionDrawsMedian: pct('reflectionDraws', .5), reflectionDrawsP95: pct('reflectionDraws', .95),
        reflectionTrianglesMedian: pct('reflectionTriangles', .5), reflectionTrianglesP95: pct('reflectionTriangles', .95),
        nativeDrawsMedian: pct('nativeDraws', .5), nativeDrawsP95: pct('nativeDraws', .95),
        nativeListsMedian: pct('nativeLists', .5), nativeListsP95: pct('nativeLists', .95),
        templateBuildsMedian: pct('templateBuilds', .5), templateBuildsP95: pct('templateBuilds', .95),
        sceneWalksMedian: pct('sceneWalks', .5), sceneWalksP95: pct('sceneWalks', .95),
        worldUpdatesMedian: pct('worldUpdates', .5), worldUpdatesP95: pct('worldUpdates', .95),
        reusedWorldsMedian: pct('reusedWorlds', .5), reusedWorldsP95: pct('reusedWorlds', .95),
        velocityMergedMedian: pct('velocityMerged', .5), velocityMergedP95: pct('velocityMerged', .95),
        extraSpansMedian: pct('extraSpans', .5), extraSpansP95: pct('extraSpans', .95),
        trimmedTrianglesMedian: pct('trimmedTriangles', .5), trimmedTrianglesP95: pct('trimmedTriangles', .95),
        nativeSortsMedian: pct('nativeSorts', .5), nativeSortsP95: pct('nativeSorts', .95),
        reusedCullsMedian: pct('reusedCulls', .5), reusedCullsP95: pct('reusedCulls', .95),
        reusedSurfaceRangesMedian: pct('reusedSurfaceRanges', .5), reusedSurfaceRangesP95: pct('reusedSurfaceRanges', .95),
        skippedNonCastersMedian: pct('skippedNonCasters', .5), skippedNonCastersP95: pct('skippedNonCasters', .95),
        worldFallbacksMedian: pct('worldFallbacks', .5), worldFallbacksP95: pct('worldFallbacks', .95),
        rayWalksMedian: pct('rayWalks', .5), rayWalksP95: pct('rayWalks', .95),
      },
      drawCadence: drawCadence(samples),
      lastFrame, batching: batching ? { enabled: batching.enabled, ...batching.stats } : null,
      warm, intervals: samples.length, frameMedianMs: pct('ms',.5), frameP95Ms: pct('ms',.95),
      frameP99Ms: pct('ms',.99), frameMaxMs: pct('ms',1), framesOver100Ms: samples.filter(s => s.ms > 100).length,
      gpuMedianMs: gpuStats.median ?? null, gpuP95Ms: gpuStats.p95 ?? null,
      gpuP99Ms: gpuStats.p99 ?? null, gpuMaxMs: gpuStats.max ?? null,
      slotWaitMedianMs: pct('slotWait',.5), slotWaitP95Ms: pct('slotWait',.95),
      processCpuMsPerFrame: (used.user+used.system)/1000/samples.length,
      peakTrackedMB: mem.length ? Math.max(...mem.map(m=>m.renderTargetMB+m.textureMB+m.bufferMB)) : null,
      aliasViolationsAtStart: violations, aliasViolationsAtEnd: last?.aliasViolations };
    writeFileSync(file, JSON.stringify(result,null,2));
    const diagnostics = result.optimizations;
    if (diagnostics.actions.length)
      console.warn('[3Dog Native] ' + diagnostics.actions[0] + ' See optimizations in ' + file + ' or --schema optimizations.');
    const d = result.drawCadence;
    if (d && d.peakFrameMeanMs > d.otherFrameMeanMs && d.peakDraws >= 1.25 * d.medianDraws) {
      console.warn(`[threedog] Every ${d.periodFrames} frames: ${d.peakDraws} draws (median ${d.medianDraws}), ${d.peakFrameMeanMs} ms vs ${d.otherFrameMeanMs} ms. Check periodic shadow and capture passes in the frame graph.`);
    }
  }
  return { take, save, beginStep() { timer?.enter('stepOther'); }, endStep() { timer?.enter(null); } };
}
