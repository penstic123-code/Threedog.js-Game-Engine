#!/usr/bin/env node
// Verifies Step 3C: native-ui-fn guard, WebView2 remote UI parts, choice cursor, fn handle release, settings split, next-launch quality tier, and { module } parts.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { toast } = await import('../../engine/ui/UI.js');
const { hud } = await import('../../engine/modules/hud/index.js');
const { dialogue } = await import('../../engine/modules/gameplay/Dialogue.js');
const { quests } = await import('../../engine/modules/gameplay/Quests.js');
const { settings } = await import('../../engine/modules/settings/Settings.js');

const tempDir = mkdtempSync(join(tmpdir(), 'native-ui-bridge-'));
const tempDirHw = mkdtempSync(join(tmpdir(), 'native-ui-hw-'));
const engines = [];
const track = e => { engines.push(e); return e; };

function pixelAt(px, w, x, y) {
  const i = (y * w + x) * 4;
  return [px[i], px[i + 1], px[i + 2], px[i + 3]];
}

try {
  // 1. native-ui-fn guard on createEngine({ ui }), ui.set, and ui.templates
  assert.throws(
    () => createEngine({ headless: true, warp: true, draw: () => {}, ui: { toast: () => ({}) } }),
    err => err?.code === 'native-ui-fn' && typeof err.fix === 'string' && err.fix.includes('module:'),
  );

  const engine = track(createEngine({
    title: 'Bridge Game', gameplay: true, state: true, audio: {}, tools: true,
    name: 'bridge-game',
    width: 640,
    height: 360,
    headless: true,
    warp: true,
    saveDir: tempDir,
    ui: { title: { title: 'Bridge Game' } },
  }));

  assert.throws(
    () => engine.ui.set('toast', () => ({})),
    err => err?.code === 'native-ui-fn' && typeof err.fix === 'string' && err.fix.includes('module:'),
  );
  assert.throws(
    () => { engine.ui.templates.quests = () => '<p>x</p>'; },
    err => err?.code === 'native-ui-fn' && typeof err.fix === 'string' && err.fix.includes('module:'),
  );

  // 2. Title screen + WebView2 pixels + choice cursor + fn handle release
  engine.use(hud());
  engine.use(dialogue());
  engine.use(quests({ notify: false }));
  engine.use(settings({ sections: ['game', 'graphics', 'audio', 'controls'], freezeWorld: true }));

  engine.scene.background = new THREE.Color(0x0044cc);
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: 0x33aa55 }),
  );
  engine.scene.add(box);
  engine.camera.position.set(0, 0.5, 3);
  engine.camera.lookAt(0, 0, 0);

  await engine.start();
  assert.equal(engine.ui.isOpen('title'), true, 'title screen should open after start()');
  assert.equal(engine.dev.runState.state, 'title-frozen', 'title screen should freeze gameplay');
  assert.ok(engine.ui._fnCount() > 0, 'title screen should register item run callbacks');

  await engine.ui.wait();
  await engine.dev.step(1 / 60);
  const pxTitle = engine.renderer.readPixels();
  const [tr, tg, tb] = pixelAt(pxTitle, 640, 20, 20);
  assert.ok(tr < 60 && tg < 60 && tb < 60, `expected dark title backdrop (#202022) over blue scene, got [${tr}, ${tg}, ${tb}]`);

  // Step 1 frame so Focus entry's `fresh` clears, then press Enter to click Start via domCursor in WebView2.
  await engine.dev.step(1 / 60);
  engine.input._keyDown('Enter', 'keyboard');
  await engine.dev.step(1 / 60);
  engine.input._keyUp('Enter');

  for (let i = 0; i < 60 && !engine.session.playing; i++) {
    await engine.ui.wait();
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(engine.session.playing, true, 'confirm on title Start should start session');
  assert.equal(engine.ui.isOpen('title'), false, 'title screen should close after Start');
  assert.equal(engine.ui._fnCount(), 0, 'title function handles must be freed on close');

  // The WebView hosts the quest painter. Input and modal registration stay in the game.
  engine.quests.define('q1', { title: 'Find a map', steps: [{ text: 'Reach the hill', done: () => false }] });
  engine.quests.start('q1');
  await engine.ui.wait();
  await engine.dev.step(1 / 60);
  const closed = Uint8Array.from(engine.renderer.readPixels());
  assert.equal(engine.ui.open('questLog'), true);
  await engine.ui.wait();
  await engine.dev.step(1 / 60);
  const opened = engine.renderer.readPixels();
  assert.ok(opened.some((v, i) => Math.abs(v - closed[i]) > 80), 'questLog must change the captured page');
  engine.ui.close('questLog');
  await engine.ui.wait();

  // 3. Toast + HUD counter & button + fn handle release
  toast(engine, 'Hello Native', { ms: 500 });
  engine.hud.add({ kind: 'counter', id: 'gold', label: 'Gold', value: 42 });
  let waveClicked = 0;
  const hb = engine.hud.add({ kind: 'button', id: 'wave', label: 'Wave', run: () => { waveClicked++; } });
  await engine.dev.step(1 / 60);
  await engine.ui.wait();
  assert.equal(engine.ui._fnCount(), 1, 'hud button should hold exactly 1 function handle');
  hb.remove();
  await engine.dev.step(1 / 60);
  await engine.ui.wait();
  assert.equal(engine.ui._fnCount(), 0, 'removing the hud button must free its function handle');

  // 4. Dialogue with 2 choices + typewriter + cursor selection + fn handle release
  let picked = null;
  // A click can cross several typewriter or cursor redraws in the WebView queue.
  const overlay = engine.ui._overlay, send = overlay.send;
  const choices = [];
  overlay.send = function (msg) {
    if (msg.type === 'part:update' && msg.data?.choose?.$fn) choices.push(msg.data.choose.$fn);
    return send.call(this, msg);
  };
  const dlgDone = engine.dialogue.say({
    start: {
      speaker: 'Guide',
      text: 'Pick one',
      choices: [
        { text: 'Alpha', next: null, do: () => { picked = 'Alpha'; } },
        { text: 'Beta', next: null, do: () => { picked = 'Beta'; } },
      ],
    },
  });
  for (let i = 0; i < 60 && engine.dialogue.typing; i++) {
    await engine.dev.step(1 / 60);
  }
  assert.equal(engine.dialogue.typing, false, 'dialogue typewriter should finish');
  await engine.ui.wait();
  assert.equal(engine.ui._fnCount(), 2, 'dialogue should hold advance + choose handles while open');

  engine.input._keyDown('ArrowDown', 'keyboard');
  await engine.dev.step(1 / 60);
  engine.input._keyUp('ArrowDown');
  engine.input._keyDown('Enter', 'keyboard');
  await engine.dev.step(1 / 60);
  engine.input._keyUp('Enter');

  await dlgDone;
  await engine.ui.wait();
  overlay.send = send;
  assert.ok(choices.length > 1 && new Set(choices).size === 1, 'redrawing a question must preserve queued clicks');
  assert.equal(picked, 'Beta', 'ArrowDown + Enter should pick Beta');
  assert.equal(engine.dialogue.speaking, null, 'dialogue should end after picking choice');
  assert.equal(engine.ui._fnCount(), 0, 'dialogue hide must free its function handles');

  // 5. Settings menu split + native quality tier persistence
  assert.equal(engine.ui.open('settings'), true, 'settings window should open');
  await engine.ui.wait();
  assert.equal(engine.describe().settings.open, true);
  assert.equal(engine.time.frozen, true, 'settings({ freezeWorld: true }) should freeze world');

  engine.settings.applyPreset('ultra');
  assert.equal(engine.gfx.quality.get('shadows'), 'ultra', 'a preset moves the graphics points while running (native Quality reads them every frame)');
  assert.equal(engine.settings.get('quality'), 'ultra', 'settings.get("quality") should report chosen preset');

  const stored = JSON.parse(readFileSync(join(tempDir, '_storage.json'), 'utf8'));
  const settingsRaw = stored[engine.saves.storageKey('settings')];
  assert.ok(settingsRaw, 'settings should persist to saveDir/_storage.json');
  assert.equal(JSON.parse(settingsRaw).values.quality, 'ultra');

  engine.ui.close('settings');
  await engine.ui.wait();
  assert.equal(engine.time.frozen, false, 'closing settings should unfreeze world');
  assert.equal(engine.ui._fnCount(), 0);
  await engine.dispose();

  // 6. Next-launch quality tier applied from _storage.json on hardware GPU when > 'low'
  const hw1 = track(createEngine({
    title: 'HW Quality',
    name: 'hw-quality',
    width: 128,
    height: 128,
    headless: true,
    warp: false,
    saveDir: tempDirHw,
  }));
  hw1.use(settings());
  assert.equal(hw1.saves, undefined);
  assert.equal(hw1.settings.sections.has('saves'), false);
  assert.equal(hw1.settings.sections.has('audio'), !!hw1.audio);
  await hw1.start();
  if (hw1.quality.caps.ceiling !== 'low') {
    hw1.settings.applyPreset('low');
    assert.equal(hw1.gfx.quality.get('shadows'), 'low', 'the chosen preset lands on the points at once');
    await hw1.dispose();

    const hw2 = track(createEngine({
      title: 'HW Quality',
      name: 'hw-quality',
      width: 128,
      height: 128,
      headless: true,
      warp: false,
      saveDir: tempDirHw,
      quality: 'auto',
    }));
    hw2.use(settings());   // the settings module reads the stored file (the engine itself no longer does)
    await hw2.start();
    assert.equal(hw2.gfx.quality.get('shadows'), 'low', 'next launch should boot at the stored low preset');
    await hw2.dispose();
  } else {
    await hw1.dispose();
  }

  // 7. Custom { module } UI part loaded inside WebView2
  writeFileSync(join(tempDir, 'myPart.js'), `
export default function myToast(engine) {
  let el = null;
  return {
    show(d) {
      if (d.fail) throw Error('part failure');
      if (!el) {
        el = document.createElement('div');
        el.style.cssText = 'position:fixed;left:0;top:0;width:160px;height:80px;background:#00ff00;color:#000;';
        engine.ui.root.appendChild(el);
      }
      el.textContent = d.text || '';
      el.hidden = false;
    },
    hide() { if (el) el.hidden = true; },
    dispose() { el?.remove(); el = null; },
  };
}
`, 'utf8');

  const e2 = track(createEngine({
    title: 'Bridge Game',
    name: 'bridge-game',
    width: 320,
    height: 180,
    headless: true,
    warp: true,
    devRoot: tempDir, tools: true,
    saveDir: tempDir,
    ui: { toast: { module: './myPart.js' } },
  }));
  e2.scene.background = new THREE.Color(0x0044cc);
  e2.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x223344 })));
  e2.camera.position.set(0, 0, 3);

  await e2.start();
  e2.ui.get('toast').show({ fail: true });
  const failedShow = () => assert.rejects(e2.ui.wait(), err => err.code === 'native-ui-init' && /part failure/.test(err.message));
  await Promise.all([failedShow(), failedShow()]);
  await failedShow();
  e2.ui.get('toast').show({ text: 'Recovered' });
  await e2.ui.wait();
  e2.ui.set('toast', { module: './myPart.js', export: 'absent' });
  e2.ui.get('toast').show({});
  await assert.rejects(e2.ui.wait(), /must export a function named absent/);
  e2.ui.set('toast', { module: './myPart.js' });
  toast(e2, 'Custom Module Toast');
  await e2.ui.wait();
  await e2.dev.step(1 / 60);
  const pxCustom = e2.renderer.readPixels();
  const [cr, cg, cb] = pixelAt(pxCustom, 320, 40, 40);
  assert.ok(cg > 200 && cr < 30 && cb < 30, `expected green custom { module } toast at (40,40), got [${cr}, ${cg}, ${cb}]`);
  await e2.dispose();

  // The page may only finish navigation when a short scripted capture
  // pumps WebView2. Its synchronous ready/reply must reach the saved image.
  const { runFrames } = await import('../src/scripted.js');
  const { decodeImage } = await import('../../tools/lib/image.mjs');
  const custom = track(createEngine({ headless: true, width: 320, height: 180, saveDir: tempDir }));
  await custom.start();
  const page = join(tempDir, 'ready.html'), png = join(tempDir, 'ready.png');
  writeFileSync(page, `<!doctype html><body><script>
    chrome.webview.addEventListener('message', () => {
      document.body.style.background = '#00ff00';
    });
    chrome.webview.postMessage('ready');
  </script></body>`);
  custom.ui.on(m => { if (m === 'ready') custom.ui.send({ paint: true }); });
  custom.ui.load(page);
  await runFrames(custom, 1, { shot: png, allowBlank: true });
  const image = await decodeImage(readFileSync(png));
  const [r, g, b] = pixelAt(image.data, image.width, 30, 30);
  assert.ok(g > 220 && r < 30 && b < 30, 'custom UI missing from the first scripted shot');
  await custom.dispose();

  console.log(`[ui-bridge-check] ok (waveClicked=${waveClicked}, picked=${picked})`);
} finally {
  for (const e of engines) {
    try { await e.dispose(); } catch { /* already disposed */ }
  }
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(tempDirHw, { recursive: true, force: true });
}
process.exit(0);
