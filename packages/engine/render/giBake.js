// The bake job of engine.gfx.gi (render/gi.js): one batch at a time, started by Gi._frame, advanced on a debt budget of the frame's milliseconds (Pace), read back
// and folded into the bricks' light. Plain functions taking the Gi instance as first parameter `g`; the state (job, bricks, pools) stays on Gi.
// pickBatch (which bricks) -> startBatch (visibility + SH capture, a generator stepped by advanceBatch) -> finishBatch / finishRefine (readback: change, display, neighbours, refine
// write-back); captureScene and sunProxy build the scene a capture sees (also used by Gi._compileCapture for the startup compile).
import * as THREE from 'three/webgpu';
import { GIPoolLight } from './giPoolNode.tsl.js';
import { GIPool, STAGE, syncFaces } from './giPool.js';
import { probeMaxDist, shIndex } from './probeGridRead.tsl.js';
import { readGrid, fillBroken } from './probes.js';
import { captureSteps, captureRotation, makeCaptureTarget, BATCH as CHUNK } from './probeCapture.js';
import { bakeProbeVisibility, makeVisibilityTargets, relocatedPosition, RELOCATE_MIN_FRONTFACE } from './probeVisibility.js';
import { makeSnapper } from './giSnap.js';
import { maxTextureSize, sceneLights } from './backend.js';
import { staticFlag, materialGroups } from './staticGeometry.js';
import { brickFootprint } from './giCover.js';
import { engineOwned } from '../core/scene/things.js';
import { reportError } from '../core/base/errors.js';
import { writeBias, writeBlur } from './shadowBias.js';
import { N, NP, SH, CONVERGED, MAX_PASSES, brickBox, seeThrough, meanIrradiance, warmShown, Brick } from './giBricks.js';

/** @typedef {import('./gi.js').Gi} Gi */

const LOAD_MS = 40;        // capture milliseconds per frame while the loading screen is up (it still animates)
/** Most credit the capture account holds, in frames of budget. Credit builds while nothing can spend it (visibility read-backs, the readback after the last
 *  step, no batch at all); held longer, the first frame after such a wait would run that many frames' work at once, the burst the budget is there to prevent */
const CREDIT_FRAMES = 1;
/** Deepest debt, in frames of budget: a step costing more is repaid only up to here, so one step that also paid a one-off cost (a capture program compiled
 *  synchronously, a GC pause) holds the capture back at most this many frames (2 s at 60 Hz). Every step costing less is repaid in full; the town's worst
 *  single step (82 ms at the high tier's 2 ms) is about 40 frames of budget */
const DEBT_FRAMES = 120;
/** Frames the reported GI CPU per frame is averaged over (describe().render.gi.pool.cpu) */
const WINDOW = 120;
const BATCH = 8;           // most bricks per batch (= the fixed number of capture targets)
const FAIR = 4;            // every FAIR-th batch serves the longest-waiting work first: bricks a moving light keeps waking near the camera cannot starve a distant bounce or a refinement
/** The capture's stand-in sun map: at least PROXY_TEXELS texels per probe spacing over PROXY_BOX metres (about what the resident auto-lay bricks span; high
 *  tier 1 m spacing: about 4 cm, several times finer than a 0.15 m wall; the texel follows the spacing, one algorithm for every tier), at most PROXY_MAP_MAX */
const PROXY_TEXELS = 24, PROXY_BOX = 100, PROXY_MAP_MAX = 4096;

/**
 * The stand-in sun's map side (pixels). It follows the tier's spacing only (a precision item), never the box of the batch: three keys every lit program on
 * the shadow node's version (LightsNode), and a new size rebuilds the node (setMapSize), so a size that followed the box recompiled every capture program,
 * including the ones the startup compile built (compileCapture). PROXY_TEXELS texels per spacing over PROXY_BOX metres, a multiple of 64, capped at max.
 * A box wider than PROXY_BOX gets proportionally coarser texels; a one-room volume is far smaller, so finer ones
 * @param {number} spacing level-0 probe spacing (m) @param {number} max the device and engine limit
 * @returns {number}
 * @internal
 */
export function sunProxyMapSize(spacing, max) {
  return Math.min(max, Math.ceil(PROXY_BOX * PROXY_TEXELS / spacing / 64) * 64);
}

/**
 * The next batch, or null: bounce passes before refinement, never both in one batch (passLimit only limits bounce passes); never-baked bricks first (loading waits for them),
 * of those the ones in view, then the nearest. Every FAIR-th batch takes the least recently served work first and is of its kind
 * @param {Gi} g @param {(b: Brick) => boolean} seen @param {THREE.Vector3} cam @returns {{ bricks: Brick[], refine: boolean } | null}
 */
export function pickBatch(g, seen, cam) {
  const bounce = b => b.pending > 0 && b.bakes < g.passLimit;
  const work = [...g.bricks.values()].filter(b => b.slot >= 0 && !b.failed && (bounce(b) || b.refine > 0));
  if (!work.length) return null;
  const fair = ++g._batches % FAIR === 0, oldest = fair ? work.reduce((a, b) => b.served < a.served ? b : a) : null;
  const refine = oldest ? !bounce(oldest) : !work.some(bounce);
  const todo = work.filter(refine ? b => !bounce(b) : bounce)
    .sort((a, b) => (+(a.bakes > 0) - +(b.bakes > 0)) || (+!seen(a) - +!seen(b)) || brickBox(a).distanceToPoint(cam) - brickBox(b).distanceToPoint(cam));
  if (fair) todo.sort((a, b) => a.served - b.served);   // stable: equal ages keep the order above
  // The first visible result waits for every brick in its batch.
  const first = g.autoLive && !g.e.jobs?.stepping && ![...g.bricks.values()].some(b => b.onGpu);
  const bricks = todo.slice(0, first ? 1 : BATCH);
  for (const b of bricks) b.served = g._batches;
  return { bricks, refine };
}

/**
 * One batch: a bounce pass (refine = false, k = 0, results copied into the bake pool) or a refine pass (each brick uses its own next k, the bake pool is not written); its first steps run at once while the account is in credit
 * @param {Gi} g @param {Account} account
 */
export function startBatch(g, bricks, sig, refine, account) {
  const e = g.e, s = e.scene, p = /** @type {GIPool} */ (g.pool);
  // the stand-in sun's shadow map covers every resident brick, not only this batch (see sunProxy)
  const all = new THREE.Box3(); for (const b of g.bricks.values()) if (b.slot >= 0) all.union(brickBox(b));
  const { include, around } = captureScene(g, all);
  for (let k = 0; k < bricks.length; k++) {   // built on the first batch (a pool without bricks does not pay this memory, see _freeBake)
    g._targets[k] ??= makeCaptureTarget([N, N, N]);
    g._vis[k] ??= makeVisibilityTargets({ x: N, y: N, z: N });
  }
  const job = { bricks, sig, refine, t0: performance.now(), reading: false, iter: null, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, reads: [], vis: { bricks: 0, coverWaitMs: 0, bakeMs: 0, setupMs: 0, captureMs: 0, readMs: 0, captures: 0, probes: 0 } };   // measure
  g.job = job;
  for (const b of bricks) b.jobGen = b.gen;
  g._writeIndex();   // put this batch into the bake index (cold ones stay BAKE_DARK until a pass is baked, then become 1)
  // Visibility and the SH capture use the same positions: the brick lattice origin + i*s (s = this brick's spacing, 2*s0 on level 1) plus the relocated offsets.
  // Allowed box (relocating a probe out of the way may not leave it, probeVisibility.js relocateNode): the brick's own box; a side is open when the whole row of level-0 cells outside it has bricks.
  // Where no brick lies outside the box readers read the stable L0, so a probe moved there (a probe on a window wall's inner face moved along the 'farthest direction' into the window opening) would read the opening's light inside the box and the pixels on the box edge would brighten tens of times
  const covered = new Set(g.cells.map(([x, y, z]) => `${x},${y},${z}`));
  const allow = b => {
    const step = 2 ** b.lvl, c0 = b.coord.map(c => c * step), lo = [0, 0, 0], hi = [0, 0, 0];
    const sideFull = (a, at) => {
      const u = (a + 1) % 3, v = (a + 2) % 3, c = [0, 0, 0];
      for (let i = 0; i < step; i++) for (let j = 0; j < step; j++) {
        c[a] = at; c[u] = c0[u] + i; c[v] = c0[v] + j;
        if (!covered.has(`${c[0]},${c[1]},${c[2]}`)) return false;
      }
      return true;
    };
    for (let a = 0; a < 3; a++) {
      lo[a] = sideFull(a, c0[a] - 1) ? -Infinity : b.origin[a];
      hi[a] = sideFull(a, c0[a] + step) ? Infinity : b.origin[a] + (N - 1) * b.s;
    }
    return { lo, hi };
  };
  const place = b => ({ counts: [N, N, N], spacing: b.s, origin: b.origin, allow: allow(b), position: (ix, iy, iz, offsets, out) => relocatedPosition({ origin: b.origin, s: b.s, offsets }, N, ix, iy, iz, out) });
  if (bricks.some(b => b.needVis)) {
    job.reading = true;
    // Visibility runs one batch at a time: the visibility targets (_vis) are shared by index within a batch, and when a tier change drops a batch in _drop it may still be awaiting;
    // running it together with a new batch on the same targets would overwrite offsets and distance moments. The new batch waits for the old one to stop; the old batch's bricks are already gone, so it exits before its next brick.
    // The bricks of a batch run at the same time (each with the visibility target of its own index): one brick's visibility takes 5-8 readbacks, each waiting for a GPU round trip (about 75 ms measured in a hotel lobby, nearly independent of how many probes were drawn), so one by one a batch of 8 needs 40-60 round trips;
    // in parallel the waits overlap (probeVisibility.js writes its own uniform at the start of each capture)
    const prev = g._visLoop;
    // its synchronous stretches (scene draws, snapping, classifying) run in read-back continuations between frames: debited from the capture account like a step
    const cpu = (/** @type {number} */ ms) => { job.visCpuMs += ms; g._pace.spend(ms, { outside: true, step: true }); };
    // Readbacks can wake together. Each continuation rechecks credit before drawing.
    const pause = () => {
      if (g.job !== job) return false;
      return account.balance > 0 ? null : g._pace.waitForCredit();
    };
    g._visLoop = (async () => {
      await prev?.catch(() => {});   // silent-ok: the previous loop's failure is reported by its own failBatch below; this one only waits for it to end
      const t0 = performance.now();   // measure
      await p.cover.whenReady;   // snapping tells 'indoor neighbours' by the cover maps, so sampling waits for the first cover landing (later landings only re-layer; snapped positions are not redone)
      job.vis.coverWaitMs += performance.now() - t0;   // measure
      await Promise.all([...bricks.entries()].map(async ([k, b]) => {
        if (g.job !== job || !b.needVis || b.gone || b.slot < 0) return;
        // cover invalidations queued on the footprint (h.refresh's invalidate, window strips) land first: snapping reads the covered q from the CPU cover maps and is not redone afterwards (this wait counts in bakeMs)
        await p.cover.settled(brickFootprint(b.origin, b.s, N));
        if (g.job !== job || b.gone || b.slot < 0) return;
        const t = performance.now();   // measure
        // snap: when there is a face between a covered-layer neighbour q and p (t < s), p moves to q's side at distance delta from the face (giSnap.js)
        const snap = makeSnapper({ origin: b.origin, s: b.s, s0: p.spacing, delta: RELOCATE_MIN_FRONTFACE * b.s, maxDist: probeMaxDist(b.s * Math.sqrt(3)), maps: p.cover.maps(), n: N });
        cpu(performance.now() - t);   // measure
        const vr = await bakeProbeVisibility(e.renderer, s, place(b), { targets: g._vis[k], offsets: b.offsets, free: b.free, seeThrough, snap, cpu, pause });
        if (g.job !== job || vr.cancelled) return;
        b.freeMax = vr.maxDist;
        for (const key of ['setupMs', 'captureMs', 'readMs', 'captures', 'probes']) job.vis[key] += vr.split[key];   // measure
        job.vis.bricks++;   // measure
        b.snapped = snap.snapped; b.snap = { count: snap.count, ties: snap.ties };
        if (b.gone || b.slot < 0 || b.gen !== b.jobGen) return;   // refresh happened meanwhile: do not write needVis, the next batch redoes it as the refreshed brick is
        const tc = performance.now();   // measure
        p.copyDepth(g._vis[k], b.slot);
        g._classify(b);
        cpu(performance.now() - tc);   // measure
        b.needVis = false; b.lastVisMs = performance.now() - t;   // measure
      }));
      job.vis.bakeMs = job.visMs = performance.now() - t0 - job.vis.coverWaitMs;   // measure: wall clock of this batch's visibility (without waiting for the first cover landing)
    })();
    g._visLoop.then(() => { job.reading = false; }, err => failBatch(g, job, err));
  }
  const shFace = g.shFace, seed = g.captureSeed, targets = g._targets, poolOffsets = b => g._poolOffsets(b);
  job.iter = (function* () {
    for (const [k, b] of bricks.entries()) {
      if (b.gone || b.slot < 0) continue;
      // Rotation key: the world integer probe coordinate at this level's spacing (brick cell coordinate x 4 + index in the cell, may be negative), independent of slot and bake order
      const pass = refine ? b.refine : 0, [cx, cy, cz] = b.coord.map(c => c * (N - 1)), target = targets[k];
      // capture only the probes in use (_used; visibility and layering are done before g); unused ones are 0 in the atlas and marked inactive in the pool offsets
      const only = b.used ? [...b.used.keys()].filter(i => b.used?.[i]) : null;
      b.captured = b.used ? b.used.slice() : null;
      yield* captureSteps(e, { counts: [N, N, N], target, resolution: shFace, chunk: e.ready ? CHUNK : CHUNK * 4, include, around, only,
        position: (ix, iy, iz, out) => relocatedPosition(b, N, ix, iy, iz, out),   // SH is captured from the relocated position
        rotation: (ix, iy, iz, out) => captureRotation(cx + ix, cy + iy, cz + iz, b.lvl, pass, seed, out) });
      if (b.gone || b.slot < 0) continue;
      // Bounce pass: copy this pass into the bake pool on the GPU; commands run in order, so the next pass's first step reads it (the readback is only for change, display and describe). Refining does not write the bake pool; the mean m is written back once when done
      if (!refine) p.copyBake(target.atlas, b.slot);
      p.writeOffsets(poolOffsets(b), b.slot);   // the probes captured this time take effect in the pool
      job.captured += only ? only.length : NP;   // measure
      job.reads.push(readGrid(e.renderer, target.atlas, [N, N, N]).then(sh => ({ b, sh })));
    }
  })();
  advanceBatch(g, account);
}

/**
 * The scene of an SH capture, one for the bake (captureSteps) and the startup compile of its programs (compileCapture): include leaves out transparent and
 * transmissive meshes; around turns fog off and the lights marked userData.static = false, shows the environment as background when there is none, points the pool light at the bake pool and swaps in
 * the stand-in sun over box, and returns the put-back
 * @param {THREE.Box3} box the union of the resident bricks @returns {{ include: (m: any) => boolean, around: () => () => void }}
 * @param {Gi} g
 */
export function captureScene(g, box) {
  const s = g.e.scene, sunFor = sunProxy(g, box), light = /** @type {GIPoolLight} */ (g.light);
  // called for every renderable at every capture step: no array per call, material read once (an accessor on objects in a watched scene, sceneDelta.js)
  const solid = x => !(x?.transparent || x?.transmission > 0);
  const include = m => { if (m.isSprite || m.isPoints || m.isLine) return false; const mat = m.material; return Array.isArray(mat) ? mat.every(solid) : solid(mat); };
  // Check each distinct material once via materialGroups rather than scanning 31k objects every capture step.
  const hidden = () => {
    const { nonMesh, byMaterial } = materialGroups(s), out = [];
    for (const x of nonMesh) if (x.visible) out.push(x);
    for (const [m, set] of byMaterial) if (!solid(m)) for (const x of set) if (x.visible) out.push(x);
    return out;
  };
  const around = () => {
    const was = { fog: s.fog, fogNode: s.fogNode, env: s.environment, bg: s.background, bgNode: s.backgroundNode, bgI: s.backgroundIntensity, bgR: s.backgroundRotation.clone() };
    s.fog = null; s.fogNode = null;   // fog is drawn on the picture, it is not light a surface receives
    // What is seen outside an opening: the environment map when there is one, the light every pixel outside the bricks and the keep share read, so an open probe
    // reads the same sky they do (a background that differs, e.g. the engine's neutral backdrop at 0.26 against the default map's 0.30 sky, made open ground in a brick
    // 13 % darker with a step at its edge); with none, the background, otherwise windows look black and sky light cannot enter the room
    if (s.environment) { s.background = s.environment; s.backgroundNode = null; s.backgroundIntensity = s.environmentIntensity; s.backgroundRotation.copy(s.environmentRotation); }
    light.useBake(true);
    // a light marked userData.static = false (itself or a parent: a carried torch) shines in the picture only, not in the bake (lightSignature leaves it out too)
    const moving = [];
    for (const l of sceneLights(s)) if (l.visible && staticFlag(l) === false) { l.visible = false; moving.push(l); }
    const back = sunFor?.();
    return () => { back?.(); for (const l of moving) l.visible = true; light.useBake(false); s.fog = was.fog; s.fogNode = was.fogNode; s.environment = was.env; s.background = was.bg; s.backgroundNode = was.bgNode; s.backgroundIntensity = was.bgI; s.backgroundRotation.copy(was.bgR); };
  };
  return { include, hidden, around };
}

/** What draws on the GI budget spends from (Pace, or an unlimited one): draw while balance > 0, then spend the measured ms
 *  @typedef {{ balance: number, spend: (ms: number, o?: { outside?: boolean, step?: boolean }) => void }} Account */

/**
 * This frame's GI milliseconds: the tier's once play runs, LOAD_MS while loading. A stepped frame (engine.dev.step, headless loading) has no limit: it
 * finishes the batch's SH pass, so what a stepped page shows after n steps does not depend on how fast the machine captures (shots, verify and the GI tests
 * step to a baked picture); visibility still waits for its GPU read-backs in real time
 * @param {Gi} g @returns {number}
 */
export function frameBudget(g) {
  if (g.e.jobs?.stepping) return Infinity;
  // Engine ready can precede the completion of the first-view GI loading task.
  return !g.e.ready || (g.autoLive && g._autoReady) ? LOAD_MS : g.tierInfo.budgetMs;
}

/**
 * GI's drawing account (Gi._pace), a debt budget shared by the cover redraw (giCover.js CoverRing.advance) and the capture: each frame credits that frame's
 * budget; a cover pass or a capture step runs only while the balance is positive and its measured cost is debited, and so is visibility's synchronous work
 * (it runs between frames, in read-back continuations). A step costing several budgets still runs (no starvation: a step longer than the budget never fits
 * a per-frame limit) and the frames after it repay it, so over many frames the mean is the budget. The balance stays within CREDIT_FRAMES and DEBT_FRAMES
 * frames of the budget. It also keeps the GI CPU per frame describe reports: the frame hook plus visibility's work outside it, over the last WINDOW frames.
 * @internal
 */
export class Pace {
  constructor() {
    /** ms GI may still draw (negative: owed) */ this.balance = 0;
    /** @type {Promise<void> | null} */ this.waiting = null;
    /** @type {(() => void) | null} */ this.wake = null;
    /** this frame's budget (frame) */ this.budget = 0;
    /** this frame so far: frame hook ms, budgeted ms (cover passes, capture steps, visibility), visibility ms outside the hook, longest single cover pass or step */ this.now = { hook: 0, capture: 0, outside: 0, step: 0 };
    /** the last WINDOW finished frames: GI ms, budgeted ms, longest step; at = next index, n = filled */ this.frames = new Float32Array(WINDOW); this.captures = new Float32Array(WINDOW); this.steps = new Float32Array(WINDOW); this.at = 0; this.n = 0;
  }
  /** A frame begins (Gi's frame hook): the last one goes into the window, the balance gains this frame's budget, held to CREDIT_FRAMES of it @param {number} budget */
  frame(budget) {
    const c = this.now, k = this.at;
    this.frames[k] = c.hook + c.outside; this.captures[k] = c.capture; this.steps[k] = c.step;
    this.at = (k + 1) % WINDOW; this.n = Math.min(this.n + 1, WINDOW);
    c.hook = c.capture = c.outside = c.step = 0;
    this.budget = budget;
    this.balance = Math.min(this.balance + budget, CREDIT_FRAMES * budget);
    if (this.balance > 0) this.release();
  }
  waitForCredit() {
    return this.waiting ??= new Promise(resolve => { this.wake = resolve; });
  }
  release() {
    this.wake?.();
    this.waiting = this.wake = null;
  }
  /** The frame hook ran ms (cover passes and capture steps inside it included) @param {number} ms */
  hook(ms) { this.now.hook += ms; }
  /** Budgeted work took ms: debited, no deeper than DEBT_FRAMES of the budget. outside: it ran outside the frame hook (visibility), step: one cover pass or SH capture step
   *  @param {number} ms @param {{ outside?: boolean, step?: boolean }} [o] */
  spend(ms, o = {}) {
    this.balance = Math.max(this.balance - ms, -DEBT_FRAMES * this.budget);
    const c = this.now;
    c.capture += ms;
    if (o.outside) c.outside += ms;
    if (o.step) c.step = Math.max(c.step, ms);
  }
  /** describe().render.gi.pool.cpu: mean and worst GI ms per frame, mean budgeted ms per frame (what budgetMs limits), longest single cover pass or capture step, over the window */
  info() {
    const n = this.n, sum = (/** @type {Float32Array} */ a) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s; }, top = (/** @type {Float32Array} */ a) => { let m = 0; for (let i = 0; i < n; i++) m = Math.max(m, a[i]); return m; };
    const r2 = (/** @type {number} */ x) => Math.round(x * 100) / 100;
    return { frames: n, frameMs: n ? r2(sum(this.frames) / n) : 0, frameMaxMs: r2(top(this.frames)), budgetedMs: n ? r2(sum(this.captures) / n) : 0, stepMaxMs: r2(top(this.steps)), balanceMs: r2(this.balance) };
  }
}

/**
 * Advance the capture: steps run while the account (Gi._pace) is in credit, each debited by its measured cost; the first step after a debt is repaid
 * runs whatever it costs. A stepped frame has an infinite budget (frameBudget) and finishes the pass
 * @param {Gi} g @param {Account} account
 */
export function advanceBatch(g, account) {
  const j = g.job;
  if (!j || j.reading || j.done) return;
  try {
    while (account.balance > 0) {
      const t = performance.now();   // measure
      const done = j.iter.next().done;
      const ms = performance.now() - t;   // measure
      j.shMs += ms; j.stepMaxMs = Math.max(j.stepMaxMs, ms);
      account.spend(ms, { step: true });
      if (!done) continue;
      j.done = true;
      Promise.all(j.reads).then(rs => finishBatch(g, j, rs), err => failBatch(g, j, err));
      return;
    }
  } catch (err) { failBatch(g, j, err); }
}

/** @param {Gi} g */
export function finishBatch(g, j, results) {
  if (g.job !== j) return;
  if (j.refine) { finishRefine(g, j, results); return; }
  const wall = performance.now() - j.t0;   // measure
  const vols = new Set(), back = [];
  for (const { b, sh } of results) {
    if (b.gone || b.slot < 0 || b.gen !== b.jobGen) continue;   // refresh happened while this batch ran: it sampled the state before refresh, so cold / pending stay untouched
    fillBroken({ sh, counts: [N, N, N], step: [b.s, b.s, b.s], origin: b.origin });
    // change compares k = 0 with k = 0: the rotation is fixed, so the difference between consecutive passes comes only from bounce
    b.change = b.ref0 ? lightChange(g, b.ref0, sh) : 1;
    const was = b.ref0;
    b.ref0 = sh; b.refine = 0; b.acc = null;   // the input light changed: a half-done refine is void and judged again after convergence
    // Warm rebake: add the k = 0 change onto the old mean, so the picture follows a light change at once while keeping the aliasing already averaged out of m
    showBrick(g, b, b.m ? warmShown(b.m, sh, /** @type {Float32Array} */ (b.mRef)) : sh.slice());
    b.baked = { sig: j.sig }; b.bakes++; b.cold = false; b.sigPasses++;
    b.pending = b.change < CONVERGED ? 0 : Math.min(b.pending - 1, MAX_PASSES - b.sigPasses);
    // This brick's light is still changing: when probes on a shared face changed by CONVERGED or more, the baked neighbours across that face bake again (a later-added room makes its neighbours update).
    // Only the shared face counts: a neighbour's capture mainly reads the layer of probes next to it; a change of the whole block (probes looking at the sky outside, the far end) does not keep the next room alive
    if (b.change >= CONVERGED) for (const [n, face] of faceNeighbours(g, b)) if (n.bakes > 0 && !n.failed && (!was || lightChange(g, was, sh, face) >= CONVERGED)) g._wake(n, MAX_PASSES);
    // a bounce stopped by passLimit (a measurement hook) also goes on to refine: gi-room-check --gi-pass 1 measures the K-sample mean of the first hop
    if (!b.pending || b.bakes >= g.passLimit) settleBrick(g, b, back);
    for (const v of g.list) if (v.bricks.has(b)) vols.add(v);
  }
  for (let i = 0; i < back.length; i += STAGE) /** @type {GIPool} */ (g.pool).upload(back.slice(i, i + STAGE), 'bake');
  markWriteBack(g, back);
  for (const v of vols) {
    // One row = the whole volume after one batch: the mean is over all its bricks (each brick rises monotonically pass by pass, so the mean does too), the change is the largest in this batch.
    // Record only when every brick has a first pass: when a volume has more than one batch, a newly arriving brick changes 'who is averaged', not the light
    const all = [...v.bricks].filter(b => b.slot >= 0 && !b.failed);
    if (all.every(b => b.bakes > 0)) {
      const mine = results.filter(r => v.bricks.has(r.b));
      // The first row after a refine write-back of m (see the refine write-back) is marked writeBack: m differs from k = 0 by rotation noise, positive or negative, so this row's mean may rise or fall; between two write-backs every pass only adds bounce, so it only rises
      v.passes.push({ mean: +(all.reduce((s, b) => s + b.mean, 0) / all.length).toPrecision(4), change: +Math.max(...mine.map(r => r.b.change)).toPrecision(3), ...(v.wroteBack ? { writeBack: true } : {}) });
      v.wroteBack = false;
      if (v.passes.length > MAX_PASSES) v.passes.shift();
    }
    v.lastBakeMs = wall; v.lastVisMs = j.visMs;
  }
  const n = results.length;
  const V = j.vis, r1 = x => Math.round(x);
  g._last = { bricks: n, wallMs: Math.round(wall), visMs: Math.round(j.visMs), visCpuMs: Math.round(j.visCpuMs), stepMaxMs: +j.stepMaxMs.toFixed(1), ...(V.bricks ? { vis: { bricks: V.bricks, coverWaitMs: r1(V.coverWaitMs), bakeMs: r1(V.bakeMs), setupMs: r1(V.setupMs), captureMs: r1(V.captureMs), readMs: r1(V.readMs), captures: V.captures, probesDrawn: V.probes, perBrickMs: r1(V.bakeMs / V.bricks) } } : {}), captured: j.captured, shMs: Math.round(j.shMs), shMsPerBrick: n ? +(j.shMs / n).toFixed(1) : 0, probesPerMs: j.shMs > 0 ? +(j.captured / j.shMs).toFixed(2) : 0 };
  g.job = null; g.indexDirty = true;
}

/**
 * The display target becomes sh (its own array, not shared with m or ref0: face sync modifies it); neighbours of the same level on a shared face take this point's new value, the coarser side wins (a fine face probe takes the coarse grid's interpolation, so the seam is C0 continuous)
 * @param {Gi} g
 */
function showBrick(g, b, sh) {
  b.target = sh; b.mean = meanIrradiance(sh);
  for (const n of neighbours(g, b)) {
    if (!n.target) continue;
    if (b.s >= n.s) { if (syncFaces(b, b.target, n, [n.target, n.shown])) n.dirty = true; }
    else syncFaces(n, n.target, b, [b.target]);
  }
  if (!b.shown) b.shown = b.target.slice(); else { b.faded = 0; b.fadeAt = performance.now() / 1000; }
  b.dirty = true;
}

/** After the bounce passes converge: whether to refine. With an m whose difference from this k = 0 is below CONVERGED (the light barely changed) keep m; otherwise start from ref0 and capture K - 1 more passes that only change the rotation.
 *  When m is kept, it goes into back and is written to the bake pool: every bounce pass's copyBake put k = 0 in the pool, so without write-back the display shows m while neighbours read k = 0, two inputs for the same light depending on the path taken.
 *  Only write back, do not wake neighbours: m equals the last written one (this path is taken only when the light did not change)
 * 
 * @param {Gi} g
 * @param {{ slot: number, sh: Float32Array }[]} back
 */
function settleBrick(g, b, back) {
  const K = g.tierInfo.refine;
  if (K <= 1) return;
  if (b.m && lightChange(g, /** @type {Float32Array} */ (b.mRef), /** @type {Float32Array} */ (b.ref0)) < CONVERGED) { showBrick(g, b, b.m.slice()); back.push({ slot: b.slot, sh: b.m }); return; }
  // Already refined under this signature: do not refine again; m follows this k = 0's change (the warm rebake's formula m + (y0 - mRef)), is written back, and does not call neighbours. Why: the m a refine writes back differs from k = 0 by rotation noise
  // (4-9% in the hotel lobby, above CONVERGED), so a neighbour reading it bounces again, converges, refines and writes back again, and the two keep each other alive forever (the lobby's 18 bricks were still stale after 600 frames).
  // After one refine per signature a neighbour's change only travels by bounce and decays by albedo x enclosure per hop, so it converges
  if (b.m && b.refinedSig) {
    b.m = warmShown(b.m, /** @type {Float32Array} */ (b.ref0), /** @type {Float32Array} */ (b.mRef)); b.mRef = b.ref0;
    showBrick(g, b, b.m.slice()); back.push({ slot: b.slot, sh: b.m }); return;
  }
  // refinedSig becomes true only when finishRefine is done: when a refine is interrupted by a bounce pass (a neighbour wakes it, finishBatch clears refine / acc), it must refine again after convergence,
  // and must not take the m-follow path above (m would carry the aliasing correction m - mRef of the previous signature, which can be several times the new light after the lights changed)
  b.refine = 1; b.acc = /** @type {Float32Array} */ (b.ref0).slice();   // the k = 0 capture is the first sample
}

/** Readback of one refine batch: equal-weight running mean acc <- acc + (sh_k - acc)/(k + 1); stop early when k = 1 differs from k = 0 by less than CONVERGED (the block has no phase-sensitive probes).
 *  When done: m is shown and written back to the bake pool through staging (later rebakes and neighbours start from it); if m differs from k = 0 by CONVERGED or more, baked neighbours bounce once more (pending = 1; refining does not trigger refining)
 * @param {Gi} g
 */
export function finishRefine(g, j, results) {
  const K = g.tierInfo.refine, p = /** @type {GIPool} */ (g.pool), back = [];
  for (const { b, sh } of results) {
    if (b.gone || b.slot < 0 || !b.refine || !b.acc || b.gen !== b.jobGen) continue;   // a bounce pass ran again meanwhile (the signature changed) or refresh happened: this pass is void
    fillBroken({ sh, counts: [N, N, N], step: [b.s, b.s, b.s], origin: b.origin });
    const k = b.refine, acc = b.acc, ref0 = /** @type {Float32Array} */ (b.ref0);
    for (let i = 0; i < acc.length; i++) acc[i] += (sh[i] - acc[i]) / (k + 1);
    if (!(k === 1 && lightChange(g, ref0, sh) < CONVERGED) && k + 1 < K) { b.refine = k + 1; continue; }
    b.refine = 0; b.m = acc; b.mRef = ref0; b.acc = null; b.refinedSig = true;   // this signature's refine is complete (at most once per signature per brick; neighbours are called only on completion, so keeping each other alive is bounded)
    showBrick(g, b, acc.slice());
    back.push({ slot: b.slot, sh: acc });
    for (const [n, face] of faceNeighbours(g, b)) if (n.bakes > 0 && !n.failed && lightChange(g, ref0, acc, face) >= CONVERGED) g._wake(n, 1);
  }
  for (let i = 0; i < back.length; i += STAGE) p.upload(back.slice(i, i + STAGE), 'bake');
  markWriteBack(g, back);
  const n = results.length;
  g._last = { ...g._last, refineBricks: n, refineMs: Math.round(performance.now() - j.t0), refineStepMaxMs: +j.stepMaxMs.toFixed(1) };   // measure
  g.job = null;
}

/**
 * The volumes of the bricks whose m was written back: their next passes row is marked writeBack
 * @param {Gi} g
 * @param {{ slot: number }[]} back
 */
function markWriteBack(g, back) {
  if (!back.length) return;
  const slots = new Set(back.map(x => x.slot));
  for (const v of g.list) for (const b of v.bricks) if (slots.has(b.slot)) { v.wroteBack = true; break; }
}

/**
 * The bricks sharing a face with b (two box faces coincide on one axis and overlap in area on the other two; sharing only an edge or corner does not count), each with the probes of b on that face that lie within the neighbour's box (indices into the SH array, shIndex)
 * @param {Brick} b @returns {[Brick, number[]][]}
 * @param {Gi} g
 */
export function faceNeighbours(g, b) {
  const A = brickBox(b), out = [];
  for (const n of g.bricks.values()) {
    if (n === b || n.slot < 0) continue;
    const C = brickBox(n), eps = 1e-3 * Math.min(b.s, n.s);
    for (let a = 0; a < 3; a++) for (const side of [0, N - 1]) {
      if (Math.abs((side ? A.max : A.min).getComponent(a) - (side ? C.min : C.max).getComponent(a)) > eps) continue;
      const u = (a + 1) % 3, v = (a + 2) % 3;
      if ([u, v].some(c => Math.min(A.max.getComponent(c), C.max.getComponent(c)) - Math.max(A.min.getComponent(c), C.min.getComponent(c)) <= eps)) continue;
      const face = [], idx = [0, 0, 0];
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
        idx[a] = side; idx[u] = i; idx[v] = j;
        const pu = b.origin[u] + i * b.s, pv = b.origin[v] + j * b.s;
        if (pu < C.min.getComponent(u) - eps || pu > C.max.getComponent(u) + eps || pv < C.min.getComponent(v) - eps || pv > C.max.getComponent(v) + eps) continue;
        face.push(shIndex(idx[0], idx[1], idx[2]));   // change reads SH arrays (readGrid's order), not the offsets' probe order
      }
      out.push([n, face]);
    }
  }
  return out;
}

/**
 * The other bricks touching or intersecting b's box (sharing a face or an edge counts too)
 * @param {Gi} g
 */
export function neighbours(g, b) {
  const box = brickBox(b).expandByScalar(1e-3), out = [];
  for (const n of g.bricks.values()) if (n !== b && n.slot >= 0 && box.intersectsBox(brickBox(n))) out.push(n);
  return out;
}

/** @param {Gi} g */
function failBatch(g, j, err) {
  if (g.job === j) { g.job = null; g._pace.release(); }
  const live = j.bricks.filter(b => !b.gone);
  if (!live.length) return;   // the brick was torn down during the readback: that is a teardown, not a failure
  for (const b of live) b.failed = err;
  g.indexDirty = true;
  reportError(g.e, err, `gi bricks ${live.map(b => `${b.lvl}:${b.coord}`).join(' ')}`);
}

/** How much the light (constant term) changed since the last pass: each probe's own relative change, the largest taken. Not summed over the block or averaged over probes: for a block spanning inside and outside a room,
 *  the probes looking at the sky outside are one or two orders brighter, more numerous and almost unchanged, and would hide the bounce still growing pass by pass inside, declaring 'converged' early (stopping below the true value when starting from dark).
 *  Relative to the brighter of the two, so a probe that went black (a light switched off) is a whole change like one that lit up, and one black in both counts nothing (darkness that stays dark converges).
 *  The capture is a rasterization with no random noise, and each probe's change falls by the ratio albedo x enclosure, so the maximum converges too. only = look at these probes only (a shared face, see faceNeighbours)
 * @param {Gi} g
 */
function lightChange(g, was, sh, only = null) {
  let worst = 0; const n = sh.length / SH;
  for (const i of only ?? Array.from({ length: n }, (_, k) => k)) {
    let diff = 0, now = 0, then = 0;
    for (let c = 0; c < 3; c++) { diff += Math.abs(sh[i * SH + c] - was[i * SH + c]); now += sh[i * SH + c]; then += was[i * SH + c]; }
    const sum = Math.max(now, then);
    if (sum > 0) worst = Math.max(worst, diff / sum);
  }
  return Math.min(worst, 0.999);
}

/**
 * The stand-in sun of a capture: one shadow map covering every resident brick. The real sun's shadow box follows the camera (or cascades), may not reach a brick's far corner, and a floor under a roof there would be captured as sunlit.
 * As three's own bake does (replaceSunLights): the real sun is hidden during the capture and a plain directional light replaces it, the sun's own shadow node untouched. Returns null = the sun casts no shadow (drawn as is).
 * The box covers all resident bricks, not just this batch: the shadow map must not depend on the batch. If it covered only this batch, who is in the batch would decide texel size and alignment, the same brick would get different shadow edges in another batch,
 * and the bounce mean would jump with the batch's composition (gi volume page 0.4925 -> 0.4923), so the convergence test would see a change of batch instead of a change of light. Nor one small map per brick: a probe sees ground far outside its brick,
 * and a point outside the box is not in the shadow camera and counts as sunlit (tried: wall-foot leak 0.75 -> 1.33). The shadow map changes only when the resident set changes (camera walks, volumes added or removed), and then the bricks have to rebake anyway.
 * Map side (sunProxyMapSize): the auto-lay window spans tens of metres, so borrowing the sun's own side gave 0.1-0.2 m texels, wider than a thin wall, and the wall foot leaks sun; so it follows the tier's spacing (at least PROXY_TEXELS texels per spacing),
 * and does not change with the box, so the capture pipelines compiled at startup stay valid. The bias is written in this map's own texels (shadows.js writeBias): the sun's bias is a number in its own camera's 0-1 depth and does not carry over
 * @param {Gi} g
 */
function sunProxy(g, box) {
  const sun = g.e.gfx.lights?.sun;
  if (!sun?.visible || !sun.castShadow || !sun.parent || staticFlag(sun) === false) return null;   // a sun kept out of the bake (captureScene) needs no stand-in
  const s = g._sun ??= engineOwned('gi', Object.assign(new THREE.DirectionalLight(), { castShadow: true, name: 'gi:bake-sun' }));
  const sphere = box.getBoundingSphere(new THREE.Sphere()), R = sphere.radius + 2, dist = R + 60, sc = s.shadow.camera, p = new THREE.Vector3(), q = new THREE.Vector3();
  const size = sunProxyMapSize(/** @type {GIPool} */ (g.pool).spacing, Math.min(PROXY_MAP_MAX, maxTextureSize(g.e.renderer)));
  return () => {
    Object.assign(sc, { left: -R, right: R, top: R, bottom: -R, near: 1, far: dist + R }); sc.updateProjectionMatrix();
    sun.getWorldPosition(p); sun.target.getWorldPosition(q);
    s.color.copy(sun.color); s.intensity = sun.intensity;
    if (s.shadow.mapSize.x !== size) { if (g.e.gfx.shadows) g.e.gfx.shadows.setMapSize(s, size); else s.shadow.mapSize.set(size, size); }
    writeBlur(s.shadow); writeBias(s.shadow);
    s.target.position.copy(sphere.center); s.position.copy(sphere.center).addScaledVector(p.sub(q).normalize(), dist);
    g.e.scene.add(s, s.target); s.target.updateMatrixWorld(); s.updateMatrixWorld(); sun.visible = false;
    return () => { s.removeFromParent(); s.target.removeFromParent(); sun.visible = true; };
  };
}
