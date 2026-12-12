// Spatial stream-in, engine.stream: entries are only registered, not built at once; build is called only near a full-detail stream source (a player's body, the
// live camera's display centre, a teleport destination)
// and the result unloads when far from all of them. Ten thousand entries build only the nearby ones.
// const h = engine.stream.add({ position: [40, 0, -20], radius: 8, build: () => makeHouse() }); // the object build returns is added to the scene automatically
// engine.stream.radius = 200; // how far from each stream source to build (meters); defaults to the terrain view distance, or the signal uViewDistance
// without terrain
//   h.remove();                     // no longer needed (a built one is unloaded)
// Stream sources (players' bodies, live cameras, stream.addSource(...), stream.teleport(...)) are the one list every distance-based loader reads: stream entries,
// world models, terrain chunks and rigid colliders; hlod is not one, it follows the render camera (the Source class is in streamSources.js).
// build runs through buildJob.js (the one build pipeline, shared with world models): engine.jobs spread over frames, nearest first, an async result and an
// object done readying each attached in a job step of its own, so the whole build counts in the one frame budget (built / ready are correct when
// engine.dev.step returns for a synchronous build whose materials the renderer has compiled).
// Unloads only beyond radius x unloadFactor (walking back and forth does not rebuild); keep: true never unloads.
// At startup start() waits for everything registered within radius to finish building before the loading screen goes away. The grid cell size cellSize is
// shared with hlod.
/** @import { StreamEntryOptions, StreamHandle, StreamSource, StreamSourceOptions } from '../../types/core' */
import { readParams, keysSchema } from '../base/params.js';
import { xzOf } from '../base/math.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { fmt } from '../base/validate.js';
import { surfaceOr } from '../scene/ground.js';
import { Source, SOURCE_KEYS, SOURCE_STRINGS } from './streamSources.js';
import { buildJob, dropBuildJobs } from './buildJob.js';
import { loadDistance } from '../assets/assetLod.js';
import { StandInTable, NEAR_HYSTERESIS } from './standInTable.js';
import { rotOf, scaleOf } from '../base/math.js';
import * as THREE from 'three/webgpu';

const KEYS = ['position', 'radius', 'build', 'dispose', 'keep', 'priority', 'distance', 'standIn'];
// build and radius get a real type: a missing build would fail later inside a job, a non-number radius would make the entry never build
const ADD_SCHEMA = keysSchema(KEYS, {}, { build: 'function', radius: { type: 'number', min: 0, optional: true }, distance: { type: 'number', min: 0, optional: true }, standIn: { type: 'object', optional: true } });
const FULL = { detail: 'full' };

/** engine.stream builds on demand by space: only entries near the focus get built. */
export class Stream {
  /** @internal */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** @internal */ this._radius = null;
    /** Grid cell edge in meters, shared with hlod, default 64 */
    this.cellSize = 64;
    /** Unload only beyond radius x this (walking back and forth does not rebuild), default 1.25 @experimental */
    this.unloadFactor = 1.25;
    /** @internal */ this.entries = new Set();
    /** @internal 'cx,cz' -> Set<handle> */ this.cells = new Map();
    /** @internal Handles that are built or queued */ this.live = new Set();
    /** @internal Number of queued builds */ this.queued = 0;
    /** @internal */ this._cs = this.cellSize;
    /** @internal Largest radius among entries (recomputed when the largest is removed) */ this._maxRadius = 0;
    /** @internal Largest explicit distance among entries (it widens the cell walk past the view range) */ this._maxDistance = 0;
    /** @internal */ this._radiusDirty = false;
    /** @internal what the sources looked like at the last check */ this._memo = {};
    /** @internal */ this._dirty = true;
    /** @internal Far versions of what is registered: the member table every drawer of far versions reads (standInTable.js) */ this.standIns = new StandInTable(this);
    /** @internal Entries written with standIn: their load distance is fixed (see _reach), and the cell walk reaches that far */ this._standEntries = 0;
    /** @internal the radius the last pass reached with */ this._passR = null;
    /** @internal */ this._sources = new Set();
    /** @internal Bumps when a source is added, removed or moved with at() */ this._version = 0;
    /** @internal name -> (source) => boolean */ this._checks = new Map();
    this.addReadyCheck('stream', s => s.detail !== 'full' || this.ready);
    this.addReadyCheck('state', s => !s._waitsForLoad || !engine.saves.replacing);
  }
  /** The build radius actually in use, in meters @returns {number} @experimental @internal */
  get activeRadius() {
    return this.radius ?? this.engine.ground.viewRange?.() ?? this.engine.gfx.uniforms.uViewDistance.value;   // the ground's view range (terrain sets it), else the view-distance signal: not the fog, which is the game's
  }
  /** @internal Key 'cx,cz' of the cell containing (x, z) (hlod shares the same grid) @param {number} x @param {number} z @returns {string} */
  cellKey(x, z) { return Math.floor(x / this.cellSize) + ',' + Math.floor(z / this.cellSize); }

  /**
   * Register something to stream in (not built at once); an object returned by build with no parent is added to the scene automatically.
   * @param {StreamEntryOptions} def
   * @returns {StreamHandle}
   * @example engine.stream.add({ position: [40, 0, 12], radius: 6, build: () => makeHouse() });
   */
  add(def) {
    readParams('stream.add()', ADD_SCHEMA, def);
    const [x, z] = xzOf(def.position);
    /** @type {any} */
    const h = { def, x, z, object: null, built: false, want: false, cell: null, remove: () => this._remove(h) };
    if (def.standIn != null) this._addStandIn(h, def);
    this.entries.add(h);
    this._insert(h);
    this._maxRadius = Math.max(this._maxRadius, def.radius ?? 0);
    this._maxDistance = Math.max(this._maxDistance, def.distance ?? 0);
    this._dirty = true;
    return h;
  }
  /**
   * @internal engine.dispose, before the modules go: each built entry whose def has its own dispose gets it once, like a late build does (a lease, a body or a pooled buffer
   * the scene walk never sees). An entry without def.dispose is left to the scene walk (engine.remove frees it with the scene)
   */
  _endBuilt() {
    for (const h of this.entries) {
      if (!h.built || !h.def.dispose) continue;
      const obj = h.object; h.object = null; h.built = false;
      if (obj) try { h.def.dispose(obj); } catch (err) { reportError(this.engine, err, 'stream dispose', { soft: true }); }   // one entry's throwing dispose must not leave the others built
    }
  }
  /** @internal Clear all entries and remove every source, so no whenReady is left waiting for a frame (called by engine.dispose; built objects are released with the scene) */
  dispose() {
    this.entries.clear(); this.cells.clear(); this.live.clear(); this.queued = 0; this.standIns.dispose(); this._standEntries = 0;
    for (const s of [...this._sources]) s.remove();
    this._checks.clear();
    dropBuildJobs(this.engine);   // results whose attach step was still queued: the jobs queue is gone, their own dispose must still free them (stream entries and world models alike)
  }
  /**
   * Build radius in meters around each full-detail stream source (a source radius caps it); null = follow the terrain view distance (the uViewDistance signal
   * without terrain).
   * @type {number | null}
   */
  get radius() { return this._radius; }
  set radius(m) {
    // Infinity would hang _update's cell walk and NaN would build nothing, without a word
    if (m != null && !(m >= 0 && Number.isFinite(m))) throw codedError('stream-option', `stream.radius is a finite number of meters >= 0, or null to follow the view distance; got ${m}`);
    this._radius = m;
  }
  /** No build within radius is still waiting (start() waits for it before the loading screen goes away). Nothing pending, not everything built: a build that failed is reported and left out; a game that needs a thing built checks it itself (handle.built) @returns {boolean} */
  get ready() { return this.queued === 0; }
  /** entries is the registered count, built the built count, queued the queued count @returns {{ entries: number, built: number, queued: number }} */
  get stats() {
    // unclaimed: entries with a standIn that nobody draws the far version of (no drawer claimed the member table), so their cells show nothing until one does
    const standIns = this.standIns.stats;
    return { entries: this.entries.size, built: this.live.size - this.queued, queued: this.queued, standIns: { ...standIns, unclaimed: standIns.claimed ? 0 : this._standEntries } };
  }

  /**
   * Add a stream source: the world around position is loaded (terrain chunks, colliders, nearby models, stream entries) until remove() or until.
   * position may be live (an Object3D or Vector3 that moves) or a function. detail 'simple' loads only terrain (a far view);
   * physics defaults to true for 'full'; pass false for a camera that only needs a picture. radius caps every loader's range (default: each loader's own
   * range); cover (meters) raises every loader's range to at least that, for a camera that must show the ground in view. simulate: true makes it a center of the
   * world's near / far simulation (a base the player is not at: { simulate: true, physics: false }).
   * until: a Promise (removed when it settles) or a function checked every frame (removed when it returns true).
   * @example const dest = engine.stream.addSource([800, 0, 300], { radius: 64 }); await dest.whenReady; engine.players.local.character.placeAt([800, 0, 300]); dest.remove();
   * @example engine.stream.addSource(photoCam, { physics: false, until: () => !photoMode.active });   // follows a camera, no colliders
   * @example const base = engine.stream.addSource(baseObject, { simulate: true, physics: false });   // the world simulates around the base too; base.remove() ends it
   * @param {any} position
   * @param {StreamSourceOptions} [opts]
   * @returns {StreamSource}
   * @experimental
   */
  addSource(position, opts = {}) {
    const s = this._addSource(position, opts);
    if (s.simulate) this.engine.session.adopt(s);   // a base to simulate around, added in play, is not saved: it ends with the playthrough (session.js scope)
    return s;
  }
  /** @internal addSource() for the engine's own sources (a player's body, a camera's view, a teleport): they end with their owner */
  _addSource(position, opts = {}) {
    readParams('stream.addSource()', keysSchema(SOURCE_KEYS), opts);
    if (opts.cover != null && !(opts.cover >= 0 && Number.isFinite(opts.cover))) throw codedError('stream-option', fmt(SOURCE_STRINGS.cover, { got: String(JSON.stringify(opts.cover)) }));
    if (opts.detail != null && opts.detail !== 'full' && opts.detail !== 'simple') throw codedError('stream-option', fmt(SOURCE_STRINGS.detail, { got: String(JSON.stringify(opts.detail)) }));
    const s = new Source(this, position, opts);
    this._sources.add(s); this._version++;
    if (this.engine.phase === 'disposed') s.remove();   // no frame will ever settle it
    return /** @type {any} */ (s);
  }

  /**
   * Load the destination first, then move: resolves after the player (engine.view.focus without one) is placed. Until the destination is ready
   * (terrain chunks, collision, nearby models) the player stays where it is. move replaces the default placement (for a vehicle or a custom character).
   * timeout (seconds of frame time, default 60; Infinity waits forever): when the destination is still not ready, the Promise rejects (code stream-timeout,
   * naming the loaders still waiting) and the player is not moved.
   * Ready means nothing is pending, not that everything built: a stream entry or world model whose build failed is reported and left out, and the trip still lands. A terrain chunk that
   * failed stays not ready, as there is no ground to stand on, so that trip ends in stream-timeout. A game that needs a thing built checks it itself (handle.built, engine.world.view(id)).
   * A trip belongs to the state it was asked in: it does not land while a load runs, and a newGame, load or saves.load that goes through abandons it (it rejects with
   * code stream-removed and the player stays where the new state put it). A load that fails leaves it going.
   * @example await engine.stream.teleport([800, 0, 300]);
   * @example await engine.stream.teleport(door.target, { radius: 40, move: p => engine.players.local.character.placeAt(p) });
   * @param {any} position
   * @param {{ radius?: number, move?: (position: any) => void, timeout?: number }} [opts]
   * @returns {Promise<void>}
   * @experimental
   */
  async teleport(position, opts = {}) {
    readParams('stream.teleport()', keysSchema(['radius', 'move', 'timeout']), opts);
    const e = this.engine, s = this._addSource(position, { radius: opts.radius ?? 64, name: 'teleport' }), limit = opts.timeout ?? 60;
    // session.id would miss saves.load. A load under way may still fail and give this state back, so the move waits for its end; one asked inside the load (a part's load awaiting it) cannot wait for itself.
    // Rejecting, not resolving: the caller's next line belongs to the old state too
    s._waitsForLoad = !e.saves.replacing;
    const generation = e.saves.generation, abandoned = () => codedError('stream-removed', fmt(SOURCE_STRINGS.abandoned, { x: s.x.toFixed(1), z: s.z.toFixed(1) }));
    let waited = 0;
    const watch = e.onFrame(dt => {
      if (e.saves.generation !== generation && !e.saves.replacing) { s._settle(abandoned()); return; }   // no reason to keep loading a place nobody is going to
      if ((waited += dt) <= limit || s.ready) return;
      const checks = [...this._checks].filter(([, fn]) => !fn(s)).map(([n]) => n).join(', ') || 'one more frame';
      s._settle(codedError('stream-timeout', fmt(SOURCE_STRINGS.timeout, { x: s.x.toFixed(1), z: s.z.toFixed(1), t: String(limit), checks })));
    });
    try {
      await s.whenReady;
      if (e.saves.generation !== generation) throw abandoned();
      // the move lands frames after the call (and after the op that asked for it has returned): it finishes that request, so the ops guard lets it through
      e.ops.allow(() => {
        if (opts.move) opts.move(position);
        else if (e.players.local?.character) e.players.local.character.placeAt(position);
        else { const [x, z] = xzOf(position); e.view.focus.set(x, surfaceOr(e, x, z), z); }
      });
    } finally { watch.remove(); s.remove(); }   // the player (or camera) source covers the place from now on
  }

  /**
   * Register a readiness check for loaders: fn(source) returns whether this loader finished what that source asks for.
   * For module authors whose loader reads stream sources; games only read source.ready.
   * @example engine.stream.addReadyCheck('props', s => s.detail !== 'full' || props.queued === 0)
   * @param {string} name
   * @param {(source: StreamSource) => boolean} fn
   * @returns {{ remove(): void }}
   * @experimental
   */
  addReadyCheck(name, fn) { this._checks.set(name, fn); return { remove: () => { if (this._checks.get(name) === fn) this._checks.delete(name); } }; }

  /**
   * Sources with fresh positions, filtered: { detail: 'full' } for models and stream entries, { physics: true } for colliders, { simulate: true } for the
   * simulation centers, no filter for terrain
   * @param {{ detail?: 'full' | 'simple', physics?: boolean, simulate?: boolean }} [pick]
   * @returns {StreamSource[]}
   * @experimental
   */
  sources(pick) {
    const out = [];
    for (const s of this._sources) {
      if (pick?.detail && s.detail !== pick.detail) continue;
      if (pick?.physics != null && s.physics !== pick.physics) continue;
      if (pick?.simulate != null && s.simulate !== pick.simulate) continue;
      out.push(s.sync());
    }
    return /** @type {any} */ (out);
  }
  /**
   * @internal For loaders that skip work while nothing moves: true when the picked sources were added / removed or one moved more than eps since the last
   * marked call.
   * memo is the loader's own object; mark false only peeks (for a ready getter).
   */
  changed(memo, eps, pick, mark = true) {
    let diff = memo.v !== this._version || !memo.at, i = 0;
    if (!diff) for (const s of this._sources) {   // walks the sources in place: no array while nothing moved (every loader asks every frame)
      if ((pick?.detail && s.detail !== pick.detail) || (pick?.physics != null && s.physics !== pick.physics) || (pick?.simulate != null && s.simulate !== pick.simulate)) continue;
      const a = memo.at[i++]; s.sync();
      if (!a || (s.x - a.x) ** 2 + (s.z - a.z) ** 2 > eps * eps) { diff = true; break; }
    }
    if (!diff && i !== memo.at.length) diff = true;
    if (diff && mark) { memo.v = this._version; memo.at = this.sources(pick).map(s => ({ x: s.x, z: s.z, s })); }
    return diff;
  }

  /** @internal End of every frame (after loaders ran): until, readiness, whenReady. A source counts only after one full frame, so every loader has seen it. */
  _settle() {
    // snapshot because remove() / waiter callbacks change the set; the array is reused (this runs every frame), taken out while in use for re-entrancy
    const snap = this._snap || [];
    this._snap = null; snap.length = 0;
    for (const s of this._sources) snap.push(s);
    for (let i = 0; i < snap.length; i++) {
      const s = snap[i];
      if (typeof s.until === 'function' && s.until()) { s.remove(); continue; }
      if (s.age++ < 1) continue;
      s.sync();
      let ok = true;
      for (const fn of this._checks.values()) if (!fn(s)) { ok = false; break; }
      s._ready = ok;
      if (ok && s._waiters.length) s._settle(null);
    }
    snap.length = 0; this._snap = snap;
  }
  /** @internal */
  _insert(h) {
    h.cell = this.cellKey(h.x, h.z);
    let s = this.cells.get(h.cell); if (!s) this.cells.set(h.cell, s = new Set());
    s.add(h);
  }
  /** @internal */
  _remove(h) {
    if (!this.entries.delete(h)) return;
    if (h.standIn) { h.standIn.remove(); h.standIn = null; this._standEntries--; }
    const cell = this.cells.get(h.cell);
    if (cell) { cell.delete(h); if (!cell.size) this.cells.delete(h.cell); }
    if ((h.def.radius ?? 0) >= this._maxRadius || (h.def.distance ?? 0) >= this._maxDistance) this._radiusDirty = true;
    this._unload(h);
  }

  /** @internal Called by the engine each frame (after the frame hooks, before jobs). Skips re-checking while no stream source moved more than 1/8 of a cell. */
  _update() {
    if (this._cs !== this.cellSize) { this._cs = this.cellSize; this.cells.clear(); for (const h of this.entries) this._insert(h); this.standIns.regrid(); this._dirty = true; }
    if (!this.entries.size && !this.standIns.size) return;
    if (this._radiusDirty) {
      this._radiusDirty = false; this._maxRadius = 0; this._maxDistance = 0;
      for (const h of this.entries) { this._maxRadius = Math.max(this._maxRadius, h.def.radius ?? 0); this._maxDistance = Math.max(this._maxDistance, h.def.distance ?? 0); }
    }
    const cs = this.cellSize, R = this.activeRadius;
    // the radius follows the view distance, which a settings menu moves while the player stands still
    const share = this.engine.gfx.quality.shareOf('viewDistance');
    if (!this.changed(this._memo, cs / 8, FULL) && !this._dirty && R === this._passR && share === this._passShare) return;
    this._dirty = false; this._passR = R; this._passShare = share;
    // full-detail sources only: a 'simple' source (far view) gets terrain, not props
    const src = this.sources(FULL);
    this.standIns.mark(src, R);   // the cells of far versions, by the same pass (the sources have moved, or a member / the range changed)
    // each entry loads within its own distance (_reach); the cell walk below reaches as far as the widest one
    const dist = h => this._dist(h, src, this._reach(h, R, share));
    // unload what is far from every source
    for (const h of this.live) if (!h.def.keep && dist(h) > this._reach(h, R, share) * this.unloadFactor) this._leave(h);
    // build what is near: look only at cells within each source's reach
    for (const s of src) {
      const r = s.reach(Math.max(R, this._maxDistance, this._standEntries ? this.standReach() : 0)), n = Math.ceil((r + this._maxRadius) / cs), cx = Math.floor(s.x / cs), cz = Math.floor(s.z / cs);
      for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
        const cell = this.cells.get((cx + i) + ',' + (cz + j)); if (!cell) continue;
        for (const h of cell) if (!h.want) { const d = dist(h), rh = this._reach(h, R, share); if (d < rh) this._build(h, d / rh); }
      }
    }
  }

  /**
   * @internal How far from a source this entry is built, in meters: the entry's own `distance`; else, for an entry that declares its size (radius), the distance at which it
   * covers a fixed share of the screen (assetLod.loadDistance; between the cell size and the view range R; the tier scales it, the picture only); else R: the engine
   * knows no shape, so it does not shrink. An entry with a standIn is built only where the camera would no longer draw its far version: standReach
   */
  _reach(h, R, share) {
    const d = h.def.distance; if (d != null) return d;
    if (h.def.standIn) return this.standReach();
    const r = h.def.radius;
    return r > 0 ? Math.min(R, Math.max(this.cellSize, loadDistance(2 * r, share))) : R;
  }
  /**
   * @internal How far from a source an entry with a standIn is built: a cell looking farther than the table's `near` shows far versions, so a full model past that
   * (plus the switch hysteresis and the cell's diagonal, the farthest a member of the cell looks from the cell centre the far version is chosen by) would be built to be hidden.
   * Not scaled by the tier, so the colliders and rays a built model registers cover the same range at every tier
   */
  standReach() { return this.standIns.near * (1 + NEAR_HYSTERESIS) + this.cellSize * Math.SQRT2; }
  /** @internal Write the table member of an entry written with standIn: { model, rot?, scale? }, standing where the entry does; resident follows built */
  _addStandIn(h, def) {
    const s = def.standIn;
    if (typeof s.model !== 'string') throw codedError('stream-option', `stream.add({ standIn }) is { model: 'name of the model', rot?, scale? }; got ${JSON.stringify(s)}`);
    for (const k in s) if (k !== 'model' && k !== 'rot' && k !== 'scale') throw codedError('stream-option', `stream.add({ standIn }): unknown key '${k}' (known: model, rot, scale)`);
    const p = def.position, y = Array.isArray(p) ? p[1] ?? 0 : p?.y ?? 0;
    const r = rotOf(s), v = scaleOf(s);
    const m = new THREE.Matrix4().compose(new THREE.Vector3(h.x, y, h.z), new THREE.Quaternion().setFromEuler(new THREE.Euler(r[0], r[1], r[2])), new THREE.Vector3(v[0], v[1], v[2]));
    h.standIn = this.standIns.add({ model: s.model, matrix: m, resident: () => h.built ? 'built' : 'pending', object: () => h.object });
    this._standEntries++;
  }
  /** @internal Distance past each source's reach, shifted so it compares against R, the entry's own distance here (a source radius below it shrinks its reach) */
  _dist(h, src, R) { let d = Infinity; for (const s of src) d = Math.min(d, Math.hypot(h.x - s.x, h.z - s.z) - (h.def.radius ?? 0) - s.reach(R) + R); return d; }
  /**
   * @internal A built entry out of range goes through engine.jobs as a release job: crossing a street puts a whole row of blocks out of range in one frame, and each unload is
   * real work (meshes leave their batches, the object leaves the scene), so that one frame paid for all of them. Behind every build, but jobs run one release a frame even
   * while builds fill the budget (driving on keeps queueing builds, and the memory of what was passed must still come back). engine.dev.step drains it in the same frame.
   * Checked again when its turn comes: the source may have come back.
   */
  _leave(h) {
    if (!h.built) { this._unload(h); return; }   // still queued: only the wish changes
    if (h.leaving) return;
    h.leaving = true;
    this.engine.jobs.add(() => {
      h.leaving = false;
      if (this.engine.phase === 'disposed' || !this.entries.has(h)) return;
      const R = this._reach(h, this.activeRadius, this.engine.gfx.quality.shareOf('viewDistance'));
      if (h.built && !h.def.keep && this._dist(h, this.sources(FULL), R) > R * this.unloadFactor) this._unload(h);
    }, { release: true }).catch(err => reportError(this.engine, err, 'stream unload', { soft: true }));
  }

  /** @internal Queue h's build through the one build pipeline (buildJob.js); queued stays counted until it ends, so ready and teleport wait for it */
  _build(h, near) {
    h.want = true;
    if (this.live.has(h)) return;   // still queued (was cancelled earlier, then came back in range)
    this.live.add(h); this.queued++;
    // a failed build is tried again the next time a stream source moves (want goes back to false); reported once, the game goes on without it
    // counted down once: engine.add or a game dispose can throw after done counted, and queued below 0 means ready is false for good
    let open = true;
    const settle = () => { if (open) { open = false; if (this.engine.phase !== 'disposed') this.queued--; } };   // dispose() zeroed queued: a build failing after it counts nothing
    const wanted = () => h.want && this.entries.has(h);
    buildJob(this.engine, {
      build: () => h.def.build(),
      priority: (h.def.priority ?? 0) - near,
      wanted,
      // nothing wanted any more (buildJob already freed the object): only the bookkeeping
      done: obj => { settle(); if (!wanted()) { this.live.delete(h); return; } this._attach(h, obj); },
      fail: err => { settle(); this.live.delete(h); h.want = false; reportError(this.engine, err, 'stream build', { soft: true }); },
      // late: after engine.dispose, which released the scene, only the game's own dispose may run (a lease, a body the scene walk never sees)
      dispose: (obj, late) => { if (!late) this._dispose(h, obj); else if (h.def.dispose) h.def.dispose(obj); },
    });
  }
  /** @internal Built and wanted: an object with no parent goes into the scene */
  _attach(h, obj) {
    if (obj && !obj.parent) {
      try { this.engine.add(obj, { owner: 'stream' }); }
      catch (err) { this._dispose(h, obj); throw err; }
    }
    h.object = obj; h.built = true;
  }
  /** @internal */
  _unload(h) {
    h.want = false;
    if (!h.built) return;   // still queued: discard it when the build finishes and it is found unwanted
    const obj = h.object; h.object = null; h.built = false;
    this.live.delete(h);
    if (obj) this._dispose(h, obj);
  }
  /** @internal */
  _dispose(h, obj) { if (h.def.dispose) h.def.dispose(obj); else this.engine.remove(obj); }
}
