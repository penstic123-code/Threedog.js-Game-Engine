import test from 'node:test';
import assert from 'node:assert/strict';
import { Ops } from '../core/ops/Ops.js';
import { Stacks } from '../core/ops/stacks.js';

test('a stale route release cannot disconnect a reused transport callback', () => {
  const ops = new Ops({}), send = () => null;
  const first = ops.route(send);
  first.remove();
  const second = ops.route(send);
  first.remove();
  assert.equal(ops.isClient, true);
  second.remove();
  assert.equal(ops.isClient, false);
  assert.throws(() => ops.route(null), /function/);
  assert.equal(ops.isClient, false);
});

test('shared names survive deferred loading and saving as own properties', () => {
  for (const name of ['constructor', '__proto__', 'normal']) {
    const registry = new Stacks({});
    registry.define(name);
    registry(name, { owner: 'test', set: 4 });
    const saved = JSON.parse(JSON.stringify(registry._save()));
    assert.equal(Object.hasOwn(saved, name), true);
    const next = new Stacks({});
    next._load(saved);
    assert.deepEqual(next._save(), saved);
    assert.equal(next.define(name).point.value(), 4);
  }
});

test('a deferred value of the wrong kind cannot leave a half-registered point', () => {
  const registry = new Stacks({});
  registry._load({ late: [{ owner: 'test', op: 'set', value: 'wind' }] });
  assert.throws(() => registry.define('late'), /save/);
  assert.equal(registry.has('late'), false);
  assert.equal(registry.define('late', { kind: 'value' }).point.value(), 'wind');
});
