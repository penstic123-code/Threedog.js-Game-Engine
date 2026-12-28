#!/usr/bin/env node
// Runs a single three.js webgpu_*.html example in Node with NativeRenderer and writes a 640x360 PNG.
//   node tools/scoreboard-native.mjs <htmlPath> <outPng> [--frames 5] [--warp] [--search "?a=b"] [--bench N]
//   [--size WxH] [--profile cpu|gpu]：--size 改画布尺寸（只给 --bench 测别的分辨率）；--profile 拆分 --bench 的耗时，见 bench-profile.mjs
//   --search 给页面的 location.search（示例用 URL 参数切换管线等）；--bench N 出图后再步进 N 帧，打印平均帧时间（含 GPU，结尾回读一次等 GPU 做完）
import { readFileSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register, createRequire } from 'node:module';
import { installDomShim } from './scoreboard-dom-shim.mjs';
import { writePng } from '../src/png.js';

const args = process.argv.slice(2);
const positional = [];
let frames = 5;
let warp = false;
let search = '';
let bench = 0;
let size = [640, 360];
let profile = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--frames') frames = Number(args[++i] || 5);
  else if (args[i] === '--search') search = args[++i] || '';
  else if (args[i] === '--bench') bench = Number(args[++i] || 0);
  else if (args[i] === '--size') size = String(args[++i]).split('x').map(Number);
  else if (args[i] === '--profile') profile = args[++i] || '';
  else if (args[i] === '--warp') warp = true;
  else if (!args[i].startsWith('--')) positional.push(args[i]);
}
const [htmlPath, outPng] = positional;
if (!htmlPath || !outPng) {
  console.error('usage: scoreboard-native.mjs <htmlPath> <outPng> [--frames 5] [--warp]');
  process.exit(2);
}

const absHtml = resolve(htmlPath);
const examplesDir = dirname(absHtml);
const threeDir = dirname(dirname(createRequire(import.meta.url).resolve('three')));
const html = readFileSync(absHtml, 'utf8');

// Extract importmap
let importMap = {};
const mapMatch = html.match(/<script[^>]*type=["']?importmap["']?[^>]*>([\s\S]*?)<\/script>/i);
if (mapMatch) {
  try { importMap = JSON.parse(mapMatch[1]).imports || {}; } catch {}
}

// Extract <script type="module"> blocks (inline)
const moduleBlocks = [];
for (const m of html.matchAll(/<script[^>]*type=["']?module["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
  if (m[1].trim()) moduleBlocks.push(m[1]);
}
if (moduleBlocks.length === 0) {
  throw new Error('no inline <script type="module"> found in HTML');
}
const scriptSource = moduleBlocks.join('\n;\n');

// Collect element IDs and inline non-module <script id="..."> text (e.g. shadertoy GLSL blocks)
const htmlIds = [...html.matchAll(/\bid=["']([^"']+)["']/gi)].map(m => m[1]);
const htmlTextById = {};
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  const attrs = m[1];
  if (/type=["']?(?:module|importmap)["']?/i.test(attrs)) continue;
  const idm = attrs.match(/\bid=["']([^"']+)["']/i);
  if (idm) htmlTextById[idm[1]] = m[2];
}

globalThis.__SCOREBOARD_WARP = warp;
globalThis.__scoreboardSize = size;
globalThis.__scoreboardRenderers = [];
globalThis.__scoreboardRenderCount = 0;

const realNow = Date.now.bind(Date);
installDomShim({ examplesDir, threeDir, htmlIds, htmlTextById, width: size[0], height: size[1] });
if (search) globalThis.location.search = search;

const scriptUrl = pathToFileURL(resolve(examplesDir, `__scoreboard_${basename(absHtml, '.html')}.mjs`)).href;
register('./scoreboard-hook.mjs', {
  parentURL: import.meta.url,
  data: { scriptUrl, scriptSource, importMap, examplesDir },
});

let fatalError = null;
process.on('uncaughtException', err => { fatalError = fatalError || err; });
process.on('unhandledRejection', err => { fatalError = fatalError || err; });

// three 把节点构建错误吞成 console.error 后继续渲染（结果全黑）；命名的"未实现"错必须让这次运行失败，
// 记分板才会把它归为 unimplemented 而不是 wrong。
let unimplementedLogged = null;
for (const level of ['error', 'warn']) {
  const orig = console[level].bind(console);
  console[level] = (...a) => {
    const m = a.map(String).join(' ').match(/(?:NativeBackend|HLSLNodeBuilder): .+? not implemented/);
    if (m && !unimplementedLogged) unimplementedLogged = m[0];
    orig(...a);
  };
}

const progress = tag => console.error(`SB_PROGRESS ${tag}`);   // scoreboard.mjs 据此判断没有停滞（见 runNativeOne）
const sleep = ms => new Promise(r => globalThis.__realSetTimeout(r, ms));
const flushMicrotasks = () => sleep(0);

async function waitPendingLoads(maxMs = 5000) {
  const deadline = realNow() + maxMs;
  while (realNow() < deadline) {
    if (fatalError) throw fatalError;
    const pending = [...globalThis.__scoreboardPendingLoads];
    if (pending.length === 0) {
      await flushMicrotasks();
      if (globalThis.__scoreboardPendingLoads.size === 0) return;
    } else {
      await Promise.race([
        Promise.allSettled(pending),
        sleep(100),
      ]);
    }
  }
}

try {
  progress('start');
  await import(scriptUrl);
  progress('imported');
  await waitPendingLoads(10000);

  // Give async init() / setAnimationLoop() / compileAsync() turns to settle
  for (let i = 0; i < 160; i++) {
    if (fatalError) throw fatalError;
    await flushMicrotasks();
    if (globalThis.__scoreboardHasRaf() || globalThis.__scoreboardRenderers.some(r => r.backend?._frame)) break;
    if (globalThis.__scoreboardPendingLoads.size === 0) globalThis.__scoreboardAdvanceTimers();
    await sleep(50);
  }
  await waitPendingLoads(5000);

  // Step N deterministic frames if an animation loop / rAF is active
  for (let f = 0; f < frames; f++) {
    if (fatalError) throw fatalError;
    if (!globalThis.__scoreboardHasRaf()) {
      globalThis.__scoreboardAdvanceTimers();
      await sleep(20);
      if (!globalThis.__scoreboardHasRaf()) break;
    }
    await globalThis.__scoreboardStepFrame(16.6666667);
    progress(`frame ${f}`);
    await waitPendingLoads(2000);
    await flushMicrotasks();
  }

  // 与 Chrome 参考同一规则：大场景的动画循环要等 compileAsync 之后才开始，前面步进的 rAF 只是编译轮询；
  // 继续步进到首次出图为止（每步输出进度，记分板的停滞检测据此知道还在干活）。
  // 加载与加载之间有空隙，所以不能用"当前没有挂起的加载"判断放弃。
  let lastActive = realNow();
  let lastRenders = 0;
  for (let i = 0; i < 20000 && !globalThis.__scoreboardRenderers.some(r => r.backend?._frame); i++) {
    if (fatalError) throw fatalError;
    if (globalThis.__scoreboardPendingLoads.size > 0 || globalThis.__scoreboardRenderCount !== lastRenders) lastActive = realNow();
    lastRenders = globalThis.__scoreboardRenderCount;
    // 已经开始渲染（管线编译、环境贴图等）就是在干活，只受 100 s 总上限约束；还没渲染过则 5 s 无活动即放弃
    if (realNow() - lastActive > (globalThis.__scoreboardRenderCount > 0 ? 100000 : 5000)) break;
    if (globalThis.__scoreboardHasRaf()) await globalThis.__scoreboardStepFrame(16.6666667);
    else globalThis.__scoreboardAdvanceTimers();
    await sleep(20);
    await waitPendingLoads(2000);
    progress(`waiting first present ${i}`);
  }

  if (fatalError) throw fatalError;
  if (unimplementedLogged) throw new Error(unimplementedLogged);

  const renderers = globalThis.__scoreboardRenderers;
  if (!renderers.length) throw new Error('no WebGPURenderer instance created');
  if (globalThis.__scoreboardRenderCount === 0) throw new Error('renderer.render() was never called');

  if (bench > 0) {
    const renderer = renderers[renderers.length - 1];
    renderer.readPixels();   // 先等前面的帧做完
    const prof = profile === 'cpu' ? (await import('./bench-profile.mjs')).profileCpu()
      : profile === 'gpu' ? (await import('./bench-profile.mjs')).profileGpu(renderer.frame)
        : profile === 'js' ? await (await import('./bench-profile.mjs')).profileJs() : null;
    const initial = renderer.screenPasses;
    const t0 = process.hrtime.bigint();   // 外壳把 performance.now 换成了确定性时钟，量真时间用 hrtime
    for (let f = 0; f < bench; f++) {
      const before = renderer.screenPasses;
      if (profile === 'gpu') prof.frameStart();
      await globalThis.__scoreboardStepFrame(16.6666667);
      if (profile === 'gpu') prof.frameEnd();
      if (fatalError) throw fatalError;
      if (renderer.screenPasses === before) throw new Error(`no screen render in benchmark step ${f + 1}`);
    }
    renderer.readPixels();
    const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log(`SB_BENCH ${(totalMs / bench).toFixed(2)} ms/frame over ${bench} frames (${renderer.screenPasses - initial} screen passes)`);
    const fr = renderer.frame?.describe();   // 渲染图的 CPU 分段（录制 / 编译 / 回放）和屏障统计，最后一帧
    if (fr) console.log(`SB_GRAPH ${JSON.stringify({ cpuMs: fr.cpuMs, graph: fr.graph })}`);
    if (prof) console.log(await prof.report(bench, totalMs));
  }

  const active = renderers.filter(r => r.backend?._frame?.width > 0 && r.backend?._frame?.height > 0);
  const totalW = active.reduce((s, r) => s + r.backend._frame.width, 0);
  if (active.length >= 2 && totalW <= 640 && totalW >= 600 && active.every(r => r.backend._frame.height === 360)) {
    const out = Buffer.alloc(640 * 360 * 4);
    let xOff = 0;
    // 页面用 CSS（style.left）决定画布左右位置；创建顺序取决于异步加载先后，不能当位置用
    const left = r => parseFloat(r.domElement?.style?.left) || 0;
    active.sort((a, b) => left(a) - left(b));
    for (const r of active) {
      const rw = r.backend._frame.width, rh = r.backend._frame.height;
      const px = r.readPixels();
      for (let y = 0; y < rh; y++) {
        out.set(px.subarray(y * rw * 4, (y + 1) * rw * 4), (y * 640 + xOff) * 4);
      }
      xOff += rw;
    }
    writePng(outPng, out, 640, 360);
  } else {
    const renderer = active[active.length - 1] || renderers[renderers.length - 1];
    const rgba = renderer.readPixels();
    const rw = renderer.backend?._frame?.width || 640;
    const rh = renderer.backend?._frame?.height || 360;
    writePng(outPng, rgba, rw, rh);
  }
  for (const r of renderers) {
    try { await r.dispose(); } catch {}
  }
  process.exit(0);
} catch (err) {
  const e = fatalError || err;
  console.error(e?.stack || e?.message || String(e));
  process.exit(1);
}
