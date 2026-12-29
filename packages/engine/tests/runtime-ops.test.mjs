import test from 'node:test';
import assert from 'node:assert/strict';
import { Points } from '../core/ops/points.js';
import { Control } from '../core/ops/control.js';
import { Players } from '../core/ops/players.js';
import { defineOwned, dropOwned, manualVerb } from '../core/ops/owned.js';

function engine() {
  const scoped = new Set();
  return {
    scoped, events: { on() {} }, _runtime: { adopt: h => scoped.add(h), release: h => scoped.delete(h) },
  };
}

test('a rejected timed entry never creates a per-record row', () => {
  const mod = new Points(engine()), { point } = mod.define('damage', { per: true });
  assert.throws(() => mod('damage', { owner: 'boot', id: 'a', for: 1, mul: 2 }), { code: 'engine-misuse' });
  assert.deepEqual(point.ids(), []);
});

test('a handle remains attached to its original record if a game reuses the options object', () => {
  const mod = new Points(engine()), { point } = mod.define('damage', { per: true });
  const opts = { owner: 'game', id: 'a', mul: 2 };
  const a = mod('damage', opts);
  opts.id = 'b';
  mod('damage', opts);
  a.remove();
  assert.equal(point.value('a'), 1);
  assert.equal(point.value('b'), 2);
  assert.equal(point._memo.has('a'), false);
});

test('a non-string layer cannot bypass a same-layer conflict', () => {
  const e = engine(), mod = new Points(e), control = new Control(e);
  mod.define('speed');
  mod('speed', { owner: 'first', set: 2 });
  control.take('player', { owner: 'first' });
  assert.throws(() => mod('speed', { owner: 'other', layer: ['game'], set: 4 }), { code: 'shared-layer' });
  assert.throws(() => control.take('player', { owner: 'other', layer: ['script'] }), { code: 'control-layer' });
  assert.equal(control.of('player').owner, 'first');
  assert.equal(mod.get('speed').value(), 2);
});

const property = e => defineOwned(e, {
  id: 'view.far', key: 'far', part: 'view', read: () => 100, levels: { manual: "engine.view.manual('far')" },
});

test('a stale manual release cannot take a property away from the next owner', t => {
  const e = engine(), o = property(e);
  t.after(() => dropOwned(e, [o]));
  const first = manualVerb(e, 'view', 'far');
  const second = manualVerb(e, 'view', 'far');
  first.remove();
  assert.equal(o.on, false);
  second.remove();
  assert.equal(o.on, true);
  const third = manualVerb(e, 'view', 'far');
  second.remove();
  assert.equal(o.on, false);
  third.remove();
  assert.equal(e.scoped.size, 0);
});

test('replacing or dropping a property releases the session callback of the old owner', t => {
  const e = engine(), old = property(e);
  old.manual();
  assert.equal(e.scoped.size, 1);
  const now = property(e);
  t.after(() => dropOwned(e, [now]));
  assert.equal(e.scoped.size, 0);
  now.manual();
  dropOwned(e, [now]);
  assert.equal(e.scoped.size, 0);
});

test('a missing save row for a player named constructor leaves its current body alone', () => {
  let part;
  const e = { ...engine(), input: {}, control: { characterOf: () => ({}) }, saves: { define: (_, spec) => { part = spec; return {}; } } };
  const players = new Players(e), p = players.add({ id: 'constructor', body: 'home' });
  part.load({});
  assert.equal(p.body, 'home');
});

test('a vehicle drive callback handing the body back cannot steer its former vehicle', () => {
  let step, moves = 0;
  const e = { ...engine(), input: {}, time: { dt: () => 0.1 }, onFixed: fn => { step = fn; return { remove() {} }; },
    control: { characterOf: () => null }, _things: { source: () => true } };
  const players = new Players(e);
  players.makeWith({ vehicle: () => ({ drive() { moves++; } }), follow() {} });
  const p = players.add({ body: 'boat', drive() { p.possess(null); return { throttle: 1 }; } });
  step();
  assert.equal(p.body, null);
  assert.equal(moves, 0);
});
