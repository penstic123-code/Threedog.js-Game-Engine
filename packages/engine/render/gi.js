// engine.gfx.gi: GI bounce layer L1 (the path without ray tracing). Where there is no brick, and for pixels a brick itself cannot be trusted on, the steady base L0 is used (sky environment map + sun shadow + AO, three itself).
// Storage is one sparse brick pool (render/giPool.js): each brick is 5x5x5 probes aligned to the world grid (spacing s, edge 4s, neighboring bricks share the probes on their common face); the scene holds just one
// GIPoolLight (giPoolNode.tsl.js) that reads the pool through a ring index, so the lit materials' texture binding count is constant, independent of the volume / brick count.
// Game door: the box of gi.add({ kind: 'volume', fit | box, spacing?, bounce?, priority? }) is rasterized onto the level-0 cell grid (any cell it intersects belongs to it) into the pool; overlapping cells go to the higher priority
// (the later one on a tie); returns a handle, h.remove() undoes it. Boxes align to cells and do not touch walls: points on either side of a wall each read probes that see them (visibility), the box face does not have to block.
// npx threedog inspect gi (core/inspect/InspectGi.js) finds rooms that look like no volume was placed and suggests a box.
// Visibility: each brick first moves its probes with probeVisibility.js (pushed out of walls, those that cannot be moved out are deactivated) and samples distance moments, copied into the pool; then samples SH. WebGPU, WebGL2 and native use the same algorithm.
// Indoor / outdoor layering (giCover.js): two height maps are drawn over the index window (heightField.js, from above / from below, texel = level-0 spacing / 4, centered on the probe cells), read back to the CPU to give every probe a layer (written into offset w),
// and stored in the ring block after the offset pool slot (giCover.js CoverRing, no extra material texture binding); readers layer the shaded point from the same data and read only same-layer probes; before the readback the GPU reads it as outside the window (open air).
// A window crossing a cell draws only the newly exposed strip, h.refresh() and static casters entering or leaving redraw only their boxes (cover.invalidate, merged into one pending rectangle per window), one rectangle in flight drawn
// pass by pass on the GI debt budget (giBake.js Pace, shared with the capture), and once landed only resident bricks whose footprint touches the change are re-layered.
// Capture scheduling: one batch at a time (up to 8; nearer the camera and never baked first; every FAIR-th batch goes to the longest-waiting, giBake.js pickBatch), one pass of each brick, split across frames on a debt budget (milliseconds per frame of the tier, LOAD_MS while the loading screen shows; giBake.js Pace); a brick stops when one pass changes it by less than CONVERGED.
// Capture: render/probeCapture.js (the engine's only SH capture, static baking uses it too). Each capture of each probe is turned by its own random rotation (key = world integer probe coordinate + level + pass index + seed; probes on the face shared by neighboring bricks
// get the same rotation), so axis-aligned cube texels do not miss a narrow slit parallel to the grid; under rotation each capture is unbiased, and the error of K averaged captures falls as 1/√K (gi-opening design §8.7).
// Two stages: the bounce stage uses the k = 0 rotation every pass, and change compares only this k = 0 capture with the previous k = 0 one (ref0), so the difference comes from bounce only; after convergence the refine stage captures K − 1 more passes that only change the rotation (k = 1 … K − 1),
// the input light is unchanged, the passes are independent samples of the same expectation, averaged with equal weight on the CPU into m. The baked pool read during refine does not move; when refining is done m is written back to the baked pool once (a change above CONVERGED lets already-baked neighbors run their bounce stage again,
// refine does not trigger refine, so there is no A↔B loop). A brick whose k = 0 and k = 1 differ by less than CONVERGED stops early (no phase-sensitive probe). Refine is queued after all bounce stages and does not block vol.ready.
// Warm rebake (m exists): during the bounce stage show m + (new y0 − y0 when m was made), so the picture follows a light change at once without falling back to the blotchy single capture; (a probe whose L0 goes negative falls back to y0, warmShown); after convergence, if y0 differs from y0 at the time of m by less than CONVERGED, keep m and write m back to the baked pool (the bounce stage's copyBake overwrote it), otherwise refine again.
// When the sun turns continuously the signature keeps changing and refine often cannot finish, which equals K = 1 for a long time (still unbiased, expected); describe's refine reports progress.
// Display pool and bake pool: before a capture the light's SH and index texture nodes are swapped to the bake pool and bake index (bindings only, no recompile), and swapped back afterwards; the bake pool is written only by GPU copies (when a brick is captured,
// the capture atlas is copied into its slot as 7 sub-volumes; the refined mean is written back once), so the next pass always reads this pass and does not depend on which frame the CPU upload lands in (same as _bounceGrid of three's LightProbeGrid.bake({ bounces })).
// A brick that has not finished one pass (cold start, including those in this batch) is BAKE_DARK in the bake index (0 light, 0 fallback, bakeIndexBounce): with one batch the first pass = direct + sky outside the window, then each pass = first pass + c x previous pass + (1 - c) x L0,
// rising monotonically to convergence (the iteration of infinite bounces). When one pass takes several batches it updates batch by batch (Gauss–Seidel): a later batch reads the light the earlier batch just baked in this pass, so its first pass already contains bounce; it converges to the same solution, faster,
// and in a streaming world there is no "whole-world pass" boundary to wait for. Use the measurement door firstHopOnly for the pure first hop. Leaving it out of the index would fall back to L0 without a roof, where the first pass of a probe seeing the neighbor brick's wall is lit by the whole sky; multiplying only the light of a cold brick by 0 and still writing the fallback does not work either:
// the occluded share that cannot see same-layer probes' faces (window sills, hole walls, wall feet by a window) emits L0 x sky-visibility ratio, and probes next to a face sample it in the first pass (low tier: about 6 times more at window corner probes). The bake index bounce is fixed at 1 (physical bounce); the game's bounce goes only into the display index, otherwise the passes are a series with ratio bounce x albedo and diverge.
// Display pool: the read-back SH fades in on the CPU with a time constant of BLEND_S seconds and is copied into the pool through a small staging texture; a freshly baked brick writes the probes on its shared faces into already resident neighbors (giPool.js syncFaces).
// When to rebake: a light changed for this brick (giBricks.js lightWakes: emission changed above CONVERGED, moved half a spacing, turned TURN; only bricks the old and new influence ranges touch are woken), h.refresh() (a door opened, furniture moved: visibility is redone too), the tier changed the spacing.
// Tiers change precision only: level-0 spacing, pool capacity, index window and milliseconds per frame; the algorithm is the same for every tier; software rasterization (SwiftShader) relaxes the spacing further (same, precision only).
import * as THREE from 'three/webgpu';
import { GIPoolLight } from './giPoolNode.tsl.js';
import { GIPool } from './giPool.js';
import { SH_FACE } from './probes.js';
import { compileCapture } from './probeCapture.js';
import { warmVisibility } from './probeVisibility.js';
import { POINT_LEVELS } from './graphics.js';
import { codedError } from '../core/base/errorHints.js';
import { reportError } from '../core/base/errors.js';
import { raysOwnIndirect } from './lit.js';
import { seeThrough, fitBox, Brick, Volume, STRINGS, fmt } from './giBricks.js';
import { captureScene, frameBudget, Pace } from './giBake.js';
import { giLayoutMethods } from './giLayout.js';
import { giFrameMethods } from './giFrame.js';
import { giInfoMethods } from './giInfo.js';

/** @typedef {import('./giBricks.js').GiVolume} GiVolume */
/** @typedef {{ name: string, readonly box: { min: number[], max: number[] }, remove(): void }} GiExclusion */

// 'gfx.gi' tiers (precision only, one algorithm): level-0 probe spacing (meters), pool capacity (bricks, fewer when the device limits it), index window (level-0 cells), capture milliseconds per frame after play starts,
// refine = total captures K per probe after refining (each with a different rotation, averaged with equal weight; error falls as 1/√K)
const TIER = {
  low: { spacing: 1.5, capacity: 256, window: [48, 12, 48], budgetMs: 1, refine: 4 },
  medium: { spacing: 1.25, capacity: 384, window: [56, 14, 56], budgetMs: 1.5, refine: 6 },
  high: { spacing: 1, capacity: 512, window: [64, 16, 64], budgetMs: 2, refine: 8 },
};

export class Gi {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal */ this.e = engine;
    /** @internal @type {Volume[]} */ this.list = [];
    /** @internal */ this.order = 0;
    /** @internal @type {Map<string, Brick>} */ this.bricks = new Map();
    /** @internal rasterization result: per cell [x, y, z, brick, bounce] */ this.cells = [];
    /** @internal @type {GIPool | null} */ this.pool = null;
    /** @internal @type {GIPoolLight | null} */ this.light = null;
    /** @internal auto placement is on but no static caster is in the scene yet: the visitor watching for the first one, and whether it saw one (giLayout.js _needsPool) @type {{ scene: any, hit: boolean, v: any } | null} */ this._casterWait = null;
    /** @internal @type {any} the batch under way */ this.job = null;
    /** @internal */ this.dirty = false;
    /** @internal the two index textures need writing */ this.indexDirty = false;
    this._sun = null; /** one capture output per in-batch index (atlas + projection partial sums); readback is async, the next brick must not overwrite one that is not read yet */ this._targets = []; this._vis = []; this._last = null; /** @type {Promise<void> | null} the running visibility loop (one at a time, see _start) */ this._visLoop = null;
    /** @internal the two layering height maps (giCoverDraw.js coverHeights), drawn by io.draw of CoverRing */ this.heights = null;
    /** @internal why the pool does not fit (offset pool exceeds the device texture size): GI is off and falls back to L0, reported once */ this.off = null;
    /** @internal for measurement (gi-room-check --gi-pass, convergence tests): a brick stops opening new passes after this many passes, the fade-in still runs. Comparing pass by pass against a reference needs to stop at pass N, otherwise the hundreds of frames waiting for the picture to settle keep baking to convergence;
     *  decided when opening a new pass (never stops midway): a pass's readback is async, so when pass N ends from outside, pass N + 1 may already be captured and being read back */
    this.passLimit = Infinity;
    /** @internal for measurement (gi-room-check --sh-face / --converge, to see whether the reading converges with capture precision): pixels per face of the SH capture. Shipped value is SH_FACE, not open to games (tiers change precision only, nobody tunes it) */
    this.shFace = SH_FACE;
    /** @internal for measurement (first-hop table of gi-room-check --gi-pass 1): every brick in the bake index is written cold (BAKE_DARK), so each batch samples the pure first hop (direct + sky outside the window).
     *  Normally a pass in several batches updates batch by batch and a later batch's first pass already contains the earlier batch's bounce, which cannot be compared with the analytic first hop; set indexDirty after changing it */
    this.firstHopOnly = false;
    /** @internal for measurement (gi-room-check --seed, to see the difference between two seeds): the global seed in the rotation key. Shipped value is 0, not open to games; takes effect only after a rebake */
    this.captureSeed = 0;
    /** @internal for measurement (gi-room-check --refine K, timing K = 1 vs K = 8): total captures after refine, null = the tier's refine. Not open to games */
    this.refineK = null;
    /** @internal GI's drawing account: the debt budget cover passes, capture steps and visibility run on, and the GI CPU per frame describe reports (giBake.js Pace) */ this._pace = new Pace();
    /** @internal the per-frame step, only while GI has work (a volume, auto, a pool still tearing down; the hook goes once the wind-down has finished, _frame): an engine with no GI work runs no frame hook for it */ this._hook = null;
    /** @internal the records lightSignature fills each frame (compared, not kept) @type {Map<number | string, any>} */ this._sig = new Map();
    /** @internal batches started so far: a brick's `served` is the batch that last took it, and every FAIR-th batch takes the least recently served work (giBake.js pickBatch) */ this._batches = 0;
    /** @internal GI's settings row while GI is on (_sync: auto, or a volume): 'gfx.gi', its switch 'gi.enabled' and the gi.bake auto step */ this._row = null;
    /** @internal Auto-lay (design §3, §11.4-2): the engine puts bricks wherever something overhead hides the sky; gi.set({ auto: true }) turns it on.
     *  Probes buried in solid foundations or thick floor slabs are excluded by the burial count (giCover.js CoverRing.solidAt, heightField.js solidCount), so they are not candidates.
     *  Off by default: on an open streamed world (the town, the island) switching it on costs a long frame after load, extra programs after ready (the post chain and lit materials rebuild on the light-set change auto brings) and GI CPU over its budget;
     *  an interior game turns it on with one call, gi.set({ auto: true }) (the showcase inn does). Numbers: docs/plans/native/decisions.md, the 12-12 GI default entry. */ this.autoOn = false;
    /** @internal the startup compile has not yet built the capture's programs: no bake starts (_beforeCompile, _compileCapture) */ this._compiling = false;
    /** @internal autoLive as the last _frame saw it: a change re-lays the bricks */ this._autoWas = false;
    /** @internal the cover's queue number at ready (giFrame.js _resolveReady): the auto-brick wait covers the cover work queued up to it, none queued later */ this._coverMark = null;
    /** @internal whether the buried counts are drawn (= autoLive of the last frame): not drawn while auto placement is off (each costs a dozen more static geometry passes), redrawn for the whole window once when it turns on (CoverRing.recount) */ this._counting = false;
    /** @internal frustum of the bricks loading waits for (recomputed per frame by _seenTest) */ this._frustum = new THREE.Frustum();
    this._cameraWorld = new THREE.Vector3();
    /** @internal the game's exclude boxes: no auto placement inside @type {{ box: THREE.Box3 }[]} */ this.excludes = [];
    /** @internal per level-0 cell column, the number of covered probes per cell (giCover.js coveredProbeCounts) and the number of buried probes not counted; a column touched by a landed layering map or buried count is invalidated; a change of the vertical window clears all
     *  @type {Map<number, { x: number, z: number, counts: Map<number, number>, buried: number }>} */ this.colCache = new Map(); this._colY = NaN;
    /** @internal auto-placed bricks dropped at the last rasterization because the pool is full */ this.autoDropped = 0;
    /** @internal auto-placement candidate cells at the last rasterization (before the pool fills, describe's auto.candidates) */ this.autoCandidates = 0;
    /** @internal probes buried in solid and not counted at the last rasterization (describe's cover.buried) */ this.autoBuried = 0;
    /** @internal the wait of loading (gi:auto): resolves when the layering maps have landed and the auto-placed bricks visible on the first frame (_seenTest) have finished the first pass (or failed) @type {Promise<void>} */
    this.autoReady = new Promise(go => { this._autoReady = () => { this._autoReady = null; go(); }; });
  }

  /**
   * GI settings: auto = lay probe bricks wherever something overhead hides the sky (true), or only the game's volumes (false, the default: open streamed worlds are not within the load gate, see autoOn).
   * Probes buried in solid (thick ground slabs, foundations) are not laid.
   * @param {{ auto?: boolean }} patch
   */
  set(patch) {
    if (patch?.auto !== undefined) {
      if (typeof patch.auto !== 'boolean') throw codedError('gi-option', fmt(STRINGS.auto, { got: JSON.stringify(patch.auto) }));
      this.autoOn = patch.auto; this.dirty = true; this._sync();
    }
  }
  /** @internal the level's precision: spacing, capacity and window follow the 'gfx.gi' setting (a change re-lays the pool through _ensurePool and re-bakes);
   *  the bake's milliseconds follow the gi.bake auto step (the running level: nothing to re-bake) */
  get tierInfo() {
    // the row goes with the last volume while the pool may still be tearing down: no row, the high level
    const q = this.e.gfx.quality, of = f => TIER[this._row ? q[f]('gfx.gi') : 'high'];
    return { ...of('get'), budgetMs: of('running').budgetMs, ...(this.refineK ? { refine: this.refineK } : {}) };
  }

  /** @internal checks one numeric option @param {string} key @param {any} v @returns {number} */
  num(key, v) {
    const want = { bounce: 'a factor of 0 or more', priority: 'a finite number', spacing: 'metres, more than 0' }[key];
    const ok = key === 'priority' ? Number.isFinite(v) : key === 'spacing' ? Number.isFinite(v) && v > 0 : Number.isFinite(v) && v >= 0;
    if (!ok) throw codedError('gi-option', fmt(STRINGS.num, { key, want, got: JSON.stringify(v) }));
    return v;
  }

  /**
   * Add a GI volume: light probes over one room, baked from the lit scene (sun, lamps, sky through the openings, the bounces), read with probe visibility.
   * The box is laid on the world grid of probe bricks (tier spacing; spacing picks the nearest level, s or 2 s); where volumes overlap the higher priority (then the later one) owns a cell.
   * Outside it (and where it cannot vouch for a pixel) the plain sky light stays. fit: the room's Object3D (the box is fitted to its inner walls) or box: { min, max }.
   * kind 'exclude': no automatic bricks in the box (plain sky light there); returns { name, box, remove() }.
   * @template {'volume' | 'exclude'} K
   * @param {{ kind: K, name?: string, fit?: THREE.Object3D, box?: { min: number[], max: number[] }, spacing?: number, bounce?: number, priority?: number }} spec
   * @returns {K extends 'exclude' ? GiExclusion : GiVolume}
   */
  add(spec) {
    const s = spec ?? /** @type {any} */ ({});
    if (s.kind !== 'volume' && s.kind !== 'exclude') throw codedError('gi-option', fmt(STRINGS.kind, { got: JSON.stringify(s.kind) }));
    let box, from;
    if (s.fit?.isObject3D) { box = fitBox(s.fit); from = `fit ${s.fit.name || s.fit.type}`; }
    else if (s.box && [s.box.min, s.box.max].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) && [0, 1, 2].every(i => s.box.min[i] < s.box.max[i])) {
      box = new THREE.Box3(new THREE.Vector3(...s.box.min), new THREE.Vector3(...s.box.max)); from = 'box';
    } else throw codedError('gi-option', fmt(STRINGS.where, { got: JSON.stringify({ fit: s.fit ? typeof s.fit : undefined, box: s.box }) }));
    if (s.kind === 'exclude') {
      // no auto placement for cells inside the box (fall back to the steady base L0); the game's volume is not affected (it is the part the game asked for explicitly)
      const x = { name: s.name ?? `exclude${this.excludes.length + 1}`, box };
      this.excludes.push(x); this.dirty = true;
      return { name: x.name, get box() { return { min: box.min.toArray(), max: box.max.toArray() }; },
        remove: () => { const i = this.excludes.indexOf(x); if (i >= 0) { this.excludes.splice(i, 1); this.dirty = true; } } };
    }
    const read = {
      name: s.name ?? (s.fit?.name || `volume${this.list.length + 1}`), box, from,
      spacing: s.spacing !== undefined ? this.num('spacing', s.spacing) : undefined,
      bounce: s.bounce !== undefined ? this.num('bounce', s.bounce) : 1,
      priority: s.priority !== undefined ? this.num('priority', s.priority) : 0,
    };
    const v = new Volume(this, read);
    this.list.push(v); this.dirty = true; this._sync();
    // loading waits for the first pass (screenshots and start() wait too): a room not baked yet is a flash of flat light
    this.e.loading?.track(`gi:${v.name}`, () => v.whenReady, { critical: false }).catch(() => {});   // silent-ok: a failed first pass is already recorded on this (non-critical) loading task
    return {
      name: v.name,
      /** the fitted or given box, world units */ get box() { return { min: v.box.min.toArray(), max: v.box.max.toArray() }; },
      /** resolves once every brick of the volume has its first pass drawn (or failed, GI was disabled, or the volume was removed) */ whenReady: v.whenReady,
      set: patch => v.set(patch), refresh: () => v.refresh(), info: () => v.info(), remove: () => v.remove(),
    };
  }

  /** @internal Whether auto-lay runs now: on, and the renderer's rays do not own the indirect light (the native ray path traces the bounce per pixel and reads no probes).
   *  The path that runs counts, not what render.rayTracing asks: a card without the ray path runs raster (render/lit.js raysOwnIndirect) */
  get autoLive() { return this.autoOn && !raysOwnIndirect(this.e.renderer); }
  /** @internal Whether the host has settled how it draws: native's engine.quality is prepared (the render path and its per-pixel GI decided; a path switch prepares again);
   *  the browser has none. Until then autoLive is not an answer, so _frame neither lays nor takes down bricks */
  get _hostSettled() { const q = this.e.quality; return !q || !!q.prepared; }
  /** @internal the settings row exists while GI is on: auto, or a volume */
  _sync() {
    if ((this.autoOn || this.list.length > 0) && !this._hook) this._hook = this.e.onFrame(() => {
      const pace = this._pace, t = performance.now();   // measure
      pace.frame(frameBudget(this));
      try { this._frame(); } finally { pace.hook(performance.now() - t); }   // measure
    });
    const on = this.autoLive || this.list.length > 0;
    if (on && !this._row) this._row = this._defineRow();
    else if (!on && this._row) { this._row.remove(); this._row = null; }
  }
  /** @internal the row comes with auto or the first volume and goes with both: a game that turned auto off and has no volume has no GI setting */
  _defineRow() {
    // the switch first: the level's coming tells the settings menu, which reads the row's switch then
    const e = this.e, on = e.mod.define('gi.enabled', { kind: 'value', base: true, save: false }), level = e.mod.define('gfx.gi', { levels: POINT_LEVELS.gi, switch: 'gi.enabled' });
    // the switch zeroes the bounce in the display index (data, no material recompiles) and stops the baking (_frame)
    const lit = on.point.watch(() => { this.dirty = true; });
    const step = e.gfx.quality.addAutoStep('gfx.gi', { name: 'gi.bake', at: 'lighting' });
    return { on: on.point, remove() { step.remove(); lit.remove(); on.remove(); level.remove(); } };
  }

  /** before the startup compile (core/engine/startup.js): when volumes or auto placement with something to lay under are there from the start, the pool and GIPoolLight enter the scene now so the startup compile uses the final light set.
   *  Otherwise the light would only arrive in _frame of the first frame, three's light-set key changes (LightsNode includes every light's id), and every lit material compiles again on the first frame the player sees.
   *  The pool comes with its whole brick storage (giPool.js), so a game without a volume or a static caster (an empty scene, a 2D page) builds none: loading does not wait on gi:auto,
   *  and a caster added later brings the pool through _frame, paying that light-set change then @internal */
  _beforeCompile() {
    if (!this.e.renderer) return;
    // no volume and auto placement not running (off, or the ray path owns the bounce): nothing will lay bricks, so the wait resolves at ready, as with no caster below
    if (!(this.list.length || this.autoLive)) { this._autoReady?.(); return; }
    this._sync();
    if (!this._needsPool()) { this._autoReady?.(); return; }
    // the bake waits until the startup compile has built the capture's programs too (_compileCapture): a capture before that builds every one of them
    // synchronously inside a frame (about 12 s in the showcase inn)
    this._ensurePool();
    if (this.pool) this._compiling = true;
  }
  /** Right after the startup compile of the main picture (core/engine/startup.js; one compileAsync at a time): build the SH capture's programs under the
   *  capture's scene state (compileCapture) and the visibility pass's (warmVisibility), draw the cover's passes once (_warmCover), then let the bake start @internal @returns {Promise<void>} */
  _compileCapture() {
    // a pool that came after _beforeCompile (a streamed world whose first static caster arrived during the compile: procedural-town) is compiled for all the same,
    // the bake held meanwhile; otherwise its capture, visibility and cover programs were all built after ready, in the frames that first drew them
    if (!this._compiling && !this.pool) return Promise.resolve();
    this._compiling = true;
    const done = () => { this._compiling = false; };
    try { return compileCapture(this.e, { resolution: this.shFace, ...captureScene(this, new THREE.Box3()) })
      .then(() => { if (this.e.phase !== 'disposed') { warmVisibility(this.e.renderer, this.e.scene, this._cameraPosition(), seeThrough); this._warmCover(); } }).then(done, err => { done(); reportError(this.e, err, 'gi capture compile', { soft: true }); }); } catch (err) { done(); return Promise.reject(err); }
  }

  /** @internal engine.dispose() */
  dispose() {
    this._hook?.remove(); this._hook = null;
    for (const v of [...this.list]) v.remove();
    this._row?.remove(); this._row = null;
    this._drop();
    this._freeBake();
  }
}

// The rest of the Gi, one file per job, mixed in by property descriptor (as Engine does)
for (const part of [giLayoutMethods, giFrameMethods, giInfoMethods]) Object.defineProperties(Gi.prototype, Object.getOwnPropertyDescriptors(part));

/** Construct a legacy raster brick GI instance (used by browserHost and opt-in Native brickGi). @param {any} engine */
export function createGi(engine) { return new Gi(engine); }
