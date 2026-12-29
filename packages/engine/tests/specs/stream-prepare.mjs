// Streaming after start: content with unseen textures or materials is uploaded and compiled before it is attached (render/prepare.js), so the frame that first
// draws it does not compile; content sharing compiled materials attaches in the same step; walking away and back gives the memory back (owner-disposed, game textures kept).
// Why both renderers: WebGL compiles programs, WebGPU builds pipelines and counts GPU bytes; the readying and the release must hold on each.
const cases = (label, gpu) => ({
  name: `[guard] stream after start (${label}): unseen materials readied before the first draw, memory back after six round trips`,
  url: '/tests/backend/index.html',
  async run({ check, ev }) {
    const r = await ev(g => { return window.streamCases(g); }, gpu);
    console.log(`  stream ${label} numbers:`, JSON.stringify({ fresh: r.fresh, kit: r.kit, trips: r.trips.map(t => t.total ?? `${t.geometries}g/${t.textures}t`), metric: r.metric.value }));
    check('an unseen material is compiled once, its texture uploaded, before it is attached', r.fresh.compiled === 1 && r.fresh.uploadedBeforeDraw >= 1 && r.fresh.attachedInStep === false && r.fresh.attached, JSON.stringify(r.fresh));
    check('compiled while behind the camera: turning to it draws it with no new program', r.fresh.programsOnTurn === 0 && r.fresh.drawn, JSON.stringify(r.fresh));
    if (!gpu) check('WebGL: its program exists before the first draw, and no frame counts as a compile stall', r.fresh.programsBeforeDraw >= 1 && r.fresh.stallsAfterAttach === 0, JSON.stringify(r.fresh));
    check('a material start() compiled: attached in the same step, nothing compiled', r.kit.attachedInStep === true && r.kit.compiled === 0, JSON.stringify(r.kit));
    check('engine.gfx.prepare(obj) returns a Promise; an object added after it draws with no new program, one added without it makes some; a non-object rejects', r.entry.isPromise && r.entry.stateBack && r.entry.preparedPrograms === 0 && r.entry.plainPrograms > 0 && r.entry.again && r.entry.badArg === 'TypeError', JSON.stringify(r.entry));
    if (gpu) check('WebGPU: a draw from another promise chain queued by a compile work item before prepare resolves sees the caller target, MRT and context', r.entry.gapDraws.gaps >= 1 && r.entry.gapDraws.drawn >= 1 && r.entry.gapDraws.callerState, JSON.stringify(r.entry.gapDraws));
    if (gpu) check('WebGPU: the ao prepass drew the prepared mesh (a record with its override material), and every record of the two meshes is swept once they leave the scene', r.entry.prepassShown >= 1 && r.entry.sweptLeft === 0, JSON.stringify(r.entry));
    check('every round trip loaded all 25 and unloaded them again; a reused material is forgotten when disposed and compiled again', r.coldTrip.ok && r.trips.every(t => t.ok), JSON.stringify(r.trips));
    const first = r.trips[0], last = r.trips.at(-1);
    check('geometries and textures back to the first trip\'s count', last.geometries === first.geometries && last.textures === first.textures, JSON.stringify(r.trips));
    // no tolerance after the cold trip: the leak this guards (two compileAsync calls at once, render/prepare.js) was 784 bytes and 4 records per trip
    if (gpu) check('WebGPU: info.memory.total and render records flat for six trips after first use', r.trips.every(t => t.total === first.total && t.records === first.records) && r.coldTrip.records === first.records, JSON.stringify(r.trips.map(t => [t.total, t.records])));
    check("the game's shared texture was never disposed", r.sharedDisposed === 0, r.sharedDisposed);
    if (gpu) check('gpuMemoryMB is a budget value, in the notice against the game limit, in describe and inspect perf', r.metric.value > 0 && r.metric.notice.includes('gpuMemoryMB') && r.metric.describe.mb > 0 && r.metric.describe.is.includes('estimate') && r.metric.perfText, JSON.stringify(r.metric));
    else check('WebGL: no byte count, so no gpuMemoryMB value and no describe field', r.metric.value === null && r.metric.describe === undefined && !r.metric.perfText, JSON.stringify(r.metric));
  },
});
// What compiling for the post chain's scene pass must keep (render/passCompile.js), beyond the stream page: start, temporalAA's velocity MRT on an
// InstancedMesh, a prepare that yields with frames in its gaps, draws in the gaps into a target sharing the pass's render context, and the change switched off
const frameCases = {
  name: '[guard] prepare for the frame scene pass (WebGPU): first frame after start, temporalAA instanced, yields with frames between, switched off',
  url: '/tests/backend/index.html',
  async run({ check, ev }) {
    const r = await ev(() => window.prepareFrameCases());
    check('start() compiles what is outside the view: a mesh behind the camera at start, seen after the camera turns, builds no program and is marked compiled', r.behind.drawn && r.behind.built === 0 && r.behind.known, JSON.stringify(r.behind));
    check('start(): content in the scene before start draws its first frame through the chain building no program', r.start.pass && r.start.firstFrame === 0, JSON.stringify(r.start));
    check('an ldr effect switched on and off keeps the scene pass object and the compile marks start() set', r.ldr.marked && r.ldr.onSame && r.ldr.onMarked && r.ldr.offSame && r.ldr.offMarked, JSON.stringify(r.ldr));
    check('a subtree hidden at start is not marked compiled; shown later, prepare compiles it', r.hiddenAtStart.unmarked && r.hiddenAtStart.compiles && r.hiddenAtStart.markedAfter, JSON.stringify(r.hiddenAtStart));
    check('temporalAA: a prepared InstancedMesh draws through the velocity MRT without building a new program; an unprepared cutout builds its own', r.taa.velocity && r.taa.prepared === 0 && r.taa.plain > 0, JSON.stringify(r.taa));
    check('a prepare that yields inside and between items, frames drawn in the gaps: every frame starts on the caller state, nothing left set, the first draw builds nothing', r.yields.finishes > 4 && r.yields.frames >= 1 && r.yields.wrong === 0 && r.yields.stateBack && r.yields.firstDraw === 0, JSON.stringify(r.yields));
    check("prepare ran its first item and restored caller state before yielding; both caller draws use t until the caller restores its target, and the target remains restored after compilation", r.ownTarget.builtItem && r.ownTarget.restored && r.ownTarget.drawn >= 2 && r.ownTarget.intoRt && r.ownTarget.stays && r.ownTarget.back, JSON.stringify(r.ownTarget));
    check("draws in the gaps into another target sharing the pass target's render context: every item builds against the pass target's depth texture", r.shared.oneContext && r.shared.draws >= 1 && r.shared.builds >= 3 && r.shared.wrong === 0, JSON.stringify(r.shared));
    check('switched off (threePatches.off): prepare compiles for the canvas, settles, puts the state back; the first draw through the chain then builds programs', r.off.on === false && r.off.stateBack && r.off.firstDraw > 0, JSON.stringify(r.off));
  },
};
const liveChunks = {
  name: '[guard] prepare chunks on a live loop, shared materials and cancellation',
  url: '/tests/backend/index.html',
  async run({ check, ev }) {
    const r = await ev(() => window.livePrepareCases());
    check('shared-material geometry starts on three different live frames and is still detached',
      r.seen.length === 3 && r.seen[0] < r.seen[1] && r.seen[1] < r.seen[2] && r.detached, JSON.stringify(r));
    check('a gameplay freeze keeps pacing on live frames',
      r.frozen.length === 3 && r.frozen[0] < r.frozen[1] && r.frozen[1] < r.frozen[2], JSON.stringify(r));
    check('cancelling on the next live frame prevents the second and third compile',
      r.error === 'AbortError' && r.cancelled === 1, JSON.stringify(r));
  },
};
export const specs = [cases('WebGPU', true), frameCases, liveChunks];
