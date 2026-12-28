// Internal half of World (World.js copies these onto World.prototype; a mixin, not a base class, so the generated World.d.ts needs no import of this file): state tables, the hooks the engine calls, and the helpers other world files use.
// Split by responsibility: World.js keeps the public API and its documentation; nothing here is public.
import { DEV, fmt } from '../../core/base/validate.js';
import { STRINGS as RECORD_STRINGS, restRecord, orphanIds, removeRecord, releaseRecord, rebaseRecord } from './records.js';
import { keepTable } from '../../core/base/sections.js';
import { saveWorld, loadWorld, renamePending, isPlain } from './persist.js';
import { Cells } from '../../core/stream/cells.js';
import { centerOf } from './pos.js';
import { codedError } from '../../core/base/errorHints.js';
import { touchDirty, touchDirtyAll } from '../../core/stream/dirtyWatch.js';

const SIMULATE = { simulate: true };

export function initState(w, cellSize) {
  /** @internal */ w._zone = null;
  /** @internal */ w._cells = new Cells(cellSize);
  /** @internal */ w._seq = 0;
  /** @internal */ w._base = new Map();     // initial record id → original content (saves diff against it; kept after removal so old saves can restore)
  /** @internal */ w._removed = new Set();  // ids of removed initial records (tombstones, saved)
  /** @internal */ w._pending = new Map();  // changes from a save whose content has not been added yet: id → { set: changed fields, del: removed fields }
  /** @internal */ w._unsaved = new Set();  // ids added with save: false
  /** @internal */ w._origin = new Map();   // dev only: id → where the record comes from (world.origin); empty in release builds
  // content/renames.js: old authored id → new id (null = deleted on purpose); applied to every save this world loads
  /** @internal */ w._renames = new Map();
  // levels whose nodes were registered (setOrigin { level }): `<level>/<node>` diffs count as orphans only after that
  /** @internal */ w._levels = new Set();
  // generated ids (`kind:cx,cz:anchor`, engine.gen): the kinds gen announced, and the cells (`kind:cx,cz`) whose output was registered this session: an id of such a kind is an orphan only after its cell ran
  /** @internal */ w._gen = { kinds: new Set(), ran: new Set() };
  /** @internal dev: the orphan warning (index.js), asked again when a generated cell ran and a saved change under it was not made */ w._warnOrphans = null;
}

const NO_ITEMS = new Map();

class Internals {
  /**
   * @internal An authored record's resting place, known only once its model is built (a physics body lifted to sit on the ground): when the record is
   * still where its content put it (within tolerance meters), record and content position move there together, so the record stays out of the save. A record
   * that was moved, or that no content wrote, is left alone: the answer says which.
   * @returns {boolean}
   * @internal
   */
  rest(id, position, tolerance = 0) { return restRecord(this, id, position, tolerance); }
  /** @internal What stands for the model of id being built now: an async build compares it after waiting, because a load or rebuild may have started another build meanwhile */
  building(id) { return this._v.map.get(id); }
  /**
   * @internal The dev editor changed the design itself: the entry's old content is gone, not removed in play, so no baseline and no "removed" mark stay behind for
   * the save to pin. The record is already gone (thing.remove); the content loader puts the new one in as an authored record again.
   */
  forget(id) { this._base.delete(id); this._removed.delete(id); this._origin.delete(id); }
  /**
   * @internal A generated cell was unloaded (engine.gen): let go of its initial record when play changed nothing on it (record and baseline go, no removal is
   * recorded); a changed record stays with its baseline. opts.toPending: the generator no longer makes this id, so a changed record's changes move to the saved
   * changes waiting for it (they stay in the save, an orphan) and the record goes too.
   * @param {string} id @param {{ toPending?: boolean }} [opts] @returns {boolean} whether the record is gone
   */
  release(id, opts) { return releaseRecord(this, id, opts); }
  /**
   * @internal A generated record's content was made again (the generator changed, or a designer override): the baseline becomes def, the live record takes it for every
   * field play did not change, and play's changes stay. An id the world does not know yet is added as an initial record. Returns the live record, or null (removed in play)
   * @param {string} id @param {any} def @param {Function[]} [undo] @returns {any}
   */
  rebase(id, def, undo) {
    // Keep only the old baselines touched by this cell. Rebase on rollback
    // so changes made in play between two job slices still win.
    if (undo) {
      const old = this._base.get(id);
      undo.push(() => old ? rebaseRecord(this, id, old) : releaseRecord(this, id, { toPending: true }));
    }
    return rebaseRecord(this, id, def);
  }
  /** @internal engine.gen announces a generator kind: ids `kind:cx,cz:anchor` are generated, so they count as orphans only once their cell ran (orphans) @param {string} kind */
  genKind(kind) { this._gen.kinds.add(kind); }
  /**
   * @internal A generated cell's records were registered (or it made none): saved changes under an id of that cell that it did not make are orphans from now on. A DEV warning check runs for them.
   * Per-id shared values (engine.mod) of ids the cell did not make are dropped: no version of the game that runs this code makes them there any more
   * shortcut: one short string per visited cell is kept for the session; upgrade when a 100 km walk shows in the memory report
   * @param {string} kind @param {number[] | null} cell
   */
  genRan(kind, cell) {
    const key = `${kind}:${cell ? cell.join(',') : '*'}`;
    this._gen.ran.add(key);
    this.engine.mod.dropUnmade?.(key + ':', id => this._base.has(id) || this.records.has(id));   // per-id shared values of ids this cell no longer makes
    if (DEV && (this._pending.size || this._removed.size)) {
      const at = key + ':';
      for (const id of [...this._pending.keys(), ...this._removed]) if (id.startsWith(at) && !this._base.has(id) && !this.records.has(id)) { this._warnOrphans?.(); return; }
    }
  }
  /** @internal Content / level loaders say where an authored record was defined (dev only; merged into what is there) */
  setOrigin(id, info) {
    if (info?.level != null) this._levels.add(info.level);
    if (DEV) this._origin.set(id, { ...this._origin.get(id), ...info });
  }
  /**
   * @internal Saved changes or removals whose id no authored entry produces any more (content renamed or deleted it). They are kept in the save
   * (a reverted content change gets its data back); a `<level>/<node>` id counts only after that level has been shown.
   * @returns {string[]}
   */
  orphans() { return orphanIds(this); }
  /**
   * @internal content/renames.js (content.load calls this before it adds placements): saved changes, removals and owed time under an old authored id
   * move to the new id; null drops them. Kept, so a save loaded later is renamed the same way (loadWorld). Returns the old ids that could not move,
   * each with the reason (still authored, or the new id has saved data of its own), for the dev warning.
   * @param {Record<string, string | null>} map
   * @returns {string[]}
   * @internal
   */
  renameIds(map) {
    for (const [a, b] of Object.entries(map)) this._renames.set(a, b);
    return renamePending(this);
  }
  /**
   * @internal A failed content load puts the world back (core/base/sections.js undo): the function that does it. Records it added go, poses and fields it changed return, and
   * the tables a save diffs against (a deep copy: repose writes inside the baseline) are as they were.
   * @returns {() => void}
   * @internal
   */
  undoPoint() {
    const live = [...this.records.values()].map(r => [r, { ...r, position: { ...r.position } }]), had = new Set(this.records.keys());
    const base = structuredClone(this._base), pending = structuredClone(this._pending), tables = [this._removed, this._renames, this._levels, this._origin, this._unsaved].map(keepTable);
    return () => {
      for (const id of [...this.records.keys()]) if (!had.has(id)) removeRecord(this, id);
      for (const [t, was] of [[this._base, base], [this._pending, pending]]) { t.clear(); for (const [k, v] of was) t.set(k, v); }
      for (const fn of tables) fn();
      for (const [r, { position, ...fields }] of live) {
        for (const k of Object.keys(r)) if (k !== 'position' && !(k in fields)) delete r[k];
        Object.assign(r, fields); Object.assign(r.position, position); this._index(r);
      }
      this._touchAll();
    };
  }
  /** @internal Whether id is an authored (content) record, removed or not: thing.remove's undo puts such a record back without a world.add */
  authored(id) { return this._base.has(id); }
  /**
   * @internal Undo of a removal (thing.remove): an authored record loses its tombstone and comes back as it was; a runtime record is added again.
   * @param {any} rec  the record as it was (a copy) @param {boolean} authored
   */
  restore(rec, authored) {
    if (!authored) { const { id, kind, ...rest } = rec; this.add({ id, kind, ...rest }); return; }
    this._removed.delete(rec.id); this._insert(structuredClone(rec), true);
  }
  /**
   * @internal What the part's owner kept for this record (what its attach returned), or undefined when the record does not carry the part
   * @param {string} name @param {string} id
   */
  partState(name, id) { return this._parts.impls.get(name)?.items.get(id)?.state; }
  /** @internal The records that carry the part: id -> { rec, state } (live, read-only; Parts keeps it current, so a module needs no index of its own) @param {string} name @returns {ReadonlyMap<string, { rec: any, state: any }>} */
  partItems(name) { return this._parts.impls.get(name)?.items ?? NO_ITEMS; }
  /** @internal Call fn(rec, d2) for each record carrying the part within radius of center (the part's own xz grid, same rules as forEachNear) @param {string} name @param {any} center @param {number} radius @param {(rec: any, d2: number) => void} fn */
  partNear(name, center, radius, fn) { this._parts.impls.get(name)?.grid.forEach(centerOf(center), radius, fn); }
  /** @internal whether some code already called present(kind) (content templates refuse to take over a kind with its own presenter) @param {string} kind */
  presents(kind) { return this._v.presenters.has(kind); }

  // ---------- called by the engine ----------
  /** Fixed step: read this step's simulation centers (the stream sources with simulate: true) → simulate. Model-driven positions come back to the data after every module has run (index.js) @internal */
  fixed(dt) {
    this._s.fixed(dt, this.engine.stream.sources(SIMULATE));
  }
  /** Every frame: build / tear down models by stream sources, sync positions, call update @internal */
  frame(dt) { this._v.frame(dt); }
  /** Save content (rules at the top of persist.js) @internal */
  toJSON() { return saveWorld(this); }
  /** Load a save, then emit world:load @internal */
  fromJSON(d) { loadWorld(this, d); }
  /** Tear down all models (called by engine.dispose) @internal */
  dispose() { this._v.clear(); }

  /** @internal whether a value can go into a save, for a module that sorts its options (npcs.add) */
  isPlain(v) { return isPlain(v); }
  /** @internal */
  inZone(rec) { return this.zone == null || rec.zone == null || rec.zone === this.zone; }
  /** @internal */
  _need(id, fn) { const r = this.records.get(id); if (!r) throw codedError('world-record', fmt(RECORD_STRINGS.noId, { fn, id })); return r; }
  /** Copy the original initial record and apply the changes from the save @internal */
  _fromBase(id, base) {
    const rec = structuredClone(base), d = this._pending.get(id);
    if (d) { this._pending.delete(id); Object.assign(rec, d.set); for (const k of d.del ?? []) delete rec[k]; }
    return rec;
  }
  /** Put into the data table, cells and simulation table @internal */
  _insert(rec, emit = false) {
    this.records.set(rec.id, rec);
    this._index(rec);
    this._s.added(rec);
    this._parts.added(rec);
    if (emit) this.engine.events.emit('world:add', { id: rec.id, kind: rec.kind });
    return rec;
  }
  /** Position changed: update the cell; if it crosses the build / teardown distance, make the presentation layer refresh next frame @internal */
  _index(rec) { this._cells.put(rec); this._parts.moved(rec); this._v.track(rec); this._touch(rec.id); }
  /** Mark one record id as dirty for active watchers (zero cost when unwatched) @internal */
  _touch(id) { touchDirty(this, id); }
  /** Mark all records for full reconciliation on active watchers @internal */
  _touchAll() { touchDirtyAll(this); }
}

/** Copy the internal methods onto World.prototype (getters stay getters) */
export function mixInternals(World) {
  const d = Object.getOwnPropertyDescriptors(Internals.prototype);
  delete d.constructor;
  Object.defineProperties(World.prototype, d);
}
