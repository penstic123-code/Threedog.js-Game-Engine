#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// ReSTIR 空域复用的两种模式在薄墙场景（scene/restir-leak.js）上的误差和耗时：biased（默认）和 unbiased（Quality restirSpatial，src/restir.js tsl_rsSpatial）。
// 每组从没有历史开始连跑 F 帧（--frames，默认 8），读回第 F 帧的 restir.radiance（重建降噪之前），对同一帧的 `restir: 'reference'`
// （逐盏灯暴力求和、每盏一条阴影光线）求相对 MSE：MSE / 参考图均值²，三通道平均。
// 另报墙两侧 40 px 宽条带里的「图像均值 / 参考均值」：biased 把墙对面的邻居也算进归一化，墙边会偏暗，unbiased 只数能看见所选灯的邻居。
// 检查：unbiased 的相对 MSE 小于 biased；describe().restir.spatial 是要的模式。耗时：再跑 --timing 帧（默认 40），取 restir.spatial 这个 pass 的 GPU 毫秒中位数。
// 每组和参考图各在一个子进程里跑，子进程把线性辐射度写成 float32 文件，父进程比。
// 用法：node examples/restir-leak.mjs [--size WxH]（默认 960x540，high 档的渲染分辨率是它乘 DLSS 的比例）[--frames F] [--timing T]
import { spawnSync } from 'node:child_process';
import { exposureToEv100 } from '../../engine/render/units.js';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'out', 'restir-leak');
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const size = arg('--size', '960x540');
const F = +arg('--frames', '8');
const T = +arg('--timing', '40');

if (process.argv.includes('--child')) {
  // 子进程：--mode reference|biased|unbiased --out <file>
  const [width, height] = size.split('x').map(Number);
  const mode = arg('--mode'), out = arg('--out');
  await import('../src/register.js');
  const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
  const { runFrames } = await import('../src/scripted.js');
  const { build } = await import('../scene/restir-leak.js');
  const { scene, camera } = build();
  const ref = mode === 'reference';
  const engine = standaloneQuality({ headless: true, lights: false, width, height, quality: { preset: 'high', rt: true, restir: ref ? 'reference' : 'on', restirSpatial: ref ? 'biased' : mode, exposure: { ev100: exposureToEv100(1) } } });
  try {
    if (await startRays(engine)) await measure();
  } finally { await engine.dispose(); }
  process.exit(0);

  async function measure() {
    engine.scene = scene; engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    const restir = engine.quality.restir;
    if (!restir) throw new Error(`ReSTIR missing on ray path: ${engine.quality.restirWhy}`);
    await runFrames(engine, F);
    const d = engine.quality.describe().restir;
    if (d.frames !== F) throw new Error(`restir-leak: ReSTIR ran ${d.frames} frames, expected ${F}`);
    if (!ref && d.spatial !== mode) throw new Error(`restir-leak: describe().restir.spatial is ${d.spatial}, asked ${mode}`);
    const [w, h] = d.renderSize;
    const half = await engine.renderer.backend.copyTextureToBuffer(restir.radiance, 0, 0, w, h);
    if (!(w > 0 && h > 0 && half instanceof Uint16Array && half.length === w * h * 4)) throw new Error('invalid ReSTIR readback');
    const rgb = new Float32Array(w * h * 3);
    for (let k = 0; k < w * h; k++) for (let c = 0; c < 3; c++) rgb[k * 3 + c] = halfToFloat(half[k * 4 + c]);
    writeFileSync(out, Buffer.from(rgb.buffer));
    const ms = [];
    for (let k = 0; k < T; k++) {
      await runFrames(engine, 1);
      const p = (engine.renderer.frame.describe().passes || []).find(n => n.name === 'restir.spatial');
      if (p?.gpuMs != null) ms.push(p.gpuMs);
    }
    ms.sort((a, b) => a - b);
    console.log(JSON.stringify({ w, h, spatial: d.spatial, mode: d.mode, lights: d.lights, spatialMs: ms.length ? ms[ms.length >> 1] : null }));
  }
}

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

mkdirSync(outDir, { recursive: true });
function run(mode) {
  const out = join(outDir, `${mode}.f32`);
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', '--size', size, '--frames', String(F), '--timing', String(T), '--mode', mode, '--out', out], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); throw new Error(`restir-leak: ${mode} failed (exit ${r.status})`); }
  const lines = r.stdout.split(/\r?\n/);   // 退出时 DLSS 运行库可能往 stdout 打几行，只认自己那两种行
  const skip = lines.find(l => l.startsWith('skip:'));
  if (skip) { console.log(skip); process.exit(0); }
  const info = JSON.parse(lines.find(l => l.startsWith('{')));
  const b = readFileSync(out);
  return { ...info, rgb: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) };
}

// 相对 MSE；墙边条带：墙在画面正中（相机在墙的延长线上），取中线两侧各 40 px、去掉墙本身的 4 px
function compare(img, ref) {
  const { w, h } = ref, x = img.rgb, r = ref.rgb;
  let se = 0, sum = 0, bandX = 0, bandR = 0;
  for (let y = 0; y < h; y++) for (let px = 0; px < w; px++) {
    const k = (y * w + px) * 3, off = Math.abs(px + 0.5 - w / 2), band = off > 4 && off < 44;
    for (let c = 0; c < 3; c++) {
      const d = x[k + c] - r[k + c]; se += d * d; sum += r[k + c];
      if (band) { bandX += x[k + c]; bandR += r[k + c]; }
    }
  }
  const mean = sum / x.length;
  return { relMSE: se / x.length / (mean * mean), band: bandX / bandR };
}

console.log(`restir-leak: thin wall, frame ${F} with history, ${size}`);
const ref = run('reference'), biased = run('biased'), unbiased = run('unbiased');
const b = compare(biased, ref), u = compare(unbiased, ref);
const ms = v => (v == null ? 'n/a' : `${v.toFixed(3)} ms`);
console.log(`  biased:   relMSE ${b.relMSE.toFixed(4)}, wall band mean / reference ${b.band.toFixed(3)}, restir.spatial ${ms(biased.spatialMs)} (${biased.w}x${biased.h})`);
console.log(`  unbiased: relMSE ${u.relMSE.toFixed(4)}, wall band mean / reference ${u.band.toFixed(3)}, restir.spatial ${ms(unbiased.spatialMs)}`);
if (biased.spatialMs != null && unbiased.spatialMs != null) console.log(`  unbiased costs ${(unbiased.spatialMs - biased.spatialMs).toFixed(3)} ms more in restir.spatial`);
const pass = u.relMSE < b.relMSE;
console.log(`unbiased < biased: ${pass ? 'PASS' : 'FAIL'}`);
if (!pass) process.exitCode = 1;
