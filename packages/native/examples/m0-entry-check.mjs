// Native public entry, projection swaps and teardown. Run from packages/native.
// Run once headless and once with --window. --faults isolates the failure cases.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THREE as T, createEngine, runFrames, untilDisposed } from 'threedog-native/core';

const headless = !process.argv.includes('--window');
const saveDir = mkdtempSync(join(tmpdir(), 'native-entry-'));
const options = { headless, width: 192, height: 108, saveDir, frameGen: false,
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } };
const wrongProjection = camera => camera.isPerspectiveCamera
  ? new T.OrthographicCamera(-2, 2, 1, -1, 0.1, 100) : new T.PerspectiveCamera();
const cameraError = { code: 'native-quality-camera-type' };

async function faults() {
  // A user callback runs after the pipeline has chosen its projection, before prepared.
  const failures = [];
  // A request before start may never see engine:ready. It must not strand a frame waiter.
  const pending = createEngine(options);
  pending.mod.get('render.upscaler').take({ owner: 'early', layer: 'settings', set: 'invalid' });
  let settled = false;
  const waiting = pending.host.drawReady();
  waiting?.then(() => { settled = true; });
  await Promise.resolve();
  await pending.dispose();
  if (waiting && !settled) failures.push('stranded switch');
  // After Three yields, compilation can still submit commands to the device.
  const compiling = createEngine(options);
  compiling.scene.add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicNodeMaterial()));
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const compile = compiling.renderer.compileAsync.bind(compiling.renderer);
  let finished = false, ready = false;
  compiling.events.once('engine:ready', () => { ready = true; });
  compiling.renderer.compileAsync = async (...args) => {
    const building = compile(...args); // collect synchronously under the correct pass
    entered.resolve();
    await Promise.all([building, resume.promise]);
    finished = true;
  };
  const started = assert.rejects(compiling.start(), { code: 'engine-disposed' });
  await entered.promise;
  const closing = compiling.dispose().then(() => assert.ok(finished));
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  await Promise.all([started, closing]);
  assert.equal(ready, false);
  for (const ortho of [false, true]) {
    let rejection, attempts = 0;
    const e = createEngine({ ...options, renderProfile: 'unlit-flat',
      quality: { ...options.quality, sceneColor(color) {
        attempts++;
        try { e.camera = wrongProjection(e.camera); } catch (error) { rejection = error.code; }
        return color;
      } } });
    if (ortho) e.camera = wrongProjection(e.camera);
    const camera = e.camera;
    const scene = e.scene;
    let conflict;
    e.gfx.post.add({ name: 'swap', slot: 'ldr', node(color) {
      try { e.scene = new T.Scene(); } catch (error) { conflict = error.code; }
      return color;
    } });
    e.scene.add(new T.Group());
    try {
      await e.start();
      assert.ok(attempts);
      if (conflict !== 'native-post-conflict' || e.scene !== scene) failures.push('lost scene');
      if (rejection !== cameraError.code || camera !== e.camera || e.describe('error').error) failures.push('projection ' + camera.type);
      const query = e.explain({ module: 'notInstalled' });
      assert.equal(query.ok, false);
      assert.deepEqual(e.explain('module', 'notInstalled'), query);
      assert.equal(e.explain({ thing: 'absent' }).ok, false);
    } finally {
      const closeAudio = e.host.closeAudio.bind(e.host);
      let closed = 0;
      e.host.closeAudio = () => { closeAudio(); closed++; };
      const wait = untilDisposed(e).then(() => closed);
      const closing = e.dispose();
      if (await wait !== 1) failures.push('early return ' + camera.type);
      await closing;
      await untilDisposed(e);
      assert.equal(closed, 1);
    }
  }
  assert.deepEqual(failures, []);
  console.log('ok queries, view guards and full teardown');
}

async function round(ortho, index, custom = false) {
  const start = performance.now();
  let draws = 0;
  const e = createEngine({ ...options, renderProfile: ortho ? 'unlit-flat' : { exposure: 'fixed', ao: false, shadows: false },
    draw: custom ? (s, c) => { draws++; e.renderer.render(s, c); } : null });
  const mesh = new T.Mesh(new T.BoxGeometry(), ortho ? new T.MeshBasicMaterial({ color: 0xed5820 }) : new T.MeshStandardMaterial({ color: 0x4499fa }));
  if (ortho) e.camera = wrongProjection(e.camera);
  e.camera.position.set(0, 0, 3);
  e.scene.add(mesh);
  e.input.bind({ action: ['KeyN'] });
  let pressed = 0;
  e.onFixed(() => { if (e.input.pressed('action')) pressed++; });
  try {
    await e.start();
    const launch = performance.now() - start;
    const next = e.camera.clone();
    next.position.x = 0.1;
    e.camera = next;
    assert.equal(e.camera, next);
    if (!custom) assert.throws(() => { e.camera = wrongProjection(next); }, cameraError);
    assert.equal(e.camera, next);
    const scene = new T.Scene();
    scene.add(mesh, new T.AmbientLight(0xffffff, 2));
    e.scene = scene;
    assert.equal(e.scene, scene);
    assert.throws(() => { e.scene = {}; }, { code: 'native-view-swap' });
    assert.equal(e.scene, scene);
    await runFrames(e, 3, { press: 'KeyN:0-0' });
    assert.equal(pressed, 1);
    if (custom) assert.ok(draws);
    else {
      assert.equal(e.quality.scenePass.scene, scene);
      assert.ok(e.quality.camera.matrixWorld.equals(next.matrixWorld));
    }
    const dt = [];
    for (let i = 0; i < 24; i++) {
      const then = performance.now();
      await runFrames(e, 1);
      dt.push(performance.now() - then);
    }
    const pixels = e.renderer.readPixels();
    assert.ok(new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4)).size > 1);
    const memory = e.renderer.frame.describe().memory;
    console.log(JSON.stringify({ headless, ortho, index, custom, launch, dt, pressed,
      hash: createHash('sha256').update(pixels).digest('hex'), rss: process.memoryUsage().rss, memory }));
  } finally {
    await Promise.all([e.dispose(), e.dispose()]);
    assert.equal(e.phase, 'disposed');
    mesh.geometry.dispose();
    mesh.material.dispose();
    console.log('closed', index, process.memoryUsage().rss);
  }
}
if (process.argv.includes('--faults')) await faults();
else {
  for (const ortho of [true, false]) for (let i = 0; i < 2; i++) await round(ortho, i);
  await round(true, 0, true);
  console.log('ok entry and reopen', headless ? 'headless' : 'window');
}
