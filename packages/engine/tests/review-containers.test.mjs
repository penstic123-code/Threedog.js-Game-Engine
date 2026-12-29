import test from 'node:test';
import assert from 'node:assert/strict';
import { Container } from '../modules/gameplay/Container.js';
import { Containers } from '../modules/gameplay/Containers.js';

function setup(capacity = 1) {
  let seq = 0;
  const events = { emit() {} };
  const inv = { engine: { events, ops: { guard() {}, actor: 'player' }, players: { localId: 'player' } },
    item: () => ({ stack: 1, weight: 0 }), _known() {}, _newKey: id => id + '#' + ++seq };
  const a = new Container(inv, 'a', { capacity }), b = new Container(inv, 'b', { capacity });
  const table = inv._containers = new Containers(inv, a);
  table.map.set('b', b);
  return { a, b, table, events };
}

test('the transfer dry run agrees with a no-op on the same container', () => {
  const { a, table } = setup(2);
  a.change('coin', 1);
  assert.equal(a._accepts(a, 'coin', 1), 0);
  assert.equal(table.transfer(a, a, 'coin', 1), 0);
  assert.equal(a.count('coin'), 1);
});

for (const action of ['trade', 'transfer']) test(action + ' commits before the removal listener can claim the last slot', () => {
  const { a, b, table, events } = setup();
  a.change('old', 1);
  const dest = action === 'trade' ? a : b;
  const log = [];
  events.emit = (name, data) => {
    log.push([name, data.id]);
    if (name === 'item:remove' && !dest.slotsUsed) dest.change('extra', 1);
  };
  if (action === 'trade') assert.equal(a.trade('old', 'new').gave, 'new');
  else assert.equal(table.transfer(a, b, 'old'), 1);
  const id = action === 'trade' ? 'new' : 'old';
  assert.equal(dest.count(id), 1);
  assert.equal(a.count('old'), 0);
  assert.deepEqual(log, [['item:remove','old'], ['item:add',id]]);
});

test('transfer commits every entry before dispatch and preserves whole piece keys and order', () => {
  const { a, b, table, events } = setup(2);
  const keys = [1,2].map(n => a.change('coin', 1, { data: { n } }).key);
  const log = [];
  events.emit = (name, data) => log.push([name, data.key, a.count('coin'), b.count('coin')]);
  assert.equal(table.transfer(a, b, 'coin', 2), 2);
  assert.deepEqual(log, keys.flatMap(k => [['item:remove',k,0,2],['item:add',k,0,2]]));
  assert.deepEqual(b._save().map(x => x.key), keys);
});

test('rejected trade and partial transfer only publish committed changes', () => {
  const { a, b, table, events } = setup(2);
  a.change('coin', 2);
  b.change('rock', 1);
  const log = [];
  events.emit = name => log.push(name);
  assert.equal(a.trade('coin','rock',{ giveN: 2 }).ok, false);
  assert.equal(table.transfer(a,b,'coin',2), 1);
  assert.equal(a.count('coin'), 1);
  assert.equal(b.count('coin'), 1);
  assert.deepEqual(log,['item:remove','item:add']);
});

test('nested operations do not change the totals recorded for a transfer', () => {
  const { a, b, table, events } = setup(3);
  a.change('piece', 1, { data: { n: 1 } });
  a.change('piece', 1, { data: { n: 2 } });
  const log = [];
  events.emit = (name, data) => {
    log.push([name, data.id, data.total]);
    if (log.length === 1) b.change('other', 1);
  };
  table.transfer(a,b,'piece',2);
  assert.deepEqual(log, [
    ['item:remove','piece',1], ['item:add','other',1], ['item:add','piece',1],
    ['item:remove','piece',0], ['item:add','piece',2],
  ]);
});

test('multi-entry change cannot remove a different item through a stale index', () => {
  const { a, events } = setup(3);
  for (const n of [1,2]) a.change('coin', 1, { data: { n } });
  a.change('rock', 1);
  let remaining;
  events.emit = () => {
    if (remaining === undefined) {
      remaining = a.count('coin');
      if (remaining) a.change('coin', -1);
    }
  };
  a.change('coin', -2);
  assert.equal(remaining, 0);
  assert.equal(a.count('rock'), 1);
});

test('adding returns its own count even if an observer immediately consumes it', () => {
  const { a, events } = setup();
  events.emit = name => { if (name === 'item:add') a.change('coin', -1); };
  const result = a.change('coin', 1);
  assert.equal(result.added, 1);
  assert.equal(result.count, 1);
  assert.equal(a.count('coin'), 0);
});
