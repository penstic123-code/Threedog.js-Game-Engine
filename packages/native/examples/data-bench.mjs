import { performance } from 'node:perf_hooks';
import { createWorld } from '../src/data/index.js';

const quick = process.argv.includes('--quick');
const N = quick ? 100000 : 1000000;
const TICKS = 300;
const TICK_RATE = 30;
const dt = 1 / TICK_RATE;

const stepFn = (p, v, dt) => {
  const dx = p.x;
  const dy = p.y;
  const dz = p.z;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz + 1.0);
  const inv = 1.0 / dist;
  v.x -= dx * inv * 0.5 * dt;
  v.y -= dy * inv * 0.5 * dt;
  v.z -= dz * inv * 0.5 * dt;
  const spd = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  if (spd > 5.0) {
    const scale = 5.0 / spd;
    v.x *= scale;
    v.y *= scale;
    v.z *= scale;
  }
  p.x += v.x * dt;
  p.y += v.y * dt;
  p.z += v.z * dt;
};

function runBench(target) {
  const world = createWorld({ capacity: N, tickRate: TICK_RATE, target });
  world.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
  world.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });

  for (let i = 0; i < N; i++) {
    world.spawn({
      Position: { x: 1.0 + (i % 100) * 0.05, y: ((i % 50) - 25) * 0.1, z: ((i % 40) - 20) * 0.1 },
      Velocity: { x: 2.0 + (i / (N - 1)) * 4.0, y: 0.5, z: -0.3 },
    });
  }

  const sys = world.system('orbit_clamp', { reads: [], writes: ['Position', 'Velocity'] }, stepFn);
  const actualTarget = world.describe().systems[0].target;

  const t0 = performance.now();
  for (let t = 0; t < TICKS; t++) world.step(dt);
  const elapsed = performance.now() - t0;

  const xs = world.columns.Position.x;
  let sum = 0, min = Infinity, max = -Infinity;
  for (let i = 0; i < N; i++) {
    const x = xs[i];
    sum += x;
    if (x < min) min = x;
    if (x > max) max = x;
  }
  sys.remove();
  return { target: actualTarget, elapsed, mean: sum / N, min, max };
}

const js = runBench('js');
const nat = runBench('native');
const speedup = js.elapsed / nat.elapsed;
const relDiff = Math.abs(js.mean - nat.mean) / Math.max(Math.abs(js.mean), 1e-9);

console.log(`bench: entities=${N} ticks=${TICKS} quick=${quick}`);
console.log(`js:     ${js.elapsed.toFixed(2)}ms (${(js.elapsed / TICKS).toFixed(3)}ms/tick) Position.x mean=${js.mean.toFixed(4)} min=${js.min.toFixed(4)} max=${js.max.toFixed(4)}`);
console.log(`native: ${nat.elapsed.toFixed(2)}ms (${(nat.elapsed / TICKS).toFixed(3)}ms/tick) Position.x mean=${nat.mean.toFixed(4)} min=${nat.min.toFixed(4)} max=${nat.max.toFixed(4)}`);
console.log(`speedup=${speedup.toFixed(2)}x relMeanDiff=${relDiff.toExponential(3)}`);

if (relDiff >= 1e-3) {
  console.error(`FAIL: relative mean diff ${relDiff} >= 1e-3`);
  process.exit(1);
}
