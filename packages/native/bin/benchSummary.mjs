// Read-only counterpart of profiler.optimizations. The only file inputs
// are the two paths explicitly given to the CLI. A benchmark is data, never
// a source of project paths, import names, shell commands or RPC requests.
import { readFileSync } from 'node:fs';
import { replayCounters, viewCounters, worldCounters, coverageCounters, coverageEvidence } from '../src/scene/optimizationReport.js';
import { stages } from '../src/scene/renderMeter.js';

function read(path) {
  const data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!Number.isSafeInteger(data?.intervals) || data.intervals < 1 ||
      !Number.isFinite(data.frameMedianMs) || data.frameMedianMs < 0 ||
      !Number.isFinite(data.frameP95Ms) || data.frameP95Ms < 0 ||
      !data.workload || typeof data.workload !== 'object' || Array.isArray(data.workload))
    throw Error('Expected a Native bench report with intervals, frame timings and workload.');
  const paths = data.optimizations?.paths;
  const replay = paths?.replay?.evidence, views = paths?.views?.evidence;
  const resident = paths?.resident?.evidence;
  if (resident && typeof resident === 'object') for (const key of coverageCounters) resident[key] ??= null;
  const ranges = paths?.ranges?.evidence;
  if (ranges && typeof ranges === 'object') {
    ranges.reusedSurfaceRanges ??= null;
    for (const [key, value] of Object.entries(coverageEvidence(resident))) ranges[key] ??= value;
  }
  if (replay && typeof replay === 'object') {
    for (const key of replayCounters) replay[key] ??= null;
    replay.spanAttempts ??= null;
    replay.spanStops ??= null;
    if (replay.renderWorld && typeof replay.renderWorld === 'object')
      for (const key of worldCounters) replay.renderWorld[key] ??= null;
  }
  if (views && typeof views === 'object') {
    for (const key of viewCounters) views[key] ??= null;
    views.cascadeChanges ??= null;
    views.mirrorMotion ??= null;
  }
  return data;
}

const frameKeys = ['frameMedianMs', 'frameP95Ms', 'frameP99Ms', 'frameMaxMs'];
const keys = [...frameKeys, 'processCpuMsPerFrame', 'gpuMedianMs', 'gpuP95Ms', 'gpuP99Ms', 'gpuMaxMs',
  'slotWaitMedianMs', 'slotWaitP95Ms', 'drawsMedian', 'trianglesMedian', 'shadowTrianglesMedian',
  'reflectionTrianglesMedian', 'jsMedian', 'preparedMedian', 'replayMedian', 'peakTrackedMB'];

function metrics(data) {
  const value = v => Number.isFinite(v) && v >= 0 ? v : null;
  const result = Object.fromEntries(keys.map(k => [k, value(data[k] ?? data.workload[k])]));
  for (const stage of stages) {
    const t = data.renderThread?.[stage];
    result[stage + 'MedianMs'] = value(t?.medianMs);
    result[stage + 'P95Ms'] = value(t?.p95Ms);
  }
  return result;
}

function compare(before, after) {
  // A benchmark alone cannot establish scene identity, image parity or
  // isolation. Changes here are observations, never an automatic pass.
  const differences = [], unverified = ['scene', 'backgroundLoad', 'imageParity'], problems = [];
  const check = (key, a, b) => {
    if (a == null || b == null) unverified.push(key);
    else if (a !== b) differences.push(key);
  };
  for (const key of ['adapter', 'intervals', 'warm']) check(key, before[key], after[key]);
  for (const key of ['percentile', 'gpu', 'realtime', 'stepped'])
    check('measurement.' + key, before.measurement?.[key], after.measurement?.[key]);
  if (!!before.measurement !== !!after.measurement) differences.push('measurement');
  // Quality writes explicit null when there is no upscaler. Its inactive
  // preset may still be 'quality'. Missing fields in legacy files are unknown.
  const mode = data => data.upscale === null ? false : data.upscale;
  check('upscale', mode(before), mode(after));
  if (before.upscale && after.upscale) check('upscalePreset', before.conditions?.upscalePreset, after.conditions?.upscalePreset);
  for (const key of ['route', 'resolution', 'preset', 'headless', 'adaptive'])
    check(key, before.conditions?.[key], after.conditions?.[key]);
  if (before.conditions?.changed || after.conditions?.changed) differences.push('conditionsChangedDuringRun');
  for (const key of ['path', 'rayUse', 'gtao', 'rtShadow', 'rtSpecular'])
    check(key, before.path?.[key], after.path?.[key]);
  check('giState', before.path?.giState?.state, after.path?.giState?.state);
  for (const key of ['step', 'probe', 'verify', 'recordsDisabled'])
    check(key, before.optimizations?.diagnostics?.[key], after.optimizations?.diagnostics?.[key]);
  for (const [side, data] of [['before', before], ['after', after]]) {
    const pending = data.optimizations?.paths?.replay?.evidence?.unreadyDraws;
    if (pending > 0) problems.push(side + '.unreadyDraws');
    else if (pending !== 0) unverified.push(side + '.unreadyDraws');
    const start = data.aliasViolationsAtStart, end = data.aliasViolationsAtEnd;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
      if (end > start) problems.push(side + '.aliasViolations');
      else if (end !== start || start > 0) unverified.push(side + '.aliasViolations');
    } else unverified.push(side + '.aliasViolations');
  }
  // Matching endpoints cannot prove the same route. Motion summaries can
  // still catch a stationary baseline compared with a walking sequence.
  for (const k of ['moving', 'distance']) check('camera.' + k, before.cameraMotion?.[k], after.cameraMotion?.[k]);
  for (const k of ['start', 'end']) check('camera.' + k,
    JSON.stringify(before.cameraMotion?.[k] ?? undefined), JSON.stringify(after.cameraMotion?.[k] ?? undefined));
  const left = metrics(before), right = metrics(after), rows = {};
  const status = problems.length ? 'invalid' : differences.length ? 'mismatch' : 'unverified';
  for (const key of Object.keys(left)) {
    const a = left[key], b = right[key];
    const unknownGpu = key.startsWith('gpu') && unverified.includes('measurement.gpu');
    rows[key] = { before: a, after: b, changePercent: unknownGpu || status !== 'unverified' || a === null || a === 0 || b === null
      ? null : +((b / a - 1) * 100).toFixed(2) };
  }
  const slowerFrames = status === 'unverified' ?
    frameKeys.filter(key => left[key] !== null && right[key] > left[key]) : [];
  return { status, differences, unverified, problems, slowerFrames, metrics: rows };
}

function leaders(data) {
  let host = null, gpu = null;
  for (const [stage, t] of Object.entries(data.renderThread ?? {})) {
    if (Number.isFinite(t?.medianMs) && t.medianMs > (host?.medianMs ?? 0)) host = { stage, ...t };
  }
  if (Array.isArray(data.gpuPasses?.top)) for (const t of data.gpuPasses.top) {
    if (typeof t?.name === 'string' && Number.isFinite(t.meanMs) && t.meanMs > (gpu?.meanMs ?? 0)) gpu = t;
  }
  return { host, gpu };
}

// Geometry covers all submitted samples. GPU timings cover only complete
// frames. Share the view labels, but keep the denominators separate.
function viewCosts(data) {
  const gpu = data.gpuViews, total = gpu?.total?.meanMs;
  if (!data.viewTotals && !gpu) return null;
  const costs = {};
  for (const view of ['main', 'aoGuide', 'shadow', 'reflection', 'other']) {
    const row = data.viewTotals?.[view], mean = gpu?.[view]?.meanMs;
    costs[view] = {
      draws: row?.draws ?? null, triangles: row?.triangles ?? null, trianglePercent: row?.trianglePercent ?? null,
      gpuMeanMs: mean ?? null,
      gpuPercent: Number.isFinite(mean) && Number.isFinite(total) && total > 0 ? +(100 * mean / total).toFixed(2) : null,
    };
  }
  return costs;
}

export function benchSummary(args) {
  if (args[0] !== 'profiler.optimizations' || args[1] !== '--report' ||
      !(args.length === 3 || (args.length === 5 && args[3] === '--before')) ||
      !args[2] || args[2].startsWith('--') || args[4]?.startsWith('--'))
    throw Error('Usage: profiler.optimizations --report after.bench.json [--before before.bench.json]');
  const data = read(args[2]), best = leaders(data);
  const paths = data.optimizations?.paths;
  const resident = paths?.resident?.evidence, views = paths?.views?.evidence;
  const replay = paths?.replay?.evidence;
  const hints = [];
  if (best.host?.stage === 'submit')
    hints.push('Draw preparation and submission lead the measured host scopes. Check material refresh, pass count and graphCpu before changing simulation.');
  if (replay?.jsRefresh > 0 && replay.prepared > replay.jsRefresh / 2)
    hints.push('Most JS refreshes used a prepared record. Native lists can include these draws. Inspect material and pass diversity before treating them as replay failures.');
  const occlusion = data.optimizations?.services?.rendering?.occlusion;
  if (occlusion?.watched === 0 && (occlusion.control === 'queries' || occlusion.control == null))
    hints.push('No occlusion groups were registered at inspection. This is the manual query count. Check HLOD cells and placement groups if expected.');
  if (resident?.coverageTests > 0)
    hints.push('Compare ranges.evidence.coverageTests with coverageHidden. The latter excludes registered occlusion queries.');
  if (views?.shadowRegionViews > 0)
    hints.push('shadowRegionViews counts partial updates. shadowSavedTiles counts retained tiles in those updates only. anchoredCascades is a fit decision, not a draw saving.');
  if (data.conditions?.changed)
    hints.push('The output resolution or preset changed during measurement. Compare fixed conditions separately.');
  if (resident?.items > 0 && resident.drawables === 0)
    hints.push('No drawable descriptions changed. Transform checks, bounds and view work are counted independently.');
  if (views?.cascadeChanges?.xy > 0)
    hints.push('XY-only light-space shifts still redraw the cascade. This count does not establish integer texel alignment or safe reuse.');
  if (views?.changedCascadeViews && views.reusedCascades === 0 && !views.cascadeChanges)
    hints.push('The report counts changed cascade views but lacks the reason breakdown. Camera motion alone cannot identify the cause.');
  else if (views?.changedCascadeViews && views.reusedCascades === 0)
    hints.push('Cold or changed cascade inputs prevented whole-view reuse. Compare shadow GPU time with its geometry share. Keep explicit quality and shadow budgets.');
  if (replay?.nativeSpanWords > 0)
    hints.push('nativeSpanWords counts 32-bit command words saved against DRAW_LIST, excluding template uploads. Draws in spans still execute on the GPU.');
  if (data.optimizations?.diagnostics && Object.values(data.optimizations.diagnostics).some(Boolean))
    hints.push('Diagnostics affected execution. Do not interpret this as normal runtime performance.');
  const comparison = args[4] ? compare(read(args[4]), data) : null;
  if (comparison?.slowerFrames.length)
    hints.push('Frame time increased for ' + comparison.slowerFrames.join(', ') + '. Check the complete frame and background load before attributing any stage savings.');
  if (comparison && comparison.status !== 'unverified')
    hints.push('Percent changes withheld. Check comparison.differences and comparison.problems.');
  return { source: 'bench', intervals: data.intervals, adapter: data.adapter ?? null,
    measurement: data.measurement ?? null, slowFrames: data.slowFrames ?? null,
    motion: data.cameraMotion ?? null, conditions: data.conditions ?? null, leaders: best, hints,
    metrics: metrics(data), viewCosts: viewCosts(data), gpuViews: data.gpuViews ?? null, gpuPasses: data.gpuPasses ?? null,
    renderThread: data.renderThread ?? null, graphCpu: data.graphCpu ?? null,
    optimizations: data.optimizations ?? null,
    ...(comparison ? { comparison } : {}),
    note: 'Replay and view counters are totals over sampled scenes. Null means unavailable. Host scopes measure elapsed time. Graph timers and GPU execution can overlap. A single run cannot attribute changes to one optimization. Check unverified conditions separately.' };
}
