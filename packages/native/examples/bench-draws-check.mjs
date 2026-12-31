import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { meter } from '../src/frameMeter.js';

const path = join(tempProject('draw-cadence-'), 'test.json');
function record(draws, workload = false, noOpRecords = 0, timed = true, timings = [], cameraPath = null, resize = false, workBudget) {
  let scene, wait = 512.5;
  const render = {};
  const camera = cameraPath ? { matrixWorld: { elements: new Float64Array(16) } } : null;
  const host = {
    width: 1600, height: 900, gfx: { quality: { preset: 'high' } }, camera, _runtime: { headless: true, workBudget },
    renderer: { info: { render }, frame: { describe(totalsOnly) {
      assert.equal(totalsOnly, true, 'meter must avoid building the pass list');
      return { scene, graph: { initialBufferReads: 17 }, slotWaitTotalMs: timed ? wait : undefined,
        ...timings.shift() };
    } } },
    quality: { describe: () => ({ levers: {} }), caps: {} },
  };
  const m = meter(host, 1);
  for (const [i, value] of [1000, 999, ...draws].entries()) {
    if (camera) camera.matrixWorld.elements[12] = cameraPath[i];
    if (resize) host.width = i === 2 ? 800 : 1600;
    scene = value == null ? null : { fast: value - 3 + noOpRecords, js: 3, mergedDraws: value - 10, trimmedInstances: value * 3,
      nativeDraws: value, nativeLists: value / 10, templateBuilds: 0, sceneWalks: 1, worldUpdates: 2, rayWalks: 1,
      shadowDraws: value / 2, shadowTriangles: value * 6, reflectionDraws: value / 5, reflectionTriangles: value * 2,
      mainDraws: value / 5, mainTriangles: value * 2, aoGuideDraws: value / 10, aoGuideTriangles: value,
      deferredCascades: 1, reusedReflections: 2, deferredReflections: 3, detailDraws: 4,
      reusedWorlds: value * 4, velocityMerged: value - 30, extraSpans: 3,
      nativeSorts: 2, skippedNonCasters: value / 2, trimmedTriangles: 14000,
      reusedCulls: 1, reusedSurfaceRanges: 6,
      plain: value - 1, prepared: 2, worldFallbacks: 0, reusedCascades: 3 };
    render.triangles = value == null ? undefined : value * 12;
    render.drawCalls = value;
    wait += value === 300 ? 4.5 : .25;
    m.take(i);
  }
  m.save(path);
  const report = JSON.parse(readFileSync(path, 'utf8'));
  if (workload === 'report') return report;
  return workload ? report.workload : report.drawCadence;
}
const pattern = Array.from({ length: 32 }, (_, i) => i % 7 === 1 ? 300 : 100);
const result = record(pattern);
const timed = record(pattern, 'report');
assert.equal(timed.conditions.resolution, '1600x900');
assert.equal(timed.conditions.preset, 'high');
assert.equal(timed.conditions.headless, true);
assert.equal(timed.conditions.route, null);
assert.equal(timed.conditions.changed, false);
assert.equal(record([40, 40], 'report', 0, true, [], null, true).conditions.changed, true);
// Two equally long walks with identical ends and different trajectories.
const route = sign => record([40, 40], 'report', 0, true, [], [9, 0, sign, 0]).conditions.route;
assert.match(route(1), /^[a-f0-9]{64}$/);
assert.equal(route(1), route(1));
assert.notEqual(route(-1), route(1));
const drawTotal = pattern.reduce((a, b) => a + b, 0);
const spans = record([100, 300], 'report', 0, true, [999, 4, 7].map(n => ({
  scene: { nativeSpanDraws: n, nativeSpans: 1, nativeSpanWords: 2 * n, uniformUploadBytes: n * 256,
    uniformReuseBytes: 0, uniformDescriptorReuses: 0, barriers: 0, representatives: 1 },
}))).optimizations.paths.replay.evidence;
assert.equal(spans.nativeSpanDraws, 11, 'exclude the initial timing anchor from command totals');
assert.equal(spans.nativeSpans, 2);
assert.equal(spans.nativeSpanWords, 22);
assert.equal(spans.uniformUploadBytes, 2816);
assert.equal(spans.representatives, 2);
assert.equal(spans.uniformReuseBytes, 0);
assert.equal(timed.optimizations.paths.replay.evidence.uniformReuseBytes, null, 'missing plugin counters stay unknown');
assert.deepEqual(timed.viewTotals, {
  draws: drawTotal, triangles: drawTotal * 12,
  main: { draws: drawTotal / 5, triangles: drawTotal * 2, trianglePercent: 16.67 },
  aoGuide: { draws: drawTotal / 10, triangles: drawTotal, trianglePercent: 8.33 },
  shadow: { draws: drawTotal / 2, triangles: drawTotal * 6, trianglePercent: 50 },
  reflection: { draws: drawTotal / 5, triangles: drawTotal * 2, trianglePercent: 16.67 },
  other: { draws: 0, triangles: drawTotal, trianglePercent: 8.33 },
});
assert.equal(record([null, null], 'report').viewTotals, null);
assert.equal(timed.gpuViews, null);
const sample = (cpuFrame, frame, main) => ({ cpuFrame, frame, gpuMs: main + 5,
  gpuViewsMs: { main, aoGuide: 1, shadow: 2, reflection: 1, other: 1 } });
const delayed = record([100, 100, 100, 100, 100, 100], 'report', 0, true, [
  sample(10, 9, 90), sample(11, 10, 80), sample(12, 11, 3), sample(13, 11, 3),
  sample(14, 12, 5), { frame: 13, cpuFrame: 15, gpuMs: 12 }, sample(16, 14, 7),
]);
assert.equal(delayed.gpuViews.frames, 3, 'ignore warm, repeated and incomplete GPU frames');
assert.deepEqual(delayed.gpuViews.main, { meanMs: 5, medianMs: 5, p95Ms: 7 });
assert.deepEqual(delayed.gpuViews.total, { meanMs: 10, medianMs: 10, p95Ms: 12 });
assert.equal(delayed.gpuMedianMs, 10, 'headline must use the same completed serials as the GPU breakdown');
assert.equal(delayed.gpuP95Ms, 12);
assert.equal(delayed.measurement.gpuFrames, 3);
assert.equal(delayed.measurement.gpuRepeated, 1);
assert.equal(delayed.measurement.gpuOutside, 1);
assert.equal(delayed.measurement.gpuIncomplete, 1);
assert.equal(delayed.measurement.percentile, 'nearest-rank');
assert.equal(delayed.rawFrames.length, delayed.intervals);
assert.equal(delayed.rawFrames[0].gpuMs, 8, 'associate with the measured frame, not the observation');
assert.equal(delayed.rawFrames[2].gpuMs, null);
assert.equal(delayed.rawFrames[3].gpuMs, 12);
assert.equal(delayed.measurement.realtime, null);
let bytes = 777;
const measured = record([100, 100], 'report', 0, true, [], null, false,
  { stepped: true, realtime: false, sample: () => ({ textureUploadBytesTotal: bytes += 11 }) });
assert.equal(measured.measurement.realtime, false);
assert.equal(measured.measurement.stepped, true);
assert.deepEqual(measured.rawFrames.map(s => s.textureUploadBytes), [11,11], 'exclude anchor uploads');
assert.equal(measured.measurement.textureUploadBytes, 22);
assert.equal(delayed.measurement.textureUploadBytes, null);
assert.ok(delayed.measurement.observerMs.count === delayed.intervals);
assert.equal(record([100,100], 'report', 0, true, [{}, {gpuMs: 3}, {gpuMs: 8}]).gpuMedianMs, null);
// beginFrame publishes graph/CPU numbers for the previous serial. A
// submitted timer from the warm frame must not reach either breakdown.
const profile = (serial, gpu, ms) => ({
  ...sample(serial - 1, gpu, ms), recordingFrame: serial,
  cpuMs: { record: serial - 1, compile: 0.125, replay: .75 },
  graph: { initialBufferReads: serial < 3 ? 9000 : 17, ops: serial * 10,
    indirectVisits: serial < 3 ? 9000 : serial, geometryProbes: serial * 2, readBindingHits: 0, barrierStates: serial === 4 ? undefined : 0 },
  gpuPassNames: ['draw', 'draw', 'draw', '__proto__'],
  gpuPassTimes: [1, ms, 3, .75, 3, 1.25, 0, .25],
});
const phases = record([50, 50, 50, 50], 'report', 0, true, [
  profile(1, 0, 90), profile(2, 1, 80), profile(3, 1, 70), profile(4, 3, 3), profile(5, 4, 5),
]);
assert.equal(phases.gpuViews.frames, 2);
assert.equal(phases.gpuPasses.frames, 2);
assert.deepEqual(phases.gpuPasses.top.map(p => [p.name, p.view, p.meanMs, p.activeFrames]),
  [['draw','main',4,2], ['draw','shadow',2,2], ['__proto__','other',.25,2]]);
assert.equal(phases.gpuPasses.unassignedMeanMs, 2.75);
assert.equal(phases.graphCpu.frames, 3);
assert.equal(phases.gpuMedianMs, 8);
assert.equal(phases.rawFrames[0].graphCpuMs.record, 2);
assert.equal(phases.rawFrames[3].graphCpuMs, null);
assert.deepEqual(phases.graphCpu.counters.indirectVisits, { median: 4, p95: 5 });
assert.deepEqual(phases.graphCpu.counters.geometryProbes, { median: 8, p95: 10 });
assert.equal(phases.graphCpu.counters.geometryRestores, null, 'legacy recordings do not prove that restore work was zero');
assert.deepEqual(phases.graphCpu.counters.ops, { median: 40, p95: 50 });
assert.deepEqual(phases.graphCpu.counters.readBindingHits, { median: 0, p95: 0 });
assert.equal(phases.graphCpu.counters.barrierStates, null, 'incomplete graph counts cannot imply zero work');
assert.equal(phases.workload.initialBufferReadsP95, 17, 'exclude the warm frame from graph counters');
assert.deepEqual(phases.graphCpu.record, { meanMs: 3, medianMs: 3, p95Ms: 4 });
assert.equal(timed.graphCpu, null);
assert.equal(timed.gpuPasses, null);
assert.equal(timed.slotWaitMedianMs, .25);
assert.equal(timed.slotWaitP95Ms, 4.5);
assert.equal(record(pattern, 'report', 0, false).slotWaitMedianMs, null, 'do not invent zero for missing timers');
assert.equal(result?.periodFrames, 7);
assert.equal(result.peakDraws, 300);
assert.equal(record(pattern, false, 20).peakDraws, 300, 'ignore records that emit no GPU draw');
assert.equal(result.medianDraws, 100);
assert.equal(result.peakFrames, 5);
assert.equal(record(pattern.slice(0, 9)), null);
assert.equal(record(pattern.with(12, 300)), null);
assert.equal(record(pattern.with(12, null)), null);
assert.equal(record(Array(32).fill(100)), null);
assert.deepEqual(record(pattern, true), {
  drawsMedian: 100, drawsP95: 300, trianglesMedian: 1200, trianglesP95: 3600,
  mergedDrawsMedian: 90, mergedDrawsP95: 290, trimmedInstancesMedian: 300, trimmedInstancesP95: 900,
  initialBufferReadsMedian: 17, initialBufferReadsP95: 17,
  replayMedian: 97, replayP95: 297, jsMedian: 3, jsP95: 3,
  preparedMedian: 2, preparedP95: 2, plainMedian: 99, plainP95: 299, worldFallbacksMedian: 0, worldFallbacksP95: 0,
  reusedCascadesMedian: 3, reusedCascadesP95: 3,
  deferredCascadesMedian: 1, deferredCascadesP95: 1, reusedReflectionsMedian: 2, reusedReflectionsP95: 2,
  deferredReflectionsMedian: 3, deferredReflectionsP95: 3, detailDrawsMedian: 4, detailDrawsP95: 4,
  reusedWorldsMedian: 400, reusedWorldsP95: 1200, velocityMergedMedian: 70, velocityMergedP95: 270,
  extraSpansMedian: 3, extraSpansP95: 3,
  nativeSortsMedian: 2, nativeSortsP95: 2, skippedNonCastersMedian: 50, skippedNonCastersP95: 150,
  reusedCullsMedian: 1, reusedCullsP95: 1,
  reusedSurfaceRangesMedian: 6, reusedSurfaceRangesP95: 6,
  trimmedTrianglesMedian: 14000, trimmedTrianglesP95: 14000,
  mainDrawsMedian: 20, mainDrawsP95: 60, mainTrianglesMedian: 200, mainTrianglesP95: 600,
  aoGuideDrawsMedian: 10, aoGuideDrawsP95: 30, aoGuideTrianglesMedian: 100, aoGuideTrianglesP95: 300,
  shadowDrawsMedian: 50, shadowDrawsP95: 150, shadowTrianglesMedian: 600, shadowTrianglesP95: 1800,
  reflectionDrawsMedian: 20, reflectionDrawsP95: 60, reflectionTrianglesMedian: 200, reflectionTrianglesP95: 600,
  nativeDrawsMedian: 100, nativeDrawsP95: 300, nativeListsMedian: 10, nativeListsP95: 30,
  templateBuildsMedian: 0, templateBuildsP95: 0, sceneWalksMedian: 1, sceneWalksP95: 1,
  worldUpdatesMedian: 2, worldUpdatesP95: 2, rayWalksMedian: 1, rayWalksP95: 1,
});
assert.equal(record([null, null], true).trianglesMedian, null);
console.log('Native bench recurring draws OK');
