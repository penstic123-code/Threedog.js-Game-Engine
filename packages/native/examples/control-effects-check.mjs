// Real local RPC effects, with one small scene shared by all checks. No game playthrough.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
import { createEngine, THREE } from '../src/core.js';
import { connect } from '../src/control/client.js';

isolateTestSession();
const root = tempProject('3dog-effects-');
const round = { score: 1 };
let outside = 1, ticks = 0, updates = 0, e, c;
const call = (name, args) => c.call(name, args);
const counters = () => [ticks, updates, e.renderCount, e.renderer.info.frame];
const delta = start => counters().map((x, i) => x - start[i]);
before(async () => {
  e = createEngine({ headless: true, dev: true, devRoot: root, saveDir: root, seed: 9, state: true, cameras: true,
    width: 160, height: 90, renderProfile: 'unlit-flat', quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off' } });
  e.saves.define('round', { state: round });
  function box(name, size, x, z) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), new THREE.MeshBasicMaterial({ color: 0xcc4422 }));
    mesh.name = name;
    mesh.position.set(x, 0, z);
    e.scene.add(mesh);
  }
  box('center', 1, 0, 0);
  box('side', 0.1, 0.32, 2);
  e.camera.position.set(0, 0, 3);
  e.camera.lookAt(0, 0, 0);
  e.onFixed(() => ticks++);
  e.onFrame(() => updates++);
  await e.start();
  c = await connect({ root, pid: process.pid });
  await call('engine.step', { frames: 3 });
});
after(async () => {
  await e?.dispose();
  assert.deepEqual(e?._disposeErrors ?? [], []);
});

test('remote no-draw and rendered steps match local hook cadence and measured counters', async () => {
  for (const render of [false, true]) {
    const start = counters();
    const result = await call('engine.step', { frames: 60, render });
    const actual = delta(start);
    const local = counters();
    for (let i = 0; i < 60; i++) await e.dev.step(1 / 60, { render, describe: false });
    console.log({ render, rpc: actual, local: delta(local) });
    assert.deepEqual(actual, delta(local));
    assert.deepEqual(actual, [60, 60, render ? 60 : 0, render ? 60 : 0]);
    assert.equal(result.stepped, 60);
    assert.equal(result.rendered, actual[2]);
  }
});

test('a no-draw step cannot silently relabel old pixels, and a draw does not advance the simulation', async () => {
  const pixel = { x: 80, y: 45 };
  const { before, after } = await call('engine.step', { frames: 2, render: false });
  const start = counters();
  const stale = err => err.kind === 'state' && /capture\.frame/.test(err.message);
  for (const [method, params] of [['capture.pixel', pixel], ['capture.frame'], ['capture.diagnose'], ['capture.frameAsync']]) {
    await assert.rejects(call(method, params), stale);
  }
  assert.equal(after.drawTick, before.simTick);
  assert.deepEqual(delta(start), [0, 0, 0, 0]);
  const shot = await call('capture.frame', { render: true, withUI: false });
  const actual = await call('capture.pixel', pixel);
  assert.equal(shot.drawTick, after.simTick);
  assert.equal(actual.drawTick, after.simTick);
  assert.deepEqual(delta(start), [0, 0, 1, 1]);
});

test('malformed or out-of-range sequence fails before any event or step', async () => {
  const down = { op: 'keyDown', code: 'KeyA' };
  for (const last of [{ op: 'keyUp', code: 'KeyA', atFrame: 2 }, { op: 'unknown' },
    { op: 'keyUp' }, { op: 'mouseMove', x: 1 }, { op: 'keyUp', code: 'KeyA', atFrame: -1 }]) {
    const start = counters();
    try {
      await assert.rejects(call('input.sequence', { steps: [down, last], totalFrames: 2 }), err => err.kind.startsWith('arg.'));
    } finally {
      assert.equal((await call('input.releaseAll')).released, 0);
    }
    assert.deepEqual(delta(start), [0, 0, 0, 0]);
  }
});

test('intentional holds span sequences while render is opt-in for a logic check', async () => {
  const start = counters();
  try {
    const held = await call('input.sequence', { steps: [{ op: 'keyDown', code: 'KeyA' }], render: false });
    assert.deepEqual(held.held, { keys: ['KeyA'], buttons: [] });
    const released = await call('input.sequence', { steps: [
      { op: 'mouseUp', atFrame: 1 }, { op: 'mouseDown' }, { op: 'keyUp', code: 'KeyA' }
    ], render: false });
    assert.deepEqual(released.held, { keys: [], buttons: [] });
    assert.equal(released.executed, 3);
    assert.equal(released.frames, 2);
    assert.deepEqual(delta(start), [3, 3, 0, 0]);
  } finally { await call('input.releaseAll'); }
});

test('inspection order cannot change a pick', async () => {
  const pick = async () => (await call('entity.pick', { x: 80, y: 45 })).hits;
  const initial = await pick();
  assert.equal(initial[0].distance, 2.5);
  assert.equal((await call('entity.visible', { id: 'side', occlusion: true })).inFrustum, true);
  assert.deepEqual(await pick(), initial);
  await call('entity.checkPlacement', { id: 'side' });
  assert.deepEqual(await pick(), initial);
});

const orbit = { target: [0, 0, 0], distance: 3, angles: [0, 90], outDir: 'orbit' };
test('multi-view capture writes real PNG files and restores the free camera', async () => {
  const prev = await call('camera.get');
  const result = await call('camera.captureOrbit', orbit);
  assert.equal(result.count, 2);
  for (const shot of result.shots) assert.equal(readFileSync(shot.path).toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.deepEqual(await call('camera.get'), prev);
  await assert.rejects(call('capture.pixel', { x: 80, y: 45 }), /camera.*capture\.frame/i);
  await call('capture.frame', { render: true, withUI: false });
  assert.equal((await call('capture.pixel', { x: 80, y: 45 })).x, 80);
});

test('world camera controls compensate for the camera parent', async () => {
  const cam = e.camera, parent = cam.parent, rig = new THREE.Group();
  rig.rotation.y = Math.PI / 2;
  rig.scale.setScalar(2);
  rig.position.set(4, 0, 1);
  rig.add(cam);
  const world = () => cam.getWorldPosition(new THREE.Vector3());
  const { token } = await call('camera.hold', { owner: 'editor' });
  try {
    const p = world();
    await call('camera.move', { token, delta: [1, 0, 0] });
    assert.ok(world().distanceTo(p.add(new THREE.Vector3(1, 0, 0))) < 1e-6);
    await call('camera.orbit', { token, target: [1, 2, 3], distance: 6, yawDeg: 0, pitchDeg: 0 });
    assert.ok(world().distanceTo(new THREE.Vector3(1, 2, 9)) < 1e-6);
  } finally {
    await call('camera.release', { restore: true });
    cam.removeFromParent();
    parent?.add(cam);
    cam.updateMatrixWorld(true);
  }
});

test('composite operations honor existing ownership and restore on failure', async () => {
  const { token } = await call('camera.hold', { owner: 'editor', autoReleaseOnBlur: true });
  try {
    const original = await call('camera.get');
    await assert.rejects(call('camera.captureOrbit', orbit), /editor/);
    assert.deepEqual(await call('camera.get'), original);
    await call('camera.move', { token, delta: [1, 0, 0] });
    const prev = await call('camera.get');
    await call('camera.captureOrbit', { ...orbit, token, prefix: 'held' });
    assert.deepEqual(await call('camera.get'), prev);
    await assert.rejects(call('camera.captureOrbit', { ...orbit, token, id: 'missing' }), /not found/);
    assert.deepEqual(await call('camera.get'), prev);
  } finally { await call('camera.release', { restore: true }); }
});

test('a temporary camera must not take the rig or the game lens away from its owner', async () => {
  const camera = e.camera.clone();
  const rig = e.cameras.add({ camera, fov: 68 });
  const step = () => call('engine.step', { frames: 2 });
  try {
    await step();
    const before = e._runtime.scope.size;
    const preview = async () => {
      await call('camera.set', { hold: true, position: [3, 4, 5], fov: 42 });
      await step();
      assert.equal((await call('camera.get')).fov, 42);
      await call('camera.set', { fov: 39 });
      await step();
      await call('camera.release', { restore: true });
    };
    await preview();
    assert.deepEqual(await call('camera.release', { restore: true }), { released: false, restored: false });
    camera.position.x += 2;
    rig.rig.fov = 64;
    await step();
    assert.equal(e.camera.position.x, camera.position.x);
    assert.equal(e.camera.fov, 64);
    assert.equal(e._runtime.scope.size, before);
    const mine = e.view.manual('fov');
    e.camera.fov = 51;
    await preview();
    assert.equal(e.camera.fov, 51);
    assert.equal(e.describe().owned['view.fov'].writer, 'manual:game');
    mine.remove();
    assert.equal(e.camera.fov, 64);
  } finally {
    await call('camera.release');
    rig.remove();
    await step();
  }
});

test('a state query reads only its section, and a refused scenario cannot masquerade as setup', async () => {
  let unrelated = 0;
  const first = e.describe.add('points', () => ({ score: round.score }));
  const second = e.describe.add('separate', () => ++unrelated);
  const derived = e.describe.add('totalPoints', (_, ctx) => ctx.out.points.score + 3);
  const contributor = e.describe.add('timeContributor', (_, ctx) => { ctx.out.time.fixture = 9; });
  try {
    await assert.rejects(call('game.state', { set: { save: 'no-such-slot' }, path: 'points.score' }),
      err => err.kind === 'state' && err.data?.refused?.some(item => item.key === 'save'));
    assert.equal(await call('game.state', { path: 'points.score' }), round.score);
    assert.equal(await call('game.state', { path: 'totalPoints' }), round.score + 3);
    assert.equal(unrelated, 0);
    await assert.rejects(call('game.state', { path: 'points.score.unknown' }), err => err.kind === 'not_found');
    assert.equal((await call('game.state')).separate, 1);
    assert.equal(await call('game.state', { path: 'time.fixture' }), 9);
    const card = (await call('engine.capabilities', { prefix: 'game.state', detail: true })).methods[0];
    assert.equal(card.mutates, true);
  } finally { first.remove(); second.remove(); derived.remove(); contributor.remove(); }
});

test('checkpoint capability reports registered scope, never claims to restore closures', async () => {
  const methods = (await call('engine.capabilities', { prefix: 'game.' })).methods;
  const registered = methods.find(m => m.name === 'game.checkpoint');
  const ck = await call('game.checkpoint', { name: 'probe' });
  assert.equal(ck.saved, true);
  round.score = outside = 2;
  const r = await call('game.restore', { name: 'probe' });
  assert.equal(r.loaded, true);
  assert.deepEqual([round.score, outside], [1, 2]);
  assert.equal(registered.available, true);
  assert.ok(ck.providers.includes('round'));
  assert.deepEqual(r.providers, ck.providers);
});

test('randomSeed uses the actual gameplay stream without resetting the world', async () => {
  const initial = await call('game.randomSeed');
  assert.deepEqual(initial, { supported: true, seed: 9 });
  const expected = e.random.seeded(42);
  const start = counters();
  assert.deepEqual(await call('game.randomSeed', { seed: 42 }), { supported: true, seed: 42 });
  assert.equal(e.random.next(), expected.next());
  assert.deepEqual(delta(start), [0, 0, 0, 0]);
});
