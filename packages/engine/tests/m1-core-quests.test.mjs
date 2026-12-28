import test from 'node:test';
import assert from 'node:assert/strict';
import { counts, lifecycleMethods } from '../core/engine/lifecycle.js';
import { quests } from '../modules/gameplay/Quests.js';
import { fromSaved, toSaved } from '../modules/gameplay/questSave.js';

test('tools alone and independent rays/streaming', () => {
  const e = { renderer: { info: { memory: {} } }, events: {}, _fixed: [], _fixedLate: [], _frame: [], _animate: [],
    time: {}, jobs: {}, _commits: {}, _modules: new Map() };
  for (const rays of [false, true]) for (const streaming of [false, true]) {
    e.rays = rays ? { statics: new Set([1]) } : undefined;
    e.stream = streaming ? { entries: new Map([[1, 1], [2, 2]]) } : undefined;
    const c = counts(e);
    assert.equal(c.statics, rays ? 1 : 0);
    assert.equal(c.streamEntries, streaming ? 2 : 0);
  }
});

test('bad dispose options leave both host and runtime live for a retry', async () => {
  let shutdowns = 0, disposed = 0;
  const e = { ...lifecycleMethods, _runtime: { closed: false, halted: false },
    host: { shutdown(fn) { shutdowns++; return Promise.resolve().then(fn); } },
    _disposeCore() { disposed++; } };
  for (const opts of [null, { typo: true }, { keepContext: 'false' }, []]) {
    assert.throws(() => e.dispose(opts), { code: 'dispose-options' });
    assert.deepEqual(e._runtime, { closed: false, halted: false });
    assert.equal(shutdowns, 0);
  }
  await e.dispose({ keepContext: true });
  assert.deepEqual([shutdowns, disposed], [1, 1]);
});

test('parallel progress belongs to its own step even after deletion or reorder', () => {
  const first = { id: 'first', all: [{ id: 'collect' }] }, second = { id: 'second', all: [{ id: 'collect' }] };
  const saved = toSaved({ steps: [first, second] }, { step: 1, parts: [true] });
  assert.deepEqual(fromSaved('trip', { steps: [second, first] }, saved).parts, [true]);
  const reset = fromSaved('trip', { steps: [first] }, saved);
  assert.equal(reset.step, 0);
  assert.ok(!reset.parts?.[0]);
});

function fixture(options, services = {}) {
  const mod = quests(options), events = [], registrations = [];
  const e = { i18n: { set() {}, t: key => key }, events: { emit: key => events.push(key), on() {} }, ...services };
  let part;
  const ctx = { input: e.input, track() {}, saves: { define(_, p) { part = p; } }, ui: { define(name) { registrations.push(name); } } };
  const q = mod.install(e, ctx);
  q.define('trip', { title: 'Trip', steps: [{ id: 'a', text: 'A', done: () => false }, { id: 'b', text: 'B', done: () => true }] });
  return { mod, q, e, events, registrations, part };
}

test('local rules without actions, UI or input can advance, save, load and finish', () => {
  const { mod, q, e, events, part } = fixture({});
  q.start('trip');
  const before = part.save();
  q.advance('trip');
  part.load(before);
  assert.equal(q.state('trip').step, 0);
  q.advance('trip');
  mod.frame?.(0, e);
  mod.fixed();
  assert.equal(q.isDone('trip'), true);
  assert.equal(events.filter(k => k === 'quest:done').length, 1);
});

test('custom log path neither registers nor polls input, and preserves client authority', () => {
  const { mod, q, e, registrations } = fixture({ log: false, notify: false },
    { ops: { isClient: true, guard() {} }, ui: {}, input: {} });
  assert.deepEqual(registrations, []);
  assert.equal(mod.frame, undefined);
  q.start('trip');
  q.advance('trip');
  mod.fixed();
  q.check();
  assert.equal(q.isDone('trip'), false);
  e.ops.isClient = false;
  mod.fixed();
  assert.equal(q.isDone('trip'), true);
});

test('default log still declares its action and responds to the project binding', () => {
  const calls = [];
  const { mod, e, registrations } = fixture({}, {
    input: { define(name) { calls.push(name); }, pressed: name => name === 'quests' },
    ui: { isOpen: () => false, open: name => calls.push(name) },
  });
  mod.frame(0, e);
  assert.deepEqual(registrations, ['questLog']);
  assert.deepEqual(calls, ['quests', 'questLog']);
});

test('late definition after deletion resets local flags across the next save', () => {
  const { q, part } = fixture({ log: false, notify: false });
  part.load({ state: { late: { step: 'old', parts: ['find'] } } });
  q.define('late', { title: 'Late', steps: [{ id: 'new', all: [{ id: 'find', text: 'Find', done: () => false }] }] });
  part.load(part.save());
  q.check();
  assert.equal(q.isActive('late'), true);
  assert.equal(q.list()[0].steps[0].parts[0].done, false);
});

test('no persistence or actions service required for local reward and custom messages', () => {
  const messages = [], mod = quests({ log: false, notify: msg => messages.push(msg.type) });
  const e = { i18n: { set() {}, t: key => key }, events: { emit() {} } };
  const q = mod.install(e, {});
  let paid = 0;
  q.define('local', { title: 'Local', steps: [{ text: 'Finish', done: () => true }], reward: () => { paid++; } });
  q.start('local');
  mod.fixed();
  q.check();
  assert.deepEqual(messages, ['start', 'done']);
  assert.equal(paid, 1);
  assert.equal(q.win.open, false);
});
