#!/usr/bin/env node
// Streamline 只有一个帧序号：renderer.info.frame。帧生成 / Reflex 拿令牌（framegen.js → frameGenBeginFrame）和超分自己拿令牌（UpscaleNode.js → upscaleDlss）
// 都报这个号；各数各的话，跑了 1000 帧后再开帧生成，序号从 1000 掉回 0，SL 可能拿错帧的常量（一两帧鬼影或 warning）。
// 1. 帧生成：不碰 GPU，把 addon 的三个入口换成记录器，在第 1000 帧打开 Reflex，看交给 SL 的序号。
// 2. 超分（只在支持 DLSS 的显卡上）：画几帧，每次 upscaleDlss 收到的 frameIndex 必须等于当帧的 renderer.info.frame。
import '../src/register.js';
const { native } = await import('../src/addon.js');
const { NativeFrameGen } = await import('../src/framegen.js');

const fails = [];
const seen = [];
const saved = { setReflex: native.setReflex, queryFrameGen: native.queryFrameGen, frameGenBeginFrame: native.frameGenBeginFrame };
native.setReflex = () => true;
native.queryFrameGen = () => ({ vramMB: 0 });
native.frameGenBeginFrame = i => seen.push(i);
const renderer = { info: { frame: 1000 } };
const fg = new NativeFrameGen({ renderer, width: 64, height: 64 });
fg.reflex(true);
for (let f = 0; f < 3; f++) { fg.beginFrame(); renderer.info.frame++; }
Object.assign(native, saved);
if (seen.join() !== '1000,1001,1002') fails.push(`frame generation token sequence after enabling Reflex at frame 1000: ${seen.join()}, expected 1000,1001,1002`);

// 2. 超分
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const r = await new NativeRenderer({ width: 128, height: 128, headless: true }).init();
if (!r.info.upscale.dlss) console.log('DLSS unavailable: upscaler part skipped');
else {
  const { RenderPipeline } = await import('three/webgpu');
  const { pass } = await import('three/tsl');
  const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0x88aa33 })));
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  camera.position.set(0, 1, 3); camera.lookAt(0, 0, 0);
  const pipeline = new RenderPipeline(r);
  const scenePass = pass(scene, camera);
  scenePass.setMRT(upscaleMRT('dlss'));
  pipeline.outputNode = upscale(scenePass, { mode: 'dlss', quality: 'quality' });
  const orig = native.upscaleDlss, got = [];
  native.upscaleDlss = o => { got.push([o.frameIndex, r.info.frame]); return orig(o); };
  const tokens = [];
  r.onFrame = n => tokens.push([n, r.info.frame]);   // the renderer hands the frame number to the token hook on every node-frame advance
  for (let f = 0; f < 5; f++) { r.beginFrame(); pipeline.render(); }
  r.onFrame = null;
  if (tokens.length < 5 || tokens.some(([a, b], i) => a !== b || (i && a !== tokens[i - 1][0] + 1))) fails.push(`renderer.onFrame must fire on every node-frame advance (the 5 beginFrames, plus the one tick three's Animation runs when the first render starts it) with info.frame rising by one: ${JSON.stringify(tokens)}`);
  r.readPixels();
  native.upscaleDlss = orig;
  pipeline.dispose();
  const bad = got.filter(([a, b]) => a !== b);
  if (!got.length) fails.push('upscaleDlss was never called');
  else if (bad.length) fails.push(`upscaler frame index differs from renderer.info.frame: ${bad.map(([a, b]) => `${a} vs ${b}`).join(', ')}`);
}
await r.dispose();
if (fails.length) { for (const f of fails) console.error('FAIL: ' + f); process.exit(1); }
console.log('ok');
