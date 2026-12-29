// Presentation layer of world: build / tear down models by distance from the full-detail stream sources (engine.stream sources: player, camera focus, teleport
// destination...),
// sync positions, decide ready. The public API is in World.js (present / view / ready / refresh); this is the implementation.
// It only decides "which records have a model" and never affects gameplay: simulation follows the gameplay anchor (sim.js), and how fast models are built, or
// whether they are built, does not change simulation results.
import { reportError } from '../../core/base/errors.js';
import { DEV, warnOnce, fmt } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { StandIns } from './standIns.js';
import { buildJob } from '../../core/stream/buildJob.js';
import { claimSceneTree, releaseSceneTree } from '../../core/scene/ownedTree.js';

const STRINGS = {
  noBuild: 'world.define(\'{kind}\', { present: { build } }) needs build: rec => three.js object',
  nullBuild: 'build of world.define(\'{kind}\', { present }) returned {got} (record {id}): build must return a three.js object; to have no model for this record for now, write show: rec => false',
  failed: 'build of world.define(\'{kind}\', { present })',
  disposeFailed: 'dispose(rec, obj) callback of world.define(\'{kind}\', { present })',
  disposeArgs: 'dispose of world.define(\'{kind}\', { present }) declares only one parameter: the parameters are (rec, obj), record first and model second. Example: dispose: (rec, obj) => engine.remove(obj)',
  shape: 'shape of world.define(\'{kind}\', { present }) is { at: rec => ({ object, matrix }) | null, reach: rec => meters | null }: what rays hit while the record has no model built (modules/world/rays.js)',
  positionFrom: 'positionFrom of world.define(\'{kind}\', { present }) must be \'record\' (the model follows the record, default) or \'view\' (the model moves itself, the record follows the model)',
};
/** Dev: code wrote the position of a model world places every frame (positionFrom 'record'): the write is lost next frame */
const moved = (e, id) => e.thingConflict(`world model of '${id}' was moved by code outside its present update; world puts it back on the record every frame (positionFrom 'record'). Move the record instead: ops.run('thing.set', { id: '${id}', position }) or world.move, or present it with positionFrom: 'view'. Picture-only motion (a leg swing, a stagger) goes in the present's update(rec, obj, dt), which runs right after the placing`);
const say = (s, kind, id = '', got = '') => fmt(s, { kind, id, got });
const OPTS = ['build', 'update', 'dispose', 'show', 'distance', 'distanceOf', 'positionFrom', 'standIn', 'shape'];
const FULL = { detail: 'full' };

/** @internal */
export class Views {
  /** @param {import('./World.js').World} w */
  constructor(w) {
    this.w = w;
    this.presenters = new Map();   // kind → { build, update, dispose, radius, positionFrom, show, shape }
    this.map = new Map();          // id → { obj, pending, p }; obj null and not pending = build failed (retried when you leave and come back)
    this.byObj = new WeakMap();    // built model → record id (world.idOf: a ray hit on the model names its record)
    this.radii = new Map();        // presentation → distance at the last refresh (used to decide whether a moving record needs another refresh)
    this.share = 1;                // the tier's view-distance share at the last refresh (moves every distanceOf; a change refreshes)
    this.moving = new Set();       // ids of built positionFrom 'view' models (each fixed step scans only these, not thousands of props)
    // models need to be re-decided (a record crossed the build / teardown distance, zone changed, new registration, last frame unfinished)
    this.dirty = true;
    this.memo = {};                // stream sources at the last refresh (memo.at: [{ x, z, s }])
    this.waiters = [];
    this.stand = new StandIns(this);   // the mid-distance layer (present({ standIn })), by viewDistance from the render camera
  }

  present(kind, opts) {
    if (typeof opts?.build !== 'function') throw codedError('world-present', say(STRINGS.noBuild, kind));
    if (DEV) {
      readParams(`world.define('${kind}', { present: opts })`, keysSchema(OPTS), opts);
      if (opts.positionFrom != null && opts.positionFrom !== 'record' && opts.positionFrom !== 'view') throw codedError('world-present', say(STRINGS.positionFrom, kind));
      if (opts.shape != null && (typeof opts.shape.at !== 'function' || typeof opts.shape.reach !== 'function')) throw codedError('world-present', say(STRINGS.shape, kind));
      if (opts.dispose?.length === 1) warnOnce(say(STRINGS.disposeArgs, kind));
    }
    StandIns.read(kind, opts.standIn, opts.positionFrom);
    const old = this.presenters.get(kind);
    if (old) this.forget(old);   // registering the same kind again: tear down old models with the old dispose, rebuild with the new one
    const p = { positionFrom: 'record', ...opts };
    this.presenters.set(kind, p);
    this.stand.adopt(kind);   // records added before the kind was defined
    this.dirty = true;
    return { remove: () => { if (this.presenters.get(kind) !== p) return; this.presenters.delete(kind); this.forget(p); } };
  }
  forget(p) { for (const [id, v] of this.map) if (v.p === p) this.unview(id); this.stand.forget(p); }
  /**
   * Distance for building models of kind p, in meters: a number, or a function (asked at each refresh; write it as a function for distances that change at
   * runtime, like terrain view distance). With distanceOf it is the widest any record of the kind may get (the cell walk reaches that far)
   */
  distance(p) {
    const r = p.distance;
    const reach = r == null && p.standIn?.model ? this.w.engine.stream.standReach() : 0;   // a model form is switched at the table's near: built no farther than that look needs (stream entries with a standIn share it)
    if (r == null && p.distanceOf) return Math.max(reach, this.w.radius, this.w.engine.stream.activeRadius);   // the widest a record may get: the view range
    if (reach) return reach;
    return typeof r === 'function' ? r() : r ?? this.w.radius;
  }
  /**
   * Distance of one record: the kind's, or what its distanceOf says (a kind that knows each record's size: content's props, no wider than the kind's
   * distance). A model that moves itself (positionFrom 'view') is never built closer than near simulation needs it (the 1.25 teardown margin included, sim.js)
   */
  distanceFor(rec, p) {
    const k = this.radii.get(p) ?? this.distance(p), fixed = p.standIn?.model && p.standIn.model(rec) != null;   // a record with a far version is built out to the look that version covers, whatever its size
    const d = fixed ? this.w.engine.stream.standReach() : p.distanceOf ? Math.min(p.distanceOf(rec), k) : k;
    return p.positionFrom === 'view' ? Math.max(d, Math.min(k, this.w.radius * 1.25)) : d;
  }
  /** A source was added / removed or moved more than min(cell / 4, 8 m) since the last refresh, or a radius changed with nothing moving (a view distance set in a menu): refresh (that is the error of "build within radius") */
  moved() {
    if (this.w.engine.stream.changed(this.memo, Math.min(this.w._cells.size / 4, 8), FULL, false)) return true;
    if (this.w.engine.gfx.quality.shareOf('viewDistance') !== this.share) return true;
    for (const p of this.presenters.values()) if (this.distance(p) !== this.radii.get(p)) return true;
    return false;
  }
  /** Distance of record rec of presentation p from source s (a source radius caps it) */
  reach(rec, p, s) { return s.reach(this.distanceFor(rec, p)); }
  /** Squared distance from rec to the nearest source of the last refresh, measured in units of each source's reach (≤ 1 = inside) */
  near(rec, p) {
    let best = Infinity;
    for (const a of this.memo.at ?? []) {
      const r = this.reach(rec, p, a.s), dx = rec.position.x - a.x, dz = rec.position.z - a.z;
      best = Math.min(best, (dx * dx + dz * dz) / (r * r));
    }
    return best;
  }
  /**
   * A record moved: if it crossed the build / teardown distance (zone changed, or show changed via set) make the next frame refresh. Called on every move,
   * costs a few multiplications
   */
  track(rec) {
    this.stand.sync(rec);   // the far version's member in the table follows the record wherever it is indexed
    if (this.dirty) return;
    const p = this.presenters.get(rec.kind); if (!p) return;
    const k = this.near(rec, p);
    if (this.map.has(rec.id)) { if (k > 1.5625 && !(p.positionFrom === 'view' && this.w._s.isNear(rec.id))) this.dirty = true; }
    else if (k <= 1 && (!p.show || p.show(rec))) this.dirty = true;
  }

  get ready() {
    if (!this.presenters.size) return true;
    if (this.dirty || this.moved()) return false;   // not yet refreshed for the current stream sources
    for (const v of this.map.values()) if (v.pending) return false;
    return true;
  }
  get whenReady() { if (this.ready) return Promise.resolve(); const p = new Promise(r => this.waiters.push(r)); this.wake(); return p; }

  frame(dt) {
    const W = this.w;
    // queues the builds: engine.jobs runs them after the frame hooks, in the one per-frame budget (the loading share while the loading screen is up)
    if (this.presenters.size && (this.dirty || this.moved())) this.refresh();
    for (const [id, v] of this.map) {
      if (!v.obj) continue;
      const rec = W.records.get(id), o = v.obj.position;
      if (v.p.positionFrom !== 'view') {
        if (DEV && v.lx !== undefined && (o.x !== v.lx || o.y !== v.ly || o.z !== v.lz)) moved(W.engine, id);
        o.copy(rec.position);   // 'view' position is copied back to the record at the end of the fixed step (pull)
      }
      v.p.update?.(rec, v.obj, dt);
      if (DEV) { v.lx = o.x; v.ly = o.y; v.lz = o.z; }   // after update: present's own update may move the model, other code may not
    }
    this.stand.frame(dt);
    this.wake();
  }
  /** Resolve whenReady waiters once ready. Called each frame, when a build ends or a result arrives, and by whenReady itself */
  wake() {
    if (!this.waiters.length) return;
    const e = this.w.engine;
    if (!e.jobs.live && !e.time.stepping) this.pump();
    if (this.ready) for (const r of this.waiters.splice(0)) r();
  }
  /**
   * Outside a step without automatic frames (halted, hidden or replacing state): no frame will run engine.jobs, so a waiter drives it, as the jobs
   * phase of one dev.step would. In a microtask: never inside a running job step (a nested run would take the running job again)
   */
  pump() {
    if (this.pumping) return;
    this.pumping = true;
    queueMicrotask(() => {
      this.pumping = false;
      const e = this.w.engine;
      if (!this.waiters.length || e.jobs.live || e.time.stepping || e.phase === 'disposed') return;
      if (this.presenters.size && (this.dirty || this.moved())) this.refresh();
      e.jobs.run({ deterministic: true });
      if (this.ready) for (const r of this.waiters.splice(0)) r();
    });
  }
  /** End of fixed step: models that move themselves (positionFrom 'view') copy their position back to the record, so later gameplay in this step and saves read this step's result.
   *  Ones not simulated near this step (focus and gameplay anchor apart: model still exists but counts as far) go the other way: the record rules, the model follows */
  pull() {
    const W = this.w, S = W._s;
    for (const id of this.moving) {
      const rec = W.records.get(id), v = this.map.get(id), o = v.obj.position, r = rec.position, at = v.at;
      // the record moved since the last pull (code wrote rec.position, which world.move would have placed at once): that write wins over the model. Far, the record rules anyway
      if (S.recordRules(rec) || r.x !== at.x || r.y !== at.y || r.z !== at.z) { this.placed(rec); continue; }
      if (r.x === o.x && r.y === o.y && r.z === o.z) continue;   // stood still: nothing to file again
      r.x = at.x = o.x; r.y = at.y = o.y; r.z = at.z = o.z; W._index(rec);
    }
  }
  /** A write to the record of a model that moves itself: the model, and what solves it (a rigid body), go there. A write that agrees is the mover's own (Character, npcSim): only noted */
  placed(rec) {
    const v = this.moving.has(rec.id) && this.map.get(rec.id); if (!v) return;
    const o = v.obj.position, r = rec.position;
    if (r.x !== o.x || r.y !== o.y || r.z !== o.z) { this.w.engine._poses.place(v.obj, r); this.w._index(rec); }   // indexed here too: a rec.position write reaches this from pull
    v.at.x = r.x; v.at.y = r.y; v.at.z = r.z;
  }
  /** Decide models for the full-detail sources: builds of the ones that should exist are queued (now: built inside this call, world.refresh()); those far from
   *  every source go in a release job; those in another zone or that show says no to go at once */
  refresh(now = false) {
    const W = this.w, L = W.engine.stream;
    L.changed(this.memo, 0, FULL); this.dirty = false;
    let maxR = W.radius;
    this.share = W.engine.gfx.quality.shareOf('viewDistance');
    for (const p of this.presenters.values()) { const r = this.distance(p); this.radii.set(p, r); if (r > maxR) maxR = r; }
    const want = [], listed = new Set();   // listed once even when two sources reach it; the map only gets entries from build()
    for (const a of this.memo.at) W._cells.forEach(a, a.s.reach(maxR), (rec, d2) => {
      const p = this.presenters.get(rec.kind);
      if (!p || this.map.has(rec.id) || listed.has(rec.id) || !W.inZone(rec)) return;
      const r = this.reach(rec, p, a.s);
      if (d2 > r * r || p.show && !p.show(rec)) return;
      listed.add(rec.id);
      want.push([rec, p]);
    });
    // nearest first, ties in walk order: the order the jobs queue runs queued builds in (its priority, then FIFO), so a refresh that builds now (world.refresh,
    // a halted engine's afterLoad) makes the models, and the physics bodies they add, in the order a fresh page does. Rapier's results follow body order
    if (now) want.sort((x, y) => this.near(x[0], x[1]) - this.near(y[0], y[1]));
    for (const [rec, p] of want) this.build(rec, p, now);
    for (const [id, v] of this.map) {
      const rec = W.records.get(id);
      if (!W.inZone(rec) || v.p.show && !v.p.show(rec)) this.unview(id);
      else if (!this.within(id, rec, v.p)) this.leave(id, v);
    }
  }
  /** Teardown distance is widened to 1.25×: walking back and forth on the boundary does not build and tear down repeatedly; models near simulation needs stay */
  within(id, rec, p) { return this.near(rec, p) <= 1.5625 || p.positionFrom === 'view' && this.w._s.isNear(id); }
  /**
   * Out of range: a model still building only stops being wanted; a built one goes in an engine.jobs release job, like a stream entry (crossing a street puts a
   * row of blocks out of range in one frame, and each teardown is real work). Checked again when its turn comes: the source may have come back
   */
  leave(id, v) {
    if (!v.obj) { this.unview(id); return; }
    if (v.leaving) return;
    v.leaving = true;
    const W = this.w, e = W.engine;
    e.jobs.add(() => {
      v.leaving = false;
      if (e.phase === 'disposed' || this.map.get(id) !== v) return;
      const rec = W.records.get(id);
      if (!this.within(id, rec, v.p)) this.unview(id);
    }, { release: true, label: 'world:' + id + ' release' }).catch(err => reportError(e, err, 'world unload', { soft: true }));   // drop reports a kind's dispose error itself
  }
  /**
   * Queue one model through the shared build pipeline (core/stream/buildJob.js, as stream entries): the build and an async result are each a step of
   * engine.jobs, nearest first (now: the build runs on the spot); attached without waiting for readying (prepare: false). Sync throw, async failure, or a non-object result: reported once (once per kind) and marked "stop waiting", ready is not
   * blocked; retried when you leave and come back
   */
  build(rec, p, now = false) {
    const v = { obj: null, token: null, pending: true, p }, e = this.w.engine, id = rec.id;
    this.map.set(id, v);
    const mine = () => this.map.get(id) === v;   // unview / a new presenter replaced the entry: the build is no longer wanted
    buildJob(e, {
      label: 'world:' + id,
      build: () => p.build(this.w.records.get(id)),   // the record as it is when the step runs (it may have moved while queued)
      priority: -Math.sqrt(this.near(rec, p)),       // distance over reach, the ruler stream entries use: one queue, nearest first
      wanted: mine,
      done: obj => {
        if (!mine()) return;   // stopped being wanted: buildJob already freed the object
        const nowRec = this.w.records.get(id);
        if (!obj?.isObject3D) throw codedError('world-present', say(STRINGS.nullBuild, rec.kind, id, String(obj)));
        obj.position.copy(nowRec.position);
        // only the position: rot / scale are the build's to read (its own units, a turned child, a baked size); engine presenters place them in their build
        const token = claimSceneTree(e, obj, {
          owner: 'world',
          id: e.has('@gameplay') ? id : undefined,
          onAttachError: tok => this.drop(nowRec, p, obj, tok, false),
        });
        if (!mine()) { this.drop(nowRec, p, obj, token, e.phase === 'disposed'); return; }
        v.obj = obj; v.token = token; v.pending = false; this.byObj.set(obj, id);
        if (p.positionFrom === 'view') { this.moving.add(id); v.at = { ...nowRec.position }; }   // at: the record as pull last left it
        this.wake();
      },
      fail: err => { if (mine()) v.pending = false; reportError(e, err, say(STRINGS.failed, rec.kind), { soft: true }); this.wake(); },
      // late (after engine.dispose, which released the scene): only the kind's own dispose; handover guard protects objects already claimed by a newer view
      dispose: (obj, late) => { if (!obj?.isObject3D) return; this.drop(this.w.records.get(id) ?? rec, p, obj, null, late); },
      arrived: () => this.wake(),
      prepare: false,   // a model is gameplay: it exists by steps, not by GPU compile speed (buildJob.js header)
      now,
      haltedNow: true,   // a halted engine runs no frame: an async model arriving between steps is attached then
    });
  }
  /** @param {string} id @param {any} [rec]  the record the model was built from, when the world no longer holds it (keepSame) */
  unview(id, rec = this.w.records.get(id)) {
    const v = this.map.get(id); if (!v) return;
    this.map.delete(id); this.moving.delete(id);
    if (v.obj) {
      const obj = v.obj, token = v.token;
      v.obj = null; v.token = null;
      if (this.byObj.get(obj) === id) this.byObj.delete(obj);
      this.stand.fullGone(id, obj);
      this.drop(rec, v.p, obj, token, false);
    }
  }
  /**
   * Tear down a model. A dispose error is reported on its own (naming the kind's dispose) and not thrown outward — otherwise loading a save would report it as
   * "world load failed", while scene attachment and `_things` registrations owned by this view are still retired in `finally`.
   */
  drop(rec, p, obj, token = null, late = false) {
    releaseSceneTree(this.w.engine, obj, {
      token,
      late,
      isHandedOver: o => this.byObj.has(o),
      runDispose: p.dispose ? () => p.dispose(rec, obj) : null,
      onError: err => reportError(this.w.engine, err, say(STRINGS.disposeFailed, rec?.kind ?? 'unknown'), { soft: true }),
    });
  }
  clear() { for (const id of [...this.map.keys()]) this.unview(id); this.stand.clear(); this.dirty = true; }
  /**
   * A load replaced the records (built: the ones the models were built from). A model whose record came back the same stays; the rest go and rebuild nearby.
   * Tearing down every model would leave an atomic op's rollback, which puts most of the world back unchanged and runs no afterLoad, without the scene
   * and its colliders for frames (review l2 #2). Same means the same data: a record that cannot be compared counts as changed.
   * @param {Map<string, any>} built
   */
  keepSame(built) {
    const same = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
    for (const id of [...this.map.keys()]) { const was = built.get(id), now = this.w.records.get(id); if (!now || !was || !same(was, now)) this.unview(id, was); }
    this.dirty = true;
  }
}
