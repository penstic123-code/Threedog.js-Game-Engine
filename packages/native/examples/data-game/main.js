#!/usr/bin/env node
// 最小的 data world 原生 system 游戏：用来验证打包后玩家机（无 MSVC）照样跑原生 system。
//   node examples/data-game/main.js --headless --frames 30      -> 打印 checksum（开发运行与包内运行必须相同）
import '../../src/register.js';
import { createWorld } from '../../src/data/index.js';

const args = process.argv.slice(2);
const i = args.indexOf('--frames');
const frames = i >= 0 ? Number(args[i + 1]) : 30;
const N = 2000;

const world = createWorld({ capacity: N, target: 'native', seed: 7 });
world.define.component('P', { x: 'f32', v: 'f32', h: 'u32' });
for (let k = 0; k < N; k++) world.spawn({ P: { x: k * 0.01, v: 1 + (k % 5), h: k + 1 } });
const sys = world.system('drift', { reads: [], writes: ['P'], target: 'native', params: { g: 9.8 } }, (P, dt) => {
  P.v = P.v - g * dt * 0.1;
  P.x = P.x + P.v * dt;
  P.h = (P.h * 1664525 + 1013904223) >>> 0;
});
await sys.ready;
const info = world.describe().systems[0];
for (let t = 0; t < frames; t++) { const p = world.step(1 / 30); if (p) await p; }
let sum = 0, hs = 0;
for (let k = 0; k < N; k++) { sum += world.columns.P.x[k]; hs = (hs ^ world.columns.P.h[k]) >>> 0; }
console.log(`data-game target=${info.target} frames=${frames} sumX=${sum.toFixed(4)} hashXor=${hs}`);
