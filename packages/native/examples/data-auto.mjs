// target 'auto' without a GPU: the system picks js or native by measurement and reports why (world.describe().systems[i].auto).
import { pathToFileURL } from 'node:url';
import { createWorld } from '../src/data/index.js';

const move = (p, v, dt) => { p.x += v.x * dt; p.y += v.y * dt; p.z += v.z * dt; };
// arithmetic-heavy: the case where a GPU beats the CPU threads (the plain move above is memory-bound, native AVX2 keeps up)
const wave = (v, w) => { let a = v.x; for (let k = 0; k < 64; k++) a = Math.sin(a) * Math.cos(a + k) + a * 0.5; w.x = a; };
const spin = (p) => { let i = 0; while (i < 3) { p.x += 1; i++; } };

// Steps until every auto system is pinned (native compiles in the background, the old target keeps running meanwhile).
export async function settle(world, { gpuAwait = true, max = 4000 } = {}) {
  for (let t = 0; t < max; t++) {
    const r = world.step(1 / 30);
    if (r && gpuAwait) await r;
    if (world.describe().systems.every(s => !s.auto || s.auto.state === 'pinned')) return t + 1;
    await new Promise(res => setTimeout(res, 2)); // give the async native compile time to finish
  }
  throw new Error('auto: evaluation did not finish');
}

export function build(n, gpu = null) {
  const world = createWorld({ capacity: n, tickRate: 30 }); // target defaults to 'auto'
  if (gpu) world.setGpu(gpu);
  world.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
  world.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });
  world.define.component('Wave', { x: 'f32' });
  world.define.component('Spin', { x: 'f32' }); // own component: sharing Position with a CPU-only system would force a GPU<->CPU copy every tick
  for (let i = 0; i < n; i++) world.spawn({ Position: {}, Spin: {}, Wave: {}, Velocity: { x: 1, y: 0.5, z: 0.25 } });
  world.system('move', { reads: ['Velocity'], writes: ['Position'] }, move);
  world.system('wave', { reads: ['Velocity'], writes: ['Wave'] }, wave);
  world.system('spin', { reads: [], writes: ['Spin'] }, spin); // while loop: cannot compile
  return world;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const n of [100, 200000]) {
    const world = build(n);
    const ticks = await settle(world);
    const sys = Object.fromEntries(world.describe().systems.map(s => [s.name, s]));
    console.log(`auto n=${n}: settled after ${ticks} ticks`);
    console.log(JSON.stringify(world.describe().systems, null, 1));
    if (sys.spin.target !== 'js' || !/unbounded loops/.test(sys.spin.nativeReason)) throw new Error('auto: while system must stay js with its reason');
    if (n === 100 && sys.move.target !== 'js') throw new Error('auto: 100 entities must pick js');
    if (n === 200000 && !sys.wave.auto.candidates.js) throw new Error('auto: wave must be measured');
    if (n === 200000 && !sys.move.auto.candidates.js) throw new Error('auto: 200000 entities must be measured');
    if (n === 200000 && !sys.wave.auto.candidates.js) throw new Error('auto: wave must be measured');
    if (n === 200000 && !sys.move.auto.candidates.native && !sys.move.auto.excluded.native) throw new Error('auto: native must be measured or excluded with a reason');
  }
}
