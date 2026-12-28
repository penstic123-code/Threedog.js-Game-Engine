#!/usr/bin/env node
// 多窗口检查：一个设备带两个窗口（0 号与另开的一个），各画各的场景。每轮另开窗口画 --frames 帧（默认 600），期间两个窗口各改一次尺寸、
// 各进出一次全屏（全屏改窗口大小，resize 事件经 pollEvents 回到各自的渲染器：0 号由本脚本直接收，别的窗口经 routeWindowEvent → onWindowEvent），
// 再关掉另开的窗口。断言：
//   - 两个窗口画的是各自的场景（读回中心像素：0 号偏红、另一个偏蓝），改尺寸后读回尺寸跟着变；
//   - 关掉另开的窗口后，addon 存活句柄数、进程 OS 句柄数、本进程显存（DXGI）回到同一水平：各轮之间比，第一轮为准；
//   - 进程退出后没有留下 nvngx_update（tools/nvngx.mjs，外层进程数）；
//   - a second window closed with an async readback still pending: the readback ends with native-readback-disposed and the addon's
//     queued readback count is back to 0 (the staging buffer goes with the frame fence);
//   - two windows each give their own texture a different stand-in (frame.standIn), drawn alternately for 20 frames: the stand-in table
//     in C++ is one per device, and each window still draws its own stand-in.
// --framegen：同一套，但 0 号窗口开着 DLSS 帧生成（Reflex 一并开），另开的窗口画 DLSS 超分（两个窗口同帧各拿一个 SL 令牌、同一个帧号）。
// 另外断言：帧生成真的出了帧（presentedFrames 在涨）、状态 ok，两个窗口画面不是空白；不支持 DLSS 或帧生成的显卡跳过。
// 用法：node examples/multi-window-check.mjs [--frames 600] [--rounds 3, 4 with --framegen] [--no-fullscreen] [--framegen]
import '../src/register.js';
import { spawn, execFileSync } from 'node:child_process';
import { reportLeaked } from '../tools/nvngx.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };

if (!args.includes('--child')) {
  // 外层：子进程跑完、退出后数它留下的 nvngx_update（Job Object 应该让它们随子进程一起走）
  const since = Date.now();
  const child = spawn(process.execPath, ['--expose-gc', import.meta.filename, '--child', ...args], { stdio: 'inherit' });
  const code = await new Promise(r => child.on('exit', c => r(c ?? 1)));
  const left = await reportLeaked(since, `multi-window: nvngx_update after the native process exited (child pid ${child.pid})`);
  process.exit(code || left ? 1 : 0);
}

const FRAMEGEN = args.includes('--framegen');
const FRAMES = Number(opt('--frames', 600)), ROUNDS = Number(opt('--rounds', FRAMEGEN ? 4 : 3)), FULLSCREEN = !args.includes('--no-fullscreen');
const THREE = await import('three/webgpu');
const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { routeWindowEvent } = await import('../src/NativeBackend.js');
const { NativeFrameGen } = await import('../src/framegen.js');
const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
const { pass } = await import('three/tsl');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
const osHandles = () => Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${process.pid}).HandleCount`], { encoding: 'utf8', windowsHide: true }).trim());
const sample = () => { globalThis.gc?.(); return { handles: native.resourceStats().handles, osHandles: osHandles(), vramMB: native.queryVideoMemory().usageMB }; };

/**
 * 一个窗口一份：渲染器、场景、相机；color 是场景里唯一那块板的颜色（读回中心像素验它）。
 * mode：'plain' 直接 renderer.render；'framegen' 走画质管线同款的场景 pass（带速度）并开帧生成；'dlss' 场景 pass 后接 DLSS 超分
 */
async function openView(title, color, w, h, mode = 'plain') {
  const renderer = await new NativeRenderer({ width: w, height: h, windowed: true, frameGen: mode === 'framegen' }).init();
  const size = renderer.backend.openWindow(title, w, h);
  renderer.setSize(size.width, size.height, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x101010);
  const board = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshBasicMaterial({ color }));
  const spin = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  spin.position.set(1.2, 1.2, 0.5);
  scene.add(board, spin, new THREE.AmbientLight(0xffffff, 1));
  const camera = new THREE.PerspectiveCamera(50, size.width / size.height, 0.1, 50);
  camera.position.set(0, 0, 3);
  const view = { renderer, scene, camera, spin, id: size.id, resized: 0, pipeline: null, frameGen: null };
  if (mode !== 'plain') {
    const scenePass = pass(scene, camera);
    scenePass.setMRT(upscaleMRT('dlss'));
    view.pipeline = new THREE.RenderPipeline(renderer);
    view.pipeline.outputNode = mode === 'dlss' ? upscale(scenePass, { mode: 'dlss', quality: 'quality' }) : scenePass;
    if (mode === 'framegen') {
      view.frameGen = new NativeFrameGen({ renderer, width: size.width, height: size.height });
      renderer.onFrame = () => view.frameGen.beginFrame();
      view.frameGen.enable({ frames: 2, scenePass });
      view.frameGen.reflex(true);
    }
  }
  // 窗口真的变了大小（全屏进出）：渲染器跟着改，交换链由 backend.updateSize 跟着改；帧生成跟着改 SL 的尺寸
  view.resize = (w2, h2) => { if (w2 > 0 && h2 > 0) { renderer.setSize(w2, h2, false); camera.aspect = w2 / h2; camera.updateProjectionMatrix(); view.frameGen?._resize(w2, h2); view.resized++; } };
  renderer.onWindowEvent = ev => { if (ev.type === 'resize') view.resize(ev.width, ev.height); };
  return view;
}

function draw(view, frame) {
  view.spin.rotation.set(frame * 0.02, frame * 0.03, 0);
  view.renderer.beginFrame();
  if (!view.pipeline) view.renderer.render(view.scene, view.camera);
  else if (view.frameGen) view.frameGen.drawFrame(view.scene, view.camera, () => view.pipeline.render());
  else view.pipeline.render();
  view.renderer.present(false);
}

function poll(main) {
  for (const ev of native.pollEvents()) {
    if (ev.window) routeWindowEvent(ev);
    else if (ev.type === 'resize') main.resize(ev.width, ev.height);
  }
}

/** 中心像素（RGBA）：读回的是本渲染器自己的默认帧缓冲 */
function center(view) {
  const px = view.renderer.readPixels(), { width: w, height: h } = view.renderer.backend._frame;
  const k = ((h >> 1) * w + (w >> 1)) * 4;
  return [px[k], px[k + 1], px[k + 2]];
}

async function settle(views, n) {
  for (let f = 0; f < n; f++) { poll(views[0]); for (const v of views) draw(v, f); }
}

const W = 640, H = 360;
if (FRAMEGEN) {
  const probe = await new NativeRenderer({ width: 64, height: 64, windowed: true, frameGen: true }).init();
  probe.backend.openWindow('probe', 64, 64);
  const fgSupport = native.queryFrameGen(true), dlss = probe.backend.probeUpscale({ dlss: true }).dlss;
  await probe.dispose();
  if (typeof fgSupport.supported !== 'boolean' || typeof dlss !== 'boolean') throw new Error('Unresolved frame generation or DLSS capability');
  if (!fgSupport.supported || !dlss) { console.log(`skip: --framegen needs DLSS frame generation and DLSS (frame generation: ${fgSupport.supported ? 'yes' : fgSupport.reason}; DLSS: ${dlss ? 'yes' : 'no'})`); process.exit(0); }
}
const main = await openView('multi-window 0', 0xff2020, W, H, FRAMEGEN ? 'framegen' : 'plain');
await settle([main], 30);
const base = sample();
console.log(`baseline (window 0 only): handles ${base.handles}  osHandles ${base.osHandles}  vram ${base.vramMB} MB`);
const after = [];
let presented = 0;   // 帧生成累计出的帧数：每轮都要比上一轮多

for (let r = 0; r < ROUNDS; r++) {
  const other = await openView(`multi-window ${r + 1}`, 0x2040ff, 480, 320, FRAMEGEN ? 'dlss' : 'plain');
  check(other.id !== 0 && other.id !== main.id, `round ${r}: the second window has its own id (${other.id})`);
  const views = [main, other];
  const t0 = performance.now();
  for (let f = 0; f < FRAMES; f++) {
    poll(main);
    // 改尺寸：渲染器（和交换链）换一个尺寸；全屏：窗口自己变大小，resize 事件把渲染器带过去
    if (f === Math.floor(FRAMES * 0.2)) { main.resize(W + 32 * (r + 1), H + 16); other.resize(400 + 16 * r, 300); }
    if (FULLSCREEN && f === Math.floor(FRAMES * 0.4)) native.setFullscreen(true, other.id);
    if (FULLSCREEN && f === Math.floor(FRAMES * 0.55)) native.setFullscreen(false, other.id);
    if (FULLSCREEN && r === 0 && f === Math.floor(FRAMES * 0.7)) native.setFullscreen(true);
    if (FULLSCREEN && r === 0 && f === Math.floor(FRAMES * 0.85)) native.setFullscreen(false);
    for (const v of views) draw(v, f);
  }
  await settle(views, 10);   // 退全屏后的 resize 事件收完
  const ms = (performance.now() - t0) / FRAMES;
  const [cm, co] = [center(main), center(other)];
  check(cm[0] > 150 && cm[2] < 100, `round ${r}: window 0 draws its own scene (center ${cm.join(',')})`);
  check(co[2] > 150 && co[0] < 100, `round ${r}: window ${other.id} draws its own scene (center ${co.join(',')})`);
  check(other.renderer.backend._frame.width === other.renderer.getDrawingBufferSize(new THREE.Vector2()).x, `round ${r}: window ${other.id} framebuffer follows its size (${other.renderer.backend._frame.width}x${other.renderer.backend._frame.height}, ${other.resized} resizes)`);
  if (FULLSCREEN) check(!native.isFullscreen(other.id) && !native.isFullscreen(), `round ${r}: both windows left fullscreen`);
  console.log(`round ${r}: ${FRAMES} frames x 2 windows, ${ms.toFixed(2)} ms per pair`);
  if (FRAMEGEN) {
    const fg = main.frameGen.describe();
    check(fg.enabled && fg.status === 'ok' && fg.presentedFrames > presented, `round ${r}: frame generation on window 0 stays on and keeps presenting (status ${fg.status}, presented ${fg.presentedFrames})`);
    presented = fg.presentedFrames;
    check(co.some((v, i) => v !== cm[i]) && cm[0] > 150 && co[2] > 150, `round ${r}: neither window is blank (window 0 ${cm.join(',')}, DLSS window ${co.join(',')})`);
  }
  other.pipeline?.dispose();
  other.scene.traverse(o => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
  await other.renderer.dispose();
  await settle([main], 30);   // 延迟释放走完几帧
  // The window closed with pipeline.dispose() and renderer.dispose() only (a pipeline does not dispose its nodes): the upscale node's DLSS viewports and features go with the renderer
  if (FRAMEGEN) check(main.renderer.frame.describe().memory.dlssViewports === 0, `round ${r}: the closed window's DLSS viewports are freed (${main.renderer.frame.describe().memory.dlssViewports} left)`);
  const s = sample();
  after.push(s);
  console.log(`round ${r} after close: handles ${s.handles}  osHandles ${s.osHandles}  vram ${s.vramMB} MB`);
}

// 回到同一水平：每轮关掉窗口后的读数与第一轮的比。addon 句柄必须相等；OS 句柄容许 ±32（线程池、驱动内部的抖动），显存容许 max(64 MB, 8%)
const first = after[0];
for (const [r, s] of after.entries()) {
  check(s.handles === first.handles, `round ${r}: addon handles ${s.handles} == round 0 ${first.handles} (baseline ${base.handles})`);
  check(Math.abs(s.osHandles - first.osHandles) <= 32, `round ${r}: OS handles ${s.osHandles} within 32 of round 0 ${first.osHandles} (baseline ${base.osHandles})`);
  check(s.vramMB - first.vramMB <= Math.max(64, 0.08 * first.vramMB), `round ${r}: VRAM ${s.vramMB} MB not above round 0 ${first.vramMB} MB by more than max(64 MB, 8%) (baseline ${base.vramMB} MB)`);
}
check(after.at(-1).handles === base.handles, `addon handles back to the window-0-only baseline (${after.at(-1).handles} vs ${base.handles})`);

const closeView = async view => {
  view.pipeline?.dispose();
  view.scene.traverse(o => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); o.material.map?.dispose(); } });
  await view.renderer.dispose();
};

// A readback still pending when its window closes: the promise ends with native-readback-disposed and the staging buffer goes with the frame fence
{
  const other = await openView('multi-window readback', 0x2040ff, 320, 240);
  await settle([main, other], 3);
  const pending = other.renderer.backend.readBufferAsync(other.scene.children[0].geometry.attributes.position).then(() => 'resolved', e => e.code);
  const queued = native.resourceStats().readbacks;
  await closeView(other);
  const ended = await pending;
  await settle([main], 5);
  check(queued === 1 && ended === 'native-readback-disposed' && native.resourceStats().readbacks === 0, `a readback pending at window close ends (${ended}) and leaves no staging buffer (queued ${queued}, left ${native.resourceStats().readbacks})`);
}

// Stand-ins per window: window 0's board texture reads black, the other window's reads white, drawn alternately; each window keeps its own
if (!FRAMEGEN) {
  const other = await openView('multi-window stand-ins', 0xffffff, 320, 240);
  const boardTex = rgb => { const t = new THREE.DataTexture(new Uint8Array([...rgb, 255]), 1, 1); t.needsUpdate = true; return t; };
  const mainBoard = main.scene.children[0], otherBoard = other.scene.children[0];
  const mainColor = mainBoard.material.color.getHex();
  mainBoard.material.color.set(0xffffff); mainBoard.material.map = boardTex([200, 40, 40]); mainBoard.material.needsUpdate = true;
  otherBoard.material.map = boardTex([40, 40, 200]); otherBoard.material.needsUpdate = true;
  main.renderer.frame.standIn(mainBoard.material.map, 'black');
  other.renderer.frame.standIn(otherBoard.material.map, 'white');
  await settle([main, other], 20);
  const [cm, co] = [center(main), center(other)];
  check(cm.every(v => v < 20) && co.every(v => v > 200), `two windows with different stand-ins drawn alternately: window 0 black (${cm.join(',')}), window ${other.id} white (${co.join(',')})`);
  main.renderer.frame.standIn(mainBoard.material.map, null);
  mainBoard.material.map.dispose(); mainBoard.material.map = null; mainBoard.material.color.set(mainColor); mainBoard.material.needsUpdate = true;
  await closeView(other);
  await settle([main], 3);
}

if (main.frameGen) {
  const before = main.frameGen.describe();
  main.frameGen.disable();
  const off = native.queryFrameGen();
  check(!off.enabled && off.status === 'idle' && off.lastPresentedDelta === 0 && off.vramMB === 0 &&
    off.presentedFrames === before.presentedFrames && off.reflex, 'disable clears the current sample, retaining presentation history and explicit Reflex');
}
main.pipeline?.dispose();
await main.renderer.dispose();
console.log(`[multi-window-check] ${failed ? 'FAILED' : 'ok'}`);
process.exit(failed ? 1 : 0);
