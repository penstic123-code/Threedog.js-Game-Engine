import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncOnly } from '../core/base/validate.js';
import { Events } from '../core/base/Events.js';

test('a rejected async listener fails its synchronous load once without a second unhandled rejection', async () => {
  const bus = new Events(), errors = [];
  bus._scopes.push(errors);
  bus.on('test:load', async () => { await Promise.resolve(); throw Error('late failure'); });
  bus.emit('test:load');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].err.code, 'engine-misuse');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1);
});

test('the synchronous rule never starts lazy work on a foreign thenable', async () => {
  let calls = 0;
  assert.throws(() => syncOnly({ then() { calls++; } }, 'hook', true), { code: 'engine-misuse' });
  syncOnly(17, 'hook', true);
  await Promise.resolve();
  assert.equal(calls, 0);
});
