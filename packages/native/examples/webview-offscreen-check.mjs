#!/usr/bin/env node
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const THREE = await import('three');
const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const TEST_HOST = 'threedog-test.local';

function createTestUiDir() {
  const dir = mkdtempSync(join(tmpdir(), 'threedog-wv-'));
  writeFileSync(join(dir, 'index.html'), `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  #btn { position: fixed; left: 40px; top: 40px; width: 120px; height: 60px; background: #ff0000; border: 0; padding: 0; }
</style>
</head>
<body>
<button id="btn" ${process.argv.includes("--early-ui") ? "data-threedog-hit" : ""}></button>
<script type="module" src="./mod.js"></script>
</body>
</html>
`);
  writeFileSync(join(dir, 'mod.js'), `
const btn = document.getElementById('btn');
btn.addEventListener('wheel', ev => {
  window.chrome.webview.postMessage({ wheel: [ev.deltaX, ev.deltaY] });
});
btn.addEventListener('click', () => {
  window.chrome.webview.postMessage({ clicked: true });
});
window.chrome.webview.addEventListener('message', ev => {
  if (ev.data?.animate) {
    let frames = 0;
    const start = performance.now();
    function tick() {
      btn.textContent = String(++frames);
      if (frames < 120) requestAnimationFrame(tick);
      else window.chrome.webview.postMessage({ animated: frames, elapsed: performance.now() - start });
    }
    requestAnimationFrame(tick);
  }
  if (typeof ev.data?.hide === 'boolean') {
    btn.hidden = ev.data.hide;
    for (let i = 0; i < 20; ++i) btn.textContent = String(i);
  }
});
`);
  return dir;
}

function pixelAt(px, w, x, y) {
  const i = (y * w + x) * 4;
  return [px[i], px[i + 1], px[i + 2], px[i + 3]];
}

async function runHeadlessCheck() {
  const tmpDir = createTestUiDir();
  const renderer = await new NativeRenderer({ width: 320, height: 240, warp: true, windowed: false, toneMapping: THREE.NoToneMapping }).init();
  try {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0044cc);
    const camera = new THREE.PerspectiveCamera(50, 320 / 240, 0.1, 100);
    camera.position.set(0, 0, 3);

    renderer.beginFrame();
    renderer.render(scene, camera);

    native.createWebView(`https://${TEST_HOST}/index.html`, 320, 240, { [TEST_HOST]: tmpDir });
    const tInit0 = performance.now();
    const settled = native.webviewSyncCapture(5000);
    const initMs = performance.now() - tInit0;
    assert.equal(settled, true, 'initial webviewSyncCapture should settle');

    assert.equal(native.webviewCaptureStats().direct, false, 'headless keeps capture');
    const tRead0 = performance.now();
    const px1 = renderer.readPixels();
    const readMs = performance.now() - tRead0;
    const [rBtn, gBtn, bBtn] = pixelAt(px1, 320, 80, 70);
    assert.ok(rBtn > 220 && bBtn < 30, `expected bright red button at (80,70), got [${rBtn}, ${gBtn}, ${bBtn}]`);

    const [rBg, gBg, bBg] = pixelAt(px1, 320, 250, 180);
    assert.ok(bBg > 150 && rBg < 30, `expected pure 3D blue at (250,180), got [${rBg}, ${gBg}, ${bBg}]`);

    assert.equal(native.webviewHitTest(80, 70), true, 'hit test inside red button must be true');
    assert.equal(native.webviewHitTest(250, 180), false, 'hit test on transparent background must be false');

    assert.equal(native.webviewSendMouse('wheel', 0, 80, 70, 1), true, 'wheel before a move hits the button');
    native.webviewSendMouse('mousemove', 0, 80, 70);
    assert.equal(native.webviewSendMouse('wheel', 0, 250, 180, 1), false, 'wheel outside ignores the last move');
    assert.equal(native.webviewSendMouse('wheel', 0, 0, 0, 1), false, 'the origin is an explicit position');
    assert.equal(native.webviewSendMouse('wheel', 0, 80, 70, 0, 1), true, 'horizontal wheel reaches the button');
    const wheels = [];
    for (let i = 0; i < 100 && wheels.length < 2; i++) {
      await new Promise(r => setTimeout(r, 10));
      for (const msg of native.webviewPollMessages().map(s => JSON.parse(s))) if (msg.wheel) wheels.push(msg.wheel);
    }
    assert.ok(wheels.some(([x]) => x !== 0) && wheels.some(([, y]) => y !== 0), 'both wheel axes reach the DOM');

    assert.equal(native.webviewSendMouse('mousedown', 0, 80, 70), true, 'mousedown on button must be consumed');
    assert.equal(native.webviewSendMouse('mouseup', 0, 80, 70), true, 'mouseup on button must be consumed');
    const tClick0 = performance.now();
    assert.equal(native.webviewSyncCapture(5000), true, 'post-click webviewSyncCapture should settle');
    const clickMs = performance.now() - tClick0;

    const msgs = native.webviewPollMessages().map(s => JSON.parse(s));
    assert.ok(msgs.some(m => m && m.clicked === true), `expected {clicked:true} message, got ${JSON.stringify(msgs)}`);

    assert.equal(native.webviewSendMouse('mousedown', 0, 250, 180), false, 'mousedown on transparent bg must pass through');

    const tForce0 = performance.now();
    assert.equal(native.webviewSyncCapture(5000, true), true, 'forced webviewSyncCapture should settle');
    const forceMs = performance.now() - tForce0;

    const tHide0 = performance.now();
    native.webviewPostMessage(JSON.stringify({ hide: true }));
    for (let attempt = 0; attempt < 50 && native.webviewHitTest(80, 70); attempt++) {
      await new Promise(r => setTimeout(r, 10));
      native.webviewSyncCapture(5000);
    }
    const hideMs = performance.now() - tHide0;
    assert.equal(native.webviewHitTest(80, 70), false, 'hit test after hiding button must drop to false');

    const px2 = renderer.readPixels();
    const [rAfter, gAfter, bAfter] = pixelAt(px2, 320, 80, 70);
    assert.ok(bAfter > 150 && rAfter < 30, `expected pure 3D blue at (80,70) after hide, got [${rAfter}, ${gAfter}, ${bAfter}]`);

    const samples = [];
    const before = native.webviewCaptureStats().captures;
    for (let i = 0; i < 100; ++i) {
      const show = i % 2 === 0;
      const start = performance.now();
      native.webviewPostMessage(JSON.stringify({ hide: !show }));
      while (native.webviewHitTest(80, 70) !== show && performance.now() - start < 5000) {
        await new Promise(r => setTimeout(r, 5));
        native.webviewPollMessages();
      }
      assert.equal(native.webviewHitTest(80, 70), show, 'custom page hit mask at toggle ' + i);
      samples.push(performance.now() - start);
      const [red] = pixelAt(renderer.readPixels(), 320, 80, 70);
      assert.equal(red > 200, show, 'visible button at toggle ' + i);
    }
    const stats = native.webviewCaptureStats();
    assert.equal(stats.captures - before, 100, 'batch synchronous mutations once per frame');
    await new Promise(r => setTimeout(r, 100));
    assert.ok(native.webviewSyncCapture(5000));
    assert.equal(native.webviewCaptureStats().captures, stats.captures, 'static UI stays idle');
    native.webviewPostMessage(JSON.stringify({ hide: false, animate: true }));
    for (let i = 0; i < 100 && !native.webviewHitTest(80, 70); i++) {
      await new Promise(r => setTimeout(r, 10));
      native.webviewPollMessages();
    }
    assert.ok(native.webviewHitTest(80, 70), 'button visible during animation');
    assert.ok(native.webviewSyncCapture(1000, true), 'a capture need only reach its requested revision');
    const ticket = native.readTextureAsync(renderer.backend._frame.color, 320, 240, { compositeUI: true });
    native.destroyWebView();
    let captured;
    const deadline = performance.now() + 5000;
    while (!(captured = native.readTexturePoll(ticket, true)) && performance.now() < deadline) {
      await new Promise(r => setTimeout(r, 2));
    }
    assert.ok(captured && pixelAt(captured, 320, 80, 70)[0] > 200, 'recorded UI survives destruction before replay');
    console.log('UI toggle p95 ms', samples.sort((a, b) => a - b)[94], stats);
    console.log(`[webview-offscreen-check] headless ok (init=${initMs.toFixed(1)}ms, readClean=${readMs.toFixed(1)}ms, click=${clickMs.toFixed(1)}ms, forced=${forceMs.toFixed(1)}ms, hide=${hideMs.toFixed(1)}ms)`);
  } finally {
    native.destroyWebView();
    await renderer.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runWindowedCheck() {
  const { RenderPipeline } = await import('three/webgpu');
  const { pass, mrt, output, velocity } = await import('three/tsl');
  const { NativeFrameGen } = await import('../src/framegen.js');

  const tmpDir = createTestUiDir();
  const W = 1280, H = 720;
  const renderer = await new NativeRenderer({ width: W, height: H, windowed: true, frameGen: true }).init();
  let fg = null;
  try {
    const earlyUI = process.argv.includes('--early-ui');
    const page = `https://${TEST_HOST}/index.html`;
    if (earlyUI) {
      native.createWebView(page, W, H, { [TEST_HOST]: tmpDir });
      assert.ok(native.webviewSyncCapture(5000));
      assert.equal(native.webviewCaptureStats().direct, false);
    }
    const size = renderer.backend.openWindow('webview-offscreen-check', W, H);
    const curW = size.width || W;
    const curH = size.height || H;
    if (curW !== W || curH !== H) renderer.setSize(curW, curH, false);

    if (earlyUI) {
      native.webviewResize(curW, curH);
      native.webviewPollMessages();
    } else native.createWebView(page, curW, curH, { [TEST_HOST]: tmpDir });
    const tWin0 = performance.now();
    assert.equal(native.webviewSyncCapture(5000), true, 'windowed webviewSyncCapture should settle');
    const winSyncMs = performance.now() - tWin0;
    assert.equal(native.webviewHitTest(80, 70), true, 'windowed UI should have visible button pixels');

    assert.equal(native.setFullscreen(true), true, 'setFullscreen(true) should succeed');
    assert.equal(native.isFullscreen(), true, 'isFullscreen() should be true');
    assert.equal(native.setFullscreen(false), true, 'setFullscreen(false) should succeed');
    assert.equal(native.isFullscreen(), false, 'isFullscreen() should be false');
    native.pollEvents();
    renderer.backend.updateSize();

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0044cc);
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x33aa55 }));
    scene.add(box);
    const camera = new THREE.PerspectiveCamera(50, curW / curH, 0.1, 100);
    camera.position.set(0, 0.5, 3);
    camera.lookAt(0, 0, 0);

    const pipeline = new RenderPipeline(renderer);
    const scenePass = pass(scene, camera);
    scenePass.setMRT(mrt({ output, velocity }));
    pipeline.outputNode = scenePass;

    const fgQuery = native.queryFrameGen(true);
    assert.equal(typeof fgQuery.supported, 'boolean', 'frame generation probe must resolve');
    if (fgQuery.supported) {
      fg = new NativeFrameGen({ renderer, width: curW, height: curH });
      fg.enable({ frames: 2, scenePass });
      renderer.onFrame = () => fg.beginFrame();   // the SL frame token goes out whenever the node frame advances
    }

    function draw() {
      native.pollEvents();
      box.rotation.y += 0.1;
      renderer.beginFrame();
      if (fg && fg.enabled) {
        fg.drawFrame(scene, camera, () => pipeline.render());
        renderer.present(false);
      } else {
        pipeline.render();
        renderer.present(false);
      }
    }

    for (let f = 0; f < 6; f++) draw();
    const direct = (process.env.THREEDOG_WEBVIEW_DIRECT ?? '1') === '1';
    assert.equal(native.webviewCaptureStats().direct, direct);
    console.log('window overlay', native.webviewCaptureStats().overlayReason);
    const before = native.webviewCaptureStats().captures;
    native.webviewPostMessage(JSON.stringify({ animate: true }));
    const deadline = performance.now() + 12000;
    let done, presents = 0;
    while (!done && performance.now() < deadline) {
      draw();
      presents++;
      done = native.webviewPollMessages().map(m => JSON.parse(m)).find(m => m.animated);
      await new Promise(r => setTimeout(r, 8));
    }
    assert.ok(done, 'animation completed');
    const captures = native.webviewCaptureStats().captures - before;
    console.log('animation', { direct, presents, captures, pageHz: Math.round(1000 * done.animated / done.elapsed) });
    assert.equal(native.webviewCaptureStats().directBoxes, earlyUI && direct);
    if (earlyUI && direct) assert.equal(captures, 0);
    if (direct) assert.ok(captures < 10, 'presentation must bypass per-frame PNG');
    else assert.ok(captures > 0);
    const waits = [];
    let worstHit = 0;
    function hit() {
      const t = performance.now();
      const result = native.webviewHitTest(80, 70);
      worstHit = Math.max(worstHit, performance.now() - t);
      return result;
    }
    for (let i = 0; i < 20; ++i) {
      const hide = i % 2 === 0;
      const started = performance.now();
      // Bursts can span browser frames. Check the final state without forcing a capture.
      if (i % 4 === 0) {
        native.webviewPostMessage(JSON.stringify({ hide: !hide }));
        native.webviewPostMessage(JSON.stringify({ hide: !hide }));
      }
      native.webviewPostMessage(JSON.stringify({ hide }));
      for (let i = 0; i < 80 && hit() === hide; i++) {
        await new Promise(r => setTimeout(r, 10));
        native.webviewPollMessages();
      }
      assert.equal(native.webviewHitTest(80, 70), !hide);
      waits.push(performance.now() - started);
      if (!hide) {
        for (const action of ['mousedown', 'mouseup']) assert.ok(native.webviewSendMouse(action, 0, 80, 70));
        const messages = [];
        for (let j = 0; j < 60 && !messages.length; j++) {
          await new Promise(r => setTimeout(r, 5));
          messages.push(...native.webviewPollMessages().map(m => JSON.parse(m)).filter(m => m.clicked));
        }
        assert.equal(messages.length, 1);
      }
      assert.equal(native.webviewSendMouse('mousedown', 0, 280, 180), false);
      assert.equal(native.webviewHitTest(280, 180), false);
      if (earlyUI) assert.ok(native.webviewSyncCapture(5000, true));
      const [red] = pixelAt(renderer.readPixels(), curW, 80, 70);
      assert.equal(red > 200, !hide, 'screenshot includes exactly the visible overlay');
    }
    console.log('peak hit-test ms', worstHit, 'mask ready p95 ms', waits.sort((a,b) => a-b)[18]);
    assert.equal(native.webviewCaptureStats().direct, direct);
    if (fg && fg.enabled) {
      const desc = fg.describe();
      assert.ok(desc.status === 'ok' || desc.status === 'idle', `unexpected DLSS-G status: ${desc.status}`);
      fg.disable();
    }

    pipeline.dispose();
    console.log(`[webview-offscreen-check] windowed ok (dlssg=${fgQuery.supported ? 'on' : 'unsupported'}, initSync=${winSyncMs.toFixed(1)}ms)`);
  } finally {
    native.destroyWebView();
    await renderer.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--windowed')) {
  await runWindowedCheck();
  process.exit(0);
}

await runHeadlessCheck();

const selfPath = fileURLToPath(import.meta.url);
// Game startup can create the loading UI before the main window exists.
for (const [mode, args] of [['0', []], ['1', []], [undefined, ['--early-ui']]]) {
  const child = spawnSync(process.execPath, [selfPath, '--windowed', ...args], {
    stdio: 'inherit', env: { ...process.env, THREEDOG_WEBVIEW_DIRECT: mode }
  });
  if (child.status !== 0) process.exit(child.status ?? 1);
}
process.exit(0);
