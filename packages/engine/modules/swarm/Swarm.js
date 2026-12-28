// Swarm module: many same-kind gameplay objects (bullets, enemy crowds, pickups, debris) that spawn, die, move, collide and get queried.
// Data lives in typed arrays, one array per field; nothing is allocated per object on update, free, near or each. One swarm = one plain THREE.InstancedMesh.
//
//   engine.use(swarm());
//   const bullets = engine.swarm({ name: 'bullets', capacity: 4096, geometry, material, fields: ['vx', 'vz', 'life'] });
//   const h = bullets.spawn({ x, y, z, vx, vz, life: 2 });
//   bullets.onStep((d, i, dt) => { d.x[i] += d.vx[i] * dt; d.z[i] += d.vz[i] * dt; return (d.life[i] -= dt) > 0; });   // set once; runs every fixed step
//   enemies.near(x, z, 1.5, (d, i) => { enemies.free(d.id[i]); });
//
// The id rule. Two numbers, never mixed up:
//   a handle (what spawn returns, d.id[i]) names one object for as long as it lives and never names another afterwards; handles kept in a save stay good after loading it;
//   a row i (what onStep, near and each pass, what d.x[i] reads) is the object's slot in the data world: it does not move while the object lives, and goes to another object after it dies.
//   Keep handles (in a variable, or in one of the swarm's own fields); turn one into a row with swarm.row(h) (-1 = gone). Rows between 0 and the highest slot used can be free: walk with each().
//
// Built on core/data/world.js: the world owns the columns, slots, free stack and alive mask, onStep is a rows system there; this file adds handles, the near grid, interpolation, drawing and the save part.
//
// Time: onStep's function runs in the fixed step on the swarm's channel (default 'world'); not at all while frozen, or while that channel stands still.
// Reserved field names drawn by the engine when listed in fields: yaw, pitch, roll (radians, three's order 'YXZ'), scale. Details: recipes/15-combat.md.
import * as THREE from 'three/webgpu';
import { codedError, coded } from '../../core/base/errorHints.js';
import { isPlainObject } from '../../core/base/util.js';
import { warnOnce, closest } from '../../core/base/validate.js';
import { readParams } from '../../core/base/params.js';
import { refuseSave } from '../../core/base/saveValues.js';
import { SwarmGrid } from './grid.js';
import { createWorld } from '../../core/data/world.js';
import { ALIVE } from '../../core/data/mask.js';
import { makeMesh, writeMesh, showSlot, hideSlot } from './draw.js';
/** @import { SwarmData, SwarmOptions, SwarmRowFn } from '../../types/gameplay' */

// handle = serial * SLOT + slot. serial counts this swarm's births and is saved, so an old handle never names a new object.
// A fixed SLOT and not capacity: after a game update raises capacity, a saved handle still gives the same slot.
// serial starts at 1, so a handle is always >= SLOT and a row always < SLOT: a row passed to free is caught at once and never removes the wrong object.
// A handle passes 2^24 after 16 births, past what a Float32 holds exactly, so every column a game names is Float64: a stored target must still resolve. Only x, y, z and colour stay Float32.
const SLOT = 2 ** 20;
// One past the largest representable serial is the exhausted save state, never a new handle.
const END_SERIAL = 2 ** 53 / SLOT;
function savedRows(name, v) {
  const part = `swarm '${name}'`;
  if (!Array.isArray(v?.id) || !isPlainObject(v.cols)) refuseSave(part, 'the part', 'must be { id, cols }', v);
  const seen = new Set();
  let next = 1;
  for (const h of v.id) {
    if (!Number.isSafeInteger(h) || h < SLOT || seen.has(h % SLOT)) refuseSave(part, 'id', 'must be unique whole-number handles (serial * 2^20 + slot)', h);
    seen.add(h % SLOT);
    next = Math.max(next, Math.floor(h / SLOT) + 1);
  }
  for (const [k, values] of Object.entries(v.cols)) {
    if (!Array.isArray(values) || values.length !== v.id.length || !values.every(Number.isFinite))
      refuseSave(part, `cols.${k}`, 'must have one finite number per handle', values);
  }
  const serial = v.serial === undefined ? next : v.serial;
  if (!Number.isSafeInteger(serial) || serial < next || serial > END_SERIAL) refuseSave(part, 'serial', 'must follow all saved handles and fit the handle range', serial);
  return { id: v.id, cols: v.cols, serial };
}

const FIXED = ['x', 'y', 'z'], COLOR = ['r', 'g', 'b'], NOT_FIELDS = ['id', 'color', '__proto__'];
const OPTIONS = {
  name: { type: 'string', desc: 'unique name: shown in describe(), the key in a save' },
  capacity: { type: 'int', min: 1, max: SLOT, desc: 'most objects alive at once; all memory is taken up front' },
  geometry: { type: 'any', optional: true, desc: 'plain three.js geometry; leave out with material for a swarm that draws nothing' },
  material: { type: 'any', optional: true, desc: 'plain three.js material; it stays the game\'s to dispose' },
  fields: { type: 'any', optional: true, desc: 'names of the number columns beside x, y, z' },
  color: { type: 'bool', default: false, desc: 'per-object colour: columns r, g, b (linear), spawn({ color: 0xff8800 })' },
  channel: { type: 'string', default: 'world', desc: 'time channel of the onStep dt' },
  cell: { type: 'number', default: 2, desc: 'grid cell for near, in meters: about the usual query radius' },
  save: { type: 'bool', default: false, desc: 'keep this swarm in saves; otherwise it is empty after a load or new game' },
};

/** One swarm: what engine.swarm(options) returns. See the top of modules/swarm/Swarm.js for the handle / row rule */
export class Swarm {
  /**
   * @internal
   * @param {any} engine
   * @param {any} owner the module's table of swarms
   * @param {SwarmOptions} opts
   */
  constructor(engine, owner, opts) {
    const { name, capacity, geometry = null, material = null, fields = [], color, channel, cell, save } = opts;
    /** @internal */ this._owner = owner;
    /** Name given to engine.swarm @type {string} */ this.name = name;
    /** Most objects alive at once @type {number} */ this.capacity = capacity;
    /** Time channel of the onStep dt @type {string} */ this.channel = channel;
    /** Whether this swarm is kept in saves @type {boolean} */ this.saved = save;
    /** Spawns refused because the swarm was full, since it was made @type {number} */ this.dropped = 0;
    const names = [...FIXED, ...fields, ...(color ? COLOR : [])];
    // the slots, free stack, alive mask and columns belong to a data world (core/data/world.js); one world per swarm, because a world has one capacity
    const schema = { id: 'f64' };
    for (const n of names) schema[n] = FIXED.includes(n) || (color && COLOR.includes(n)) ? 'f32' : 'f64';
    /** @internal */ this._world = createWorld({ capacity, target: 'js' });
    this._world.define.component('row', schema);
    /**
     * The columns: data.x[row], data.y[row], data.z[row] (Float32Array), one Float64Array per field, so a field can hold a handle, and data.id[row], the handle of that row (Float64Array).
     * A row is the object's slot and stays the same while it lives; dead slots between 0 and the highest slot ever used are not live: walk with each(), not 0..count.
     * The same object onStep, near and each pass as d
     * @type {SwarmData}
     */
    this.data = /** @type {any} */ ({ ...this._world.columns.row });
    /** @internal */ this._mask = this._world.mask;
    /** @internal */ this._names = names;
    // scale defaults to 1, colour to white: a reused slot goes back to defaults, so nothing leaks from the object that had it before
    /** @internal the row values world.spawn starts from */ this._init = { row: Object.fromEntries(names.map(n => [n, n === 'scale' || (color && COLOR.includes(n)) ? 1 : 0])) };
    /** @internal positions at the end of the step before the last, where interpolation starts */ this._px = new Float32Array(capacity); this._py = new Float32Array(capacity); this._pz = new Float32Array(capacity);
    /** @internal positions at the end of the last step: the next step's _px */ this._ex = new Float32Array(capacity); this._ey = new Float32Array(capacity); this._ez = new Float32Array(capacity);
    /** @internal next spawn's serial */ this._serial = 1;
    /** @internal the onStep system, null while none is set */ this._sys = null;
    /** @internal >0 while near or each walks: new objects join the grid when the outermost walk ends, so a cell chain never changes under the walk */ this._walk = 0;
    /** @internal slots spawned during a walk, waiting for the grid */ this._late = [];
    /** @internal made on the first near: a swarm that never queries pays nothing */ this._grid = null;
    /** @internal */ this._cell = cell;
    /** @internal */ this._tint = color ? new THREE.Color() : null;
    /** @internal set when a slot is shown or hidden: the next drawn frame uploads the matrices */ this._dirty = false;
    /** @internal */ this._disposed = false;
    /** The swarm's plain THREE.InstancedMesh (null when made without geometry and material); instance index = row, mesh.count = the highest slot ever used + 1 (free slots are drawn as zero-size points). castShadow, layers and the rest are yours @type {THREE.InstancedMesh | null} */
    this.mesh = geometry ? makeMesh(engine, this, geometry, material, color) : null;
  }

  /** Objects alive now @type {number} */
  get count() { return this._world.count; }

  /**
   * Add one object. Fields left out start at 0 (scale at 1, colour at white). Returns its handle, or -1 when the swarm is full: the object is not added,
   * dropped goes up, and one [swarm-full] warning is printed. May be called from onStep, near and each callbacks; an object spawned there first moves in the next step
   * @example const h = bullets.spawn({ x: 0, y: 1, z: 0, vx: 8, life: 2 });
   * @param {Record<string, number>} [o] x, y, z, the fields, and color (a hex colour, with { color: true })
   * @returns {number}
   */
  spawn(o) {
    // a late callback (a timer, a bullet's onStep after a level change) may call spawn after dispose: nothing to add to, so say so once and return -1 like a full swarm
    if (this._disposed) { warnOnce(coded('swarm-disposed', `swarm '${this.name}': spawn() after dispose(), nothing was added`), `swarm-disposed-${this.name}`); return -1; }
    if (o) this._checkSpawn(o);
    if (this._world.count >= this.capacity) {   // world.spawn would throw world-full: a swarm's contract is -1 and a count
      this.dropped++;
      warnOnce(coded('swarm-full', `swarm '${this.name}' is full (capacity ${this.capacity}): spawn returned -1 and the object was not added`), `swarm-full-${this.name}`);
      return -1;
    }
    if (this._serial >= END_SERIAL) throw codedError('swarm-handle', `swarm '${this.name}': no safe handles remain`);
    let init = this._init;
    if (o) {
      const row = { ...this._init.row };
      for (const k of Object.keys(o)) if (k !== 'color') row[k] = o[k];
      const color = Object.hasOwn(o, 'color') ? o.color : undefined;
      if (color !== undefined) {
        const c = this._tint.setHex(color);
        row.r = c.r; row.g = c.g; row.b = c.b;
      }
      init = { row };
    }
    const slot = this._world.spawn(init), h = this._serial++ * SLOT + slot;
    this.data.id[slot] = h;
    // last position = birth position: otherwise interpolation draws a line from where the slot's previous object was
    this._rest(slot);
    if (this.mesh) showSlot(this, slot);
    const g = this._grid;
    if (g?.ok) { if (this._walk) this._late.push(slot); else g.insert(slot); }
    return h;
  }
  /** @internal Validate before the data world publishes a live slot. */
  _checkSpawn(o) {
    for (const k of Object.keys(o)) {
      if (k === 'color' ? this._tint || o.color === undefined : Object.hasOwn(this._init.row, k)) continue;
      const hint = closest(k, this._names), fix = k === 'color' ? 'add color: true to engine.swarm({ ... })' : `declare it in fields${hint ? ` (did you mean ${hint}?)` : ''}; columns: ${this._names.join(', ')}`;
      throw codedError('swarm-field', `swarm '${this.name}': spawn({ ${k} }) is not a column. Fix: ${fix}`);
    }
  }

  /**
   * Where a handle's object sits, or -1 if it is gone. The row stays the same for as long as the object lives; after it dies the row goes to another object, so keep the handle
   * @example const i = enemies.row(target); if (i >= 0) aim(enemies.data.x[i], enemies.data.z[i]);
   * @param {number} handle
   * @returns {number}
   */
  row(handle) {
    const slot = handle % SLOT;
    return slot >= 0 && slot < this.capacity && (this._mask[slot] & ALIVE) && this.data.id[slot] === handle ? slot : -1;
  }

  /**
   * Remove an object by handle: d.id[i] inside a callback. False if it was already gone (safe to call twice; -1 from a full spawn too). A row passed
   * by mistake throws [swarm-handle]. The object counts as gone at once, also inside onStep, near and each, where nothing is skipped or run twice
   * @example enemies.near(x, z, 2, (d, i) => { enemies.free(d.id[i]); });
   * @param {number} handle
   * @returns {boolean}
   */
  free(handle) {
    if (handle >= 0 && handle < SLOT) throw codedError('swarm-handle', `swarm '${this.name}': free(${handle}) got a row, not a handle. Fix: free(d.id[i]), or return false from onStep`);
    const slot = this.row(handle);
    if (slot < 0) return false;
    this._release(slot);
    return true;
  }
  /** @internal take a live slot out of the world, the grid and the picture */
  _release(slot) {
    this._world.despawn(slot);
    this._grid?.unlink(slot);
    if (this.mesh) hideSlot(this, slot);
  }

  /**
   * Set the one function that moves this swarm: fn(d, i, dt) for each live row, every fixed step, dt on the swarm's channel. Return false to remove the object;
   * anything else keeps it. Returns a handle: h.remove() takes it off. Set it once at setup, not every step (a second one while one is set throws [swarm-step])
   * @example bullets.onStep((d, i, dt) => { d.x[i] += d.vx[i] * dt; return (d.life[i] -= dt) > 0; });
   * @param {SwarmRowFn} fn
   * @returns {{ remove(): void }}
   */
  onStep(fn) {
    if (typeof fn !== 'function') throw codedError('swarm-step', `swarm '${this.name}': onStep(fn): fn must be a function, got ${typeof fn}`);
    if (this._sys) throw codedError('swarm-step', `swarm '${this.name}': onStep(fn) was called while a function is already set`);
    const d = this.data, mask = this._mask, ids = d.id;
    // a row system: the world skips dead and newborn slots, so the shell only turns "return false" into free. The id check: fn may have freed this object and spawned another into its slot
    const sys = this._sys = this._world.system(`${this.name}:step`, { reads: ['row'], writes: ['row'], rows: true }, (_c, i, dt) => {
      const h = ids[i];
      if (fn(d, i, dt) === false && ids[i] === h && (mask[i] & ALIVE)) this._release(i);
    });
    return { remove: () => { if (this._sys === sys) { sys.remove(); this._sys = null; } } };
  }
  /** @internal a slot with no movement to draw: both interpolation ends at its position */
  _rest(slot) {
    const d = this.data;
    this._px[slot] = this._ex[slot] = d.x[slot]; this._py[slot] = this._ey[slot] = d.y[slot]; this._pz[slot] = this._ez[slot] = d.z[slot];
  }
  /**
   * @internal time.onMove, after everything in the step, so it needs no place among the game's onFixed: the last end becomes the start, and a game's own
   * change to d.x in onFixed counts as this step's movement and gets interpolated
   */
  _end() {
    if (this._grid) this._grid.ok = false;
    [this._px, this._ex] = [this._ex, this._px]; [this._py, this._ey] = [this._ey, this._py]; [this._pz, this._ez] = [this._ez, this._pz];
    const n = this._world.highWater;   // slots ever used: capacity is sized for the peak
    if (!n) return;
    const d = this.data;
    this._ex.set(d.x.subarray(0, n)); this._ey.set(d.y.subarray(0, n)); this._ez.set(d.z.subarray(0, n));
  }
  /** @internal one fixed step */
  _step(dt) {
    if (!this._sys || !this._world.count || dt === 0) return;   // a stopped channel stops the swarm, rather than running 50,000 calls with dt 0
    try { this._world.step(dt); } finally {
      if (this._grid) this._grid.ok = false;   // queries after this step must see the new positions
    }
  }

  /**
   * Visit every live object in slot order: cb(d, i) with the row; cb returning false stops early. Returns how many were visited. cb may free and spawn: a freed object
   * is skipped if not reached yet. Use it for a plain walk over all objects; d.x[0..count) would also read free slots
   * @example let hp = 0; enemies.each((d, i) => { hp += d.hp[i]; });
   * @param {(d: SwarmData, i: number) => (boolean | void)} cb
   * @returns {number}
   */
  each(cb) {
    const w = this._world, mask = this._mask, d = this.data;
    let hits = 0;
    this._walk++;
    try {
      for (let i = 0; i < w.highWater; i++) {
        if (!(mask[i] & ALIVE)) continue;
        hits++;
        if (cb(d, i) === false) break;
      }
    } finally { this._walkEnd(); }
    return hits;
  }
  /** @internal the outermost walk ended: objects born during it join the grid now */
  _walkEnd() {
    if (--this._walk) return;
    const g = this._grid, late = this._late;
    if (g?.ok) for (let k = 0; k < late.length; k++) g.insertFree(late[k]);
    late.length = 0;
  }

  /**
   * Visit the live objects within r meters of (x, z), height ignored: cb(d, i, dist2) with the row and the squared distance; cb returning false stops early. Returns
   * how many were visited. The grid is built on the first query after things moved, so a swarm nobody queries pays nothing. Order is the same every run. Inside onStep it stays the
   * grid of that step's first query: distances are exact, but a row that crossed a cell line since then can be missed for one step
   * @example const hit = enemies.near(px, pz, 0.5, (d, i) => { enemies.free(d.id[i]); return false; });
   * @param {number} x
   * @param {number} z
   * @param {number} r
   * @param {(d: SwarmData, i: number, dist2: number) => (boolean | void)} cb
   * @returns {number}
   */
  near(x, z, r, cb) {
    if (!(r >= 0)) throw codedError('module-params', `swarm '${this.name}': near(x, z, r, cb): r must be a number >= 0, got ${r}`);
    if (!this.count) return 0;
    const g = this._grid ??= new SwarmGrid(this, this._cell);
    if (!g.ok) g.build();
    this._walk++;
    try { return g.query(x, z, r, cb); } finally { this._walkEnd(); }
  }

  /** Remove every object (their handles die for good). Inside a callback they are gone at once */
  clear() {
    const mask = this._mask;
    for (let i = this._world.highWater - 1; i >= 0; i--) if (mask[i] & ALIVE) this._release(i);
  }

  /** Remove this swarm: its mesh leaves the scene and its GPU buffers go. Geometry and material stay, they are the game's. The name is free again */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this._owner.drop(this);
  }

  /** @internal slots of the live objects, ascending */
  _live() {
    const mask = this._mask, out = [];
    for (let i = 0, n = this._world.highWater; i < n; i++) if (mask[i] & ALIVE) out.push(i);
    return out;
  }

  /** @internal save part entry */
  _save() {
    const live = this._live(), d = this.data, cols = {};
    for (const n of this._names) cols[n] = live.map(i => d[n][i]);
    return { serial: this._serial, id: live.map(i => d.id[i]), cols };
  }
  /** @internal */
  _load(v) { this._restoreRows(savedRows(this.name, v)); }
  /** @internal All swarms in a save are checked before any are restored. */
  _restoreRows(v) {
    this.clear();
    const ids = v.id, def = this._init.row, entities = [];
    let lost = 0, high = 0;
    for (let i = 0; i < ids.length; i++) {
      const h = ids[i], slot = h % SLOT;
      if (slot >= this.capacity) { lost++; continue; }   // capacity shrank in a game update
      const row = { id: h };
      for (const n of this._names) { const x = v.cols[n]?.[i]; row[n] = Number.isFinite(x) ? x : def[n]; }   // a column added after the save takes its default
      entities.push({ id: slot, components: { row } });
      if (slot >= high) high = slot + 1;
    }
    this._world.restore({ highWater: high, tick: 0, entities });
    for (const e of entities) { this._rest(e.id); if (this.mesh) showSlot(this, e.id); }
    if (this._grid) this._grid.ok = false;
    // restored as saved and not as a maximum: loading one save twice must give the same handles (determinism); every saved handle is smaller, so none collide
    this._serial = v.serial;
    if (lost) warnOnce(coded('swarm-full', `swarm '${this.name}': ${lost} saved objects did not fit capacity ${this.capacity} and were left out`), `swarm-load-${this.name}`);
  }
}

/**
 * Module: many same-kind gameplay objects in typed arrays, drawn as one InstancedMesh each. After engine.use(swarm()), engine.swarm(options) makes one and returns a Swarm.
 * Bullets, enemy crowds, pickups, debris. See recipes/15-combat.md
 * @example engine.use(swarm());
 * const coins = engine.swarm({ name: 'coins', capacity: 500, geometry, material, fields: ['yaw'], save: true });
 * @returns {import('../../types/core').ModuleDef}
 * @experimental
 */
export function swarm() {
  /** @type {Swarm[]} */ let list = [];
  let pending = new Map();   // a swarm not made yet at load: kept here and filled in when it is made
  const stats = s => ({ count: s.count, capacity: s.capacity, dropped: s.dropped, ...(s.saved ? { saved: true } : {}) });
  return { name: 'swarm', skipKind: 'none', type: 'rules', provides: ['swarm'], label: 'Swarm', stage: 'gameplay',
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.swarm': '成群对象' }, en: { 'module.swarm': 'swarm' } });
      const owner = { drop: s => { list = list.filter(o => o !== s); } };
      let firstLoad = false;   // set by the first load or new game: swarms spawned before it are warned about when it empties them
      ctx.track(e.time.onMove(() => { for (const s of list) if (!s._disposed) s._end(); }));
      // onBeforeDraw and not frame: step(render: false) skips the matrices, only drawn frames write them
      const syncMeshes = () => { for (const s of list) if (!s._disposed && s.mesh) writeMesh(s, e.time.stepBlend); };
      ctx.track(e.onBeforeDraw(syncMeshes));
      // one save part for all swarms: a load or new game also empties swarms not in saves, or last round's bullets stay on the field
      ctx.saves?.define('swarm', { notAtomic: 'simulated in bulk each step: one copy per atomic run would cost more than the op', version: 1,
        initial: () => ({}),
        save: () => ({ ...Object.fromEntries(pending), ...Object.fromEntries(list.filter(s => s.saved).map(s => [s.name, s._save()])) }),   // pending: swarms of the loaded save not made yet stay in the next save
        load: d => {
          if (d != null && !isPlainObject(d)) refuseSave('swarm', 'the part', 'must be a record of swarm names', d);
          pending = new Map(Object.entries(d ?? {}).map(([name, data]) => [name, savedRows(name, data)]));
          for (const s of list) {
            if (s.saved && pending.has(s.name)) { s._restoreRows(pending.get(s.name)); pending.delete(s.name); continue; }
            // objects spawned before the first load / new game (at startup) are emptied with the rest: allowed, but it looks like a spawn that did not work
            if (!firstLoad && s.count) warnOnce(`engine.swarm('${s.name}'): ${s.count} objects spawned before the first new game / load were cleared by it. Spawn after the game starts (on the start event), or pass save: true`);
            s.clear();
          }
          firstLoad = true;
        } });
      return /** @param {SwarmOptions} opts */ opts => {
        const o = readParams('engine.swarm', OPTIONS, opts), { name, geometry, material, fields = [], color, channel, cell } = o;
        if (list.some(s => s.name === name)) throw codedError('swarm-name', `engine.swarm: a swarm named '${name}' already exists`);
        if (!geometry !== !material) throw codedError('module-params', `engine.swarm('${name}'): give geometry and material together, or neither for a swarm that draws nothing`);
        e.time.dt(channel);   // a misspelt channel fails here, with time's own message
        if (!(cell > 0)) throw codedError('module-params', `engine.swarm('${name}'): cell must be > 0 meters, got ${cell}`);
        const taken = [...FIXED, ...(color ? COLOR : []), ...NOT_FIELDS];
        if (!Array.isArray(fields) || fields.some((f, i) => typeof f !== 'string' || taken.includes(f) || fields.indexOf(f) !== i))
          throw codedError('module-params', `engine.swarm('${name}'): fields is a list of new column names; ${taken.join(', ')} are taken and a name may appear once. Got ${JSON.stringify(fields)}`);
        const s = new Swarm(e, owner, o);
        if (s.saved && pending.has(name)) {
          try { s._restoreRows(pending.get(name)); }
          catch (error) { s.dispose(); throw error; }
          pending.delete(name);
        }
        list.push(s);
        return s;
      };
    },
    fixed(dt, e) { for (const s of list) if (!s._disposed) s._step(e.time.dt(s.channel)); },
    counts() { let alive = 0; for (const s of list) alive += s.count; return { alive, swarms: list.length }; },   // engine.dev.counts().swarm
    describe() { return Object.fromEntries(list.map(s => [s.name, stats(s)])); },
    explain: { swarm: (e, name) => { const s = list.find(o => o.name === name); return s ? { ...stats(s), channel: s.channel, fields: s._names, moves: !!s._fn, drawn: !!s.mesh } : { error: `no swarm '${name}'; swarms: ${list.map(o => o.name).join(', ') || 'none'}` }; } },
    dispose() { for (const s of [...list]) s.dispose(); list = []; pending.clear(); } };
}

export const handRolled = [{ kind: 'pool', docRef: 'recipes/15-combat.md', seen: 'a pool or list of many shots of its own', use: 'engine.swarm: thousands of shots, crowds and debris in one draw, with reuse and hits', quiet: /\b(engine|e|eng|ctx)\.swarm\b|\bswarm\(\s*[{)]/, code: /(?:\b(?:const|let|var)\s+|\bthis\.)(?:pool|\w*(?:bullet|projectile|shot|enemy|particle|mesh|object)pool|bullets|projectiles)\s*=\s*(?:\[\s*\]|new Map\b|new Set\b)/i }];
