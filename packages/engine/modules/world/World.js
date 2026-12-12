// World data, engine.world: anything the game must remember or keep changing while far away is a plain record here (stable id, kind, position, your own
// fields);
// a model is only what gets built while the record is near the camera. It knows nothing about NPCs, zombies or crops: the game (or a larger module) tells them
// apart by kind and writes its own present / simulate.
// Usage, examples, the update convention (set / move), saves, near / far and zone: see packages/engine/docs/recipes/16-world.md; the save rules are at the top
// of persist.js.
// Data must be plain values (putting a three.js object or a function in it throws in dev); position is a plain { x, y, z }. Don't hold on to rec: loading a
// save swaps in new objects, so keep the id and use world.get(id).
import { DEV } from '../../core/base/validate.js';
import { checkTypeRule } from '../../core/engine/moduleTypes.js';
import { addRecord, setRecord, removeRecord, queryRecords } from './records.js';
import { Views } from './views.js';
import { Sim } from './sim.js';
import { Parts } from './parts.js';
import { initState, mixInternals } from './state.js';
import { putPos, centerOf } from './pos.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { addDirtyWatcher } from '../../core/stream/dirtyWatch.js';

/** World data (see the top of the file) */
export class World {
  /**
   * @param {any} engine
   * @param {{ cellSize?: number, radius?: number, farEvery?: number, farMaxPerTick?: number }} [opts]
   */
  constructor(engine, opts = {}) {
    const { cellSize = 32, radius = 60, farEvery = 1, farMaxPerTick = 500 } = opts;
    /** @internal */ this.engine = engine;
    /** @internal ctx.things.recordsLoaded, set at install (index.js): the worldLoad reset step and 'world:load' after a wholesale replace (persist.js) @type {(info: { count: number }) => void} */ this._recordsLoaded = () => {};
    initState(this, cellSize);
    /** All records: id → record (read-only; use set to change fields, move to change position) @type {Map<string, WorldRecord>} @experimental */
    this.records = new Map();
    /**
     * Default meters for the near simulation radius of a kind with no simulate.radius (x1.25 for positionFrom 'view') and the default build distance of a kind with no present.distance. Changing it at runtime affects those without their own value
     * their own radius @type {number}
     */
    this.radius = radius;
    /** Default interval (seconds) between far simulations, same unit as dt @type {number} */
    this.farEvery = farEvery;
    /**
     * Max far simulations per fixed step; the rest queue for the next step (dt accumulates, no time is lost). Counted by records, not milliseconds, so results
     * do not depend on machine speed @type {number}
     */
    this.farMaxPerTick = farMaxPerTick;
    /** @internal */ this._v = new Views(this);
    /** @internal */ this._s = new Sim(this);
    /** @internal */ this._parts = new Parts(this, cellSize);
    /** @internal */ this._watchers = null;
  }

  /**
   * Current zone (e.g. level name, set by the level module on level change): once set, records of another zone get no model and no near simulation; null = no
   * zoning @type {string | null}
   */
  get zone() { return this._zone; }
  // a zone change must re-decide which models to build (otherwise nothing refreshes while the focus stays still)
  set zone(z) { if (z !== this._zone) { this._zone = z; this._v.dirty = true; this._v.stand.resync(); } }

  /**
   * Add a record and return its handle { id, get(), set(patch), remove() }: get() is the live record (undefined once removed; a load swaps the objects, so keep the handle or
   * the id, not the record). kind is required; without id one is numbered automatically (kind#1, kind#2…, saved; `#` never appears in an
   * authored id, so the two can never collide).
   * Part fields (`interact`, `trigger`, `marker`, `pickup`) are plain data in the definition; their functions live in the kind: world.define(kind, { parts }).
   * opts.initial: the content loader's flag for a record written in content (needs an id; game code never passes it, `threedog check` errors on it); saves only keep its changes and removal; if the id already exists the existing one is
   * returned (content may load twice), after taking a new position / rot from the content unless play moved it;
   * returns null if the save removed it (it is not added back). opts.save: false: not saved (temporary things).
   * @example const drop = engine.world.add({ kind: 'crate', position: [12, 0, -30], hp: 3 }); drop.set({ hp: 2 }); drop.remove()
   * @param {{ kind: string, id?: string, position?: any, [field: string]: any }} def
   * @param {{ initial?: boolean, save?: boolean }} [opts]
   * @returns {WorldHandle | null}
   */
  add(def, opts) {
    checkTypeRule(this.engine, 'world.write', `added a world record (${def?.kind ?? '?'})`);
    const rec = addRecord(this, def, opts);
    return rec && { id: rec.id, get: () => this.records.get(rec.id), set: patch => setRecord(this, rec.id, patch), remove: () => this.remove(rec.id) };
  }
  /**
   * Where a record comes from (filled in dev and test builds; null in release): { definedAt: 'content/props.js:14' } for a content entry,
   * { level, node } for a level-model node, { template } when it is a template instance, { spawned: { op, tick } } for a record created during play.
   * engine.dev.inspect(id) and engine.rays.pick(...).thing show it, so you know which file to edit to change the level for good.
   * @example engine.world.origin('chest-home')   // { definedAt: 'content/props.js:14', template: 'chest' }
   * @param {string} id
   * @returns {{ definedAt?: string, level?: string, node?: string, template?: string, spawned?: { op: string | null, tick: number } } | null}
   */
  origin(id) { return this._origin.get(id) ?? null; }
  /**
   * The id of the record whose model contains obj (obj itself or one of its parents is a built model), else null. A ray hit on a model names its record this
   * way.
   * @example const h = engine.rays.pick(0, 0); const id = h && engine.world.idOf(h.object);
   * @param {any} obj  a THREE.Object3D (a mesh of the model is fine)
   * @returns {string | null}
   * @experimental
   */
  idOf(obj) {
    for (let o = obj; o; o = o.parent) { const id = this._v.byObj.get(o); if (id !== undefined) return id; }
    return null;
  }
  /**
   * Get a record by id (undefined if missing, like a Map)
   * @param {string} id
   * @returns {WorldRecord | undefined}
   */
  get(id) { return this.records.get(id); }
  /**
   * Merge fields into a record and emit the world:change event; a position in patch also moves it. Returns the record.
   * For discrete changes (chest opened, growth stage, picked up); if present has show, it is re-evaluated after the change. id / kind cannot be changed
   * @example engine.world.set('crate_1', { opened: true })
   * @param {string} id
   * @param {Record<string, any>} patch
   * @returns {WorldRecord}
   */
  set(id, patch) { checkTypeRule(this.engine, 'world.write', `set world record ${id}`); return setRecord(this, id, patch); }
  /**
   * Move a record (no event; use it in simulate for things that move every step); still saved (saves diff against content).
   * The model of a positionFrom 'record' (default) record follows this frame; to do something else with the position in presentation, compare in update.
   * On a live character (the player, an NPC with a model) this is its placeAt: the character owns its position, so it goes there and the record says where it stands.
   * A seated rider gets out to go there (placeAt ends a ride); a write equal to where it sits only follows the seat
   * @example engine.world.move(rec.id, { x: rec.position.x + 1, z: rec.position.z })
   * @param {string} id
   * @param {any} position  Vector3 / object / [x, y, z] / { x, z } (y stays unchanged if omitted)
   * @returns {void}
   */
  move(id, position) {
    DEV && this.engine.ops.guardClientAllowed('world.move');
    const rec = this._need(id, 'move'), live = this._character(rec), to = live ? { ...live.root.position } : rec.position;
    putPos(`world.move("${id}")`, position, to);
    if (live) {   // design.md section 9: the character is the authority. A write that agrees with it is the record following (Character._store, npcSim); any other is a placement
      const p = live.root.position;
      if (p.x !== to.x || p.y !== to.y || p.z !== to.z) live.placeRecord(to);
      rec.position.x = p.x; rec.position.y = p.y; rec.position.z = p.z;
    }
    this._v.placed(rec);
    this._index(rec);
  }
  /**
   * @internal A time channel's seconds as of the moment the simulation is at: near and far run before the engine's clocks move for the step or skip segment they cover,
   * so inside them engine.time.now(ch) still reads the start of it. One step is a sixtieth of a second; a skip's last segment, whose far catch-up covers the whole span, can be an hour of the clock
   */
  simNow(ch) { return this._s.reading(ch); }
  /** @internal The character that owns this record's pose, or null. A far record rules its own model, except a rider's: the seat would take the write back as it comes near */
  _character(rec) { const ch = this.engine.control?.characterOf(rec.id); return ch && (ch.vehicle || !this._s.recordRules(rec)) ? ch : null; }
  /**
   * Remove a record (its model is torn down too) and emit the world:remove event. Does nothing if the id does not exist. Removing an initial record is saved,
   * so it stays gone after loading
   * @param {string} id
   * @returns {void}
   */
  remove(id) { checkTypeRule(this.engine, 'world.write', `removed world record ${id}`); removeRecord(this, id); }
  /**
   * Query records; returns an array. With near only nearby cells are scanned and results are sorted nearest first (radius defaults to 30 m); where filters
   * further. For neighbor queries every step use forEachNear
   * @example engine.world.query({ kind: 'zombie', near: engine.players.local.character, radius: 30, where: z => !z.dead })
   * @param {{ kind?: string, near?: any, radius?: number, where?: (rec: WorldRecord) => boolean, zone?: string | null }} [opts]
   * @returns {WorldRecord[]}
   */
  query(opts = {}) { return queryRecords(this, opts); }
  /**
   * Call fn(rec, d2) for each record within radius meters (horizontal distance) of center; d2 is the squared distance. Unsorted, no allocation: use it for
   * per-step neighbor queries (hundreds of zombies avoiding each other).
   * Don't add / remove / move in the callback (moving into a cell not yet visited visits it again): record the change and apply it after the loop
   * @example engine.world.forEachNear(rec.position, 5, (o, d2) => { if (o !== rec && o.kind === 'zombie') n++; })
   * @param {any} center  Vector3 / object / { x, z }
   * @param {number} radius
   * @param {(rec: WorldRecord, d2: number) => void} fn
   * @returns {void}
   */
  forEachNear(center, radius, fn) { this._cells.forEach(centerOf(center), radius, fn); }

  /**
   * Define a kind of thing: how it looks (present), how it changes (simulate) and what its parts do (parts). One call names any of the three; a second call for the
   * same kind replaces only what it names, and the returned handle removes only what this call defined. Returns { remove() }.
   * present: rec => three.js object (shorthand for { build }), or the options below.
   * Models are built automatically within radius meters of any full-detail stream source (engine.stream: player, camera
   * focus, teleport destination) and torn down when far from all of them (radius × 1.25); tearing down never touches the record. Options:
   * build(rec) → three.js object (may be async). world adds it to the scene and places it at rec.position; if it throws / fails / returns a non-object:
   * reported once, does not block ready, retried when you leave and come back. Only the position is world's: rec.rot / rec.scale are the build's to apply
   * (rotate the root or a child, in its own units) and update's to follow.
   *   update(rec, obj, dt): called every frame for records that have a model (change the picture from the data, e.g. an opened chest swaps texture).
   *   dispose(rec, obj): called on teardown (record first, model second); if omitted, engine.remove(obj).
   *   show(rec) → false: this record has no model right now (picked up, waiting to respawn); re-evaluated when world.set changes records of this kind.
   *   distance: meters, or a function (for distances that change, like terrain view distance); defaults to world.radius. distanceOf: rec => meters (internal: content's props and templates, which know each record's size; never wider than distance).
   *   shape: { at, reach } for rays while the model is not built.
   *   positionFrom: 'record' (default, the model follows the record every frame) or 'view' (the model moves itself, e.g. driven by a character mover; model
   *   position is copied back to the record at the end of each fixed step, and a write to the record moves the model and a rigid body on it).
   *   standIn: { build(rec) → three.js object (sync, cheap), update?(rec, obj, dt), dispose?(rec, obj), radius?: meters or function } the mid-distance layer:
   *   drawn past the full model out to radius (default camera.far), where only the record exists, so a thing seen across open ground does not pop into being at
   *   the build radius. Both switches go by distance from the render camera on the reference lens (a zoom lens reaches farther), with a distance dither fade at
   *   each (the same as vegetation levels) and 10% hysteresis; the full model shows within this present's distance as the camera sees it. Picture only, never saved.
   *   standIn: { model: rec => model name | null, radius? } (positionFrom 'record' only; not together with build): draws the far level of that model (the one
   *   assets.lod would pick at the table's near, 160 m) one by one, until a module claims engine.stream.standIns, which draws them merged per cell instead. Switches at near,
   *   and the full model is built no farther than near x 1.1 + a cell diagonal unless distance says otherwise.
   *   shape: { at(rec) → { object, matrix } | null, reach(rec) → meters | null } what rays hit while the record has no model built (modules/world/rays.js): object's
   *   root stands at matrix, its children at their own matrices; reach bounds how far that reaches from the record (null: not known yet). The default
   *   engine.rays.cast hits it with hit.record naming the record, so what a player can hit does not depend on what is loaded. Content's props and templates give it.
   * simulate (gameplay logic, runs in the fixed step); near / far is split by distance from the simulation centers (the stream sources with simulate: true: every player's body; a base: engine.stream.addSource(base, { simulate: true, physics: false })):
   * near(rec, dt, obj): within radius, once per fixed step (obj is the model, may be null if not built yet; gameplay must not depend on it);
   * far(rec, dt): farther away, once every farEvery seconds; dt is the seconds accumulated since the last simulation (can catch up a long time at once); on the
   * far → near step, far runs first to pay back the owed time.
   * With only far (crops), near also advances via far; with only near, far records are not simulated and owed time is not made up.
   * Both dt are accumulated real (fixed-step) seconds (not multiplied by time.rate). For things measured in game clock (grows over days) store engine.time.now('calendar')
   * and compare. channel: a time channel name (or rec => name) the kind lives on; then both dt are the channel time the record lived through (its
   * engine.time.local stack too), whatever the speed when far settles, so bullet time on 'enemies' slows near and far records alike (NPCs use it with their own channel).
   * radius defaults to world.radius ('view' presents widened by 1.25: their model is built at least that near), never the present's distance; may also be a function.
   * fullRadius + nearEvery (tiers, for crowds): records within fullRadius m (number or function) run near every step; the rest of the near zone runs near
   * once every nearEvery seconds, dt being the seconds since its last turn (deterministic: turns go by hashed id and step count, saved).
   * worker: true (experimental) runs far in engine.threads workers (batched per step, written back 4 steps later, bit-identical with threads off). far must
   * then be self-contained: it is recompiled from source and sees only (rec, dt) and globals like Math; an outside variable throws naming it.
   * parts: { [part name]: definition } the functions of the parts this kind's records carry as data fields (world.definePart: the module that owns the part reads them).
   * @example engine.world.define('chest', { present: rec => new THREE.Mesh(boxGeo, new THREE.MeshStandardMaterial()) })
   * @example engine.world.define('zombie', { simulate: { near: (rec, dt) => chase(rec, dt), far: (rec, dt) => wander(rec, dt), farEvery: 2 } })
   * @example engine.world.define('crop', { simulate: { far: (rec, dt) => { rec.growth = Math.min(1, rec.growth + dt / 600); }, worker: true } })
   * @param {string} kind
   * @param {{ present?: ((rec: WorldRecord) => any) | { build: (rec: WorldRecord) => any, update?: (rec: WorldRecord, obj: any, dt: number) => void, dispose?: (rec: WorldRecord, obj: any) => void,
   * show?: (rec: WorldRecord) => boolean, distance?: number | (() => number), positionFrom?: 'record' | 'view',
   * standIn?: { build: (rec: WorldRecord) => any, update?: (rec: WorldRecord, obj: any, dt: number) => void, dispose?: (rec: WorldRecord, obj: any) => void, radius?: number | (() => number) } | { model: (rec: WorldRecord) => string | null, radius?: number | (() => number) },
   * shape?: { at: (rec: WorldRecord) => { object: any, matrix: any } | null, reach: (rec: WorldRecord) => number | null } },
   * simulate?: { near?: (rec: WorldRecord, dt: number, obj: any) => void, far?: (rec: WorldRecord, dt: number) => void, farEvery?: number, radius?: number | (() => number),
   * fullRadius?: number | (() => number), nearEvery?: number, worker?: boolean, channel?: string | ((rec: WorldRecord) => string) },
   * parts?: Record<string, any> }} def
   * @returns {{ remove(): void }}
   */
  define(kind, def) {
    if (DEV) readParams(`world.define('${kind}', def)`, keysSchema(['present', 'simulate', 'parts']), def);
    const hs = [];
    if (def.present != null) hs.push(this._v.present(kind, typeof def.present === 'function' ? { build: def.present } : def.present));
    if (def.simulate != null) hs.push(this._s.simulate(kind, def.simulate));
    if (def.parts != null) hs.push(this._parts.defineKind(kind, def.parts));
    return { remove: () => { for (const h of hs) h.remove(); } };
  }
  /**
   * @internal The module that owns a part registers it once (world.add / set / remove / load are watched here, not by each module; parts.js has the rules). Returns { remove() }.
   * attach(rec, old) is called when a record starts to carry the field (or its field changed, or a load replaced the records): read it, and return what you keep for it
   * (world.partState(name, id), world.partItems(name); old = what attach returned last time). detach(id, state) when it is removed, loses the field or a load takes it off.
   * check(rec, data) runs when a record carrying the field is added or the field is set, and throws to refuse it (the part's own misuse error). byKind: true = a kind that defines the
   * part also makes its records carry it without the field (`field: null` opts one out). implies: { [other part]: rec => definition | undefined }: the definition of another
   * part for records carrying this one whose kind defines none. Each part has an xz grid of its carriers: world.partNear(name, center, radius, fn).
   * @param {string} name
   * @param {{ check?: (rec: WorldRecord, data: any) => void, attach?: (rec: WorldRecord, old?: any) => any, detach?: (id: string, state: any) => void, byKind?: boolean, implies?: Record<string, (rec: WorldRecord) => any> }} impl
   * @returns {{ remove(): void }}
   */
  definePart(name, impl) { return this._parts.define(name, impl); }
  /** @internal What a kind's definition says for a part (world.define(kind, { parts })), or undefined: the functions a part's data cannot hold */
  partOf(kind, name, rec) { return this._parts.of(kind, name, rec); }
  /**
   * The current model of this record (only exists nearby; null if not built yet or far away)
   * @param {string} id
   * @returns {any}
   */
  view(id) { return this._v.map.get(id)?.obj ?? null; }
  /**
   * The current mid-distance stand-in of this record (present({ standIn })), or null: none defined, near enough for the full model alone, or past the picture radius
   * @param {string} id
   * @returns {any}
   */
  standIn(id) { return this._v.stand.map.get(id)?.obj ?? null; }
  /**
   * @internal Tear down this record's model now and build it again on the next refresh (a content template stage that names another model).
   * The record is untouched; safe to call from a present update (the views loop tolerates the entry going away).
   */
  rebuild(id) { this._v.unview(id); this._v.dirty = true; }
  /**
   * All models that should exist near the stream sources are built (async ones too; failed builds do not count as pending). The loading screen waits for it; to
   * wait yourself, await world.whenReady @type {boolean}
   */
  get ready() { return this._v.ready; }
  /** Promise that resolves when ready becomes true @type {Promise<void>} */
  get whenReady() { return this._v.whenReady; }
  /**
   * Build / tear down models for the stream sources now. Builds this call starts run inside it; without a call every frame decides the same and queues its builds in engine.jobs (the one per-frame
   * budget shared with stream entries). Use it right after add when you need the model: a sync build is in
   * view(id) after the call; for an async one also await world.whenReady (on a halted engine whenReady runs the jobs queue itself)
   * @example engine.world.add({ id: 'gate', kind: 'gate', position: p }); engine.world.refresh(); engine.world.view('gate')
   * @returns {void}
   */
  refresh() { this._v.refresh(true); }
  /** @internal A kind's per-record distances changed (content: a model's size arrived): decide again on the next frame */
  redecide() { this._v.dirty = true; }
  /**
   * Stop running simulate() handlers on this machine until remove(): a multiplayer client lets the host simulate and only receives the records.
   * Public so net() needs no world internals.
   * @returns {{ remove(): void }}
   * @experimental
   */
  pauseSimulation() {
    const s = this._s;
    let active = true;
    s._pauses++;
    return { remove: () => {
      if (!active) return;
      active = false;
      if (--s._pauses > 0) return;
      for (const e of s.ents.values()) e.ch = e.mark = undefined;
    } };
  }   // channels kept moving: no stretch of the pause is owed
  /** Number of fixed steps simulated @experimental */ get steps() { return this._s.n; }
  /**
   * @internal Subscribe to record mutations for incremental sync (zero overhead when unwatched)
   * @returns {{ dirty: Set<string>, all: boolean, remove(): void }}
   */
  trackDirty() { return addDirtyWatcher(this); }
}

/**
 * What world.add returns: the id, the live record (get), a patch (set, like world.set) and removal
 * @typedef {{ id: string, get(): WorldRecord | undefined, set(patch: Record<string, any>): WorldRecord, remove(): void }} WorldHandle
 */

/**
 * One world record: id, kind and position are fixed fields, the rest are yours (plain values only)
 * @typedef {{ id: string, kind: string, position: { x: number, y: number, z: number }, zone?: string, [field: string]: any }} WorldRecord
 */
mixInternals(World);
