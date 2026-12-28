// M6-5 verification:
// 1. Session-token protected camera.hold / camera.release in sceneMethods.js
// 2. Dev-only minimal F3 observation overlay: hotkey conflict notice, status bar, same-frame pixel pick,
//    flycam hold/move/restore, blur & camera-swap safety, undoable preview, physics/save copy-only guard,
//    structured diff copy (never writes source files or saves), and clean dispose.
// 3. Real release pack (tools/pack.mjs): 0 bytes of src/dev/f3Overlay.js ship while project WebView2 HUD still works.
// 4. 1-page high-SNR --handoff --brief CLI mode.
import '../src/register.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { createControlRegistry } = await import('../src/control/index.js');
const { registerSceneMethods } = await import('../src/control/sceneMethods.js');
const { createF3Overlay } = await import('../src/dev/f3Overlay.js');

const work = mkdtempSync(join(tmpdir(), 'threedog-m6-5-'));

try {
  // --- Part A: Token camera hold + F3 overlay lifecycle ---
  // Pixel attribution needs the projection from the completed draw, before the overlay opens.
  const eng = createEngine({ headless: true, tools: true, width: 320, height: 180, quality: { preset: 'low', rt: false } });
  const reg = createControlRegistry(eng);
  registerSceneMethods(reg, eng, {});
  let f3 = null;
  try {
  eng.input.bind({ debugToggle: ['F3'], jump: ['Space'] });

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 10),
    new THREE.MeshStandardMaterial({ color: 0x334455, roughness: 0.9 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.name = 'floor';
  eng.scene.add(floor);

  const propBox = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 1.5, 1.5),
    new THREE.MeshStandardMaterial({ color: 0xd04030, roughness: 0.6 }),
  );
  propBox.position.set(0, 0.75, 0);
  propBox.name = 'renderProp';
  propBox.userData.id = 'renderProp';
  eng.scene.add(propBox);

  const physBox = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x30a050 }),
  );
  physBox.position.set(3, 0.5, 0);
  physBox.name = 'physBox';
  physBox.userData = { id: 'physBox', rigid: true };
  eng.scene.add(physBox);

  const savedBox = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x3060d0 }),
  );
  savedBox.position.set(-3, 0.5, 0);
  savedBox.name = 'savedBox';
  savedBox.userData = { id: 'savedBox', saved: true };
  eng.scene.add(savedBox);

  const sun = new THREE.DirectionalLight(0xffffff, 2.5);
  sun.position.set(4, 8, 5);
  sun.name = 'sun';
  eng.scene.add(sun);

  eng.camera.position.set(0, 1.2, 4.5);
  eng.camera.lookAt(0, 0.75, 0);
  eng.camera.updateMatrixWorld(true);

  await eng.start();
  await runFrames(eng, 2);

  // A1. Token-protected camera hold rejects wrong token/owner
  const holdRes = await reg.invoke('camera.hold', { owner: 'script-a', priority: 'script' });
  assert.ok(holdRes.value.token, 'camera.hold returns a session token');
  await assert.rejects(
    () => reg.invoke('camera.release', { token: 'wrong-token' }),
    /token mismatch/,
    'wrong token must not release another controller hold',
  );
  await assert.rejects(
    () => reg.invoke('camera.release', { owner: 'intruder' }),
    /cannot be released/,
    'wrong owner must not release another controller hold',
  );
  const relRes = await reg.invoke('camera.release', { token: holdRes.value.token, owner: 'script-a' });
  assert.equal(relRes.value.released, true);

  // A2. F3 overlay hotkey conflict detection + status bar
  const notices = [];
  f3 = createF3Overlay(eng, { hotkey: 'F3', control: reg, onNotice: n => notices.push(n) });
  assert.equal(f3.hotkeyConflict, true, 'must detect F3 conflict with game action');
  assert.deepEqual(f3.conflictActions, ['debugToggle']);
  assert.equal(notices.length, 1);

  const st = await f3.toggle(true);
  assert.equal(st.open, true);
  assert.equal(st.persistedToDisk, false);
  assert.ok(typeof st.renderPath === 'string');
  assert.ok(typeof st.exposureOwner === 'string');

  // A3. Same-frame opaque pixel pick (reuses M6-1 pixel())
  const picked = await f3.pick(160, 90);
  assert.equal(picked.attribution?.kind, 'opaque', 'F3 pick reuses M6-1 opaque attribution');
  assert.equal(picked.attribution?.verified, true);
  assert.equal(picked.attribution?.name, 'renderProp');

  // A4. Flycam acquires token hold, moves + rotates camera across rendered frames (no pose snapback), rejects unauthorized camera.set, and restores cleanly on blur
  const origPos = eng.camera.position.toArray();
  const origQuat = eng.camera.quaternion.toArray();
  const fly = await f3.toggleFlycam(true);
  assert.equal(fly.flycam, true);
  assert.ok(fly.token, 'flycam acquires session token');
  await assert.rejects(
    () => reg.invoke('camera.set', { position: [99, 99, 99], owner: 'intruder' }),
    /cannot be mutated|held by/,
    'unauthorized camera.set must not mutate active dev:f3 hold',
  );
  const moved = await f3.moveFlycam({ forward: 1.5, up: 0.5, yawDelta: 0.45, pitchDelta: 0.15 });
  await runFrames(eng, 2);
  assert.notDeepEqual(eng.camera.position.toArray().map(n => +n.toFixed(2)), origPos.map(n => +n.toFixed(2)));
  assert.notDeepEqual(eng.camera.quaternion.toArray().map(n => +n.toFixed(3)), origQuat.map(n => +n.toFixed(3)), 'flycam rotation must persist across rendered frames');
  assert.deepEqual(eng.camera.quaternion.toArray().map(n => +n.toFixed(4)), moved.quaternion.map(n => +n.toFixed(4)), 'camera quaternion must match hold pose after draw');

  // A4b. captureAov & compareRegions work cleanly with real arguments & raw RGBA buffers
  const aovRes = await f3.captureAov('depth', { rect: { x: 0, y: 0, width: 16, height: 16 } });
  assert.equal(aovRes.ok, true);
  assert.deepEqual(Object.keys(aovRes.channels), ['depth'], 'captureAov("depth") must capture only requested channel');
  assert.equal(aovRes.channels.depth.width, 16);
  const bufA = new Uint8Array(16 * 16 * 4).fill(120);
  const bufB = new Uint8Array(bufA);
  assert.equal(f3.compareRegions(bufA, bufB, 16, 16).ok, true, 'compareRegions must pass identical raw RGBA buffers');
  bufB[0] = 250; bufB[1] = 10; bufB[2] = 10;
  assert.equal(f3.compareRegions(bufA, bufB, 16, 16).ok, false, 'compareRegions must detect localized pixel defect');

  // A4c. THREEDOG_PACKED=1 strictly forbids creating F3 overlay
  const prevPacked = process.env.THREEDOG_PACKED;
  process.env.THREEDOG_PACKED = '1';
  try {
    assert.throws(() => createF3Overlay(eng), e => e.code === 'f3-packed-forbidden');
  } finally {
    if (prevPacked === undefined) delete process.env.THREEDOG_PACKED;
    else process.env.THREEDOG_PACKED = prevPacked;
  }

  eng.events.emit('window:blur');
  await new Promise(r => setTimeout(r, 15));
  assert.equal(f3.flycam, false, 'window:blur auto-releases flycam');
  assert.deepEqual(eng.camera.position.toArray().map(n => +n.toFixed(3)), origPos.map(n => +n.toFixed(3)), 'blur restores original camera');

  // A5. Camera swap protection: never clobber a new camera swapped by the game
  await f3.toggleFlycam(true);
  const newCam = new THREE.PerspectiveCamera(50, 320 / 180, 0.1, 100);
  newCam.position.set(2.5, 2.5, 4.5);
  newCam.lookAt(0, 0.75, 0);
  eng.camera = newCam;
  await runFrames(eng, 2);
  await f3.toggle(false);
  assert.deepEqual(eng.camera.position.toArray(), [2.5, 2.5, 4.5], 'closing F3 must NOT clobber game-swapped camera');

  // A6. Undoable preview + physics/save copy-only guard + structured diff copy
  const lightPrev = f3.preview({ target: sun, prop: 'intensity', value: 6.0, space: 'scene', unit: 'lux' });
  assert.equal(lightPrev.applied, true);
  assert.equal(sun.intensity, 6.0);

  const propPrev = f3.preview({ target: 'renderProp', prop: 'position', value: [1, 2, 0], space: 'world', unit: 'm' });
  assert.equal(propPrev.applied, true);
  assert.deepEqual(propBox.position.toArray(), [1, 2, 0]);

  const physPrev = f3.preview({ target: 'physBox', prop: 'position', value: [9, 9, 9], space: 'world', unit: 'm' });
  assert.equal(physPrev.applied, false, 'physics target must refuse live mutation');
  assert.equal(physPrev.copyOnly, true);
  assert.deepEqual(physBox.position.toArray(), [3, 0.5, 0], 'physics target untouched');

  const savePrev = f3.preview({ target: 'savedBox', prop: 'position', value: [-9, 9, 9], space: 'world', unit: 'm' });
  assert.equal(savePrev.applied, false, 'saved target must refuse live mutation');
  assert.equal(savePrev.copyOnly, true);
  assert.deepEqual(savedBox.position.toArray(), [-3, 0.5, 0], 'saved target untouched');

  const diff = f3.copyDiff();
  assert.equal(diff.format, 'threedog.f3.diff.v1');
  assert.equal(diff.persistedToDisk, false);
  assert.equal(diff.entries.length, 4);
  assert.equal(diff.entries[0].oldValue, 2.5);
  assert.equal(diff.entries[0].newValue, 6.0);
  assert.equal(diff.entries[0].controller, 'dev:f3');

  // Undo restores all in-memory previews
  assert.equal(f3.undo().undone, true);
  assert.deepEqual(propBox.position.toArray(), [0, 0.75, 0]);
  assert.equal(f3.undo().undone, true);
  assert.equal(sun.intensity, 2.5);

  const originalColor = sun.color.clone();
  sun.color.setRGB(4, 2, 1);
  f3.preview({ target: sun, prop: 'color', value: '#332211' });
  f3.undo();
  assert.deepEqual(sun.color.toArray(), [4, 2, 1]);
  sun.color.copy(originalColor);
  const precise = 1 / 3;
  propBox.position.x = precise;
  const edit = f3.preview({ target: 'renderProp', prop: 'position', value: [0, 0, 0] });
  edit.diff.oldValue[0] = 42;
  f3.undo();
  assert.equal(propBox.position.x, precise);
  propBox.position.x = 0;

  // Screenshot works
  const shotPath = join(work, 'f3-shot.png');
  f3.screenshot(shotPath);
  assert.ok(existsSync(shotPath), 'screenshot written');
  } finally {
    await f3?.dispose();
    reg.dispose();
    await eng.dispose();
  }

  // --- Part B: Release pack ships 0 bytes of src/dev/f3Overlay.js while project HUD still works ---
  const gameDir = join(work, 'hud-game');
  const distDir = join(work, 'dist');
  mkdirSync(gameDir, { recursive: true });
  writeFileSync(join(gameDir, 'hud.html'), '<!doctype html><html><body><div id="hud">OK</div></body></html>', 'utf8');
  writeFileSync(join(gameDir, 'main.mjs'), `import { createEngine, runFrames } from 'threedog-native';
import { Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight } from 'three/webgpu';
import { join } from 'node:path';

const eng = createEngine({ headless: true, width: 160, height: 120, quality: { preset: 'low', rt: false } });
const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x4488cc }));
eng.scene.add(box);
const sun = new DirectionalLight(0xffffff, 2);
sun.position.set(2, 4, 3);
eng.scene.add(sun);
eng.camera.position.set(0, 1, 3);
eng.camera.lookAt(0, 0, 0);
await eng.start();
eng.ui.load(join(import.meta.dirname, 'hud.html'));
eng.ui.send({ type: 'ping' });
await runFrames(eng, 1);
await eng.dispose();
console.log('PACKED_HUD_OK');
`, 'utf8');

  const nativeRoot = resolve(import.meta.dirname, '..');
  const packRun = spawnSync(process.execPath, [
    join(nativeRoot, 'tools/pack.mjs'),
    join(gameDir, 'main.mjs'),
    '--out', distDir,
    '--name', 'HudGame',
    '--console',
    '--upscaler', 'off',
    '--no-rt',
  ], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(packRun.status, 0, `pack.mjs failed:\n${packRun.stdout}\n${packRun.stderr}`);

  // Walk distDir to guarantee 0 bytes of f3Overlay / src/dev shipped
  const packedFiles = [];
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else packedFiles.push(p.replaceAll('\\', '/'));
    }
  };
  walk(distDir);
  const leaked = packedFiles.filter(f => f.includes('f3Overlay') || /\/native\/src\/dev\//.test(f));
  assert.deepEqual(leaked, [], `dev overlay leaked into release pack: ${leaked.join(', ')}`);

  // Run packed exe to confirm project WebView2 HUD still works with THREEDOG_PACKED=1
  const exeRun = spawnSync(join(distDir, 'HudGame.exe'), [], { encoding: 'utf8', timeout: 60000 });
  assert.equal(exeRun.status, 0, `HudGame.exe failed:\n${exeRun.stdout}\n${exeRun.stderr}`);
  assert.ok(exeRun.stdout.includes('PACKED_HUD_OK'), `missing PACKED_HUD_OK:\n${exeRun.stdout}`);

  // --- Part C: --handoff --brief 1-page high-SNR output ---
  const briefRun = spawnSync(process.execPath, [
    join(nativeRoot, 'bin/threedog-native.mjs'),
    '--handoff', join(gameDir, 'main.mjs'),
    '--brief',
  ], { encoding: 'utf8' });
  assert.equal(briefRun.status, 0, `handoff --brief failed:\n${briefRun.stderr}`);
  const brief = JSON.parse(briefRun.stdout);
  assert.equal(brief.format, 'threedog.handoff.brief.v1');
  assert.equal(brief.entry, 'main.mjs');
  assert.ok(Array.isArray(brief.writers));
  assert.ok(Array.isArray(brief.invariants));
  assert.ok(Array.isArray(brief.unknowns));
  assert.ok(typeof brief.verify === 'string' && brief.verify.includes('--observe'));

  console.log('PASS m6-5-f3-overlay-and-pack-check');
} finally {
  rmSync(work, { recursive: true, force: true });
}
