import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../core/engine/Engine.js';
import { Runtime } from '../core/engine/runtime.js';
import { clearHooks } from '../core/engine/lifecycle.js';
import { STEP } from '../core/time/time.js';

function fixture() {
  const e = Object.assign(Object.create(Engine.prototype), {
    phase: 'running', _runtime: new Runtime(false), _modules: new Map(),
    _modState: new Map(), _modInst: new Map(), _modBlocked: new Map(), _modTracked: new Map(),
    _modFatal: new WeakSet(), _services: {}, _hookErrors: new Set(), _borrowed: new WeakMap(),
    input: { beginFixed() {}, endFixed() {}, endFrame() {} }, time: { tick: 0 },
    host: { poll() {}, drawReady() {}, reportSoft() {}, present() {} },
    _followBox() {}, _beginFixed() {}, _fixedTail() {}, _frameHooks() {}, _render() {},
  });
  clearHooks(e);
  return e;
}

test('startup continues when an initializing module is unloaded before its async work completes', async () => {
  const e = fixture(), pending = Promise.withResolvers(), entered = Promise.withResolvers();
  e.phase = 'constructed';
  e._runtime.headless = true;
  e.host.boot = () => {};
  e._born = { start: 0 };
  e.ui = { _check() {}, get() {} };
  e.events = { on() {} };
  e.input.engine = e;
  e.input._touch = [];
  e.use({ name: 'gate', init() { entered.resolve(); return pending.promise; } });
  const stop = Error('wave finished');
  let finished = false;
  e._initWaiting = () => { if (e.phase === 'loading') { finished = true; throw stop; } };
  const startup = assert.rejects(e._start(), err => err === stop);
  await entered.promise;
  e.unuse('gate');
  await new Promise(resolve => setImmediate(resolve));
  const afterUnload = finished;
  pending.resolve();
  await startup;
  assert.equal(afterUnload, true);
  assert.equal(e.loading.get('gate'), null);
});

test('unloading a module releases callers already waiting for its init while its successor initializes', async () => {
  const e = fixture(), pending = Promise.withResolvers(), next = Promise.withResolvers();
  e.use({ name: 'gate', init() { return pending.promise; } });
  await Promise.resolve();
  const waiter = e.loading.wait();
  e.unuse('gate');
  e.use({ name: 'gate', init() { return next.promise; } });
  let done = false;
  waiter.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  next.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const afterReplacement = done;
  pending.resolve();
  await waiter;
  assert.equal(afterReplacement, true);
  assert.equal(e.moduleStates.gate, 'running');
  assert.equal(e.loading.get('gate').phase, 'done');
});

test('a disposed fixed step skips compute and still closes the input snapshot', () => {
  const e = fixture(), events = [];
  e._beginFixed = () => { e._runtime.closed = true; };
  e._runtime.compute = () => { events.push('compute'); };
  e.input.endFixed = () => events.push('end');
  e._fixedStep();
  assert.deepEqual(events, ['end']);
  assert.equal(e._runtime.busy, false);
});

for (const close of [false, true]) test('step presentation respects teardown in afterRender, close=' + close, () => {
  const e = fixture(), events = [];
  e._hooks.afterRender.push({ name: 'owner', mod: {}, fn() {
    events.push('after');
    if (close) { e._runtime.closed = true; e.phase = 'disposed'; }
  } });
  e.host.present = () => events.push('present');
  e._step(STEP, { describe: false });
  assert.deepEqual(events, close ? ['after'] : ['after', 'present']);
});

test('clearing engine hooks also releases both pre-draw queues', () => {
  const e = fixture();
  e.onBeforeDraw(() => {});
  e.onBeforeDraw(() => {}, { late: true });
  clearHooks(e);
  assert.equal(e._beforeDraw?.length ?? 0, 0);
  assert.equal(e._lateDraw?.length ?? 0, 0);
});

test('a misspelled stage or unavailable mount fails at validation, before any installation', () => {
  const e = fixture();
  for (const [bad, code] of [[{ stage: 'constructor' }, 'module-stage'], [{ stage: ['late'] }, 'module-stage'], [{ type: ['picture'] }, 'module-type'], [{ mount: 'Audio.bus' }, 'module-type'], [{ mount: 'audio.bus' }, 'module-type']]) {
    assert.throws(() => e.use({ name: 'good' }, { name: 'typo', ...bad }), { code });
    assert.equal(e.has('good'), false);
  }
  e.audio = {};
  e.use({ name: 'bus', mount: 'audio.bus', install() { return 123; } });
  assert.equal(e.audio.bus, 123);
});
