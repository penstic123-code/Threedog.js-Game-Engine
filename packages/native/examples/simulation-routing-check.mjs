// No compiler processes, renderer or GPU. Record the actual native and readback calls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/register.js';
const { createWorld } = await import('../src/data/index.js');
const { nativeTarget } = await import('../src/data/nativeTarget.js');
const tsl = await import('three/tsl');

function fixture(options = {}) {
  const reads = [], calls = [];
  const native = { ...nativeTarget, isCollecting: () => false,
    compileSync() { assert.fail('unexpected blocking compile'); },
    compileAsync(cpp, ready) { calls.push('compile'); ready(null, 'test'); return { cancel() {} }; },
    load() { return 1; }, unload() {},
    exec(handle, [x], mask, req, count) {
      calls.push('native');
      for (let i = 0; i < count; i++) if ((mask[i] & req) === req) x[i] += 1;
    } };
  const w = createWorld({ capacity: 2048, time: { tick: 1 }, native, autoGpu: false, ...options });
  const renderer = { compute() { calls.push('gpu'); }, async getArrayBufferAsync(attr, target, offset, bytes) {
    reads.push(bytes);
    if (attr === w.gpuColumn('P', 'x').value) new Float32Array(target)[0] = 23;
  } };
  w.setGpu({ renderer, tsl });
  w.define.component('P', { x: 'f32', y: 'f32' });
  w.define.component('Q', { x: 'f32' });
  for (let i = 0; i < w.capacity; i++) w.spawn({ P: { y: 9 }, Q: {} });
  return { w, calls, reads, renderer };
}

test('an IR write via reads takes CPU ownership before a later GPU reader', async () => {
  for (const writer of [true, false]) {
    const { w, reads, renderer } = fixture({ capacity: 1 });
    const y = w.gpuColumn('P', 'y').value, versions = [];
    renderer.compute = () => versions.push(y.version);
    if (writer) w.system('first', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
    else w.system('first', { reads: ['P'], writes: ['Q'], target: 'gpu' }, (q, p) => { q.x = p.x; });
    w.system('declared-read', { reads: ['P'], target: 'js' }, p => { p.y++; });
    w.system('last', { reads: ['P'], writes: ['Q'], target: 'gpu' }, (q, p) => { q.x = p.y; });
    await w.step();
    assert.deepEqual(reads, writer ? [4] : []);
    assert.deepEqual(versions, [1, 2]);
    w.dispose();
  }
});

test('an IR store via GPU reads is published to the next CPU reader', async () => {
  const { w, reads } = fixture({ capacity: 1 });
  w.system('gpu', { reads: ['P'], target: 'gpu' }, p => { p.x++; });
  w.system('cpu', { reads: ['P'], writes: ['Q'], target: 'js' }, (q, p) => { q.x = p.x; });
  await w.step();
  assert.deepEqual(reads, [4]);
  assert.equal(w.columns.Q.x[0], 23);
  w.dispose();
});

test('implicit CPU trials advance once, in schedule order, with JS closures on the caller', () => {
  const { w, calls, reads } = fixture();
  const seen = [];
  w.system('read', { reads: ['P'], rows: true }, (p, i) => { if (!i) seen.push(p.x[i]); });
  w.system('move', { writes: ['P'] }, p => { p.x += 1; });
  for (let tick = 1; tick <= 14; ++tick) {
    assert.equal(w.step(), undefined);
    assert.equal(w.columns.P.x[2047], tick);
  }
  assert.deepEqual(seen, Array.from({ length: 14 }, (_, i) => i + 1));
  assert.ok(calls.includes('native') && !calls.includes('gpu'));
  const [move, read] = w.describe().systems;
  assert.match(move.auto.excluded.gpu, /CPU/);
  assert.match(read.nativeReason, /rows/);
  assert.deepEqual(reads, []);
  w.dispose();
});

test('implicit selection excludes dt rounding, mixed expressions and signed overflow', () => {
  const { w, calls } = fixture();
  w.define.component('I', { n: 'i32' });
  w.system('time', { writes: ['P'] }, (p, dt) => { p.x += dt; });
  w.system('mixed', { writes: ['P'] }, p => { p.x += p.y * .1; });
  w.system('int', { writes: ['I'] }, i => { i.n++; });
  w.step(1 / 60);
  assert.deepEqual(calls, []);
  for (const s of w.describe().systems) assert.match(s.auto.excluded.native, /precision/);
  assert.equal(w.columns.P.x[0], Math.fround(Math.fround(1 / 60) + .9));
  w.dispose();
});

test('a disjoint compiled read leaves GPU writes resident until an opaque rows consumer', async () => {
  const { w, reads } = fixture();
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x += 1; });
  w.system('js-y', { target: 'js', reads: ['P'], writes: ['Q'] }, (q, p) => { q.x = p.y; });
  await w.step();
  assert.equal(w.columns.Q.x[0], 9);
  assert.deepEqual(reads, []);
  assert.throws(() => w.columns.P, /GPU/);
  let result;
  w.system('row', { rows: true, reads: ['P'] }, (p, i) => { if (!i) result = p.x[i]; });
  await w.step();
  assert.equal(result, 23);
  assert.deepEqual(reads, [8192]);
  w.dispose();
});

test('overlapping CPU readers share each GPU column, including failures and retry', async () => {
  const { w, renderer } = fixture({ capacity: 1 });
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x++; });
  w.step();
  let reads = 0;
  const gate = Promise.withResolvers();
  renderer.getArrayBufferAsync = async () => { reads++; await gate.promise; };
  const first = Promise.allSettled([w.sync('P'), w.sync(), w.sync('P', 'P')]);
  gate.reject(Error('copy failed'));
  assert.deepEqual((await first).map(result => result.status), ['rejected', 'rejected', 'rejected']);
  assert.ok(w.hasGpuColumns());
  assert.equal(reads, 1);
  renderer.getArrayBufferAsync = async (_, dest) => { reads++; new Float32Array(dest)[0] = 17; };
  await Promise.all([w.sync(), w.sync('P')]);
  assert.equal(reads, 2);
  assert.equal(w.columns.P.x[0], 17);
  w.dispose();
});

test('completion of an older read cannot publish over a newer GPU write', async () => {
  const { w, renderer } = fixture({ capacity: 1 });
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x++; });
  let version = 0;
  renderer.compute = () => { version++; };
  renderer.getArrayBufferAsync = async (_, dest) => { new Float32Array(dest)[0] = version; };
  w.step();
  const first = w.sync('P');
  w.step();
  await first;
  assert.throws(() => w.columns.P, /GPU/);
  await w.sync('P');
  assert.equal(w.columns.P.x[0], 2);
  w.dispose();
});

for (const action of ['restore', 'reset', 'dispose', 'newer']) test('late copies cannot overwrite ' + action, async () => {
  const { w, renderer } = fixture({ capacity: 1 });
  const original = w.columns.P.x;
  original[0] = 11;
  const save = w.snapshot();
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x++; });
  const gate = Promise.withResolvers();
  let calls = 0;
  renderer.getArrayBufferAsync = async (_, dest) => {
    const n = ++calls;
    if (n === 1) await gate.promise;
    new Float32Array(dest)[0] = 20 + n;
  };
  w.step();
  const older = w.sync();
  if (action === 'restore') w.restore(save);
  else if (action === 'newer') { w.step(); await w.sync(); }
  else w[action]();
  gate.resolve();
  await older;
  assert.equal(original[0], action === 'newer' ? 22 : 11);
  if (action !== 'dispose') w.dispose();
});

test('a synchronous owner can write the live column without a staging copy', async () => {
  const { w, renderer } = fixture({ capacity: 1 });
  const original = w.columns.P.x;
  w.setGpu({ renderer, tsl, readbackWritesNow: () => true });
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x++; });
  renderer.getArrayBufferAsync = async (_, dest) => {
    assert.equal(dest, original.buffer);
    new Float32Array(dest)[0] = 32;
  };
  w.step();
  await w.sync();
  assert.equal(original[0], 32);
  w.dispose();
});

test('a CPU continuation from the old tick cannot edit the restored world', async () => {
  const { w, renderer } = fixture({ capacity: 1 });
  w.columns.P.x[0] = 11;
  const save = w.snapshot(), gate = Promise.withResolvers();
  w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x++; });
  w.system('cpu-x', { target: 'js', writes: ['P'] }, p => { p.x++; });
  renderer.getArrayBufferAsync = async (_, dest) => { await gate.promise; new Float32Array(dest)[0] = 21; };
  const pending = w.step();
  w.restore(save);
  gate.resolve();
  await pending;
  assert.equal(w.columns.P.x[0], 11);
  await w.step();
  assert.equal(w.columns.P.x[0], 22);
  w.dispose();
});

test('explicit auto still tries GPU and uses one dependent read as its completion fence', async () => {
  for (const options of [{}, { autoGpu: true }, { target: 'js' }]) {
    const { w, reads, calls } = fixture({ ...options, native: null });
    w.system('writer', { target: 'auto', writes: ['P', 'Q'] }, (p, q) => { p.x++; q.x++; });
    w.system('reader', { target: 'js', reads: ['P'], rows: true }, () => {});
    await w.step();
    assert.deepEqual(calls, ['gpu']);
    assert.deepEqual(reads, [8192]);
    assert.equal(w.columns.P.x[0], 23);
    assert.equal(w.hasGpuColumns(), true);
    await w.sync('Q', 'Q');
    assert.deepEqual(reads, [8192, 8192]);
    w.dispose();
  }
});

test('pack collection schedules each explicit or auto native candidate once', () => {
  for (const target of ['native', 'auto', 'js']) {
    const events = [];
    const native = { ...nativeTarget, isCollecting: () => true,
      compileSync() { events.push('compile'); return 'fake.dll'; },
      load() { events.push('load'); return 1; }, unload() { events.push('unload'); } };
    const { w } = fixture({ native });
    w.system('move', { target, writes: ['P'] }, p => { p.x += 1; });
    w.dispose();
    assert.deepEqual(events, target === 'native' ? ['compile', 'load', 'unload'] : target === 'auto' ? ['compile'] : []);
  }
});

test('a missing packaged kernel, failed prewarm or failed load never reruns an update', () => {
  for (const mode of ['packed', 'collect', 'load']) {
    const unavailable = () => { throw Error(mode + ' unavailable'); };
    const native = { ...nativeTarget, isCollecting: () => mode === 'collect',
      compileSync: mode === 'collect' ? unavailable : () => assert.fail('blocking compile'),
      compileAsync: mode === 'load' ? (_, ready) => { ready(null, 'test'); return { cancel() {} }; } : unavailable,
      load: unavailable };
    const { w, calls } = fixture({ native });
    w.system('move', { writes: ['P'] }, p => { p.x += 1; });
    for (let i = 0; i < 10; ++i) assert.equal(w.step(), undefined);
    assert.equal(w.columns.P.x[0], 10);
    assert.deepEqual(calls, []);
    const [s] = w.describe().systems;
    assert.equal(s.target, 'js');
    assert.equal(s.auto.excluded.native, mode + ' unavailable');
    w.dispose();
  }
});

test('pinned JS remains synchronous and explicit auto keeps standalone GPU eligibility', async () => {
  const pinned = fixture({ target: 'js', autoGpu: true });
  pinned.w.system('move', { writes: ['P'] }, p => { p.x += 1; });
  assert.equal(pinned.w.step(), undefined);
  assert.deepEqual(pinned.calls, []);
  assert.equal(pinned.w.describe().systems[0].auto, undefined);
  pinned.w.dispose();
  const standalone = fixture({ autoGpu: undefined, native: null });
  standalone.w.system('move', { writes: ['P'] }, p => { p.x += 1; });
  await standalone.w.step();
  assert.deepEqual(standalone.calls, ['gpu']);
  assert.deepEqual(standalone.reads, [4]);
  assert.equal(standalone.w.describe().readbacks, standalone.reads.length);
  standalone.w.dispose();
});

test('overlapping compiled reads and writes still synchronize before execution', async () => {
  for (const writes of [false, true]) {
    const { w, reads } = fixture();
    w.system('gpu-x', { target: 'gpu', writes: ['P'] }, p => { p.x += 1; });
    if (writes) w.system('js-y', { target: 'js', writes: ['P'] }, p => { p.y = 11; });
    else w.system('js-x', { target: 'js', reads: ['P'], writes: ['Q'] }, (q, p) => { q.x = p.x; });
    await w.step();
    assert.deepEqual(reads, [8192]);
    assert.equal(w.columns.P.x[0], 23);
    if (writes) assert.equal(w.columns.P.y[0], 11);
    else assert.equal(w.columns.Q.x[0], 23);
    w.dispose();
  }
});
