import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Inventory, inventory } from '../modules/gameplay/Inventory.js';
import { defineInventoryOps } from '../modules/gameplay/inventoryOps.js';

const noop = () => {};
function setup() {
  const parts = {}, events = [];
  const engine = { events: { on: noop, emit: (...args) => events.push(args) }, i18n: { set: noop }, players: { localId: 'player' },
    ops: { guard: noop, actor: 'player', allow: f => f() }, input: { define: noop, keysOf: () => [] }, ui: { isOpen: noop } };
  const inv = new Inventory(engine, { defaultStack: 3 }, { track: noop, ui: { define: noop }, saves: { define: (id, part) => { parts[id] = part; } } });
  return { inv, parts, events };
}

test('invalid item weights cannot poison a later valid count or replace a valid definition', () => {
  const { inv } = setup();
  const bag = inv.of('mine', { maxWeight: 2 });
  assert.throws(() => inv.of('mine', { maxWeight: '4' }), /maxWeight/);
  assert.equal(bag.maxWeight, 2);
  inv.define('ore', { weight: 0.5 });
  inv.define('rock', { weight: 1 });
  bag.change('ore', 2);
  for (const weight of [NaN, Infinity, -1, 'bad']) {
    assert.throws(() => inv.define('ore', { weight }), /weight/);
  }
  assert.equal(bag.change('rock', 2).added, 1);
  assert.equal(bag.weight, 2);
  inv.define('paper', { weight: 0 });
  assert.equal(bag.change('paper', 2).count, 2);
});

test('content containers honor maxWeight when placed, updated and rolled back', () => {
  const { inv } = setup();
  inv.define('ore', { weight: 1 });
  const { containers } = inventory().content;
  const apply = maxWeight => containers.commit({ cart: { maxWeight, capacity: 3 } }, { engine: { inventory: inv } });
  apply(2);
  const cart = inv.of('cart');
  assert.equal(cart.change('ore', 3).added, 2);
  const undo = containers.undo({}, { engine: { inventory: inv } });
  apply(3);
  assert.equal(cart.change('ore', 1).added, 1);
  undo();
  assert.equal(cart.maxWeight, 2);
  assert.equal(cart.count('ore'), 2);
  assert.throws(() => apply(-2), /maxWeight/);
  assert.equal(cart.maxWeight, 2);
});

test('bad starting items leave no partial chest, events, or seed for a later load', () => {
  const { inv, events, parts } = setup();
  const existing = inv.of('existing');
  for (const items of [{ ore: 1, wood: 0 }, { ore: 1, wood: -1 }, { ore: 1, 'wood#1': 1 }]) {
    assert.throws(() => inv.of('new', { items }), /container|item|count/i);
    assert.throws(() => inv.of('existing', { items }), /container|item|count/i);
    assert.deepEqual(inv.contents(), { player: [], existing: [] });
    assert.equal(events.length, 0);
  }
  parts.containers.load({});
  assert.equal(existing.count('ore'), 0);
  assert.equal(inv.of('new', { items: { wood: 2 } }).count('wood'), 2);
});

test('transfer only accepts live handles owned by the current inventory', () => {
  const { inv, parts, events } = setup();
  const a = inv.of('a'), stale = inv.of('b'), foreign = setup().inv.of('b');
  a.change('ore', 2);
  stale.change('ore', 1);
  foreign.change('ore', 1);
  inv.removeContainer('b');
  const b = inv.of('b'), saved = parts.containers.save(), count = events.length;
  for (const other of [stale, foreign]) {
    assert.throws(() => inv.transfer(a, other, 'ore'), /inventory.transfer/);
    assert.throws(() => inv.transfer(other, a, 'ore'), /inventory.transfer/);
    assert.equal(other.count('ore'), 1);
  }
  assert.deepEqual(parts.containers.save(), saved);
  assert.equal(events.length, count);
  assert.equal(inv.transfer(a, b, 'ore', 2), 2);
  assert.equal(b.count('ore'), 2);
});

test('the transfer op refuses a self move, ordinary movement still works', () => {
  const { inv } = setup(), ops = {};
  defineInventoryOps(inv.engine, { ops: { define: (id, op) => { ops[id] = op; } } }, inv);
  const move = ops['inventory.transfer'], args = { from: 'a', to: 'a', item: 'fish' };
  inv.of('a').change('fish', 1);
  inv.of('b');
  assert.equal(move.can(inv.engine, args), 'sameContainer');
  assert.equal(inv.transfer('a', 'a', 'fish'), 0);
  args.to = 'b';
  assert.equal(move.can(inv.engine, args), true);
  assert.equal(move.run(inv.engine, args), 1);
});

test('live and loaded renames keep both inventories when destinations collide', () => {
  const { inv, parts } = setup();
  const a = inv.of('a'), b = inv.of('b');
  a.change('apple', 2);
  b.change('gold', 5);
  const saved = parts.containers.save(), names = { a: 'new', b: 'new' };
  const undo = inv.renameIds(names);
  const after = parts.containers.save();
  assert.deepEqual(after, { new: saved.a, b: saved.b });
  undo();
  assert.equal(inv.of('a'), a);
  assert.equal(inv.of('b'), b);
  assert.deepEqual(parts.containers.save(), saved);
  for (const source of [saved, { b: saved.b, a: saved.a }]) {
    const fresh = setup();
    fresh.inv.renameIds(names);
    fresh.parts.containers.load(source);
    assert.deepEqual(fresh.parts.containers.save(), after);
    fresh.parts.containers.load(after);
    assert.deepEqual(fresh.parts.containers.save(), after);
  }
});

test('home and game-owned records are never targets of container renames', () => {
  const { inv, parts } = setup(), data = {};
  const bag = inv.of(), chest = inv.of('chest'), stall = inv.of('stall', { counts: () => data });
  chest.change('ore', 2);
  inv.renameIds({ chest: 'player', crate: 'stall' });
  assert.equal(inv.of(), bag);
  assert.equal(inv.of('chest'), chest);
  const goods = { chest: [{ id: 'apple', count: 2 }], crate: [{ id: 'ore', count: 3 }] };
  parts.inventory.load({ seq: 0, items: [{ id: 'gold', count: 5 }] });
  parts.containers.load(goods);
  assert.equal(bag.count('gold'), 5);
  assert.equal(stall.count('ore'), 0);
  assert.deepEqual(parts.containers.save(), goods);
  assert.throws(() => parts.containers.load({ player: goods.chest }), /player/);
  assert.equal(bag.count('gold'), 5);
  assert.deepEqual(parts.containers.save(), goods);
});

test('unsavable names fail early and inherited names follow ordinary save rules', () => {
  const { inv, parts } = setup();
  assert.throws(() => inv.of('__proto__'), /__proto__/);
  const box = inv.of('constructor');
  box.change('stone', 2);
  const saved = JSON.parse(JSON.stringify(parts.containers.save()));
  assert.throws(() => inv.renameIds({ constructor: '__proto__' }), /__proto__/);
  parts.containers.load({});
  assert.equal(box.count('stone'), 0);
  parts.containers.load(saved);
  assert.equal(box.count('stone'), 2);
  inv.renameIds({ constructor: 'toString' });
  parts.containers.load(saved);
  assert.equal(inv.of('toString').count('stone'), 2);
});

test('a malformed mirror never empties earlier bags or creates records before refusal', () => {
  const { inv } = setup();
  inv.of('box').change('leaf', 1);
  const saved = inv.contents();
  for (const [id, list] of [['__proto__', []], ['', []], ['bad', {}]]) {
    assert.throws(() => inv.setContents({ box: [], fresh: [], [id]: list }), /container/i);
    assert.deepEqual(inv.contents(), saved);
  }
});

test('an emptied saved destination wins, null drops only the requested record', () => {
  const { inv, parts } = setup();
  inv.of('new', { items: { fish: 1 } }).change('fish', -1);
  inv.of('old').change('twig', 3);
  inv.of('gone').change('rock', 1);
  const source = parts.containers.save();
  inv.renameIds({ old: 'new', gone: null });
  const after = { old: source.old, new: [] };
  assert.deepEqual(parts.containers.save(), after);
  parts.containers.load(source);
  assert.deepEqual(parts.containers.save(), after);
});

test('ordinary inventory cannot accumulate an unsavable total through adds, transfers or trades', () => {
  const { inv, parts } = setup(), src = inv.of('src'), dest = inv.of('dest');
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(src.room('stone'), Infinity);
  dest.change('stone', max - 1);
  src.change('stone', 2);
  assert.equal(dest._accepts(src, 'stone', 2), 1);
  assert.equal(inv.transfer(src, dest, 'stone', 2), 1);
  assert.equal(dest.room('stone'), 0);
  assert.equal(dest.change('stone', 1).ok, false);
  dest.change('ore', 1);
  assert.equal(dest.trade('ore', 'stone').ok, false);
  assert.equal(dest.trade('stone', 'stone').ok, true);
  parts.containers.load(parts.containers.save());
  assert.equal(dest.count('stone'), max);
  assert.equal(src.count('stone'), 1);
  assert.equal(dest.count('ore'), 1);
});

test('a replaced count record shared by two bags rejects both full and partial snapshots atomically', () => {
  const { inv } = setup(), state = { a: { fish: 3 }, b: { ore: 2 } };
  inv.of('a', { counts: () => state.a });
  inv.of('b', { counts: () => state.b });
  inv.of('ordinary').change('leaf', 1);
  state.b = state.a;
  const before = inv.contents();
  for (const only of [true, false]) {
    assert.throws(() => inv.setContents({ ordinary: [], a: [{ id: 'wood', count: 1 }] }, { only }), /counts/);
    assert.deepEqual(inv.contents(), before);
  }
  state.b = {};
  inv.setContents({ a: [{ id: 'wood', count: 1 }] });
  assert.deepEqual(state.a, { wood: 1 });
  assert.deepEqual(state.b, {});
});

test('game-owned counts follow replaced save data and use normal inventory events, limits and transfers', () => {
  const { inv, parts, events } = setup();
  const state = { bag: { fish: 2, log: 0 }, stall: { log: 3 } };
  const bag = inv.of('player', { counts: () => state.bag, capacity: 1 });
  const stall = inv.of('stall', { counts: () => state.stall });
  assert.equal(bag, inv.of());
  assert.equal(bag.count('fish'), 2);
  assert.deepEqual(bag.list().map(x => x.id), ['fish']);
  assert.equal(bag._accepts(stall, 'log', 1), 0);
  assert.equal(inv.transfer('stall', 'player', 'log'), 0);
  assert.equal(bag.change('fish', 1, { silent: true }).count, 3);
  assert.equal(state.bag.fish, 3);
  assert.equal(events[0][1].total, 3);
  assert.equal(bag.trade('fish', 'log', { takeN: 3, silent: true }).ok, true);
  assert.deepEqual(state.bag, { fish: 0, log: 1 });
  assert.equal(inv.transfer(bag, stall, 'log'), 1);
  assert.equal(state.stall.log, 4);
  assert.equal(state.bag.log, 0);
  assert.deepEqual(parts.inventory.save().items, []);
  assert.deepEqual(parts.containers.save(), {});
  state.bag = { log: 2 };
  parts.inventory.load({ seq: 0, items: [] });
  parts.containers.load({});
  assert.equal(bag.get('log').count, 2);
  assert.equal(stall.count('log'), 4);
  state.bag.log--;
  assert.equal(bag.count('log'), 1);
  assert.deepEqual(inv.contents().player, [{ id: 'log', count: 1 }]);
  const undo = inv.undoPoint();
  inv.transfer(bag, stall, 'log');
  undo();
  assert.equal(state.bag.log, 1);
  assert.equal(state.stall.log, 4);
});

test('a count source never absorbs piece data, overwrites existing saves or accepts invalid quantities', () => {
  const { inv, parts } = setup();
  const data = { log: 1 };
  const plain = inv.of('stall', { counts: () => data });
  const chest = inv.of('chest');
  const { key } = chest.change('sword', 1, { data: { hp: 7 } });
  assert.equal(plain._accepts(chest, 'sword', 1), 0);
  assert.equal(inv.transfer(chest, plain, key), 0);
  assert.equal(chest.get(key).data.hp, 7);
  assert.throws(() => plain.setData('log', { hp: 2 }), /counts/);
  assert.equal(plain.trade('log', 'sword', { data: { hp: 2 } }).ok, false);
  assert.throws(() => inv.of('chest', { counts: () => data }), /counts/);
  assert.throws(() => parts.containers.load({ stall: [{ id: 'log', count: 9 }] }), /counts/);
  assert.throws(() => inv.setContents({ stall: chest._save() }), /counts/);
  assert.deepEqual(data, { log: 1 });
  for (const invalid of [undefined, [], { log: 1.5 }, { log: -1 }, { 'sword#1': 2 }, Object.freeze({ log: 2 })]) {
    assert.throws(() => inv.of('bad', { counts: () => invalid }), /counts/);
    assert.ok(!inv._containers.map.has('bad'));
  }
  assert.throws(() => inv.of('bad', { items: { log: 1 }, counts: () => data }), /counts/);
  assert.throws(() => inv.of('duplicate', { counts: () => data }), /counts/);
  const stock = { log: Number.MAX_SAFE_INTEGER };
  const atLimit = inv.of('max', { counts: () => stock });
  assert.equal(plain._accepts(atLimit, 'log', 1), 1);
  assert.equal(inv.transfer(plain, atLimit, 'log'), 0);
  assert.equal(data.log, 1);
});

test('quantity lookups and unrestricted moves only read the requested item', () => {
  const { inv } = setup();
  inv.define('ore', { stack: 3, weight: 2 });
  let scans = 0;
  const data = new Proxy({ ore: 2, spare: 1 }, { ownKeys(t) { scans++; return Reflect.ownKeys(t); } });
  const bag = inv.of('mine', { counts: () => data });
  const chest = inv.of('chest');
  scans = 0;
  assert.equal(bag.get('ore').count, 2);
  assert.equal(bag.room('ore'), Number.MAX_SAFE_INTEGER - 2);
  assert.equal(inv.transfer(bag, chest, 'ore'), 1);
  assert.equal(inv.transfer(chest, bag, 'ore'), 1);
  assert.equal(scans, 0);
  inv.of('mine', { capacity: 3, maxWeight: 8 });
  assert.equal(bag.room('ore'), 2);
  assert.equal(scans, 1, 'slot and weight limits share a single record scan');
});

test('trade trials check the destination against the post-payment stock', () => {
  const { inv } = setup();
  const data = { ore: Number.MAX_SAFE_INTEGER };
  const box = inv.of('mine', { counts: () => data });
  assert.ok(box.trade('ore', 'ore').ok);
  assert.equal(box.trade('ore', 'ore', { giveN: 2 }).ok, false);
  assert.equal(data.ore, Number.MAX_SAFE_INTEGER);
});

test('a rejected mirror update cannot change earlier containers or create new ones', () => {
  const { inv } = setup();
  const source = { apple: 2 };
  const regular = inv.of('chest');
  regular.change('log', 2);
  inv.of('stall', { counts: () => source });
  const before = inv.contents();
  for (const invalid of [[{ id: 'gem', count: 1, data: { hp: 1 } }], 42, {}]) {
    assert.throws(() => inv.setContents({ chest: [], newBox: [{ id: 'log', count: 1 }], stall: invalid }, { only: true }), /counts/);
    assert.deepEqual(inv.contents(), before);
    assert.equal(source.apple, 2);
  }
  inv.setContents({ stall: [{ id: 'log', count: 1 }] }, { only: true });
  assert.deepEqual(source, { log: 1 });
  assert.equal(regular.count('log'), 0);
});

test('count bindings survive destination renames and roll back with their owner', () => {
  const { inv } = setup();
  const state = { bag: {}, stall: { log: 2 } };
  const stall = inv.of('stall', { counts: () => state.stall });
  const other = inv.of('older');
  const undoRename = inv.renameIds({ older: 'stall' });
  assert.equal(inv.of('stall') === stall, true);
  assert.equal(inv.of('older') === other, true);
  undoRename();
  const undo = inv.undoPoint();
  inv.of('player', { counts: () => state.bag });
  undo();
  inv.of().change('fish', 1, { silent: true });
  assert.deepEqual(state.bag, {});
  assert.equal(inv.of().count('fish'), 1);
});

test('binding a disposable copy is rejected and counts stay valid after replacement', () => {
  const { inv } = setup();
  assert.throws(() => inv.of('copy', { counts: () => ({ wheat: 1 }) }), /counts/);
  const state = { bag: { wheat: 1 }, home: {} };
  const bag = inv.of('bag', { counts: () => state.bag });
  const home = inv.of('home', { counts: () => state.home });
  state.home = state.bag;
  assert.equal(home._accepts(bag, 'wheat', 1), 0);
  assert.equal(inv.transfer(bag, home, 'wheat', 1), 0);
  assert.equal(bag.count('wheat'), 1);
  state.bag = { wheat: -1 };
  assert.throws(() => bag.count('wheat'), /counts/);
});
