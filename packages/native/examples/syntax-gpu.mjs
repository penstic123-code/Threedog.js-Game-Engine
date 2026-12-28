// data world syntax subset on all three targets: the same system on js / native / gpu must agree (see examples/data-syntax.mjs).
import '../src/register.js';
import { runSyntax, compareSyntax, runSemantics, compareSemantics } from './data-syntax.mjs';
const TSL = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
try {
  const { createWorld } = await import('../src/data/index.js');
  const world = createWorld({ capacity: 4, target: 'gpu' });
  world.setGpu({ renderer, tsl: TSL });
  try {
    world.define.component('C', { idle: 'f32', x: 'f32', y: 'f32' });
    world.spawn({ C: { idle: 5, x: 2, y: 3 } });
    world.gpuColumn('C', 'idle'); // A node can exist without ever being bound.
    world.system('writeX', { writes: ['C'] }, c => { c.x++; });
    world.system('writeY', { writes: ['C'] }, c => { c.y += 2; });
    await world.step(1 / 60);
    await world.sync();
    const { idle, x, y } = world.columns.C;
    if (idle[0] !== 5 || x[0] !== 3 || y[0] !== 5) throw new Error('partial GPU writes did not round-trip');
    console.log('ok   partial GPU writes, unbound first column');
  } finally { world.dispose(); }
  const js = await runSyntax('js');
  compareSyntax(js, await runSyntax('native'), 'js vs native');
  compareSyntax(js, await runSyntax('gpu', { renderer, tsl: TSL }), 'js vs gpu');
  const semJs = await runSemantics('js');
  compareSemantics(semJs, await runSemantics('native'), 'js vs native');
  compareSemantics(semJs, await runSemantics('gpu', { renderer, tsl: TSL }), 'js vs gpu');
} finally {
  await renderer.dispose();
}
