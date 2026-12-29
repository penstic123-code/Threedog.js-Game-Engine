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
