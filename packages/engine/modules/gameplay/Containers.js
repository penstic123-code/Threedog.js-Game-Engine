// Container table: implementation of inventory.of() / transfer() and the containers save part.
import { keepTable } from '../../core/base/sections.js';
import { DEV, warnOnce } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { Container, checkCapacity } from './Container.js';
import { CountStore } from './countStore.js';
import { checkCount, placeIn, publishChanges, sameStock } from './boxOps.js';
import { codedError } from '../../core/base/errorHints.js';
import { isPlainObject } from '../../core/base/util.js';
import { refuseSave } from '../../core/base/saveValues.js';
import { addDirtyWatcher, touchDirty, touchDirtyAll } from '../../core/stream/dirtyWatch.js';

// Apply authored names in their declared order, independent of the save's field order.
// A saved row (even an emptied chest) owns its ID. Live, only an unused box may yield it.
function applyNames(boxes, table) {
  const live = table === boxes.map;
  for (const [from, to] of boxes.renames) {
    if (from === to || from === boxes.bag.id || !table.has(from)) continue;
    if (to != null) {
      const target = boxes.map.get(to);
      if (to === boxes.bag.id || target?._counts) continue;
      if (live ? target?.seeded || target?._entries.length : table.has(to)) continue;
      const value = table.get(from);
      if (live) value.id = to;
      table.set(to, value);
    }
    table.delete(from);
  }
}

export const validContainerId = id => typeof id === 'string' && id.length > 0 && id !== '__proto__';

/** Container table: implementation of inventory.of() / transfer(); bag is the home bag 'player' (saved as its own part, never removed). @internal */
export class Containers {
  constructor(inv, bag) { this.inv = inv; this.bag = bag; this.map = new Map([[bag.id, bag]]); this.renames = new Map(); /** @internal */ this._watchers = null; }

  /** @internal Subscribe to container mutations for incremental sync (zero overhead when unwatched) */
  trackDirty() { return addDirtyWatcher(this, { read: id => this.map.get(id)?._save() }); }
  /** @internal */
  _touch(id) { touchDirty(this, id); }
  /** @internal */
  _touchAll() { touchDirtyAll(this); }

  /**
   * content/renames.js: a container saved under an old authored id moves to the new id (null = drop it). Remembered, so a save loaded later
   * is renamed the same way. Skipped when the new id already holds goods of its own (they cannot merge; the old one stays an orphan).
   * @param {Record<string, string | null>} [map]  new entries; without it, applies the remembered ones
   * @returns {() => void} what puts the containers and the remembered names back
   */
  rename(map) {
    const entries = Object.entries(map || {});
    for (const [, to] of entries) if (to !== null && !validContainerId(to))
      throw codedError('container', `inventory.renameIds: invalid destination '${to}'. Choose a non-empty ID other than __proto__, or null to drop the container.`);
    const back = [this.map, this.renames].map(keepTable), ids = [...this.map.values()].map(c => [c, c.id]);
    for (const [a, b] of entries) this.renames.set(a, b);
    applyNames(this, this.map);
    this._touchAll();
    return () => { for (const fn of back) fn(); for (const [c, id] of ids) c.id = id; this._touchAll(); };
  }

  get(id, opts) {
    if (!validContainerId(id)) throw codedError('container', `inventory.of(id): id must be a non-empty string other than __proto__ (e.g. the chest's id in world), got ${JSON.stringify(id)}`);
    readParams(`inventory.of('${id}')`, keysSchema(['capacity', 'maxWeight', 'items', 'counts']), opts);
    for (const k of ['capacity', 'maxWeight']) if (opts?.[k] != null && !(typeof opts[k] === 'number' && opts[k] > 0)) throw codedError('container', `inventory.of('${id}'): ${k} must be a positive number (Infinity = no limit), got ${opts[k]}`);
    const existing = this.map.get(id);
    const c = existing ?? new this.inv._Container(this.inv, id, opts);
    if (opts?.capacity != null) checkCapacity(opts.capacity);
    if (opts?.items && (c._counts || opts.counts !== undefined))
      throw codedError('container', 'inventory.of: counts already supply the initial items. Omit items.');
    // A bad later row must not publish a partial chest or poison the next save load.
    const start = opts?.items && !c._start ? { ...opts.items } : null;
    if (start) for (const [item, n] of Object.entries(start)) {
      if (!item || item.includes('#')) throw codedError('container', `inventory.of('${id}'): starting items need item IDs without #, got '${item}'`);
      checkCount(`inventory.of('${id}')`, `items.${item}`, n);
    }
    if (opts?.counts !== undefined && (!c._counts || c._counts.read !== opts.counts)) {
      if (c._counts || c._entries.length || c._start || c.seeded)
        throw codedError('container', `inventory.of('${id}'): bind counts once, before adding items or loading a container.`);
      c._counts = new CountStore(c, opts.counts);
      if (existing) this._touch(id);
    }
    if (!existing) {
      this.map.set(id, c);
      this._touch(id);
      // place goods only on first creation; seeding is setup, so the ops guard lets it through
      if (start) { c._start = start; this._seed(c); }
    } else {   // container created first by a load, game code sets the limits afterwards; if it already exists, goods are not placed again, but a later load of an older save needs them
      if (start) c._start = start;
      if (opts?.capacity != null) c.capacity = opts.capacity;
      if (opts?.maxWeight != null) c.maxWeight = opts.maxWeight;
    }
    return c;
  }

  /** Takes a container or container id; an id never created throws (a typo must not silently create a new one). */
  find(x, role) {
    if (x instanceof Container) {
      if (this.map.get(x.id) !== x) throw codedError('container', `inventory.transfer: ${role} container '${x.id}' is stale or belongs to another inventory. Use the current container from inventory.of(id).`);
      return x;
    }
    const c = typeof x === 'string' && this.map.get(x);
    if (!c) throw codedError('container', `inventory.transfer: ${role} container '${x}' does not exist: create it first with inventory.of('${x}', { capacity }) (existing: ${[...this.map.keys()].join(', ')})`);
    return c;
  }

  /** The entry with this key in any container, or null */
  entry(key) { for (const c of this.map.values()) { const e = c._find(key); if (e) return e; } return null; }

  transfer(from, to, x, n = 1) {
    DEV && this.inv.engine.ops.guard('inventory.transfer');
    const a = this.find(from, 'from'), b = this.find(to, 'to');
    checkCount('inventory.transfer', 'count', n);
    if (sameStock(a, b)) return 0;
    const changes = [];
    let moved = 0;
    for (const e of a._of(x)) {   // each entry keeps its data; its key only when the whole entry moves (as setData does)
      const k = Math.min(n - moved, e.count, b._room(e.id, e.data));
      if (k <= 0) continue;
      // part of a stack: the rest stays under the old key in the source, so the moved part needs a new one (two live entries with one key make
      // inventory.entry(key) and room(key) pick the wrong one)
      const keep = k === e.count ? e.key : null;
      a._take(e, k, changes);
      placeIn(b, e.id, k, e.data, keep, false, changes);
      if ((moved += k) >= n) break;
    }
    publishChanges(changes);
    return moved;
  }

  remove(id) {
    if (id === this.bag.id) throw codedError('container', `The player inventory ('${id}') cannot be removed`);
    const ok = this.map.delete(id);
    if (ok) this._touch(id);
    return ok;
  }

  /** @internal place a container's starting goods (content setup: the ops guard lets it through) */
  _seed(c) {
    c._entries = [];
    this.inv.engine.ops.allow(() => {
      for (const [item, n] of Object.entries(c._start)) {
        const before = c.count(item);
        c.change(item, n, { silent: true });
        // a start list longer than the room is allowed (a game may start a shelf overfull on purpose), but the goods that did not fit are gone: say so once
        const lost = n - (c.count(item) - before);
        if (lost > 0) warnOnce(`inventory.of('${c.id}'): ${lost} of ${n} '${item}' in its starting items did not fit (capacity ${c.capacity}, maxWeight ${c.maxWeight}) and were not placed. Raise capacity or shorten items if they should all be there`);
      }
    });
    c.seeded = true;
    this._touch(c.id);
  }
  /** Save: non-player containers that have contents or ever had starting contents placed (an emptied one is still recorded, or a load would treat it as new and place them again) */
  save() {
    const out = {};
    for (const [id, c] of this.map) if (c !== this.bag && !c._counts && (c._entries.length || c.seeded)) out[id] = c._save();
    return out;
  }
  /**
   * A load follows the save: containers missing from the save are cleared, except authored ones (created with items): the save is older than that
   * content, so they get their starting goods again. Decided by the save and the content only, never by what earlier loads did, so the same
   * save loads the same on a fresh page and after an hour of play (review 0.4 modules-a B6)
   */
  load(d) {
    if (d != null && !isPlainObject(d)) refuseSave('containers', 'the part', 'must be { container id: [{ id, count }] }', d);
    const saved = new Map(Object.entries(d ?? {}));
    for (const [id, list] of saved) {
      if (!validContainerId(id) || !Array.isArray(list)) refuseSave('containers', 'the part', 'must be { container id: [{ id, count }] }', d);
      if (id === this.bag.id) refuseSave('containers', id, 'must be stored in the inventory part', list);
    }
    applyNames(this, saved);
    for (const [id, rows] of saved) this.map.get(id)?._counts?.checkSave(rows);
    for (const c of this.map.values()) if (c !== this.bag && !c._counts && !saved.has(c.id)) { if (c._start) this._seed(c); else { c._entries = []; c.seeded = false; } }
    for (const [id, list] of saved) { const c = this.get(id); if (!c._counts) { c._load(list); c.seeded = true; } }
    this._touchAll();
  }
}
