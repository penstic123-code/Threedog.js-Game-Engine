// 3-target ECS system benchmark: js vs native (AVX2 threadpool) vs gpu (three.js TSL compute on NativeBackend).
import '../src/register.js';
import { performance } from 'node:perf_hooks';
import { createWorld } from '../src/data/index.js';
const TSL = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const quick = process.argv.includes('--quick');
const warp = process.argv.includes('--warp');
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

async function runBench(target, gpu = null) {
  const world = createWorld({ capacity: N, tickRate: TICK_RATE, target });
  if (gpu) world.setGpu(gpu);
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
  if (actualTarget !== target) {
    throw new Error(`expected target '${target}', got '${actualTarget}'`);
  }

  const t0 = performance.now();
  let tick0Ms = 0;
  for (let t = 0; t < TICKS; t++) {
    const p = world.step(dt);
    if (p) await p;
    if (t === 0) tick0Ms = performance.now() - t0;
  }
  let elapsed, withSync = null;
  if (gpu) {
    // 4-byte fence readback ensures all 300 GPU dispatches have finished without transferring full columns.
    await gpu.renderer.getArrayBufferAsync(world.gpuColumn('Position', 'x').value, new ArrayBuffer(4), 0, 4);
    elapsed = performance.now() - t0;
    await world.sync('Position');
    withSync = performance.now() - t0;
    await world.sync('Velocity');   // correctness only; keep the one-sync timing comparable
  } else {
    elapsed = performance.now() - t0;
  }

  const xs = world.columns.Position.x;
  let sum = 0, min = Infinity, max = -Infinity;
  for (let i = 0; i < N; i++) {
    const x = xs[i];
    sum += x;
    if (x < min) min = x;
    if (x > max) max = x;
  }
  const samples = [];
  for (const component of ['Position', 'Velocity']) for (const axis of 'xyz') {
    const column = world.columns[component][axis];
    for (let i = 0; i < N; i++) {
      if (!Number.isFinite(column[i])) throw Error(target + ': invalid ' + component + '.' + axis + ' at ' + i);
    }
    for (let j = 0; j <= 64; j++) samples.push(column[Math.floor(j * (N - 1) / 64)]);
  }
  sys.remove();
  world.dispose();
  return { target: actualTarget, elapsed, tick0Ms, withSync, mean: sum / N, min, max, samples };
}

const renderer = await new NativeRenderer({ width: 64, height: 64, warp }).init();
let js, nat, gpu;
try {
  js = await runBench('js');
  nat = await runBench('native');
  // Wake laptop GPU out of P8 idle clocks after CPU-only js/native runs (real games already keep the GPU active).
  {
    const w = createWorld({ capacity: 65536, tickRate: TICK_RATE, target: 'gpu' });
    w.setGpu({ renderer, tsl: TSL });
    w.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
    w.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });
    for (let i = 0; i < 65536; i++) w.spawn({ Position: { x: 1, y: 0, z: 0 }, Velocity: { x: 1, y: 0, z: 0 } });
    const s = w.system('warmup', { reads: [], writes: ['Position', 'Velocity'] }, stepFn);
    for (let i = 0; i < 60; i++) w.step(dt);
    await renderer.getArrayBufferAsync(w.gpuColumn('Position', 'x').value, new ArrayBuffer(4), 0, 4);
    // 渲染图的异步回读节点：不等 GPU，几帧后的 beginFrame 兑现，内容必须跟同步回读一样
    const col = w.gpuColumn('Position', 'x').value;
    let asyncBuf = null;
    renderer.backend.readBufferAsync(col, 0, 64).then(b => { asyncBuf = b; });
    // 等真正兑现而不是数帧数：负载下 GPU 完成的帧数不定；只留 30 s 墙钟防挂死
    for (const deadline = performance.now() + 30000; asyncBuf === null && performance.now() < deadline;) { renderer.beginFrame(); await new Promise(r => setImmediate(r)); }
    const syncBuf = await renderer.getArrayBufferAsync(col, new ArrayBuffer(64), 0, 64);
    if (asyncBuf === null || Buffer.compare(Buffer.from(asyncBuf), Buffer.from(syncBuf)) !== 0) throw new Error('gpu-bench: async readback did not land within 30 s or did not match the sync readback');
    s.remove();
    w.dispose();
  }
  gpu = await runBench('gpu', { renderer, tsl: TSL });
} finally {
  await renderer.dispose();
}

const relNat = Math.abs(js.mean - nat.mean) / Math.max(Math.abs(js.mean), 1e-9);
const relGpu = Math.abs(js.mean - gpu.mean) / Math.max(Math.abs(js.mean), 1e-9);
const gpuSteady = gpu.elapsed - gpu.tick0Ms;

console.log(`gpu-bench: entities=${N} ticks=${TICKS} quick=${quick} adapter=${renderer.backend.adapter}`);
console.log(`js:           ${js.elapsed.toFixed(2)}ms (${(js.elapsed / TICKS).toFixed(3)}ms/tick) Position.x mean=${js.mean.toFixed(4)} min=${js.min.toFixed(4)} max=${js.max.toFixed(4)}`);
console.log(`native:       ${nat.elapsed.toFixed(2)}ms (${(nat.elapsed / TICKS).toFixed(3)}ms/tick) Position.x mean=${nat.mean.toFixed(4)} min=${nat.min.toFixed(4)} max=${nat.max.toFixed(4)} (${(js.elapsed / nat.elapsed).toFixed(2)}x vs js, relDiff=${relNat.toExponential(3)})`);
console.log(`gpu(compute): ${gpu.elapsed.toFixed(2)}ms (${(gpu.elapsed / TICKS).toFixed(3)}ms/tick; tick0=${gpu.tick0Ms.toFixed(1)}ms, steady=${(gpuSteady / (TICKS - 1)).toFixed(3)}ms/tick) Position.x mean=${gpu.mean.toFixed(4)} min=${gpu.min.toFixed(4)} max=${gpu.max.toFixed(4)} (${(js.elapsed / gpu.elapsed).toFixed(2)}x vs js, ${(nat.elapsed / gpu.elapsed).toFixed(2)}x vs native, relDiff=${relGpu.toExponential(3)})`);
console.log(`gpu(+1 sync): ${gpu.withSync.toFixed(2)}ms (${(gpu.withSync / TICKS).toFixed(3)}ms/tick) (${(js.elapsed / gpu.withSync).toFixed(2)}x vs js, ${(nat.elapsed / gpu.withSync).toFixed(2)}x vs native)`);

for (const result of [nat, gpu]) {
  const worst = Math.max(...js.samples.map((v, i) => Math.abs(result.samples[i] - v) / Math.max(1, Math.abs(v))));
  console.log(result.target + ': worst scaled field error ' + worst);
  if (!(worst < 1e-3)) throw Error(result.target + ': sampled fields diverged');
}
if (!(relNat < 1e-3 && relGpu < 1e-3)) {
  console.error(`FAIL: relative mean diff exceeded 1e-3 (native=${relNat}, gpu=${relGpu})`);
  process.exit(1);
}
