import assert from 'node:assert/strict';
import test from 'node:test';
import { Events } from '../packages/engine/core/base/Events.js';
import { Ops } from '../packages/engine/core/ops/Ops.js';
import { parseSave } from '../packages/engine/core/saves/saveVersions.js';
import { Runtime } from '../packages/engine/core/engine/runtime.js';
import { StateReplace } from '../packages/engine/core/saves/stateReplace.js';
import { safe } from '../packages/engine/core/engine/loop.js';
import { Saves } from '../packages/engine/core/saves/Saves.js';
import { DEV } from '../packages/engine/core/base/validate.js';

// Actual writer and step boundary, with independently gated computation and persistence.
for (const mode of ['ok', 'disk', 'throw', 'compute', 'close', 'cancel', 'hook', 'new-session']) {
  const rt = new Runtime(true), gpu = Promise.withResolvers(), disk = Promise.withResolvers();
  const events = [], writes = [];
  let result, ammo = 4;
  const e = {
    _runtime: rt, session: { id: 1, playing: true, _late() {} }, input: { endFixed() {} },
    time: { tick: 1, freeze: () => ({ remove() {} }) },
    events: { emit: name => events.push(name) },
    _beginFixed() {
      if (mode === 'hook') rt.afterCommit(() => { throw Error('hook'); });
      safe(e, 'onFixed', () => result = mode === 'new-session' ? e.saves._ask('slot', true) : e.saves.save('slot'));
      assert.ok(result instanceof Promise);
      if (mode === 'throw') throw Error('throw');
    },
    _fixedTail() { ammo--; },
  };
  const started = Promise.withResolvers();
  e.saves = new Saves(e, { store: {
    open: async () => true, slots: async () => [], blobs: async () => [], close() {},
    getSlot: async () => null,
    async putSlot(slot, at, json) {
      writes.push(JSON.parse(await json.text()).parts.round.ammo);
      started.resolve();
      return disk.promise;
    },
  } });
  await e.saves.whenReady;
  e.saves.define('round', { save: () => ({ ammo }), load() {} });
  rt.compute = () => gpu.promise;
  if (mode === 'throw') assert.throws(() => rt.advance(e, 1), /throw/);
  else {
    const flight = rt.advance(e, 1);
    assert.deepEqual(events, []);
    if (mode === 'close') rt.closed = true;
    if (mode === 'cancel') e.saves.dispose();
    if (mode === 'new-session') { e.session.id++; disk.resolve(); }
    if (mode === 'compute') gpu.reject(Error('compute'));
    else gpu.resolve();
    if (mode === 'compute' || mode === 'hook') await assert.rejects(flight, new RegExp(mode));
    else await flight;
  }
  if (mode === 'ok' || mode === 'disk') {
    await started.promise;
    assert.deepEqual(writes, [3]);
    assert.equal(await Promise.race([result, Promise.resolve('pending')]), 'pending');
    if (mode === 'disk') disk.reject(Error('injected write failure'));
    else disk.resolve();
  } else assert.deepEqual(writes, []);
  assert.equal(await result, mode === 'ok');
  assert.equal(events.includes('save:written'), mode === 'ok');
  if (mode !== 'cancel') e.saves.dispose();
}
// Unexpected errors stay visible both to the caller and to fire-and-forget diagnostics.
{
  const rt = new Runtime(true), order = [], reported = [];
  const q = new StateReplace({ _runtime: rt, _hookErrors: new Set(['State request after commit']), host: { reportSoft: err => reported.push(err.message) } });
  let first, second, last;
  rt.advance({
    input: { endFixed() {} }, time: { tick: 2 },
    _beginFixed() {
      first = q.submit(() => { order.push(1); throw Error('sync'); });
      second = q.submit(async () => { order.push(2); throw Error('async'); });
    },
    _fixedTail() { last = q.submit(() => { order.push(3); return true; }); },
  }, 1);
  await assert.rejects(first, /sync/);
  await assert.rejects(second, /async/);
  assert.equal(await last, true);
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(reported, ['sync', 'async']);
}
if (DEV) {
  const e = state();
  e._runtime.calling = e._runtime.busy = true;
  assert.throws(() => safe(e, 'onFixed', async () => {}), { code: 'engine-misuse' });
  assert.equal(e._runtime.error?.code, 'engine-misuse');
}
console.log('m3-save step checks OK', { DEV });

// Exercise the real state queue, operation stack and event scopes without creating a game or a renderer.
test('one read barrier per turn and a close releases queued restores without starting new work', async () => {
  let syncs = 0, held = 0;
  const q = new StateReplace({ _runtime: { sync() { syncs++; } },
    time: { freeze() { held++; return { remove() { held--; } }; } } });
  const gate = Promise.withResolvers();
  const read = q.read(() => gate.promise, { whole: true });
  const duringRead = syncs;
  const queued = q.run(null, assert.fail);
  q.restoring(Promise.resolve());
  q.close();
  gate.resolve(1);
  assert.deepEqual([await read, await queued, duringRead, held, q.restores, q.replacing], [1, false, 1, 0, 0, false]);
  assert.equal(await q.run(null, assert.fail), false);
  await assert.rejects(q.read(assert.fail), { code: 'state-closed' });
});

function state(base = null) {
  const soft = [], e = {
    _runtime: new Runtime(true), _hookErrors: new Set(), events: new Events(),
    host: { reportSoft: err => soft.push(err.code) }, soft,
    mod: { get: () => ({ has: () => false }) }, time: { tick: 1, freeze: () => ({ remove() {} }) },
    session: {
      id: 1, _swaps: 0, _base: base, _baseData: () => parseSave(base),
      _late() {}, _started() {}, _scopeNow: () => [], _reclaim() {},
    },
  };
  e.saves = new Saves(e, { files: false });
  e.ops = new Ops(e);
  return e;
}

const refuse = { ok: false, code: 'refused' };
function refusedOp(e, write) {
  e.ops.define('test.refuse', { atomic: true, run() { write(); return refuse; } });
  return e.ops.run('test.refuse');
}
function breakLoad(e) {
  e.saves.define('stop', { save: () => false, load(d) { if (d) throw Error('stop'); } });
}
function afterLoad(e, fn) {
  e._moduleOrder = ['check'];
  e._modules = new Map([['check', { name: 'check', afterLoad: fn }]]);
  e._runsHooks = () => true;
}

for (const phase of ['earlier', 'last', 'hook']) for (const version of [1, 2]) {
  test(`replacing a v2 provider with v${version} during ${phase} prevents publication and cannot retarget undo`, async () => {
    const e = state(), s = e.saves, started = Promise.withResolvers(), resume = Promise.withResolvers();
    e.session.restart = true;
    const pause = () => { started.resolve(); return resume.promise; };
    let a = 1, calls = 0;
    s.define('A', { first: true, save: () => a, load(d) { a = d; if (d === 11 && phase === 'earlier') return pause(); } });
    const old = s.define('B', { version: 2, save: () => 2, load() { if (phase === 'last') return pause(); } });
    if (phase === 'hook') afterLoad(e, pause);
    const flight = s.apply({ parts: { A: 11, B: 22 }, versions: { B: 2 } });
    await started.promise;
    old.remove({ keep: phase === 'last' });
    s.define('B', { version, save: () => 3, load() { calls++; } });
    resume.resolve();
    assert.equal(await flight, false);
    await s.settled();
    assert.deepEqual([a, calls, s.generation, s.replacing], [1, 0, 0, false]);
    assert.ok(e.soft.includes('save-provider-changed'));
    assert.equal(e.events.recent('save:loaded').length, 0);
  });
}

test('a retained newer foreign part is independent of the current provider rollback point', async () => {
  const e = state(), s = e.saves;
  let current = 1;
  assert.equal(await s.apply({ parts: { x: 9 }, versions: { x: 3 } }), true);
  s.define('x', { save: () => current, load(d) { current = d; } });
  await s.settled();
  breakLoad(e);
  assert.equal(await s.apply({ parts: { x: 7, stop: true } }), false);
  assert.deepEqual([current, s._foreign.parts.x, s._foreign.versions.x], [1, 9, 3]);
});

test('a listener error after await restores indirect writes in load order, even past a rejected undo', async () => {
  const e = state(), order = [];
  let value = 1;
  e.saves.define('later', { save: () => value, load(d) { value = d; order.push('later'); } });
  e.saves.define('first', { first: 0, save: () => 0, async load(d) {
    await Promise.resolve();
    if (!d) { order.push('first'); throw Error('undo'); }
    value = d;
    e.events.emit('probe:fail');
  } });
  e.events.on('probe:fail', () => { throw Error('listener'); });
  e.saves.define('empty', { save: () => null, load: assert.fail });
  assert.equal(await e.saves.apply({ parts: { first: 7, empty: 2 } }), false);
  assert.deepEqual([value, order, e.events._scopes.length, e.session._swaps], [1, ['first', 'later'], 0, 0]);
});

test('afterLoad failure still restores state if a prepared camera throws in drop', async () => {
  const e = state(); let value = 1;
  e.saves.define('a', { save: () => value, load(d) { value = d; } });
  e.cameras = { _prepareSession: () => ({ drop() { throw Error('camera exit'); } }) };
  afterLoad(e, () => { throw Error('rebuild'); });
  assert.equal(await e.saves.apply({ parts: { a: 4 } }), false);
  assert.deepEqual([value, e.saves.generation, e.saves.replacing], [1, 0, false]);
});

test('atomic rollback isolates the one empty-state probe and still publishes after restoring', () => {
  const e = state(); let val = 1, reads = 0, seen;
  e.saves.define('empty', { atomic: true, save() { if (++reads > 1) throw Error('probe'); return null; }, load: assert.fail });
  e.saves.define('good', { atomic: true, save: () => val, load(d) { val = d; } });
  e.events.on('op:rolledBack', () => { seen = val; });
  assert.equal(refusedOp(e, () => { val = 7; }).code, 'refused');
  assert.deepEqual([val, seen, e.events.muted, e._runtime.error?.code], [1, 1, 0, 'rollback-incomplete']);
});

test('empty atomic state that stays empty must not regain its opening value', () => {
  for (const parts of [{}, { empty: 7 }]) {
    const e = state({ parts });
    let count = 0;
    e.saves.define('empty', { atomic: true, save: () => null, load() { count++; } });
    assert.equal(refusedOp(e, () => {}).code, 'refused');
    assert.equal(e._runtime.error, null);
    assert.equal(count, 0);
  }
});

test('atomic rollback migrates the opening value for an empty part once and preserves NaN', () => {
  const e = state({ parts: { x: { old: 5 } }, versions: { x: 1 } });
  let x = null, hp = NaN, reads = 0, migrations = 0;
  e.saves.define('x', { atomic: true, version: 2, migrate: { 1: d => { migrations++; return { now: d.old }; } },
    save() { reads++; return x; }, load(d) { x = d.now; } });
  e.saves.define('hp', { atomic: true, save: () => ({ hp }), load(d) { hp = d.hp; } });
  e.ops.define('test.ok', { atomic: true, run() {} });
  assert.equal(e.ops.run('test.ok').ok, true);
  assert.deepEqual([reads, migrations], [1, 0]);
  assert.equal(refusedOp(e, () => { x = 11; hp = 7; }).code, 'refused');
  assert.deepEqual([x, reads, migrations, hp], [5, 3, 1, NaN]);
});

test('a synchronous atomic restore refuses an async load result and observes its rejection', () => {
  const e = state(); let value = 1;
  e.saves.define('async', { atomic: true, save: () => 1, load: () => Promise.reject(Error('async load')) });
  e.saves.define('sync', { atomic: true, save: () => value, load(d) { value = d; } });
  assert.equal(refusedOp(e, () => { value = 7; }).code, 'refused');
  assert.deepEqual([value, e._runtime.error?.code], [1, 'engine-misuse']);
});

for (const atomic of [false, true]) test(`shared typed data cannot mutate its own rollback point, atomic=${atomic}`, async () => {
  const e = state(), bytes = new Uint8Array(new SharedArrayBuffer(8), 4, 2);
  bytes.set([2, 8]);
  e.saves.define('data', { atomic, save: () => ({ bytes }), load: d => bytes.set(d.bytes) });
  if (atomic) assert.equal(refusedOp(e, () => bytes.fill(7)).code, 'refused');
  else { breakLoad(e); assert.equal(await e.saves.apply({ parts: { data: { bytes: [7, 7] }, stop: true } }), false); }
  assert.deepEqual([...bytes], [2, 8]);
});

test('collect and file writer both reject unreadable records and async providers', () => {
  const e = state(), invalid = {
    async: () => Promise.reject(Error('async save')), none: () => ({ toJSON: () => null }),
    dropped: () => ({ toJSON: () => undefined }), bigint: () => 1n, infinite: () => ({ hp: Infinity }),
  };
  for (const [key, save] of Object.entries(invalid)) e.saves.define(key, { save, load() {} });
  for (const json of [false, true]) {
    const r = e.saves._collect({ json });
    assert.deepEqual(r.failed.map(([k, err]) => [k, err.code]), Object.keys(invalid).map(k => [k, 'save-part-threw']));
    assert.equal(r.json, undefined);
  }
});

test('format 1 keeps typed values, false and foreign data and omits null and undefined', async () => {
  const e = state(), s = e.saves;
  await s.apply({ parts: { later: 7 }, versions: { later: 3 } });
  for (const [k, v] of Object.entries({ a: null, b: undefined, c: false, d: new Float32Array([0.5, NaN]) })) {
    s.define(k, { save: () => v, load() {} });
  }
  const disk = s._collect({ json: true }), save = parseSave(await disk.json.text());
  assert.equal(save.format, 1);
  assert.deepEqual(save.versions, { c: 1, d: 1, later: 3 });
  assert.deepEqual(save.parts, { c: false, d: new Float32Array([0.5, NaN]), later: 7 });
});

test('a failed snapshot is not replaced by the opening value, and an unreached empty part is silent', async () => {
  const e = state({ parts: { x: 1 }, versions: { x: 1 } }), writes = [];
  e.saves.define('x', { save() { throw Error('unknown before'); }, load(d) { writes.push(d); } });
  breakLoad(e);
  e.saves.define('blank', { save: () => null, load: assert.fail });
  assert.equal(await e.saves.apply({ parts: { x: 2, stop: true, blank: 3 } }), false);
  assert.deepEqual(writes, [2]);
  assert.equal(e._runtime.error?.code, 'rollback-incomplete');
  assert.match(e._runtime.error.message, /'x'/);
});

test('an uncopyable live object aborts before any load callback', async () => {
  const e = state(); let loads = 0;
  e.saves.define('a', { save: () => ({ f() {} }), load() { loads++; } });
  assert.equal(await e.saves.apply({ parts: { a: 1 } }), false);
  assert.deepEqual([loads, e._runtime.error?.code], [0, 'save-part-threw']);
});

test('a rejected migration cannot reach a loader or escape as an unhandled rejection', async () => {
  const e = state(); let loads = 0;
  e.saves.define('x', { version: 2, migrate: { 1: async () => { throw Error('no async migrations'); } },
    save: () => 1, load() { loads++; } });
  assert.equal(await e.saves.apply({ parts: { x: 2 } }), false);
  assert.equal(loads, 0);
});

test('an atomic operation never probes a removed provider or replays into the new one', () => {
  const e = state(); let reads = 0, calls = 0;
  const old = e.saves.define('changing', { atomic: true, save() { reads++; return null; }, load: assert.fail });
  const r = refusedOp(e, () => {
    old.remove({ keep: false });
    e.saves.define('changing', { atomic: true, save: () => 5, load() { calls++; } });
  });
  assert.deepEqual([r.code, reads, calls, e._runtime.error?.code], ['refused', 1, 0, 'save-provider-changed']);
});

test('a sliced save cannot publish old data under a new provider summary', () => {
  const e = state(), s = e.saves;
  const old = s.define('changed', { summary: true, save: () => 4, load() {} });
  const walk = s._steps();
  assert.equal(walk.next().done, false);
  old.remove({ keep: false });
  s.define('changed', { summary: true, version: 2, save: () => 5, load() {} });
  const r = walk.next().value;
  assert.deepEqual([r.json, r.failed[0]?.[1]?.code], [undefined, 'save-provider-changed']);
});
