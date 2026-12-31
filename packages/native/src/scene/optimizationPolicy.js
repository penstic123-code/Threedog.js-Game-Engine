// Pure data. The launcher, runtime, offline schema and performance report all
// use this list. No Three imports or GPU initialization to discover the rules.
export const minimumRun = 16;
export const features = Object.freeze({
  resident: 'Keep the hierarchy, transforms, culling bounds and model slots in C++. Repeated offscreen work can activate spatial cells. Required by Native games. Unsupported render callbacks are rejected at admission.',
  replay: 'Standalone tools only. Native games submit directly. Replay validated packets in order. Resident views can fill local gaps and share standard view constants. Other layouts keep representative refreshes and resource checks.',
  runs: `Native games merge adjacent compatible surfaces with matching winding. Disabling runs preserves authored instance batches. Standalone Three tools combine ${minimumRun} or more compatible opaque meshes after sorting.`,
  ranges: 'Trim invisible portions of rigid surfaces and instance buffers. Native games also restrict reflection bounds, test opaque coverage per camera and mask finite local lights by screen tile. Manual occlusion settings take priority.',
  views: 'Native games reuse covered shadow projections and unchanged mirror images. A changed caster invalidates depth. Lit mirrors with active probes refresh. Only standalone tools can defer views or repair individual tiles.',
});
export const featureNames = Object.freeze(Object.keys(features));

export function optimizationPolicy(value = 'auto') {
  const config = Object.fromEntries(featureNames.map(k => [k, value !== 'off']));
  if (value !== 'auto' && value !== 'off') {
    for (const opt of String(value).split(',')) {
      const k = opt.slice(3);
      if (!opt.startsWith('no-') || !Object.hasOwn(config, k) || !config[k])
        throw new Error('Invalid --optimizations. Use auto, off or a comma-separated list of ' + featureNames.map(name => 'no-' + name).join(', '));
      config[k] = false;
    }
  }
  return Object.freeze(config);
}

export const defaults = optimizationPolicy();

export const optimizationGuide = {
  purpose: 'Read the active 3Dog Native rendering paths. Check the current session or an existing bench report before starting a new measurement.',
  inspect: 'npm.cmd run live -- profiler.optimizations',
  offline: 'npm.cmd run live -- profiler.optimizations --report after.bench.json [--before before.bench.json]',
  report: 'engine.describe("frame").frame.scene.optimizations or the optimizations field of an existing .bench.json. The report includes measured activity, blockers and next actions.',
  renderWorld: 'Native games publish to C++ by default. Read owner, frame, quality and limitations first. frame contains submissions, mainDraws, shadowDraws, shadowProjections, probeUpdates, mirrorViews, reflectionDraws, postDraws, culls and material writes. quality reports the actual exposure pipeline and lighting path. For masked array writes use engine.renderWorld.edit(object).touch() and update flags. paths.replay.evidence.renderWorld also contains worldReads, rasterReads and worldVisits. shadowProjections counts rendered splits. Add reusedCascades for total requests. rayScans counts membership passes, rayPatches counts incremental pose rows and rayUpdates counts TLAS builds or refits. hitUploadBytes covers ray materials. raySun marks a shadow pass replaced by RayQuery. pathReprojection marks history eligible for per-pixel rejection. rangeDraws counts extra windows replacing indexed fetches. Packet counters describe standalone tools and older reports.',
  measurement: 'Check measurement, rawFrames and slowFrames in benchmark files. Live profiler.start and profiler.frameLog use nearest-rank percentiles. Each measured serial contributes a GPU sample only if its final observation is complete. Check realtime and stepped before interpreting queue pressure. profiler.capture steps manually. In renderWorld compare JS worldReads and rasterReads with native worldVisits and rasterVisits. nativeSegments counts resident submission attempts.',
  evidence: 'Check paths.resident.evidence for nodes, jsWorldApplies and jsRasterNodes. Under paths.replay.evidence compare jsListItems, jsObjectDispatches, jsDrawChecks, jsBindingChecks, jsSpanItems, representatives, nativeSpanDraws, projectedSpanDraws, shadowSpanDraws, guideSpanDraws and uniformResidentHits. For missed sequences inspect spanAttempts and spanStops. The totals already include abandoned work in spanMissDrawChecks and spanMissBindingChecks. Individual draws can still replay. Inspect ranges for coverageTests and coverageHidden, views for cascadeChanges and shadowRegionViews. Null means unavailable. Compare complete CPU, GPU, median and tail frame time on the same workload.',
  services: 'Inspect services.scheduler.workBudget for model admission, pending pipelines and pressure. Models release read capacity before a deferred swap. Pipeline publication means a compiled handle is available. services.streaming.textures.work separates reads, publication to Three and onUpdate. These are stages of the same work. textureUploadBytesTotal counts accepted backend texture payloads across paths, including streamed uploads. Check services.simulation.systems for actual data targets, services.rendering.authoredLods for the last primary level selection and services.rendering.occlusion.control for automatic or manual ownership.',
  controls: 'Automatic by default. Native games honor no-runs, no-ranges and no-views (force fresh shadows and reflections). Use --no-ddgi to disable probes independently. Older packet replay controls apply to tools. Use --optimizations auto to restore. No game or save edits.',
  constraints: 'Authored settings and callbacks win. A bypass never forces an unsafe path, changes the quality preset, or disables DDGI. Inspect the evidence before changing an explicit setting.',
  features,
};
