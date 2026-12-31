// Counters are recorded where the decision is made. Formatting, sorting,
// hints and cross-frame totals run on inspection, never on each draw.
import { defaults, featureNames, optimizationGuide } from './optimizationPolicy.js';
import { types } from 'node:util';

// Diagnostics must neither keep scene objects alive nor run user code.
export function objectExample(object) {
  if (!object || types.isProxy(object)) return;
  const id = Object.getOwnPropertyDescriptor(object, 'id')?.value;
  const label = Object.getOwnPropertyDescriptor(object, 'name')?.value;
  const name = typeof label === 'string' && label || Object.getOwnPropertyDescriptor(object, 'type')?.value;
  if (!Number.isSafeInteger(id) && typeof name !== 'string') return;
  return { ...(Number.isSafeInteger(id) ? { id } : {}), ...(typeof name === 'string' ? { name } : {}) };
}

// These are redraw decisions, not failures of the secondary-view path.
const changes = {
  'views.cascadeCold': 'cold', 'views.cascadeSettings': 'settings', 'views.cascadeProjection': 'projection',
  'views.cascadeBasis': 'basis', 'views.cascadeDepth': 'depth', 'views.cascadeXY': 'xy',
};
const changeKeys = Object.values(changes);
export const viewCounters = ['anchoredCascades', 'shadowRegionViews', 'shadowSavedTiles', 'shadowSkippedCasters'];
const outcomes = ['fullViews', 'partialViews', 'compatViews', 'abortedViews'];
export const worldCounters = ['requests', ...outcomes, 'missingItems', 'reusedItems', 'fallbackItems',
  'sharedUpdates', 'sharedGroups', 'worldVisits', 'rasterVisits', 'nativeSegments'];

// Reject malformed rows before summing. Excess and missing outcomes can
// otherwise cancel each other across frames. Work counts stand on their own.
function validOutcomes(world) {
  let count = 0;
  for (const key of outcomes) {
    if (!Number.isSafeInteger(world[key]) || world[key] < 0) return false;
    count += world[key];
  }
  return Number.isSafeInteger(count) && world.requests === count;
}
export const coverageCounters = ['jsWorldApplies', 'jsRasterNodes', 'spatialCells', 'spatialRejected', 'spatialBuilds', 'spatialRefits',
  'coveragePasses', 'coverageSources', 'coverageTests', 'occluded', 'queryHidden'];
// The resident counters include explicit query management. Attribute
// only the remainder to automatic same-view coverage.
export function coverageEvidence(resident) {
  const { coveragePasses, coverageSources, coverageTests, occluded, queryHidden } = resident ?? {};
  return { coveragePasses: coveragePasses ?? null, coverageSources: coverageSources ?? null, coverageTests: coverageTests ?? null,
    coverageHidden: Number.isSafeInteger(occluded) && Number.isSafeInteger(queryHidden) && queryHidden >= 0 && occluded >= queryHidden
      ? occluded - queryHidden : null };
}
export const workCounters = ['jsObjectDispatches', 'jsDrawChecks', 'jsBindingChecks', 'jsSpanItems',
  'registrationDrawChecks', 'registrationBindingChecks',
  'spanMissDrawChecks', 'spanMissBindingChecks', 'spanLeaderReuses', 'spanProgramChecks', 'spanProgramReuses'];
export const replayCounters = [...workCounters, 'nativeSpanDraws', 'nativeSpans', 'nativeSpanWords', 'projectedSpanDraws', 'uniformUploadBytes',
  'uniformReuseBytes', 'uniformDescriptorReuses', 'uniformResidentHits', 'uniformResidentBytes', 'uniformPromotedBytes',
  'jsListItems', 'barriers', 'representatives', 'shadowSpanDraws', 'guideSpanDraws', 'unreadyDraws'];

export class PathEvidence {
  constructor() {
    this.blocks = new Map();
    this.cascadeChanges = {};
    this.beginFrame();
  }

  beginFrame() {
    this.blocks.clear();
    this.runLists = this.rangeTests = this.candidates = this.instanced = this.spanAttempts = 0;
    this.changedViews = this.changedCasters = this.budgeted = 0;
    for (const key of changeKeys) this.cascadeChanges[key] = 0;
    this.mirrorMotion = 0;
  }

  skip(code, object) {
    if (code === 'views.mirrorMotion') { this.mirrorMotion++; return null; }
    if (Object.hasOwn(changes, code)) { this.cascadeChanges[changes[code]]++; return null; }
    const hit = this.blocks.get(code);
    if (hit) hit.count++;
    else {
      const example = objectExample(object);
      this.blocks.set(code, { count: 1, ...(example ? { example } : {}) });
    }
    return null;
  }

  snapshot() {
    return { runLists: this.runLists, rangeTests: this.rangeTests, candidates: this.candidates, spanAttempts: this.spanAttempts,
      instanced: this.instanced, changedViews: this.changedViews, changedCasters: this.changedCasters,
      cascadeChanges: { ...this.cascadeChanges }, mirrorMotion: this.mirrorMotion,
      budgeted: this.budgeted, blocks: Object.fromEntries(this.blocks) };
  }
}

const spanTips = {
  detail: 'A paired geometry needs per-view detail selection. Other entries can still use spans.',
  short: 'Fewer than four consecutive entries qualified. The remaining draws keep their existing order.',
  runs: 'An instance run has priority at this position. Check the merged draw count under runs.',
  ranges: 'This plugin, count, instance history or custom geometry requires an individual range selection. Inspect ranges before changing geometry.',
  source: 'Coverage, side, shadow node or override participation differs. Independent draws preserve the source material.',
  object: 'A group, custom method, mesh type or draw hook requires individual handling.',
  program: 'This program has pending per-object work, a light grid or a different motion history.',
  first: 'Three refreshes a representative before its other packets can share values in this pass.',
  packet: 'There is no matching record for this object, material and pass yet.',
  invalidated: 'A callback or a resource change invalidated work during inspection. The pending sequence was discarded before submission.',
  camera: 'The current scene slot, camera or command stream cannot reuse this projection.',
  material: 'The ordered path needs an ordinary opaque basic or standard material.',
  validation: 'A live draw, binding or pipeline no longer matches. Inspect the individual draw reasons.',
};

const tips = {
  abortedViews: 'Inspect the rendering exception and resource lifetime before using timing data.',
  compatViews: 'Inspect renderWorld.reasons and fallback for dependencies that require ordered drawing.',
  partialViews: 'Inspect missingItems and fallbackItems alongside reusedItems for the cost of filling gaps.',
  customPipeline: 'A replacement drawing pipeline owns projection and visibility. Use its counters. The default resident projector cannot also own these draws.',
  customDraw: 'The project supplies the draw callback. Native Quality cannot manage secondary views in that callback.',
  customRoot: 'Keep the custom root update if intentional. For a normal scene use an unparented, extensible Scene with its default updateMatrixWorld.',
  worldPatchOff: 'The native-scene-world adapter was explicitly disabled. Inspect threePatches before changing it.',
  hierarchy: 'A child and its parent disagree. Check direct children edits and reparent through Object3D.add or attach.',
  customTransform: 'Three owns the update order of this tree. Move ordinary motion into the game update only if the override has no required side effects.',
  customTraversal: 'The ray scene honors a custom traverseVisible method.',
  reflectionFilter: 'This reflection needs live subtree exclusions. Leave the filter in place.',
  customSort: 'The requested sort order requires Three projection. Use default sorting only if draw order permits.',
  arrayCamera: 'Array cameras require independent Three projection.',
  batchLayer: 'The original batch layer requires the authored hierarchy.',
  bundle: 'Bundle recording owns this pass.',
  customProjection: 'Three visits custom layers, LOD, clipping and frustum overrides in their original order.',
  cullingDisabled: 'frustumCulled=false. Check the example mesh and its bounds. For ordinary instancing refresh bounds after editing instances, then use default frustum culling.',
  customBounds: 'Custom visibility, occlusion or a special camera owns this test. Preserve the custom predicate.',
  mutableBuffer: 'The instance data or geometry layout cannot be sliced safely. Verify bounds, attribute layout and whether the data is really static.',
  vertexChanges: 'A material or attribute can move vertices. Keep conservative bounds and the full draw.',
  denseLayout: 'The dense surface has nonstandard geometry, grouping or dynamic state. Inspect its draw range and baked LODs.',
  reference: 'Detailed range splitting pauses for stepping, compilation, probe or verification.',
  material: 'A material, per-object draw or geometry needs its original bindings. Only reuse identical resources where order permits.',
  batchDisabled: 'This object or parent opts out with userData.batch=false. Remove only an unintended veto on a compatible static group.',
  dynamic: 'This object or parent declares userData.static=false. Preserve motion and callbacks. Only mark truly rigid groups static.',
  temporal: 'Transforms moved or velocity history changed. The original meshes preserve motion vectors.',
  rayIdentity: 'Per-pixel ray passes need the original draw identity. Existing instances still work.',
  outputs: 'A custom render target or output layout needs individual draws.',
  coverageOutputs: 'Automatic occlusion requires the main depth target and color, with optional stock motion. Packed or custom outputs and per-pixel ray inputs keep all contributors.',
  coverageCallback: 'A hook, custom material or depth operation can change later coverage. Automatic occlusion stops at this draw.',
  coverageReplay: 'Automatic coverage checks the prior draw resources. It needs resident and replay enabled. Other range tests remain independent.',
  casterInputs: 'A caster has dynamic geometry, an unsupported material, or custom projection. Keep live shadow updates for that pass.',
};

function sum(rows, keys) {
  const values = {};
  for (const key of keys) {
    let total = 0;
    for (const row of rows) total += row?.[key] ?? 0;
    values[key] = total;
  }
  return values;
}

// A partial sum would understate work when a frame or plugin counter is missing.
function measuredTotal(rows, key) {
  if (!rows.length) return null;
  let total = 0;
  for (const row of rows) {
    const n = row?.[key];
    if (!Number.isSafeInteger(n) || n < 0) return null;
    total += n;
  }
  return total;
}

function add(map, code, count, example, actions = tips) {
  if (!count) return;
  const prior = map.get(code);
  if (prior) {
    prior.count += count;
    if (example && !prior.example) prior.example = example;
  }
  else map.set(code, { code, count, ...(example ? { example } : {}), ...(actions[code] ? { action: actions[code] } : {}) });
}

const top = map => [...map.values()].sort((a, b) => b.count - a.count).slice(0, 8);

// Read the actual service owners on demand. A texture bandwidth budget,
// a time-sliced job and a shader compiler use different units and queues.
// Never interpret their limits as a single frame-time guarantee.
function coordination(engine) {
  const jobs = engine.jobs, stream = engine.stream, texture = engine.assets?.streamer;
  const prep = engine.gfx?._prep;
  const lods = !engine.draw && engine.quality?.prepared && engine.quality._authoredLods;
  const occlusion = engine.gfx?.occlusion, data = engine.data?.describe?.();
  const pools = engine._runtime?.workerPools?.();
  const threads = pools?.lanes ?? engine.threads?.describe?.();
  const local = Object.entries(threads?.lanes ?? {}).filter(([, lane]) => lane.where === 'main-thread').map(([name]) => name);
  return {
    rendering: { customDraw: !!engine.draw, adaptive: !!engine.view?.adaptive?.on,
      authoredLods: lods ? { ...lods } : null,
      occlusion: occlusion ? { enabled: occlusion.enabled, ...occlusion.stats,
        control: occlusion.enabled ? 'queries' : occlusion._manual ? 'disabled' : 'auto' } : null },
    simulation: data ? { entities: data.entities, readbacks: data.readbacks,
      systems: data.systems?.map(s => ({ name: s.name, target: s.target,
        ...(s.skip ? { skip: true } : {}), ...(s.nativeReason ? { nativeReason: s.nativeReason } : {}),
        ...(s.auto ? { selection: s.auto.state, why: s.auto.why, excluded: s.auto.excluded } : {}) })) } : null,
    scheduler: { jobs: jobs ? { pending: jobs.pending, realtimeBudgetMs: Number.isFinite(jobs.frameMs) ? +jobs.frameMs.toFixed(3) : null,
        prepareDebtMs: jobs._prepareMs ?? null, done: jobs.doneCount } : null,
      prepare: prep ? { chainedCount: prep.chainedCount ?? null, chainedMs: prep.chainedMs ?? null } : null,
      workBudget: engine._runtime?.workBudget?.describe?.() ?? null,
      threads: threads ? { budget: threads.budget, used: threads.used, localLanes: local } : null,
      pools: pools ? { cores: pools.cores, assets: pools.assets, png: pools.png, data: pools.data, pipelines: pools.pipelines } : null,
      inspect: 'engine.describe("workerPools")' },
    streaming: { cells: stream?.stats ?? null,
      textures: texture ? { ...texture.stats?.(), bytesPerFrame: texture.perFrameBytes, budgetBytes: texture.budgetBytes } : null },
  };
}

// "active" means a measured hit or test. "idle" includes scenes where a
// path was unnecessary. Never infer a blocker from a zero draw count alone.
export function optimizationReport(renderer, rows, engine = renderer?._worldViews?.world?.engine ?? renderer?._nativeDrawing?.secondary?.engine) {
  const pipe = renderer?._nativeDrawing;
  const batching = engine?.gfx?.batching;
  const policy = pipe?.policy ?? defaults;
  const samples = rows.filter(Boolean);
  const scenes = samples.map(row => row.resident);
  const probes = rows.map(row => row?.pathEvidence);
  const replay = Object.fromEntries(replayCounters.map(key => [key, measuredTotal(rows, key)]));
  const worlds = rows.map(row => row?.renderWorld);
  const nativeGame = worlds.length>0 && worlds.every(w=>w?.owner==='native');
  if (worlds.length && worlds.every(Boolean)) {
    const totals = [...worldCounters,'rangeDraws','hitUploadBytes','raySun','pathReprojection','splitDraws','instanceCandidates','instanceFineTests','cellInside','modelUploadBytes','materialUploadBytes','instanceIndexBytes',
      'coverageTests','coverageHidden','cellTests','cellCulled','deformations','pathSamples', 'frameTests','frameCulled','frameInstances','frameMainDraws','frameShadowDraws','frameTriangles',
      'rayUpdates','opaqueDepthDraws','maskedDepthDraws','hardwareCullDraws','reusedCascades','reusedReflections',
      'shadowDirty','shadowMoved','shadowCold','reflectionDynamic',
      'mirrorPixels','mirrorTargetPixels','mirrorRejected','mirrorSkipped','gridSources','coveredInstances','coverBlocks',
      'lightCandidates','lightSkipped','lightTiles','gridPasses','fullLightViews',
      'frameCascades','frameProbeUpdates','frameMirrorViews','frameReflectionDraws','framePostDraws','frameShadowTriangles','frameReflectionTriangles','frameRayInstances','materialWrites','slotWrites','instanceWrites','geometryWrites','edits', 'worldReads', 'rasterReads', 'levelReads', 'rayVisits', 'coldItems', 'published',
      'coverageInputs', 'layoutUpdates', 'selections', 'hits', 'draws', 'misses', 'failures', 'raysReused', 'rayScans', 'rayPatches',
      'casterChecks', 'casterReuses', 'patched', 'historyInputs', 'mergedDraws', 'runMatrices',
      'retiredViews', 'retiredSlots', 'localRetiredSlots', 'coldViews'];
    const reasons = new Map(), fallback = new Map(), views = worlds.map(w => w.byView);
    for (const w of worlds) {
      if (w.fallback) fallback.set(w.fallback, 1 + (fallback.get(w.fallback) ?? 0));
      for (const [why, n] of Object.entries(w.reasons ?? {}))
        reasons.set(why, n + (reasons.get(why) ?? 0));
    }
    const ranked = [...reasons].sort((a, b) => b[1] - a[1]);
    replay.renderWorld = { ...Object.fromEntries(totals.map(key => [key, measuredTotal(worlds, key)])),
      byView: ['other', 'main', 'guide', 'shadow', 'reflection'].reduce((out, name, index) => {
        out[name] = measuredTotal(views, index);
        return out;
      }, {}),
      scope: { requests: 'Each request ends once in fullViews, partialViews, compatViews or abortedViews.',
        missingItems: 'Candidates for local repair, including failed preflight. May overlap other work.',
        reusedItems: 'Resident source items after coverage and shadow omissions.',
        fallbackItems: 'Projected compatibility items including transparent sources, excluding the background.',
        nativeSegments: 'Resident submission calls, including attempted segments on aborted views.',
        worldVisits: 'Transform nodes visited by the native world update.',
        rasterVisits: 'Projection items visited by native scene synchronization.',
        sharedUpdates: 'Standard source updates for shared view parameters.',
        sharedGroups: 'Shared binding groups updated for a view.',
        worldReads: 'World nodes inspected in JS, including moving objects.',
        rasterReads: 'Raster nodes inspected in JS for registration or changes.',
        mergedDraws: 'Compatible surface transitions merged in submitted runs.',
        splitDraws: 'Additional batches due to differing winding within an authored surface.',
        modelUploadBytes: 'World transform and local instance table writes, excluding transient indices and motion.',
        materialUploadBytes: 'Structured surface row writes across all views.',
        runMatrices: 'Changed run members accepted for refresh, including identical float32 results.',
        retiredSlots: 'All retired packets, including entire views.',
        localRetiredSlots: 'Packets retired individually within retained views.',
        fallback: 'Scene frames by fallback reason.', misses: 'Decision events grouped in reasons. A request can have several events.' },
      fallback: worlds.every(w => w.fallback === null || typeof w.fallback === 'string') ? Object.fromEntries(fallback) : null,
      reasons: worlds.every(w => w.reasons) ? Object.fromEntries(ranked) : null,
      reason: ranked[0]?.[0] ?? worlds.find(w => w.reason)?.reason ?? null };
    if (!worlds.every(validOutcomes)) {
      replay.renderWorld.requests = null;
      for (const key of outcomes) replay.renderWorld[key] = null;
    }
  } else if (worlds.some(Boolean)) replay.renderWorld = null;
  // A failed attempt to group draws can still be several successful
  // packet replays. Keep these boundaries separate from draw failures.
  replay.spanAttempts = measuredTotal(probes, 'spanAttempts');
  const spanStops = new Map();
  const regions = Object.fromEntries(viewCounters.map(key => [key, measuredTotal(rows, key)]));
  const cascadeRows = probes.map(probe => probe?.cascadeChanges);
  const cascadeChanges = cascadeRows.length && cascadeRows.every((row, i) => row &&
    changeKeys.every(key => Number.isSafeInteger(row[key]) && row[key] >= 0) &&
    changeKeys.reduce((n, key) => n + row[key], 0) === probes[i].changedViews) ? sum(cascadeRows, changeKeys) : null;
  const mirrorMotion = measuredTotal(probes, 'mirrorMotion');
  const resident = sum(scenes, ['registrations', 'roles', 'reusedWalks', 'nodes', 'transforms', 'computed', 'items',
    'drawables', 'linked', 'groups', 'bounds', 'culls', 'matrices', 'still', 'inline', 'custom', 'fallback']);
  const coverageRows = rows.map(row => row?.resident);
  for (const key of coverageCounters) resident[key] = measuredTotal(coverageRows, key);
  const draws = sum(samples, ['nativeDraws', 'nativeLists', 'templateBuilds', 'fast', 'js', 'prepared', 'mergedDraws',
    'velocityMerged', 'trimmedInstances', 'trimmedTriangles', 'extraSpans', 'reusedCascades', 'deferredCascades',
    'reusedReflections', 'deferredReflections', 'detailDraws', 'shadowDraws', 'reflectionDraws', 'skippedNonCasters']);
  const checks = sum(probes, ['runLists', 'rangeTests', 'candidates', 'instanced', 'changedViews', 'changedCasters', 'budgeted']);
  const blockers = Object.fromEntries(featureNames.map(key => [key, new Map()]));
  const result = replay.renderWorld;
  if (result?.abortedViews) add(blockers.replay, 'abortedViews', result.abortedViews);
  if (result?.compatViews) add(blockers.replay, 'compatViews', result.compatViews);
  if (result?.partialViews) add(blockers.replay, 'partialViews', result.partialViews);
  const replaced = pipe && renderer.drawingPipeline !== undefined && renderer.drawingPipeline !== pipe;
  if (replaced) {
    add(blockers.resident, 'customPipeline', 1);
    add(blockers.runs, 'customPipeline', 1);
    add(blockers.views, 'customPipeline', 1);
  }
  if (engine?.draw) add(blockers.views, 'customDraw', 1);
  for (const sample of samples) {
    for (const [code, count] of Object.entries(sample.resident?.reasons ?? {}))
      add(blockers.resident, code, count, sample.resident.examples?.[code]);
    for (const [code, data] of Object.entries(sample.pathEvidence?.blocks ?? {})) {
      const [owner, reason] = code.split('.');
      if (owner === 'span') add(spanStops, reason, data.count, data.example, spanTips);
      else if (Object.hasOwn(blockers, owner)) add(blockers[owner], reason, data.count, data.example);
    }
    for (const { reason, count, example } of sample.reasons ?? []) {
      if (reason !== 'representative' && reason !== 'new') add(blockers.replay, reason, count, example);
    }
  }
  replay.spanStops = replay.spanAttempts === null ? null : top(spanStops);
  add(blockers.resident, 'customProjection', resident.custom);
  const step = !!renderer?.backend?._stream?.step, probe = !!renderer?.records?.probe;
  const reference = renderer?.records?.enabled === false || step || probe;
  // Residency is mandatory for managed frames. A request to disable
  // packet replay cannot select the retired Three game path.
  const controls = featureNames.filter(key => !policy[key] && (!nativeGame || key==='runs' || key==='ranges' || key==='views'));
  const summary = { samples: samples.length, disabled: controls, mode: controls.length ? 'manual' : 'auto',
    diagnostics: { step, probe, verify: !!pipe?.verify, recordsDisabled: renderer?.records?.enabled === false },
    paths: {}, actions: [], help: '--schema optimizations' };
  const path = (name, active, evidence, idle, bypass = false) => {
    const reasons = top(blockers[name]);
    const status = controls.includes(name) ? 'disabled' : bypass ? 'diagnostic' :
      active ? reasons.length ? 'partial' : 'active' : reasons.length ? 'fallback' : 'idle';
    const detail = { status, evidence, reasons };
    if (nativeGame) {
      detail.requested=policy[name]!==false;
      detail.supported=name!=='replay';
      detail.effective=detail.supported && !controls.includes(name);
      detail.executed=active==null ? null : !!active;
    }
    if (controls.includes(name)) detail.next = 'Remove no-' + name + ' or use --optimizations auto.';
    else if (bypass) detail.next = 'Use normal rendering for performance data. Keep validation for correctness checks.';
    else if (reasons.length) detail.next = reasons[0].action ?? 'Inspect this material or pass in profiler.drawCalls. Preserve required callbacks.';
    else if (!active) detail.next = idle;
    summary.paths[name] = detail;
    return detail;
  };
  if (!nativeGame) {
  path('resident', resident.nodes + resident.culls, resident, 'No standard Scene was observed during the sample.');
  path('replay', draws.fast + draws.prepared || replay.nativeSpanDraws || result?.draws || result?.reusedItems, { ...replay, nativeDraws: draws.nativeDraws, nativeLists: draws.nativeLists,
    templateBuilds: draws.templateBuilds, replayed: draws.fast, jsRefresh: draws.js, prepared: draws.prepared },
    'A new draw or the first representative of a material pass can require Three refresh.', reference);
  path('runs', draws.mergedDraws, { lists: checks.runLists, mergedDraws: draws.mergedDraws, velocityMerged: draws.velocityMerged,
    existingInstancedItems: checks.instanced, staticBatching: batching ? { enabled: batching.enabled, ...batching.stats } : null },
    checks.runLists ? 'No qualifying consecutive run. Existing instances and premerged geometry do not need another merge.' :
    'No suitable opaque list reached the run threshold.', reference);
  path('ranges', checks.rangeTests || draws.trimmedTriangles || draws.trimmedInstances || resident.coverageTests, {
    ...coverageEvidence(resident), candidates: checks.candidates, reusedSurfaceRanges: measuredTotal(rows, 'reusedSurfaceRanges'),
    tested: checks.rangeTests, trimmedInstances: draws.trimmedInstances, trimmedTriangles: draws.trimmedTriangles, extraSpans: draws.extraSpans },
    'No large rigid or instanced draw or supported opaque coverage required a test.');
  const secondary = pipe?.secondary?.describe?.() ?? { mode: 'unmanaged' };
  path('views', draws.reusedCascades + draws.deferredCascades + draws.reusedReflections + draws.deferredReflections +
    draws.detailDraws + draws.skippedNonCasters + (regions.shadowRegionViews ?? 0), { ...secondary, ...regions,
    changedCascadeViews: checks.changedViews, cascadeChanges, mirrorMotion,
    changedCasterSets: checks.changedCasters, authoredBudgets: checks.budgeted, reusedCascades: draws.reusedCascades,
    reusedReflections: draws.reusedReflections, deferredCascades: draws.deferredCascades, deferredReflections: draws.deferredReflections,
    shadowDraws: draws.shadowDraws, reflectionDraws: draws.reflectionDraws, detailDraws: draws.detailDraws, skippedNonCasters: draws.skippedNonCasters },
    secondary.mode === 'fixed' ? 'Fixed quality. Reuse needs a covered view and unchanged depth inputs. Changed casters can invalidate individual tiles.' :
      'No reusable secondary view observed. Check shadow and reflection work in viewTotals.', reference || !!pipe?.verify);
  } else {
    summary.owner = 'native';
    summary.limitations = [...(engine?.quality?.limitations??[])];
    const quality=engine?.quality?.describe?.();
    summary.quality = quality?.path;
    summary.rayDiagnostics=quality?.rayDiagnostics ?? null;
    summary.culling=engine?.quality?.culling ?? null;
    const raw=Object.entries(engine?.assets?.describe?.() ?? {}).filter(([,a])=>a.rawCopies);
    summary.rawModels={ copies:raw.reduce((n,[,a])=>n+a.rawCopies,0), examples:raw.slice(0,5).map(([name])=>name) };
    if (raw.length) summary.actions.push('Explicit raw model copies bypass baked model LOD. Check rawModels and engine.describe("assets") before changing them.');
    if (summary.limitations.length) summary.actions.push('Native frame limitations: '+summary.limitations.join(', '));
    summary.frame = { submissions:result?.nativeSegments, projections:result?.frameTests, culled:result?.frameCulled,
      mainDraws:result?.frameMainDraws, shadowDraws:result?.frameShadowDraws, triangles:result?.frameTriangles,
      shadowProjections:result?.frameCascades==null?null:result.frameCascades-(result.reusedCascades??0),
      reusedCascades:result?.reusedCascades, reusedReflections:result?.reusedReflections,
      shadowDirty:result?.shadowDirty, shadowMoved:result?.shadowMoved, shadowCold:result?.shadowCold,
      reflectionDynamic:result?.reflectionDynamic, hardwareCullDraws:result?.hardwareCullDraws,
      opaqueDepthDraws:result?.opaqueDepthDraws, maskedDepthDraws:result?.maskedDepthDraws,
      rangeDraws:result?.rangeDraws, rayPatches:result?.rayPatches, hitUploadBytes:result?.hitUploadBytes,
      raySun:result?.raySun, pathReprojection:result?.pathReprojection,
      rayScans:result?.rayScans, rayUpdates:result?.rayUpdates, raysReused:result?.raysReused,
      probeUpdates:result?.frameProbeUpdates, mirrorViews:result?.frameMirrorViews,
      reflectionDraws:result?.frameReflectionDraws, postDraws:result?.framePostDraws,
      coverageTests:result?.coverageTests, coverageHidden:result?.coverageHidden,
      reflection:{ rendered:result?.frameMirrorViews, reused:result?.reusedReflections,
        skipped:result?.mirrorSkipped, rejected:result?.mirrorRejected,
        scissorPixels:result?.mirrorPixels, targetPixels:result?.mirrorTargetPixels },
      coverage:{ passes:result?.gridPasses, sources:result?.gridSources, blockChecks:result?.coverBlocks,
        hiddenInstances:result?.coveredInstances },
      localLighting:{ maskedTiles:result?.lightTiles, candidates:result?.lightCandidates,
        rejected:result?.lightSkipped, fullViews:result?.fullLightViews },
      cellTests:result?.cellTests, cellCulled:result?.cellCulled, cellInside:result?.cellInside,
      instanceCandidates:result?.instanceCandidates, instanceFineTests:result?.instanceFineTests, splitDraws:result?.splitDraws, mergedDraws:result?.mergedDraws,
      modelUploadBytes:result?.modelUploadBytes, materialUploadBytes:result?.materialUploadBytes, instanceIndexBytes:result?.instanceIndexBytes,
      deformations:result?.deformations, pathSamples:worlds.at(-1)?.pathSamples,
      slots:result?.slotWrites, instanceWrites:result?.instanceWrites, geometryWrites:result?.geometryWrites, materials:result?.materialWrites };
    path('resident',result?.nativeSegments,{...resident,frame:summary.frame},'No submitted native game frame.');
    path('runs',result?.mergedDraws,{mergedDraws:result?.mergedDraws,splitDraws:result?.splitDraws},'No cross-surface merge recorded. Authored instance draws are independent.');
    path('replay',false,{...replay,owner:'native',nativeDraws:draws.nativeDraws,nativeLists:draws.nativeLists},'Direct native submission does not replay JS draw packets.');
    path('ranges',result?.instanceCandidates || result?.coverageTests || result?.lightSkipped || result?.frameTests,
      {tested:result?.frameTests,culled:result?.frameCulled,coverage:summary.frame.coverage,localLighting:summary.frame.localLighting,
      instanceCandidates:result?.instanceCandidates,instanceFineTests:result?.instanceFineTests},
      'Instance trimming is active only on cullable surfaces.');
    path('views',result?.reusedCascades || result?.reusedReflections,
      { ...summary.frame, mode:'native', cached:!!(result?.reusedCascades || result?.reusedReflections) },
      'No safe image reuse. Inspect shadowCold, shadowDirty, shadowMoved and reflectionDynamic. A changing probe field requires a fresh lit reflection.');
    if (['resident','replay'].some(k=>!policy[k])) summary.actions.push('Native frames honor runs, ranges and views. Residency is required.');
  }
  if (controls.length) summary.actions.push('Manual bypass active. Use --optimizations auto to restore automatic selection.');
  if (!nativeGame && (reference || pipe?.verify)) summary.actions.push('Diagnostics change execution. Inspect diagnostics before interpreting timing.');
  if (!nativeGame && replay.unreadyDraws) summary.actions.push('Some live draws had no ready render pipeline. Check pending compiler work and shader errors before using timing or view history.');
  for (const [key, code] of [['resident', 'customPipeline'], ['resident', 'hierarchy'], ['resident', 'worldPatchOff'], ['resident', 'customTransform'],
    ['resident', 'customRoot'], ['ranges', 'cullingDisabled'], ['runs', 'batchDisabled']]) {
    if (blockers[key].has(code)) summary.actions.push(tips[code]);
  }
  if (engine) {
    summary.services = coordination(engine);
    summary.services.scope = 'Snapshot at inspection. Per-frame measurements are separate.';
    const { scheduler, streaming, rendering } = summary.services;
    if (rendering.authoredLods?.manual) summary.actions.push('Manual THREE.LOD levels are controlled by the game. Instance rewrites and visibility scripts cannot be classified as LOD.');
    if (rendering.authoredLods?.incompatible)
      summary.actions.push('An authored LOD kept its full model. Check paired meshes, edits, draw callbacks and visibility before adjusting distance.');
    if (scheduler.threads?.localLanes.length)
      summary.actions.push('Some task lanes run locally. Check workerPools.lanes for capacity and restart counts before changing threads.');
    if (streaming.cells?.standIns?.unclaimed)
      summary.actions.push('Some streamed stand-ins have no renderer. Inspect engine.stream.stats.standIns.');
    if (streaming.textures?.failed)
      summary.actions.push('Some texture requests failed. Inspect engine.describe("assets") for the asset and load error.');
    const hint = summary.paths.runs.evidence.staticBatching?.hint;
    if (hint && !draws.mergedDraws) summary.actions.push(hint);
  }
  summary.inspect = optimizationGuide.inspect;
  return summary;
}

// Live status offers a pointer and the current verdicts. Both the short
// and full forms use exactly the same decision evidence as --bench.
export function inspectOptimizations(engine, brief = false) {
  const renderer = engine.renderer, frame = renderer?.frame?.describe?.(true);
  const report = optimizationReport(renderer, [frame?.scene], engine);
  if (!brief) {
    // The graph is published one serial later than the current scene counters.
    report.previousGraph = frame?.graph ? { frame: frame.cpuFrame ?? null, ...frame.graph } : null;
    return report;
  }
  return { owner:report.owner, frame:report.frame, mode: report.mode, samples: report.samples, inspect: report.inspect,
    paths: Object.fromEntries(featureNames.map(key => [key, report.paths[key].status])),
    action: report.actions[0] ?? null };
}
