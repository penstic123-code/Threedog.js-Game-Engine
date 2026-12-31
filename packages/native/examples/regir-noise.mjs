#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// ReSTIR 的单帧噪点：manylights（种子固定）在 high 档跑，读回 restir.radiance（重建降噪之前、没有时域历史，
// 网格关时是 init 的 RIS 加一次空域合并；网格开时没有历史的像素着色的是 temporal pass 用网格候选建的当帧储层，不经空域合并，src/restir.js），对同一帧 `restir: 'reference'`（逐盏灯暴力求和、每盏一条阴影光线）求相对 MSE：
// MSE / 参考图均值²，按 RGB 三通道平均。除以均值²后不同灯数的数字可以放在一起比。
// 跑 K 帧（--frames，默认 16），每帧之前 restir.reset()，所以每帧都是「没有时域历史的第 1 帧」，只是随机数（按帧号）
// 和相机抖动不同；参考图跑同样的 K 帧，抖动一一对上。报每帧的数字和 K 帧平均：误差大部分来自少数亮点
// （8 个候选全落在灯的作用距离外的像素是黑的，抽中的又被 W 放大），单帧的估计本身就抖得厉害（50000 盏 8 候选时逐帧在 77–458 之间），16 帧平均的标准误差约 8%（1024 盏）到 18%（50000 盏）。
// 另报去掉误差最大的 0.1% 像素后的相对 MSE，看主体的噪点（只作参考，目标按完整的相对 MSE 定）。
//
// 五组（docs/plans/done/2026-12-05-r4-regir-design.md 第 0、2 步）：
//   a   1024 盏、每像素 8 个候选、ReGIR 网格关
//   a'  1024 盏、8 个候选、网格强制开（regir: 'on'）
//   b   50000 盏、8 个候选、网格关
//   b'  50000 盏、8 个候选、网格开（auto：超过 REGIR_MIN_LIGHTS 盏就开）
//   c   50000 盏、64 个候选、网格关（restir.setCandidates，只为看候选数是不是瓶颈；--skip-c 跳过）
// 网格的验收目标是第 0 步定死的数字（下面 TARGET_*），不随这次运行的 a、b、c 变；a、b、c 照跑，作同一次运行里的对照。
// 每组和每张参考图各在一个子进程里跑（灯数不同就是不同的场景和引擎），子进程把线性辐射度写成 float32 文件，父进程比。
// 用法：node examples/regir-noise.mjs [--size WxH]（默认 960x540，高档的渲染分辨率是它乘 DLSS 的比例）[--frames K] [--skip-c]
// 目标的 5% 余量比 16 帧的标准误差小，验收用 --frames 64 左右。
import { spawnSync } from 'node:child_process';
import { exposureToEv100 } from '../../engine/render/units.js';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'out', 'regir-noise');
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const size = arg('--size', '960x540');
const K = +arg('--frames', '16');
// 第 0 步按当时的 (a)(b)(c) 推出来、定死的目标：50000 盏开网格 <= (b + c) / 2，1024 盏强制开网格 <= 1.05 a
if (!Number.isSafeInteger(K) || K < 1) throw new Error('expected a positive integer --frames');
const TARGET_50K = 117.3, TARGET_1K = 163.8;

if (process.argv.includes('--child')) {
  // 子进程：--lights N --cand C --mode restir|reference --regir auto|on|off --out <file>
  const [width, height] = size.split('x').map(Number);
  const lights = +arg('--lights'), cand = +arg('--cand', '8'), mode = arg('--mode', 'restir'), out = arg('--out'), regir = arg('--regir', 'off');
  await import('../src/register.js');
  const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
  const { runFrames } = await import('../src/scripted.js');
  const { build } = await import('../scene/manylights.js');
  const { scene, camera } = build({ lights });
  // 固定曝光：曝光不进 radiance，但自动曝光按墙钟收敛，固定掉省得两次运行的管线状态有差别
  const engine = standaloneQuality({ headless: true, lights: false, width, height, quality: { preset: 'high', rt: true, restir: mode === 'reference' ? 'reference' : 'on', regir, exposure: { ev100: exposureToEv100(1) } } });
  try {
    if (await startRays(engine)) await measure();
  } finally { await engine.dispose(); }
  process.exit(0);

  async function measure() {
    engine.scene = scene; engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    const restir = engine.quality.restir;
    if (!restir) throw new Error(`ReSTIR missing on ray path: ${engine.quality.restirWhy}`);
    restir.setCandidates(cand);
    let d, frames = [];
    for (let f = 0; f < K; f++) {
      restir.reset();   // 没有时域历史：每帧都按第 1 帧算
      await runFrames(engine, 1);
      d = restir.describe();
      if (d.frames !== f + 1) throw new Error(`regir-noise: ReSTIR ran ${d.frames} frames, expected ${f + 1}`);
      const [w, h] = d.renderSize;
      const half = await engine.renderer.backend.copyTextureToBuffer(restir.radiance, 0, 0, w, h);
      if (!(w > 0 && h > 0 && half instanceof Uint16Array && half.length === w * h * 4)) throw new Error('invalid ReSTIR readback');
      const rgb = new Float32Array(w * h * 3);
      for (let k = 0; k < w * h; k++) for (let c = 0; c < 3; c++) rgb[k * 3 + c] = halfToFloat(half[k * 4 + c]);
      frames.push(rgb);
    }
    const all = new Float32Array(frames.reduce((n, a) => n + a.length, 0));
    frames.forEach((a, k) => all.set(a, k * a.length));
    writeFileSync(out, Buffer.from(all.buffer));
    const g = engine.quality.describe().regir;
    if ((regir !== 'off') !== g.on) throw new Error(`regir-noise: grid ${g.on ? 'on' : 'off'} (${g.why}), asked ${regir}`);
    console.log(JSON.stringify({ w: d.renderSize[0], h: d.renderSize[1], frames: K, lights: d.lights, candidates: d.candidates, mode: d.mode, regir: g.on ? `on (${g.slots} slots, cell ${g.cellSize} m)` : 'off' }));
  }
}

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

mkdirSync(outDir, { recursive: true });
function run(name, lights, cand, mode, regir = 'off') {
  const out = join(outDir, `${name}.f32`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', '--size', size, '--frames', String(K), '--lights', String(lights), '--cand', String(cand), '--mode', mode, '--regir', regir, '--out', out],
    { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); throw new Error(`regir-noise: ${name} failed (exit ${r.status})`); }
  const lines = r.stdout.split(/\r?\n/);   // 退出时 DLSS 运行库可能往 stdout 打几行，只认自己那两种行
  const skip = lines.find(l => l.startsWith('skip:'));
  if (skip) { console.log(skip); process.exit(0); }
  const info = JSON.parse(lines.find(l => l.startsWith('{')));
  console.log(`  ${name}: ${info.lights} lights, ${info.candidates} candidates, ${info.mode}, grid ${info.regir}, ${info.w}x${info.h} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  const b = readFileSync(out), all = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4), per = info.w * info.h * 3;
  if (info.frames !== K || !per || b.byteLength !== per * K * 4) throw new Error('regir-noise: invalid frame size');
  return { ...info, rgb: Array.from({ length: info.frames }, (_, k) => all.subarray(k * per, (k + 1) * per)) };
}

// 每帧一个相对 MSE，加上去掉误差最大 0.1% 像素（按三通道平方误差之和排）后的值和图像均值比（看有没有明显的偏差）
function relMSE(img, ref) {
  if (img.w !== ref.w || img.h !== ref.h || img.frames !== ref.frames) throw new Error('regir-noise: sizes differ');
  const per = img.rgb.map((x, f) => {
    const r = ref.rgb[f], px = x.length / 3, e = new Float64Array(px);
    let se = 0, sum = 0, sumX = 0;
    for (let k = 0; k < px; k++) {
      let s = 0;
      for (let c = 0; c < 3; c++) { const d = x[k * 3 + c] - r[k * 3 + c]; s += d * d; sum += r[k * 3 + c]; sumX += x[k * 3 + c]; }
      e[k] = s; se += s;
    }
    const n = x.length, mean = sum / n;
    if (!(mean > 0 && Number.isFinite(mean) && Number.isFinite(se))) throw new Error('regir-noise: empty reference or invalid radiance');
    e.sort();
    let top = 0;
    for (let k = px - Math.ceil(px * 0.001); k < px; k++) top += e[k];
    return { relMSE: se / n / (mean * mean), robust: (se - top) / n / (mean * mean), mean, ratio: sumX / sum };
  });
  const avg = key => per.reduce((s, p) => s + p[key], 0) / per.length;
  return { per, relMSE: avg('relMSE'), robust: avg('robust'), mean: avg('mean'), ratio: avg('ratio') };
}
const show = (name, m) => console.log(`relMSE ${name}: ${m.relMSE.toFixed(3)} (frames ${m.per.map(p => p.relMSE.toFixed(1)).join(' / ')}; without the worst 0.1% pixels ${m.robust.toFixed(3)}; image mean / reference mean ${m.ratio.toFixed(3)}; reference mean ${m.mean.toExponential(3)})`);

console.log(`regir-noise: manylights high, ${K} history-free frames, ${size}`);
const ref1k = run('ref-1024', 1024, 8, 'reference');
const a = relMSE(run('a-1024-c8', 1024, 8, 'restir'), ref1k);
const a2 = relMSE(run('a2-1024-c8-regir', 1024, 8, 'restir', 'on'), ref1k);
const ref50k = run('ref-50000', 50000, 8, 'reference');
const b = relMSE(run('b-50000-c8', 50000, 8, 'restir'), ref50k);
const b2 = relMSE(run('b2-50000-c8-regir', 50000, 8, 'restir', 'auto'), ref50k);
const c = process.argv.includes('--skip-c') ? null : relMSE(run('c-50000-c64', 50000, 64, 'restir'), ref50k);
show('(a) 1024 lights, 8 cand, grid off', a);
show("(a') 1024 lights, 8 cand, grid on", a2);
show('(b) 50000 lights, 8 cand, grid off', b);
show("(b') 50000 lights, 8 cand, grid on", b2);
if (c) show('(c) 50000 lights, 64 cand, grid off', c);
const verdict = (v, t) => `${v.toFixed(3)} ${v <= t ? '<=' : '>'} ${t} ${v <= t ? 'PASS' : 'FAIL'}`;
console.log(`target (step 0, fixed): 50000 lights grid on ${verdict(b2.relMSE, TARGET_50K)}; 1024 lights grid on ${verdict(a2.relMSE, TARGET_1K)}`);
console.log(`this run: b'/b ${(b2.relMSE / b.relMSE).toFixed(3)}, a'/a ${(a2.relMSE / a.relMSE).toFixed(3)}${c ? `, (b + c) / 2 = ${((b.relMSE + c.relMSE) / 2).toFixed(3)}` : ''}`);
if (!(b2.relMSE <= TARGET_50K && a2.relMSE <= TARGET_1K)) process.exitCode = 1;
