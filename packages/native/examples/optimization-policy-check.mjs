import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tempProject } from './fixtures/tempProject.mjs';
import { optimizationPolicy, defaults, featureNames, optimizationGuide } from '../src/scene/optimizationPolicy.js';
import { optimizationReport, inspectOptimizations, PathEvidence } from '../src/scene/optimizationReport.js';
import { CameraMotion, RenderMeter, stageTimings } from '../src/scene/renderMeter.js';

assert.deepEqual(optimizationPolicy('auto'), defaults);
assert.ok(optimizationGuide.report.includes('engine.describe("frame").frame.scene.optimizations'));
assert.ok(Object.isFrozen(defaults));
for (const name of featureNames) {
  assert.equal(defaults[name], true);
  assert.equal(optimizationPolicy('off')[name], false);
  const config = optimizationPolicy('no-' + name);
  for (const key of featureNames) assert.equal(config[key], key !== name);
  assert.ok(optimizationGuide.features[name]);
}
for (const bad of ['no-views,no-views', '', 'replay', 'no-all', 'no-toString', 'auto,off'])
  assert.throws(() => optimizationPolicy(bad), /--optimizations/);
const evidence = new PathEvidence();
const before = { id: 17, name: 'live instance' };
evidence.skip('ranges.cullingDisabled', before);
evidence.skip('ranges.cullingDisabled', before);
evidence.candidates = 2;
before.name = 'renamed';
const first = { resident: { transforms: 40, nodes: 40, culls: 3 }, pathEvidence: evidence.snapshot(),
  reasons: [{ reason: 'new', count: 3 }], js: 3 };
evidence.beginFrame();
evidence.candidates = 1; evidence.rangeTests = 1; evidence.changedViews = 2;
evidence.skip('views.cascadeCold'); evidence.skip('views.cascadeXY');
evidence.skip('views.mirrorMotion');
const second = { resident: { nodes: 40, transforms: 1, culls: 1, reusedWalks: 2 }, pathEvidence: evidence.snapshot(),
  prepared: 2, fast: 4, js: 2, reasons: [{ reason: 'representative', count: 2 }], trimmedTriangles: 45000 };
const pipe = { policy: defaults, secondary: { describe: () => ({ mode: 'fixed', level: 0 }) } };
const renderer = { _nativeDrawing: pipe, drawingPipeline: pipe, records: { enabled: true } };
{
  const debug = new PathEvidence();
  const unsafe = { id: 4, type: 'Mesh', get name() { throw Error('diagnostic invoked a getter'); } };
  debug.skip('ranges.customBounds', unsafe);
  const example = { id: 4, name: 'Mesh' };
  assert.deepEqual(debug.snapshot().blocks['ranges.customBounds'].example, example);
  debug.skip('runs.material', new Proxy({}, { getOwnPropertyDescriptor() { throw Error('trap'); } }));
  assert.equal(debug.snapshot().blocks['runs.material'].example, undefined);
  const sample = { reasons: [{ reason: 'render callback', count: 1, example }] };
  assert.deepEqual(optimizationReport(renderer, [sample]).paths.replay.reasons[0].example, example);
  debug.spanAttempts = 3;
  debug.skip('span.ranges', unsafe);
  debug.skip('span.ranges', unsafe);
  const eligible = { fast: 10, pathEvidence: debug.snapshot(), nativeSpanDraws: 0, jsSpanItems: 4 };
  const spanReport = optimizationReport(renderer, [eligible, eligible]).paths.replay;
  assert.equal(spanReport.status, 'active', 'normal span boundaries are not draw fallbacks');
  assert.equal(spanReport.evidence.spanAttempts, 6);
  assert.equal(spanReport.evidence.spanStops[0].count, 4);
  assert.equal(spanReport.evidence.spanStops[0].code, 'ranges');
  assert.ok(spanReport.evidence.spanStops[0].action);
  assert.deepEqual(spanReport.evidence.spanStops[0].example, example);
  assert.equal(optimizationReport(renderer, [eligible, {}]).paths.replay.evidence.spanStops, null);
  assert.equal(optimizationReport(renderer, [eligible, {}]).paths.replay.evidence.spanAttempts, null);
  debug.beginFrame();
  assert.equal(debug.snapshot().spanAttempts, 0);
}
const engine = { gfx: { batching: { enabled: true, stats: { batches: 0, saved: 0 } } },
  _runtime: { workerPools: () => ({ cores: 8, assets: 1, png: 0, data: null,
    pipelines: { workers: 2, queued: 4, inFlight: 2, completedWaiting: 0 } }) },
  jobs: { frameMs: 1.125, pending: 4 }, data: { describe: () => ({ entities: 32, readbacks: 2,
    systems: [{ name: 'move', target: 'native' }, { name: 'step', target: 'js', nativeReason: 'unsupported expression' }] }) },
  threads: { describe: () => ({ budget: 0, lanes: { terrain: { where: 'main-thread' } } }) } };
const summary = optimizationReport(renderer, [first, second], engine);
assert.deepEqual(summary.disabled, []);
assert.equal(summary.samples, 2);
assert.equal(summary.paths.resident.evidence.nodes, 80);
assert.equal(summary.paths.resident.evidence.transforms, 41);
assert.equal(summary.paths.runs.status, 'idle');
assert.equal(summary.paths.replay.status, 'active');
assert.equal(summary.paths.ranges.status, 'partial');
assert.equal(summary.paths.ranges.reasons[0].example.name, 'live instance');
assert.equal(summary.paths.ranges.reasons[0].count, 2);
const covered = { resident: { coverageTests: 19, coveragePasses: 1, coverageSources: 2, occluded: 12, queryHidden: 3 } };
const coverage = optimizationReport(renderer, [covered]);
assert.equal(coverage.paths.ranges.status, 'active');
assert.equal(coverage.paths.ranges.evidence.coverageTests, 19);
assert.equal(coverage.paths.ranges.evidence.coverageHidden, 9);
assert.equal(optimizationReport(renderer, [covered, null]).paths.ranges.evidence.coverageHidden, null);
assert.equal(optimizationReport(renderer, [covered, first]).paths.ranges.evidence.coverageHidden, null);
assert.equal(optimizationReport(renderer, [{ resident: { queryHidden: 4, occluded: 4 } }]).paths.ranges.status, 'idle');
assert.equal(summary.paths.views.evidence.changedCascadeViews, 2);
assert.deepEqual(summary.paths.views.evidence.cascadeChanges, { cold: 1, settings: 0, projection: 0, basis: 0, depth: 0, xy: 1 });
assert.equal(summary.paths.views.evidence.mirrorMotion, 1);
assert.equal(summary.paths.views.status, 'idle', 'motion alone is not a fallback');
assert.deepEqual(summary.paths.views.reasons, []);
assert.equal(summary.paths.replay.evidence.representatives, null, 'never infer from the top reasons');
for (const name of ['jsObjectDispatches','jsDrawChecks','jsBindingChecks','jsSpanItems','spanMissDrawChecks','spanMissBindingChecks','spanProgramChecks','spanProgramReuses'])
  assert.equal(summary.paths.replay.evidence[name], null, 'do not derive missing JS work from native counts');
assert.equal(summary.paths.resident.evidence.jsRasterNodes, null);
assert.equal(summary.paths.resident.evidence.jsWorldApplies, null);
const stages = optimizationReport(renderer, [1,2].map(n => ({
  jsObjectDispatches: n, jsDrawChecks: 4*n, jsBindingChecks: 3*n, jsSpanItems: 2*n,
  spanMissDrawChecks: 2*n, spanMissBindingChecks: n, spanProgramChecks: n, spanProgramReuses: 5*n, resident: { jsRasterNodes: 7*n },
})));
assert.equal(stages.paths.replay.evidence.jsObjectDispatches, 3);
assert.equal(stages.paths.replay.evidence.jsDrawChecks, 12);
assert.equal(stages.paths.replay.evidence.jsBindingChecks, 9);
assert.equal(stages.paths.replay.evidence.jsSpanItems, 6);
assert.equal(stages.paths.replay.evidence.spanMissDrawChecks, 6);
assert.equal(stages.paths.replay.evidence.spanMissBindingChecks, 3);
assert.equal(stages.paths.replay.evidence.spanProgramChecks, 3);
assert.equal(stages.paths.replay.evidence.spanProgramReuses, 15);
assert.equal(stages.paths.resident.evidence.jsRasterNodes, 21);
evidence.beginFrame();
for (const key of ['Settings', 'Projection', 'Basis', 'Depth']) evidence.skip('views.cascade' + key);
evidence.changedViews = 4;
evidence.skip('views.casterInputs');
const measured = { nativeSpanDraws: 17, nativeSpans: 2, nativeSpanWords: 28, barriers: 0, representatives: 7,
  projectedSpanDraws: 3, shadowSpanDraws: 5, guideSpanDraws: 4, unreadyDraws: 1,
  uniformUploadBytes: 4096, uniformReuseBytes: 2048, uniformDescriptorReuses: 3,
  uniformResidentHits: 11, uniformResidentBytes: 2816, uniformPromotedBytes: 512,
  jsListItems: 42 };
const observed = { shadowRegionViews: 2, shadowSavedTiles: 421, shadowSkippedCasters: 81, anchoredCascades: 3 };
const counted = optimizationReport(renderer, [{ ...first, ...measured, ...observed }, { ...second, ...measured, ...observed,
  skippedNonCasters: 3, pathEvidence: evidence.snapshot() }]);
assert.deepEqual(counted.paths.views.evidence.cascadeChanges, { cold: 0, settings: 1, projection: 1, basis: 1, depth: 1, xy: 0 });
assert.equal(counted.paths.views.evidence.mirrorMotion, 0);
assert.ok(counted.actions.some(line => line.includes('ready render pipeline')));
assert.equal(counted.paths.ranges.evidence.reusedSurfaceRanges, null);
assert.equal(optimizationReport(renderer, [{ reusedSurfaceRanges: 4 }]).paths.ranges.evidence.reusedSurfaceRanges, 4);
for (const [key, value] of Object.entries(observed)) {
  assert.equal(counted.paths.views.evidence[key], 2 * value, key);
  assert.equal(optimizationReport(renderer, [observed, first]).paths.views.evidence[key], null, key);
}
assert.equal(counted.paths.views.status, 'partial');
assert.deepEqual(counted.paths.views.reasons.map(r => r.code), ['casterInputs']);
for (const [key, value] of Object.entries(measured)) {
  assert.equal(counted.paths.replay.evidence[key], 2 * value, key);
  assert.equal(optimizationReport(renderer, [measured, first]).paths.replay.evidence[key], null, key);
}
const mixed = optimizationReport(renderer, [second, { pathEvidence: { changedViews: 2, blocks: {} } }]);
assert.equal(mixed.paths.views.evidence.cascadeChanges, null);
assert.equal(mixed.paths.views.evidence.mirrorMotion, null);
assert.equal(summary.services.simulation.systems[0].target, 'native');
assert.equal(summary.services.simulation.systems[1].nativeReason, 'unsupported expression');
assert.equal(summary.services.simulation.readbacks, 2);
assert.equal(summary.services.scheduler.pools.pipelines.queued, 4);
assert.equal(summary.services.scheduler.pools.assets, 1);
assert.equal(summary.services.scheduler.workBudget, null);
const integrated = optimizationReport(renderer, [second], { ...engine, jobs: { ...engine.jobs, _prepareMs: .75 },
  gfx: { _prep: { chainedCount: 3, chainedMs: 1.25 } },
  _runtime: { workBudget: { describe: () => ({ pressure: ['jobs'], mipLimit: 1 }) } } });
assert.equal(integrated.services.scheduler.workBudget.mipLimit, 1);
assert.equal(integrated.services.scheduler.jobs.prepareDebtMs, .75);
assert.deepEqual(integrated.services.scheduler.prepare, { chainedCount: 3, chainedMs: 1.25 });
renderer.frame = { describe(light) { assert.equal(light, true); return { scene: first }; } };
const reportCard = inspectOptimizations({ ...engine, renderer }, true);
assert.equal(reportCard.paths.ranges, 'fallback');
assert.equal(reportCard.inspect, optimizationGuide.inspect);
assert.ok(reportCard.action.includes('frustumCulled'));
assert.deepEqual(summary.services.scheduler.threads.localLanes, ['terrain']);
assert.equal(summary.services.streaming.textures, null);
assert.ok(summary.actions.some(line => line.includes('frustumCulled')));
assert.equal(optimizationReport(renderer, [second]).actions.length, 0);
pipe.policy = optimizationPolicy('no-replay,no-runs');
let report = optimizationReport(renderer, [second]);
assert.equal(report.paths.resident.status, 'active');
assert.equal(report.paths.replay.status, 'disabled');
assert.equal(report.paths.runs.status, 'disabled');
assert.equal(report.paths.ranges.status, 'active');
pipe.policy = defaults;
renderer.records.probe = true;
assert.equal(optimizationReport(renderer, [second]).paths.replay.status, 'diagnostic');
renderer.records.probe = false;
renderer.drawingPipeline = {};
report = optimizationReport(renderer, []);
assert.equal(report.paths.resident.reasons[0].code, 'customPipeline');
assert.equal(report.paths.runs.status, 'fallback');
const motion = new CameraMotion(), matrixWorld = { elements: new Float64Array(16) };
motion.take({ matrixWorld });
matrixWorld.elements[12] = 3;
matrixWorld.elements[14] = -4;
motion.take({ matrixWorld });
motion.take({ matrixWorld });
matrixWorld.elements[2] = .1;
motion.take({ matrixWorld });
assert.deepEqual(motion.describe(), { intervals: 3, moving: 2, distance: 5, start: [0,0,0], end: [3,0,-4] });
const timer = new RenderMeter(), previous = timer.enter('submit');
assert.equal(previous, null);
const nested = timer.enter('world');
assert.equal(nested, 'submit');
timer.enter(nested); timer.enter(previous);
const totals = stageTimings([{ stages: timer.take() }]);
assert.ok(totals.submit.medianMs >= 0);
assert.ok(Object.values(timer.take()).every(x => x === 0));
// Offline analysis must not connect to a game or infer missing counters.
const root = tempProject('native-opt-'), cli = join(import.meta.dirname, '../bin/ctl.mjs');
const beforeLog = { intervals: 4, frameMedianMs: 20, frameP95Ms: 24, gpuMedianMs: 15,
  adapter: 'fixture', workload: { drawsMedian: 22 }, path: { path: 'raster' } };
const afterLog = { ...beforeLog, frameMedianMs: 16, optimizations: summary,
  viewTotals: { triangles: 500, main: { trianglePercent: 15 }, shadow: { trianglePercent: 80 } },
  gpuViews: { frames: 3, total: { meanMs: 15 }, main: { meanMs: 4 }, shadow: { meanMs: 3 }, other: { meanMs: 8 } },
  gpuPasses: { top: [{ name: 'opaque', view: 'main', meanMs: 4 }] },
  renderThread: { world: { medianMs: .2 }, submit: { medianMs: 5 } } };
const save = (file, x) => writeFileSync(join(root, file), JSON.stringify(x));
save('old.json', beforeLog); save('new.json', afterLog);
save('legacy.json', { ...beforeLog, optimizations: { paths: {
  replay: { evidence: { replayed: 19 } }, ranges: { evidence: { tested: 13 } },
  views: { evidence: { changedCascadeViews: 812, reusedCascades: 0 } },
} } });
save('measured.json', { ...afterLog, optimizations: counted });
const offline = (...extra) => JSON.parse(execFileSync(process.execPath,
  [cli, 'profiler.optimizations', '--report', ...extra], { cwd: root, encoding: 'utf8', stdio: 'pipe' }));
const diff = offline('new.json', '--before', 'old.json');
const legacy = offline('legacy.json');
assert.equal(legacy.optimizations.paths.ranges.evidence.reusedSurfaceRanges, null);
assert.equal(legacy.optimizations.paths.views.evidence.cascadeChanges, null);
assert.equal(legacy.optimizations.paths.views.evidence.mirrorMotion, null);
assert.equal(legacy.optimizations.paths.replay.evidence.spanAttempts, null);
assert.equal(legacy.optimizations.paths.replay.evidence.spanStops, null);
assert.equal(legacy.optimizations.paths.views.evidence.changedCascadeViews, 812);
for (const key of Object.keys(observed)) assert.equal(legacy.optimizations.paths.views.evidence[key], null);
for (const key of Object.keys(measured)) assert.equal(legacy.optimizations.paths.replay.evidence[key], null);
const detail = offline('measured.json', '--before', 'legacy.json');
assert.equal(detail.optimizations.paths.replay.evidence.nativeSpanWords, 56);
assert.equal(detail.optimizations.paths.replay.evidence.barriers, 0);
assert.equal(detail.optimizations.paths.views.evidence.cascadeChanges.depth, 1);
assert.equal(diff.optimizations.paths.views.evidence.cascadeChanges.xy, 1);
assert.ok(diff.hints.some(line => line.includes('texel')));
assert.ok(!legacy.hints.some(line => line.includes('texel')));
assert.equal(diff.source, 'bench');
assert.equal(diff.leaders.host.stage, 'submit');
assert.equal(diff.leaders.gpu.name, 'opaque');
assert.equal(diff.gpuPasses.top.length, 1);
assert.equal(diff.viewCosts.shadow.trianglePercent, 80);
assert.equal(diff.viewCosts.shadow.gpuPercent, 20);
assert.equal(diff.viewCosts.main.gpuPercent, 26.67);
assert.equal(offline('old.json').viewCosts, null);
assert.equal(diff.comparison.metrics.frameMedianMs.changePercent, -20);
assert.ok(diff.comparison.unverified.includes('route'));
assert.ok(diff.comparison.unverified.includes('camera.moving'));
assert.equal(offline('old.json').optimizations, null);
save('other.json', { ...beforeLog, adapter: 'different' });
const mismatch = offline('new.json', '--before', 'other.json').comparison;
assert.deepEqual(mismatch.differences, ['adapter']);
assert.equal(mismatch.metrics.frameMedianMs.changePercent, null);
const conditions = { route: 'a', resolution: '1600x900', preset: 'high', headless: true };
save('fixture.json', { ...afterLog, conditions });
save('other.json', { ...beforeLog, conditions: { ...conditions, route: 'b', preset: 'low' } });
const changed = offline('fixture.json', '--before', 'other.json').comparison;
assert.deepEqual(changed.differences.sort(), ['preset', 'route']);
assert.ok(!changed.unverified.includes('resolution'));
assert.equal(changed.metrics.frameMedianMs.changePercent, null);
save('same.json', { ...beforeLog, conditions });
const same = offline('fixture.json', '--before', 'same.json').comparison;
assert.deepEqual(same.differences, []);
assert.equal(same.metrics.frameMedianMs.changePercent, -20);
// Explicit null means the Native renderer is not upscaling. An omitted
// field is unknown. Never compare native vs upscaled as the same workload.
const native = { ...afterLog, conditions, upscale: null, frameP99Ms: 31, frameMaxMs: 52,
  gpuP95Ms: 19, slotWaitP95Ms: 1.5, renderThread: { submit: { medianMs: 9, p95Ms: 13 } } };
save('native.json', native);
save('recent.json', { ...native, measurement: { percentile: 'nearest-rank', gpu: 'complete-serial', gpuFrames: 2 } });
const historic = offline('recent.json', '--before', 'native.json');
assert.equal(historic.measurement.gpuFrames, 2);
assert.equal(historic.comparison.metrics.gpuMedianMs.changePercent, null);
assert.equal(historic.comparison.metrics.frameMedianMs.changePercent, null);
assert.ok(historic.comparison.unverified.includes('measurement.gpu'));
assert.equal(offline('recent.json', '--before', 'recent.json').comparison.metrics.gpuMedianMs.changePercent, 0);
save('old-world.json', { ...native, optimizations: { paths: { replay: { evidence: { renderWorld: { hits: 6 } } } } } });
assert.equal(offline('old-world.json').optimizations.paths.replay.evidence.renderWorld.fullViews, null);
save('slower.json', { ...native, frameMedianMs: 18, frameP95Ms: 29,
  renderThread: { submit: { medianMs: 6, p95Ms: 11 } } });
const slower = offline('slower.json', '--before', 'native.json');
assert.ok(!slower.comparison.unverified.includes('upscale'));
assert.ok(slower.comparison.unverified.includes('backgroundLoad'));
assert.equal(slower.comparison.status, 'unverified');
assert.deepEqual(slower.comparison.slowerFrames, ['frameMedianMs', 'frameP95Ms']);
assert.equal(slower.comparison.metrics.submitMedianMs.changePercent, -33.33);
assert.equal(slower.comparison.metrics.submitP95Ms.before, 13);
assert.equal(slower.comparison.metrics.submitP95Ms.after, 11);
assert.equal(slower.metrics.frameP99Ms, 31);
assert.equal(slower.metrics.frameMaxMs, 52);
assert.equal(slower.metrics.slotWaitP95Ms, 1.5);
assert.equal(slower.metrics.gpuP95Ms, 19);
assert.ok(slower.hints.some(h => h.includes('frameP95Ms')));
assert.equal(diff.metrics.gpuP95Ms, null);
assert.ok(offline('old.json', '--before', 'native.json').comparison.unverified.includes('upscale'));
save('dlss.json', { ...native, upscale: 'dlss' });
const unlike = offline('dlss.json', '--before', 'native.json').comparison;
assert.deepEqual(unlike.differences, ['upscale']);
assert.equal(unlike.status, 'mismatch');
assert.equal(unlike.metrics.frameMedianMs.changePercent, null);
assert.deepEqual(unlike.slowerFrames, []);
save('unsafe.json', { ...native, aliasViolationsAtStart: 1, aliasViolationsAtEnd: 2 });
const invalid = offline('unsafe.json', '--before', 'native.json').comparison;
assert.equal(invalid.status, 'invalid');
assert.equal(invalid.metrics.submitMedianMs.changePercent, null);
assert.deepEqual(invalid.problems, ['after.aliasViolations']);
save('unstable.json', { ...beforeLog, conditions: { ...conditions, changed: true } });
const unstable = offline('fixture.json', '--before', 'unstable.json').comparison;
assert.ok(unstable.differences.includes('conditionsChangedDuringRun'));
assert.equal(unstable.metrics.frameMedianMs.changePercent, null);
save('no-groups.json', { ...afterLog, optimizations: { services: { rendering: { occlusion: { watched: 0 } } } } });
assert.ok(offline('no-groups.json').hints.some(hint => hint.includes('No occlusion groups')));
assert.ok(!offline('old.json').hints.some(hint => hint.includes('No occlusion groups')));
save('auto.json', { ...afterLog, optimizations: { services: { rendering: { occlusion: { watched: 0, control: 'auto' } } },
  paths: { resident: { evidence: { coverageTests: 22, occluded: 16 } } } } });
const automatic = offline('auto.json');
assert.ok(automatic.hints.some(hint => hint.includes('coverageTests')));
assert.ok(!automatic.hints.some(hint => hint.includes('No occlusion groups')));
assert.equal(automatic.optimizations.paths.resident.evidence.coveragePasses, null);
save('unrelated.json', { observations: {} });
assert.throws(() => offline('unrelated.json'), /Native bench report/);
assert.throws(() => offline('new.json', '--pid', '5'), /Usage/);
console.log('optimization-policy-check: evidence, overrides, independent services and nested stages OK');
