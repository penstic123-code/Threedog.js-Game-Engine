#!/usr/bin/env node
// RGB9E5 贴图：native 直接建 DXGI_FORMAT_R9G9B9E5_SHAREDEXP（4 B/纹素，原样上传，不解成 rgba32float），
// 画出来的像素要和浏览器 WebGPU（three 自己的后端）一致，显存记账 4 B/纹素。
//   node examples/rgb9e5-check.mjs
// 判据：最近邻过滤逐像素完全相等（RGB9E5 解码是规范写死的）；线性过滤允许 1/255（满量程 8 的相对值），
// 因为双线性权重在不同 GPU 的硬件里只有约 8 位小数精度，两边不是同一块硬件。
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { launchRealGPU } from '../../tools/browser.mjs';
import { TEX, OUT, makeCase } from './rgb9e5-case.js';

await import('../src/register.js');
const THREE = await import('three/webgpu');
const TSL = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const here = dirname(fileURLToPath(import.meta.url));
const threeDir = dirname(dirname(createRequire(import.meta.url).resolve('three')));
const FILTERS = { nearest: THREE.NearestFilter, linear: THREE.LinearFilter };
// 第三项：两级预先做好的 mip（读第 1 级）；两个后端各自的参数
const CASES = { nearest: [THREE.NearestFilter, {}], linear: [THREE.LinearFilter, {}], mips: [THREE.NearestMipmapNearestFilter, { mips: true }] };

async function readOut(renderer, c) {
  const rt = new THREE.RenderTarget(OUT, OUT, { type: THREE.FloatType, colorSpace: THREE.NoColorSpace });
  renderer.setRenderTarget(rt);
  renderer.render(c.scene, c.camera);
  renderer.setRenderTarget(null);
  return Array.from(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, OUT, OUT));
}

// native
const renderer = await new NativeRenderer({ width: OUT, height: OUT }).init();
const native = {}, vram = {};
for (const [name, [filter, opts]] of Object.entries(CASES)) {
  const c = makeCase(THREE, TSL, filter, opts);
  const before = renderer.info.memory.textureBytes;
  renderer.initTexture(c.tex);
  vram[name] = renderer.info.memory.textureBytes - before;
  native[name] = await readOut(renderer, c);
}

// 浏览器：同一份 rgb9e5-case.js，three 自己的 WebGPURenderer
const page = `<!doctype html><meta charset=utf-8><body>
<script type=importmap>{"imports":{"three":"/three/build/three.webgpu.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js"}}</script>
<script type=module>
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { OUT, makeCase } from '/examples/rgb9e5-case.js';
const renderer = new THREE.WebGPURenderer();
await renderer.init();
if (!renderer.backend.isWebGPUBackend) throw new Error('not on real WebGPU');
const out = {};
for (const [name, filter, opts] of [['nearest', THREE.NearestFilter, {}], ['linear', THREE.LinearFilter, {}], ['mips', THREE.NearestMipmapNearestFilter, { mips: true }]]) {
  const c = makeCase(THREE, TSL, filter, opts);
  const rt = new THREE.RenderTarget(OUT, OUT, { type: THREE.FloatType, colorSpace: THREE.NoColorSpace });
  renderer.setRenderTarget(rt); renderer.render(c.scene, c.camera); renderer.setRenderTarget(null);
  out[name] = Array.from(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, OUT, OUT));
}
window.__done = out;
</script>`;
const MIME = { '.js': 'text/javascript' };
const server = createServer((req, res) => {
  const url = req.url.split('?')[0];
  try {
    // rgb9e5-case.js imports the engine's encoder as ../../engine/render/rgb9e5.js, which the page asks for as /engine/...
    const file = url.startsWith('/three/') ? join(threeDir, url.slice(7)) : url.startsWith('/examples/') ? join(here, url.slice(10)) : url.startsWith('/engine/') ? join(here, '../../engine', url.slice(8)) : null;
    if (!file) { res.writeHead(200, { 'content-type': 'text/html' }).end(page); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  } catch { res.writeHead(404).end(); }
}).listen(0);
await new Promise(r => server.once('listening', r));
let browserOut;
const browser = await launchRealGPU();
try {
  const p = await browser.newPage();
  p.on('pageerror', e => console.error('[pageerror]', e.message));
  await p.goto(`http://localhost:${server.address().port}/`);
  await p.waitForFunction('window.__done', null, { timeout: 60000 });
  browserOut = await p.evaluate('window.__done');
} finally { await browser.close(); server.close(); }

let failed = false;
for (const name of Object.keys(CASES)) {
  const a = native[name], b = browserOut[name];
  let maxDiff = 0, maxVal = 0;
  for (let i = 0; i < a.length; i++) { if (i % 4 === 3) continue; maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i])); maxVal = Math.max(maxVal, Math.abs(b[i])); }
  const tol = name !== 'linear' ? 0 : maxVal / 255;
  const ok = a.length === b.length && maxVal > 1 && maxDiff <= tol;
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: native 与浏览器 WebGPU 最大差 ${maxDiff.toExponential(2)}（满量程 ${maxVal.toFixed(2)}，容差 ${tol.toExponential(2)}）`);
  const expectBytes = (TEX * TEX + (name === 'mips' ? TEX * TEX / 4 : 0)) * 4;   // mips：第 0 级 16x16 加第 1 级 8x8
  const vok = vram[name] === expectBytes;
  if (!vok) failed = true;
  console.log(`${vok ? 'ok  ' : 'FAIL'} ${name}: 显存记账 ${vram[name]} B，应为 ${expectBytes} B（4 B/纹素）`);
}
// generateMipmaps = true：RGB9E5 不能渲染也不能做存储，GPU 生成 mip 不可能，要报出名字清楚的错误（不是崩溃，也不是「要 UAV」）
{
  let msg = '';
  try { const c = makeCase(THREE, TSL, THREE.LinearMipmapLinearFilter, { generateMipmaps: true }); renderer.initTexture(c.tex); await readOut(renderer, c); }
  catch (e) { msg = String(e?.message ?? e); }
  const ok = /generateMipmaps for rgb9e5ufloat/.test(msg);
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} generateMipmaps=true：${msg ? '报错「' + msg.slice(0, 110) + '」' : '没有报错'}`);
}
process.exit(failed ? 1 : 0);
