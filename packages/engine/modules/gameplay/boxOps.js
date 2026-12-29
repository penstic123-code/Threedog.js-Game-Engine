// Container internals that need no class state beyond the box they get as `b` (helper of Container.js): the dry runs behind trade / transfer, adding with
// the room check and its dev messages, and reading a saved list.
import { toast } from '../../ui/UI.js';
import { warnOnce, fmt } from '../../core/base/validate.js';
import { codedError } from '../../core/base/errorHints.js';

const STRINGS = {
  full: 'Container {box} has no room for {id} (capacity {cap} slots, maxWeight {mw}): add returns false. Raise capacity / maxWeight, or remove something first',
  partial: 'Only {fit} of {n} {id} fit in container {box} (stack {stack} per slot, capacity {cap} slots, maxWeight {mw}); add still returns the entry key. Raise capacity / maxWeight or the item\'s stack',
  badRow: "container '{box}': dropped a saved entry that is not { id: string, count: whole number 1..2^53-1, data?: plain object } ({got}); the save was edited by hand or is damaged",
};
/** The one quantity rule of add / remove / setData / transfer / trade (saves already demand it): a whole number >= 1. Pieces are discrete, so 0, -2, 1.5, NaN
 *  and values past 2^53 are a bug in the caller; checked in every build and before anything is written, since a negative remove would otherwise ADD stock @internal */
export function checkCount(where, name, n) {
  if (!Number.isSafeInteger(n) || n < 1) throw codedError('container', `${where}: ${name} must be a whole number >= 1, got ${n}. Example: bag.remove('arrow', 3)`);
  return n;
}
// order-independent signature: entries with equal data stack together whatever the key order
export const sig = v => v === undefined ? '' : v && typeof v === 'object'
  ? (Array.isArray(v) ? `[${v.map(sig)}]` : `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + sig(v[k]))}}`) : JSON.stringify(v);
// data is frozen: a piece's data only changes through setData (guarded like every other saved write), never by editing the object in place
export const freeze = o => { if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o)) freeze(v); } return o; };

export function canTrade(b, take, give, takeN, giveN, data) {
  if (!b.has(take, takeN)) return 'notEnough';
  const sim = trialBox(b);
  let rest = takeN;
  for (const en of sim._of(take)) { const k = Math.min(rest, en.count); en.count -= k; if (!(rest -= k)) break; }
  sim._entries = sim._entries.filter(x => x.count > 0);
  return b._room(give, data, sim) < giveN ? 'full' : true;
}

function trialBox(b) {
  const sim = Object.create(b);
  sim._counts = null; // mutate detached rows only. The destination still supplies the limits.
  sim._entries = b._counts ? b._counts.entries() : b._entries.map(x => ({ ...x }));
  sim.inv = Object.create(b.inv, { _newKey: { value: id => id + '#?' } });
  return sim;
}

// Check the exact payment entry. An item of the same kind with its own data is not payment.
export function canUndoTrade(b, value) {
  if (!b) return 'noContainer';
  if (!value?.took?.length) return 'nothingToUndo';
  const paid = b._find(value.gave);
  if (!paid || paid.count < value.giveN) return 'notEnough';
  const sim = trialBox(b), entry = sim._find(value.gave);
  entry.count -= value.giveN;
  if (!entry.count) sim._entries.splice(sim._entries.indexOf(entry), 1);
  for (const t of value.took) {
    if (t.key && b.inv._containers.entry(t.key)) return 'nothingToUndo';
    if (b._room(t.id, t.data, sim) < t.count) return 'full';
    sim._place(t.id, t.count, t.data, t.key, sim._entries.length);
  }
  return true;
}

// A save reload can make two previously distinct bindings point at the same record.
export function sameStock(a, b) {
  return a === b || !!(a._counts && b._counts && a._counts.record() === b._counts.record());
}

export function acceptsFrom(b, src, item, n) {
  if (sameStock(b, src)) return 0;
  const sim = trialBox(b);
  let moved = 0;
  for (const en of src._of(item)) {
    if (moved >= n) break;
    const k = Math.min(n - moved, en.count, b._room(en.id, en.data, sim));
    if (k > 0) sim._place(en.id, k, en.data, en.key, sim._entries.length);
    moved += k;
  }
  return moved;
}

export function putIn(b, id, n, data, silent, changes) {
  const def = b.inv.item(id), say = !silent && b._local, t = (k, p) => b.inv.engine.i18n.t(k, p);
  const fit = Math.min(n, b._room(id, data)), info = { box: b.id, id, n, fit, stack: def.stack, cap: b.capacity, mw: b.maxWeight };
  if (fit <= 0) { if (say) toast(b.inv.engine, t('inventory.full'), { kind: 'item' }); warnOnce(fmt(STRINGS.full, info)); return false; }
  if (fit < n) warnOnce(fmt(STRINGS.partial, info));
  return placeIn(b, id, fit, data, null, silent, changes);
}

// The caller already established the exact fit. No observers run between checking room and placing the last item.
export function placeIn(b, id, n, data, key, silent, changes) {
  const out = b._place(id, n, data, key, b._entries.length);
  recordChange(b, changes, 'add', id, n, out, !silent && b._local);
  return out;
}

/**
 * Every container emits item:add / item:remove with { container, actor, id, key, count, total }: container = this id, actor = who did it (the running op's
 * actor, else engine.players.local.id). One event for every bag, so a quest or sound listens to "the local bag" with container === engine.players.local.id and a host sees each
 * peer's bag change, instead of only one hard-wired 'player' bag having events @internal
 */
export function recordChange(box, changes, type, id, count, key, announce = false) {
  const e = box.inv.engine;
  box.inv._containers._touch(box.id);
  changes.push(box, type, announce, { container: box.id, actor: e.ops.actor, id, key, count, total: box.count(id) });
}

// Each operation owns its notifications. Nested edits see committed boxes and cannot alter earlier event totals.
export function publishChanges(changes) {
  for (let i = 0; i < changes.length;) {
    const box = changes[i++], type = changes[i++], announce = changes[i++], data = changes[i++];
    const e = box.inv.engine;
    if (announce) {
      const def = box.inv.item(data.id);
      toast(e, e.i18n.t('inventory.got', { icon: def.iconUrl ? '' : (def.icon || ''), name: def.name, n: data.count }), { kind: 'item' });
    }
    e.events.emit(type === 'add' ? 'item:add' : 'item:remove', data);
    if (box._local) box.inv._refresh();
  }
}

export function loadEntries(b, list) {
  const plain = d => d === undefined || (d !== null && typeof d === 'object' && Object.getPrototypeOf(d) === Object.prototype);
  b._entries = [];
  for (const r of Array.isArray(list) ? list : []) {
    const key = r?.key ?? r?.id;
    if (typeof r?.id !== 'string' || !Number.isSafeInteger(r.count) || r.count <= 0 || typeof key !== 'string' || !plain(r.data)) { warnOnce(fmt(STRINGS.badRow, { box: b.id, got: JSON.stringify(r) })); continue; }
    b.inv._known(r.id);   // an id the game no longer defines warns like add() does
    b.inv._reserveKey(key);
    b._entries.push({ key, id: r.id, count: r.count, data: freeze(r.data), sig: sig(r.data) });
  }
}
