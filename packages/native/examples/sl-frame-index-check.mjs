#!/usr/bin/env node
// Older addons still consume the renderer-local frame index from both call sites.
// The current addon asks Streamline for tokens on the device clock. Restarting
// a renderer on the same device must reuse a viewport without reusing its token.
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
const open = () => new NativeRenderer({ width: 128, height: 128, headless: true }).init();
let r = await open();
if (r.backend.probeUpscale({ dlss: true }).dlss !== true) console.log('DLSS unavailable: upscaler part skipped');
else {
  const { RenderPipeline } = await import('three/webgpu');
  const { pass } = await import('three/tsl');
  const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0x88aa33 })));
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  camera.position.set(0, 1, 3); camera.lookAt(0, 0, 0);
  const render = () => {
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
    const pixels = r.readPixels();
    native.upscaleDlss = orig;
    pipeline.outputNode.dispose();
    pipeline.dispose();
    const bad = got.filter(([a, b]) => a !== b);
    if (!got.length) fails.push('upscaleDlss was never called');
    else if (bad.length) fails.push(`upscaler frame index differs from renderer.info.frame: ${bad.map(([a, b]) => `${a} vs ${b}`).join(', ')}`);
    return pixels;
  };
  const first = render();
  const before = native.gpuValidationReceipt(false).deviceGen;
  // Open the next renderer first so the device survives the handover.
  const next = await open();
  await r.dispose();
  r = next;
  if (before !== native.gpuValidationReceipt(false).deviceGen) fails.push('device changed on handover');
  const replay = render();
  if (!first.some((v, i) => i % 4 === 1 && v > 60)) fails.push('blank first frame');
  if (first.length !== replay.length || first.some((v,i) => v !== replay[i])) fails.push('cold and recreated renderer pixels differ');
}
await r.dispose();
const post = native.gpuValidationReceipt(false);
if (post.counts.corruption || post.counts.error || post.observed.deviceLost || post.liveHandles || post.outstanding.total)
  fails.push('dirty device after the last renderer closed: ' + JSON.stringify(post));
if (fails.length) { for (const f of fails) console.error('FAIL: ' + f); process.exit(1); }
console.log('ok');
