import assert from 'node:assert/strict';
import test from 'node:test';
import * as tsl from 'three/tsl';
import { WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu';
import { createWorld } from '../core/data/world.js';
import { compileSystem } from '../core/data/compile.js';

function setup(renderer, nodes = tsl) {
  const world = createWorld({ capacity: 4, compile: compileSystem, target: 'js' });
  world.setGpu({ renderer, tsl: nodes });
  world.define.component('P', { x: 'f32', n: 'f32' });
  world.spawn({ P: { x: 1 } });
  return world;
}

test('a minified else-if sequence builds WGSL in the else branch', () => {
  // Build the real TSL graph on the CPU. No device or renderer initialization.
  const renderer = new WebGPURenderer({ canvas: { width: 4, height: 4 } });
  renderer.hasFeature = () => false;
  let shader;
  renderer.compute = node => {
    const builder = new WGSLNodeBuilder(node, renderer);
    builder.compute = node;
    shader = builder.build().computeShader;
  };
  const world = setup(renderer);
  world.system('sequence', { writes: ['P'], target: 'gpu' }, p => {
    if (p.x > 0) p.x = 5;
    // eslint-disable-next-line no-sequences
    else if (p.n++, p.n > 1) p.x = 3;
    else p.x = 2;
  });
  try {
    world.step();
    assert.match(shader, /else\s*\{[^{}]*\+ 1\.0[^{}]*if [^{}]*> 1\.0/s);
  } finally { world.dispose(); }
});

test('reset does not let an old GPU readback step the replacement scene', async () => {
  const read = Promise.withResolvers();
  const world = setup({ compute() {}, getArrayBufferAsync: () => read.promise });
  world.system('write', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  world.system('read', { reads: ['P'], rows: true }, () => {});
  const pending = world.step();
  assert.equal(world.describe().readbacks, 1);
  world.reset();
  let calls = 0;
  world.spawn();
  for (const name of ['a', 'b']) world.system(name, { rows: true }, () => { calls++; });
  world.step();
  assert.equal(calls, 2);
  read.resolve();
  await pending;
  assert.equal(calls, 2);
  world.dispose();
});

test('a rejected batch cannot replace restored CPU columns with a stale device copy', async () => {
  let fail = false, value = 2;
  const world = setup({
    compute() { if (fail) throw Error('decoder rejected'); },
    getArrayBufferAsync(_attr, dest) { new Float32Array(dest)[0] = value; },
  });
  world.system('increment', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  assert.equal(world.step(), undefined);
  await world.sync();
  const snap = world.snapshot();
  snap.entities[0].components.P.x = 99;
  world.restore(snap);
  fail = true;
  assert.throws(() => world.step(), /decoder rejected/);
  await world.sync();
  assert.equal(world.columns.P.x[0], 99);
  assert.equal(world.describe().readbacks, 1);
  fail = false; value = 100;
  assert.equal(world.step(), undefined);
  await world.sync();
  assert.equal(world.columns.P.x[0], 100);
  world.dispose();
});

test('a failed GPU batch retains prior GPU writes and shares their in-flight readback', async () => {
  const read = Promise.withResolvers();
  const world = setup({
    compute(nodes) { if (Array.isArray(nodes)) throw Error('batch rejected'); },
    getArrayBufferAsync(_attr, dest) { new Float32Array(dest)[0] = 42; return read.promise; },
  });
  world.system('first', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  world.step();
  const before = world.sync();
  world.system('second', { writes: ['P'], target: 'gpu' }, p => { p.n++; });
  assert.throws(() => world.step(), /batch rejected/);
  assert.equal(world.hasGpuColumns(), true);
  const after = world.sync();
  read.resolve();
  await Promise.all([before, after]);
  assert.equal(world.describe().readbacks, 1);
  assert.equal(world.columns.P.x[0], 42);
  assert.equal(world.columns.P.n[0], 0);
  world.dispose();
});

test('an asynchronous renderer must accept the batch before CPU consumers run or sync reads', async () => {
  let batch = Promise.withResolvers(), reads = 0, calls = 0;
  const world = setup({
    compute() { return batch.promise; },
    getArrayBufferAsync(_attr, dest) { ++reads; new Float32Array(dest)[0] = 23; },
  });
  world.system('write', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  world.system('read', { reads: ['P'], rows: true }, () => { ++calls; });
  const failed = world.step();
  const waiting = world.sync();
  assert.throws(() => world.snapshot(), { code: 'data-world-gpu' });
  assert.throws(() => world.columns.P.x, { code: 'data-world-gpu' });
  assert.throws(() => world.spawn({ P: { x: 77 } }), { code: 'data-world-gpu' });
  assert.deepEqual([reads, calls], [0, 0]);
  batch.reject(Error('initialization failed'));
  await Promise.all([assert.rejects(failed, /initialization failed/), assert.rejects(waiting, /initialization failed/)]);
  assert.equal(world.columns.P.x[0], 1);
  const snapshot = world.snapshot();
  batch = Promise.withResolvers();
  const old = world.step();
  world.restore(snapshot);
  batch.resolve();
  await old;
  assert.equal(world.hasGpuColumns(), false);
  assert.deepEqual([reads, calls], [0, 0]);
  batch = Promise.withResolvers();
  const retry = world.step();
  batch.resolve();
  await retry;
  assert.deepEqual([reads, calls, world.columns.P.x[0]], [1, 1, 23]);
  world.dispose();
});

test('a queued async dispatch waits for the preceding CPU consumer before starting again', async () => {
  const first = Promise.withResolvers(), events = [];
  const world = setup({
    compute() { events.push('gpu'); return events.length === 1 ? first.promise : Promise.resolve(); },
    getArrayBufferAsync(_attr, dest) { events.push('sync'); new Float32Array(dest)[0] = 13; },
  });
  world.system('write', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  world.system('read', { reads: ['P'], rows: true }, () => { events.push('cpu'); });
  const a = world.step(), b = world.step();
  assert.deepEqual(events, ['gpu']);
  first.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(events, ['gpu', 'sync', 'cpu', 'gpu', 'sync', 'cpu']);
  world.dispose();
});

test('sync of independent CPU columns does not wait for an unrelated GPU dispatch', async () => {
  const batch = Promise.withResolvers();
  const world = setup({ compute() { return batch.promise; } });
  world.define.component('Q', { n: 'f32' });
  world.system('write', { writes: ['P'], target: 'gpu' }, p => { p.x++; });
  const pending = world.step();
  let synced = false;
  const independent = world.sync('Q').then(() => { synced = true; });
  await Promise.resolve();
  const immediate = synced;
  batch.resolve();
  await Promise.all([independent, pending]);
  assert.equal(immediate, true);
  world.dispose();
});

test('one failed GPU release does not interrupt reset or leak remaining columns', t => {
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  const world = setup({}, {
    instancedArray: () => ({ value: { dispose() {
      if (++calls === 1) throw Error('injected release failure');
    } } }),
  });
  world.gpuColumn('P', 'x');
  world.gpuColumn('P', 'n');
  world.reset();
  assert.equal(calls, 2);
  assert.equal(world.count, 0);
  assert.equal(world.spawn(), 0);
  world.dispose();
  assert.equal(calls, 2);
});
