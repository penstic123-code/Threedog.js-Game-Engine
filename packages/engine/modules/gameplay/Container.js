// Container: inventory, chest, corpse and shelf are all this. An actor's bag is the container whose id is the actor's id ('player' for the local user, a net
// peer's actor id, an NPC's id); "the player inventory" is the container of engine.players.local.id. Get or create any with inventory.of(id, opts).
// Contents are entries { key, id, count, data }:
//   items without data share one entry per kind, its key is the item id ('arrow');
//   items with data (durability, upgrade level, rounds in the magazine, freshness: a plain object) get their own key ('sword#3'):
//   stackable ones with equal data share an entry, a stack-1 item is one entry per piece. Keys are unique across containers and kept when moved.
// Every method that takes an item also takes a key: count('sword') counts all swords, count('sword#3') only that one.
// Limits are optional: capacity (slots; an entry uses ceil(count / stack) slots) and maxWeight (sum of item weight × count). Locks and prices stay game rules.
import { fmt, DEV } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { failure } from '../../core/ops/opsFail.js';
import { sig, freeze, checkCount, canTrade, acceptsFrom, putIn, placeIn, recordChange, publishChanges, loadEntries } from './boxOps.js';
import { validCountId } from './countStore.js';
import { codedError } from '../../core/base/errorHints.js';

// Developer messages (warned once in DEV): add doesn't throw when full, which an AI would hardly notice
const STRINGS = {
  badData: "{fn}('{id}', …): data must be a plain object of JSON values, e.g. { durability: 80 }; got {got}",
  noKey: "{fn}('{key}'): no entry with that key in container {box} (keys here: {keys}); keys come from change() or list()[i].key",
  keyToAdd: "change('{key}', by): putting in takes an item id, not an entry key. Move an existing piece with inventory.transfer(from, to, '{key}')",
};
const isKey = x => typeof x === 'string' && x.includes('#');
/** A frozen copy of the data the caller passed (the caller's object stays editable and unshared) @internal */
export function copyData(fn, id, data) {
  if (data == null) return undefined;
  if (typeof data !== 'object' || Object.getPrototypeOf(data) !== Object.prototype) throw codedError('container', fmt(STRINGS.badData, { fn, id, got: JSON.stringify(data) ?? typeof data }));
  return freeze(structuredClone(data));
}

// A fractional weight is meaningful. A fractional slot would allow part of an item into a save.
export function checkCapacity(capacity) {
  if (capacity !== Infinity && (!Number.isSafeInteger(capacity) || capacity < 0))
    throw codedError('container', `capacity must be a non-negative integer or Infinity, got ${capacity}`);
}

function slotsUsed(inv, rows) {
  let n = 0;
  for (const e of rows) n += Math.ceil(e.count / inv.item(e.id).stack);
  return n;
}

function totalWeight(inv, rows) {
  let w = 0;
  for (const e of rows) w += e.count * (inv.item(e.id).weight ?? 0);
  return w;
}

export class Container {
  /** @internal Get it via inventory.of(id, opts); don't use new directly */
  constructor(inv, id, { capacity = Infinity, maxWeight = Infinity } = {}) {
    checkCapacity(capacity);
    this.inv = inv; this.id = id;
    /** Slot limit (Infinity = no limit) */ this.capacity = capacity;
    /** Weight limit, sum of item weight × count (Infinity = no limit) */ this.maxWeight = maxWeight;
    /** @internal { key, id, count, data, sig } in insertion order */ this._entries = [];
    /** @internal */ this._counts = null;
    this.seeded = false;      // starting contents were placed on creation: still saved when emptied, so a load doesn't treat it as new and place them again
    /** @internal authored starting goods (container(id, { items })): what a save older than the content puts back */ this._start = null;
  }

  /** @internal Plain counts resolve against the current game save object. */
  get _rows() { return this._counts ? this._counts.entries() : this._entries; }

  /** How many of an item (all entries of that id) or of one entry (key). @param {string} x @returns {number} */
  count(x) {
    if (this._counts) return this._counts.count(x);
    let n = 0;
    for (const e of this._entries) if (e.key === x || e.id === x) n += e.count;
    return n;
  }
  /** At least n (default 1) of an item or key? @param {string} x @param {number} [n] @returns {boolean} */
  has(x, n = 1) { return this.count(x) >= n; }
  /** One entry by key: { key, id, count, data, def }, or undefined. @param {string} key */
  get(key) { const e = this._find(key); return e ? this._view(e) : undefined; }
  /** Every entry: [{ key, id, count, data, def }] (data is undefined for plain items; for custom UI). */
  list() { return this._rows.map(e => this._view(e)); }
  /** Slots used (an entry of 150 arrows with stack 99 uses 2). */
  get slotsUsed() { return slotsUsed(this.inv, this._rows); }
  /** Total weight (item weight × count; items without weight weigh 0). */
  get weight() { return totalWeight(this.inv, this._rows); }

  /**
   * How many more fit (0 = none, Infinity = no limit): of an item without data, of an item with this data, or of the same kind as an existing entry key.
   * @example chest.room('arrow')  ·  chest.room('tomato', { quality: 2 })  ·  engine.inventory.of('player').room('sword#3')
   * @param {string} x
   * @param {Record<string, any>} [data]
   * @returns {number}
   */
  room(x, data) {
    if (!isKey(x)) return this._room(x, data === undefined ? undefined : copyData('room', x, data), this, true);
    const src = this.inv._containers.entry(x);
    if (!src) throw codedError('container', fmt(STRINGS.noKey, { fn: 'room', key: x, box: this.id, keys: this._keys() }));
    return this._room(src.id, src.data, this, true);
  }

  /**
   * Change the count of an item by `by`: positive puts that many in (optionally with data for these pieces), negative takes that many out. One verb for both so a caller
   * that holds the sign does not branch. Always answers { ok, count } with count the total of x held afterwards.
   * Put in (by > 0, x an item id, never a key): partial fit places what fits; { ok: true, key, added, count }, key the entry they went into ('arrow', or 'sword#3' for an
   * item with data), added how many fit. None fit: { ok: false, code: 'full', facts: { id, n }, count }.
   * Take out (by < 0, x an item id or an entry key): plain pieces go first, then pieces with data, oldest first. Too few held: nothing changes, { ok: false,
   * code: 'not-enough', facts: { id, n }, count }.
   * silent suppresses the toast (only the container of the local player toasts).
   * @example engine.inventory.of('chest-1').change('bandage', 2)
   * @example const r = engine.inventory.of().change('sword', 1, { data: { durability: 80, level: 3 } }); if (r.ok) equip(r.key);   // r.key: 'sword#7'
   * @example if (!bag.change('arrow', -3).ok) say('need 3 arrows')  ·  bag.change('sword#3', -1)   // exactly that sword
   * @param {string} x
   * @param {number} by a non-zero integer
   * @param {{ data?: Record<string, any>, silent?: boolean }} [opts] only for a positive `by`
   * @returns {{ ok: boolean, count: number, key?: string, added?: number, code?: string, facts?: object, nextActions?: any[] }}
   */
  change(x, by, opts = {}) {
    if (!Number.isSafeInteger(by) || by === 0) throw codedError('container', `change('${x}', by): by must be a non-zero integer (positive puts in, negative takes out), got ${by}`);
    DEV && this.inv.engine.ops.guard('container.change');
    return by > 0 ? this._plus(x, by, opts) : this._minus(x, -by);
  }

  _plus(id, n, opts) {
    readParams(`change('${id}')`, keysSchema(['data', 'silent']), opts);
    if (isKey(id)) throw codedError('container', fmt(STRINGS.keyToAdd, { key: id }));
    this.inv._known(id);
    const before = this.count(id), changes = [];
    const key = putIn(this, id, n, copyData('change', id, opts?.data), !!opts?.silent, changes), count = this.count(id);
    publishChanges(changes);
    return key === false ? { ...failure({ code: 'full', facts: { id, n } }), count } : { ok: true, key, added: count - before, count };
  }

  _minus(x, n) {
    const have = this.count(x);
    if (have < n) return { ...failure({ code: 'not-enough', facts: { id: x, n } }), count: have };
    const changes = [];
    let rest = n;
    for (const e of this._of(x)) { const k = Math.min(rest, e.count); this._take(e, k, changes); if (!(rest -= k)) break; }
    publishChanges(changes);
    return { ok: true, count: have - n };
  }

  /**
   * Trade: take A out and put B in as ONE all-or-nothing step (swap a key for a better key, replace an item when the bag is full).
   * It first checks (on a copy) that A is there and that B fits once A is gone; if either fails nothing changes and you get { ok: false, code, facts, nextActions }.
   * code: 'notEnough' (you do not hold takeN of take) or 'full' (B would not fit even after A is removed).
   * take is an item id or an entry key ('sword#3'); give is an item id (never a key). Removal goes plain pieces first, like remove().
   * On success: { ok: true, took: [{ id, count, data?, key? }], gave: entry key of B, giveId, giveN }. engine.ops.undo('inventory.trade', args, value) reverses it.
   * @example const r = bag.trade('rusty_key', 'gold_key'); if (!r.ok) say(r.code);   // 'full' / 'notEnough'
   * @example engine.inventory.of('chest-1').trade('arrow', 'bolt', { takeN: 10, giveN: 10, data: { tip: 'iron' } })
   * @param {string} take
   * @param {string} give
   * @param {{ takeN?: number, giveN?: number, data?: Record<string, any>, silent?: boolean }} [opts]
   * @returns {{ ok: boolean, code?: string, facts?: object, nextActions?: any[], took?: { id: string, count: number, data?: any }[], gave?: string, giveId?: string, giveN?: number }}
   */
  trade(take, give, opts = {}) {
    DEV && this.inv.engine.ops.guard('container.trade');
    readParams(`trade('${take}', '${give}')`, keysSchema(['takeN', 'giveN', 'data', 'silent']), opts);
    const { takeN = 1, giveN = 1 } = opts;
    checkCount(`trade('${take}', '${give}')`, 'takeN', takeN); checkCount(`trade('${take}', '${give}')`, 'giveN', giveN);
    if (isKey(give)) throw codedError('container', fmt(STRINGS.keyToAdd, { key: give }));
    this.inv._known(give);
    const data = copyData('trade', give, opts.data), why = this._canTrade(take, give, takeN, giveN, data);
    if (why !== true) return failure(why);
    const took = [], changes = [], silent = !!opts.silent;
    let rest = takeN;
    for (const en of this._of(take)) {
      const k = Math.min(rest, en.count);
      took.push({ id: en.id, count: k, ...(en.data !== undefined && { data: en.data, ...(k === en.count && { key: en.key }) }) });
      this._take(en, k, changes);
      if (!(rest -= k)) break;
    }
    const gave = placeIn(this, give, giveN, data, null, silent, changes);
    publishChanges(changes);
    return { ok: true, took, gave, giveId: give, giveN };
  }

  /**
   * Replace the data of an entry (null = no data). n pieces (default all of the entry) change; fewer than all splits them into their own entry.
   * Returns the key now holding the changed pieces: the same key when a whole entry changes, a merged or new key otherwise. Limits are not checked (the pieces
   * are already inside).
   * @example
   * const s = bag.get(key);                                                     // { key, id, count, data, def }
   * bag.setData(key, { ...s.data, durability: s.data.durability - 1 });        // data objects are frozen: always pass a new one
   * @param {string} key
   * @param {Record<string, any> | null} data
   * @param {number} [n]
   * @returns {string}
   */
  setData(key, data, n) {
    DEV && this.inv.engine.ops.guard('container.setData');
    if (this._counts) throw codedError('container', 'setData cannot store piece data in counts. Use a regular container.');
    const e = this._find(key);
    if (!e) throw codedError('container', fmt(STRINGS.noKey, { fn: 'setData', key, box: this.id, keys: this._keys() }));
    if (n !== undefined) checkCount(`setData('${key}')`, 'n', n);
    const d = copyData('setData', e.id, data), k = Math.min(n ?? e.count, e.count), at = this._entries.indexOf(e);
    const keep = k === e.count && e.data !== undefined ? e.key : null;   // a whole entry keeps its key, so references held by the game stay valid
    e.count -= k;
    if (!e.count) this._entries.splice(at, 1);
    const out = this._place(e.id, k, d, keep, at);
    this.inv._containers._touch(this.id);
    if (this._local) this.inv._refresh();
    return out;
  }

  /**
   * Listen to changes of this container, returns a handle { remove() }. type 'add' | 'remove', callback gets { id: item, key: entry key, count: change amount,
   * total: current count of the item }
   * @example engine.inventory.of('chest-1').on('remove', ({ id, count }) => console.log('taken', id, count))
   * @param {'add' | 'remove'} type
   * @param {(e: { id: string, key: string, count: number, total: number }) => void} fn
   */
  on(type, fn) {
    if (type !== 'add' && type !== 'remove') throw codedError('container', `container.on events are only 'add' and 'remove', got '${type}'. Use one of them.`);
    return this.inv.engine.events.on(`item:${type}`, e => { if (e.container === this.id) fn({ id: e.id, key: e.key, count: e.count, total: e.total, actor: e.actor }); });
  }
  /** @internal The local user's bag (the container of the local player): the one that toasts and redraws the inventory window. Read live, so handing control
   *  to another actor moves the window and toasts to that actor's bag */
  get _local() { return this.id === this.inv.engine.players.localId; }

  // ---------- internal ----------
/** Dry run of trade: true, or 'notEnough' / 'full'. Removes A from a copy, then asks that copy whether B fits (the same trick transfer uses) @internal */
  _canTrade(take, give, takeN, giveN, data) { return canTrade(this, take, give, takeN, giveN, data); }
  /** @internal */ _find(key) { return this._counts ? this._counts.entry(key) : this._entries.find(e => e.key === key) || null; }
  /** @internal */ _keys() { return this._rows.map(e => e.key).join(', ') || 'none'; }
  /** @internal */ _view(e) { return { key: e.key, id: e.id, count: e.count, data: e.data, def: this.inv.item(e.id) }; }
  /** Entries an item id or key refers to; for an id, plain entries first @internal */
  _of(x) {
    if (this._counts) {
      const row = this._counts.entry(x);
      return row ? [row] : [];
    }
    if (isKey(x)) return this._entries.filter(e => e.key === x);
    const all = this._entries.filter(e => e.id === x);
    return [...all.filter(e => e.data === undefined), ...all.filter(e => e.data !== undefined)];
  }
  /** Apply this destination's limits to current stock or a detached trial after payment. @internal */
  _room(id, data, stock = this, query = false) {
    if (this._counts && (data !== undefined || !validCountId(id))) return 0;
    const def = this.inv.item(id), weigh = def.weight > 0 && this.maxWeight !== Infinity;
    // Writes and their trials must round-trip through the save format. Keep room()'s
    // Infinity for an unrestricted ordinary bag until it reaches the numeric limit.
    let n = Math.max(0, Number.MAX_SAFE_INTEGER - stock.count(id));
    if (query && !this._counts && n && this.capacity === Infinity && !weigh) return Infinity;
    if (this.capacity === Infinity && !weigh) return n;
    const rows = stock._rows;
    if (this.capacity !== Infinity) {
      const st = def.stack, s = sig(data);
      const into = (data === undefined || st > 1) && rows.find(e => e.id === id && e.sig === s);
      const partial = into ? (st - into.count % st) % st : 0;
      n = Math.min(n, partial + Math.max(0, this.capacity - slotsUsed(this.inv, rows)) * st);
    }
    if (weigh) n = Math.min(n, Math.floor((this.maxWeight - totalWeight(this.inv, rows)) / def.weight + 1e-9));
    return Math.max(0, n);
  }
/**
   * How many of item (id or key) from src would really move here, up to n: a dry run on a copy, so entries that share free slots are not counted twice
   * @internal
   */
  _accepts(src, item, n) { return acceptsFrom(this, src, item, n); }
  /** Put k pieces in at index at, merging with an equal entry where the item stacks; returns the key of the last entry used @internal */
  _place(id, k, data, key, at) {
    if (this._counts) { this._counts.change(id, k); return id; }
    const s = sig(data), st = this.inv.item(id).stack;
    if (data === undefined || st > 1) {
      let e = this._entries.find(x => x.id === id && x.sig === s);
      if (!e) this._entries.splice(at, 0, e = { key: data === undefined ? id : key ?? this.inv._newKey(id), id, count: 0, data, sig: s });
      e.count += k;
      return e.key;
    }
    let last = '';
    for (let i = 0; i < k; i++) this._entries.splice(at + i, 0, { key: last = i === 0 && key ? key : this.inv._newKey(id), id, count: 1, data, sig: s });
    return last;
  }
  /** Take k out of an entry without the guard @internal */
  _take(e, k, changes) {
    e.count -= k;
    if (this._counts) this._counts.change(e.id, -k);
    else if (!e.count) this._entries.splice(this._entries.indexOf(e), 1);
    recordChange(this, changes, 'remove', e.id, k, e.key);
  }
  /** Save form: plain { id, count }, with data { id, count, key, data } @internal */
  _save() { return this._rows.map(e => e.data === undefined ? { id: e.id, count: e.count } : { id: e.id, count: e.count, key: e.key, data: e.data }); }
/** Read a saved list. Saves can come from a file the player imported, so each row is checked; a bad row is dropped with a warning @internal */
  _load(list) { loadEntries(this, list); }
}
