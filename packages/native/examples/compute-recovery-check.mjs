// Native graph stack, submitted prefixes and successful retry. Run after rebuilding the addon.
import assert from 'node:assert/strict';
import '../src/register.js';
import { createWorld } from '../src/data/index.js';
const { Fn, instancedArray, instanceIndex, uint } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const renderer = await new NativeRenderer({ width: 8, height: 8, warp: process.argv.includes('--warp') }).init();
const backend = renderer.backend;
const output = instancedArray(64, 'uint');
const make = value => Fn(() => { output.element(instanceIndex).assign(uint(value)); })().compute(64, [64]);
const first = make(7), abandoned = make(12), retry = make(83);
const broken = make(90).onInit(() => { throw Error('compute init rejected'); });
const corrupt = make(91).onInit(() => {
  // Submit a valid prefix followed by a corrupt instruction, as at finishCompute.
  const stream = backend._stream;
  stream.reserve(1);
  stream.u32[stream.pos++] = 77;
  stream.pendingGpu = true;
  stream.flush();
});
function verify(value) {
  const result = new Uint32Array(64);
  native.readBuffer(backend.get(output.value).id, 0, result.byteLength, new Uint8Array(result.buffer));
  assert.ok(result.every(x => x === value), `expected ${value}, got ${result[0]}`);
}
try {
  renderer.beginFrame();
  renderer.compute(first);
  verify(7);
  const id = renderer._nodes.nodeFrame.renderId, calls = renderer.info._calls.length;
  for (const [bad, error] of [[broken, /compute init rejected/], [corrupt, /unknown stream opcode/]]) {
    const revision = native.historyRevision();
    assert.throws(() => renderer.compute([abandoned, bad]), error);
    assert.ok(native.historyRevision() > revision);
    assert.equal(renderer.info._calls.length, calls);
    assert.equal(renderer._nodes.nodeFrame.renderId, id);
    assert.equal(backend._stream.pos, 0);
    const depth = native.beginNode('after aborted compute', true);
    native.endNode();
    assert.equal(depth, 1);
    verify(7);
  }
  renderer.beginFrame();
  renderer.compute(retry);
  verify(83);
  // Render effects may skip a missing PSO. Stateful systems must never
  // accept a half-recorded batch or publish writes that did not happen.
  const w = createWorld({ capacity: 64, target: 'gpu' });
  w.setGpu({ renderer, tsl: await import('three/tsl') });
  const resolve = backend._pipelineForUse;
  try {
    w.define.component('P', { x: 'f32' });
    w.spawn({ P: { x: 2 } });
    w.system('advance', { writes: ['P'] }, p => { p.x += 1; });
    w.system('double', { writes: ['P'] }, p => { p.x *= 2; });
    const saved = w.snapshot();
    await w.step();
    let calls = 0;
    backend._pipelineForUse = function (...args) {
      if (++calls % 2 === 0) return undefined;
      return resolve.apply(this, args);
    };
    assert.throws(() => w.step(), /compute.*pipeline/i);
    await w.sync();
    assert.equal(w.columns.P.x[0], 6, 'discard an already decoded prefix, keep the previous GPU value');
    w.restore(saved);
    assert.throws(() => w.step(), /compute.*pipeline/i);
    assert.doesNotThrow(() => w.snapshot(), 'failed dispatch cannot own the restored CPU column');
    assert.equal(w.columns.P.x[0], 2);
    calls = 1;
    assert.doesNotThrow(() => renderer.compute(retry), 'ordinary render work keeps its fault policy');
    delete backend._pipelineForUse;
    await w.step();
    await w.sync();
    assert.equal(w.columns.P.x[0], 6, 'retry after pipeline recovery');
  } finally {
    delete backend._pipelineForUse;
    w.dispose();
  }
  console.log('Native compute recovery checks passed');
} finally {
  await renderer.dispose();
}
