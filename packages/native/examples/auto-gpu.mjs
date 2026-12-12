// target 'auto' with a GPU: 100 entities stay on js, 1,000,000 move the arithmetic-heavy system to the GPU, a while-loop system stays on js with its reason.
import '../src/register.js';
import { build, settle } from './data-auto.mjs';
const TSL = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
try {
  for (const n of [100, 1000000]) {
    const world = build(n, { renderer, tsl: TSL });
    const ticks = await settle(world);
    const sys = Object.fromEntries(world.describe().systems.map(s => [s.name, s]));
    console.log(`auto-gpu n=${n}: settled after ${ticks} ticks, move -> ${sys.move.target}, wave -> ${sys.wave.target}, spin -> ${sys.spin.target}`);
    console.log(`  move: ${sys.move.auto.why}`);
    console.log(`  wave: ${sys.wave.auto.why}`);
    console.log(`  spin: ${sys.spin.nativeReason}`);
    const want = n === 100 ? 'js' : 'gpu';
    // the memory-bound move may legitimately stay on native; the arithmetic-heavy wave must go to the GPU at 1M
    if (sys.wave.target !== want) throw new Error(`auto-gpu: ${n} entities expected ${want} for wave, got ${sys.wave.target}`);
    if (sys.spin.target !== 'js' || !sys.spin.nativeReason) throw new Error('auto-gpu: while system must stay js with its reason');
    world.dispose();
  }
} finally {
  await renderer.dispose();
}
