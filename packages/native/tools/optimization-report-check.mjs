// CPU only. The live profiler and recorded frames use the same evidence.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { inspectOptimizations, optimizationReport } from '../src/scene/optimizationReport.js';

const world = { hits: 2, misses: 1, reasons: { 'instance transform': 1 }, fallback: null,
  worldReads: 3, rasterReads: 0, runMatrices: 7, mergedDraws: 15, retiredViews: 0,
  retiredSlots: 1, localRetiredSlots: 1, byView: [0, 8, 2, 1, 0] };
const first = { renderWorld: world, mergedDraws: 20 };
const second = { renderWorld: { ...world, hits: 0, misses: 3, reasons: { objectHook: 3 }, fallback: 'objectHook',
  worldReads: 40, rasterReads: 12, runMatrices: 0, mergedDraws: 0, retiredViews: 1,
  retiredSlots: 13, localRetiredSlots: 2, byView: [0, 0, 0, 0, 0] }, mergedDraws: 4 };
const evidence = (...rows) => optimizationReport(null, rows).paths.replay.evidence.renderWorld;
const result = evidence(first, second);
assert.equal(result.mergedDraws, 15);
assert.equal(result.runMatrices, 7);
assert.equal(result.worldReads, 43);
assert.equal(result.rasterReads, 12);
assert.equal(result.retiredViews, 1);
assert.equal(result.retiredSlots, 14);
assert.equal(result.localRetiredSlots, 3);
assert.equal(result.hits, 2);
assert.equal(result.misses, 4);
assert.deepEqual(result.byView, { other: 0, main: 8, guide: 2, shadow: 1, reflection: 0 });
assert.deepEqual(result.fallback, { objectHook: 1 }, 'scene fallback counts frames separately from missed decisions');
assert.deepEqual(result.reasons, { objectHook: 3, 'instance transform': 1 });
assert.equal(result.reason, 'objectHook');
assert.match(result.scope.worldReads, /moving/);
assert.equal(optimizationReport(null, [first, second]).paths.runs.evidence.mergedDraws, 24);
const live = inspectOptimizations({ renderer: { frame: { describe: () => ({ scene: first }) } } });
assert.deepEqual(live.paths.replay.evidence.renderWorld, evidence(first));
assert.deepEqual(evidence(first).fallback, {});
assert.equal(evidence(first).rasterReads, 0);

const legacy = { renderWorld: { worldReads: 4, retiredSlots: 9, byView: [0, 1] } };
const mixed = evidence(first, legacy);
assert.equal(mixed.worldReads, 7);
assert.equal(mixed.retiredSlots, 10);
assert.equal(mixed.byView.main, 9);
assert.equal(mixed.byView.shadow, null);
for (const key of ['runMatrices', 'mergedDraws', 'localRetiredSlots', 'reasons', 'fallback', 'rasterReads'])
  assert.equal(mixed[key], null, key);
assert.equal(evidence({ renderWorld: {} }).byView.main, null);
assert.equal(evidence(first, null), null);
assert.equal(evidence(first, {}), null);
assert.equal(evidence({}), undefined, 'writable Three keeps its existing report shape');
const final = { ...world, requests: 4, fullViews: 1, partialViews: 1, compatViews: 1, abortedViews: 1,
  missingItems: 2, reusedItems: 315, fallbackItems: 6, sharedUpdates: 3, sharedGroups: 2,
  worldVisits: 30, rasterVisits: 25, nativeSegments: 4,
  misses: 12, reasons: { 'coverage target': 9, 'resources changed': 3 } };
const selected = { renderWorld: final };
const report = optimizationReport(null, [selected, selected]).paths.replay;
const counters = report.evidence.renderWorld;
assert.equal(counters.requests, 8);
assert.equal(counters.fullViews + counters.partialViews + counters.compatViews + counters.abortedViews, counters.requests);
assert.equal(counters.misses, 24, 'several selection events can belong to the same request');
assert.equal(counters.missingItems, 4);
assert.equal(counters.reusedItems, 630);
assert.equal(counters.fallbackItems, 12);
assert.equal(counters.sharedUpdates, 6);
assert.equal(counters.sharedGroups, 4);
assert.equal(counters.worldVisits, 60);
assert.equal(counters.rasterVisits, 50);
assert.equal(counters.nativeSegments, 8);
assert.equal(evidence(first, selected).worldVisits, null);
assert.equal(evidence(first, selected).rasterVisits, null);
assert.equal(report.status, 'partial');
assert.equal(evidence(selected, legacy).requests, null);
assert.equal(evidence(selected, legacy).sharedGroups, null);
assert.equal(evidence({ renderWorld: { ...final, requests: 9 } }).requests, null, 'inconsistent request totals are unusable');
assert.equal(evidence({ renderWorld: { ...final, requests: 9 } }, { renderWorld: { ...final, requests: 0 } }).fullViews, null);
assert.equal(evidence({ renderWorld: { ...final, requests: 9 } }).missingItems, 2, 'work remains independently measurable');
assert.deepEqual(inspectOptimizations({ renderer: { frame: { describe: () => ({ scene: selected }) } } })
  .paths.replay.evidence.renderWorld, evidence(selected));
// Exercise the actual live control and frame adapter with no device. The
// before-draw hook starts a new serial, so an interval covers the prior one.
const stub = 'data:text/javascript,export const native={}';
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon) return { shortCircuit: true, url: stub };
  return next(spec, ctx);
} });
const { Frame } = await import('../src/frame.js');
const { registerProfilerMethods } = await import('../src/control/profilerMethods.js');
hooks.deregister();
const { native } = await import(stub);
native.frameStats = () => ({});
const adapter = new Frame({ records: { summary: () => ({}) },
  backend: { _stream: { batchStats: { nonempty: 8, lists: 3, uploads: 2 } } },
  _worldViews: { describe: () => ({ hits: 2, partialViews: 1, nativeSegments: 5, draws: 317 }) } });
const counted = adapter.describe(true);
assert.equal(counted.scene.nativeLists, 6, 'one logical list can use several resident calls');
assert.equal(counted.scene.nativeDraws, 325);
let row, sample, clock = 100, stopped = 0;
const budget = { realtime: true, stepped: false, sample: () => ({ queuedModels: engine.renderCount }),
  describe: () => assert.fail('must not format a report while sampling') };
const engine = { _runtime: { workBudget: budget }, renderer: { backend: { gpuMs: 8000 } },
  onBeforeDraw(fn) { sample = fn; return { remove() { stopped++; } }; } };
engine.renderer.frame = new Frame(engine.renderer);
const calls = {};
registerProfilerMethods({ register(name, spec) { calls[name.slice(9)] = spec.handler; }, onDispose() {} }, engine);
native.frameStats = (totalsOnly, trace, compact) => {
  assert.ok(totalsOnly && compact, 'sample without pass descriptions or a scene scan');
  return row;
};
const realNow = performance.now;
try {
  performance.now = () => clock;
  calls.start({});
  for (const [serial, gpu, ms, elapsed] of [[9, 7, 777, 0], [10, 8, 999, 1], [11, 9, 80, 2],
    [12, 9, 4, 3], [13, 10, 8, 4], [14, 11, 6, 90]]) {
    clock += elapsed;
    engine.renderCount = serial;
    row = { recordingFrame: serial, frame: gpu, gpuMs: ms, draws: 17, dispatches: 3,
      gpuViewsMs: { main: ms, aoGuide: 0, reflection: 0, shadow: 0, other: 0 } };
    sample();
  }
  const live = calls.summary();
  assert.equal(live.samples, 6);
  assert.equal(live.cpuFrameMs.count, 5);
  assert.equal(live.cpuFrameMs.p95, 90);
  assert.equal(live.gpuFrameMs.count, 3);
  assert.equal(live.gpuFrameMs.median, 6);
  assert.equal(live.measurement.realtime, true);
  assert.equal(live.measurement.gpuRepeated, 1);
  assert.equal(live.measurement.gpuOutside, 1);
  const log = calls.frameLog({ clear: true });
  assert.equal(log.items[1].recordingFrame, 9);
  assert.equal(log.items[1].work.queuedModels, 9, 'live activity refers to the interval start');
  assert.equal(log.items[1].alignedGpuMs, 4, 'select the final observation, even if the log request is paged');
  assert.equal(log.items[1].draws, 17);
  assert.equal(log.items[1].dispatches, 3);
  budget.stepped = true; budget.realtime = false;
  clock += 10000;
  sample();
  assert.equal(calls.summary().cpuFrameMs.count, 0, 'clear resets the interval anchor');
  clock += 5; sample();
  assert.equal(calls.summary().measurement.realtime, false);
  assert.equal(calls.summary().measurement.stepped, true);
  calls.stop();
  assert.equal(stopped, 1);
} finally { performance.now = realNow; }
console.log('resident optimization and live sampling evidence OK');
