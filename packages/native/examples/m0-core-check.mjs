// Native engine contracts on a prebuilt Three scene and a plain JS game.
import assert from 'node:assert/strict';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';

isolateTestSession();
const scene = new T.Scene(), camera = new T.PerspectiveCamera(39, 1, 0.2, 321);
camera.position.z = 3;
const background = scene.background = new T.Color(0x123456);
const fog = scene.fog = new T.Fog(0x123456, 10, 50);
const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color: 0x22ff11 }));
const light = new T.PointLight(0xffffff, 8);
light.position.set(1, 1, 2);
scene.add(mesh, light);
const options = { state: true, gameplay: true, headless: true, warp: true, width: 128, height: 72, scene, camera,
  saveDir: tempProject('native-core-'),
  quality: { preset: 'low', rt: false, ddgi: false, log: false, upscaler: 'off' } };
const e = createEngine(options);
try {
  const state = { score: 0, bag: [{ n: 1 }] }, score = () => state.score;
  const h = e.saves.define('round', { state, atomic: true, version: 2, migrate: { 1: d => ({ ...d, bag: [] }) } });
  const cyclic = {}; cyclic.loop = cyclic;
  for (const bad of [cyclic, [], Object.freeze({}), { mesh }, { score: NaN }, { f() {} }, { get bad() { throw Error(); } }])
    assert.throws(() => e.saves.define('bad', { state: bad }), { code: 'module-params' });
  assert.throws(() => e.saves.define('bad', { state, save() {} }), { code: 'module-params' });
  await e.start();
  await runFrames(e, 2);
  assert.equal(e.scene, scene);
  assert.equal(e.camera, camera);
  assert.equal(e.mod.get('view.fov.base').value(), 39);
  assert.equal(e.mod.get('view.far.base').value(), 321);
  assert.equal(camera.aspect, 128 / 72);
  assert.equal(scene.background, background);
  assert.equal(scene.fog, fog);
  assert.equal(scene.environment, null);
  assert.equal(scene.children.filter(o => o.isLight).length, 1);
  assert.equal(e.thing(mesh).object, mesh);
  assert.deepEqual(e._gameLights.list(), [light]);
  assert.equal(e.quality.scenePass.scene, scene);
  const pixels = e.renderer.readPixels();
  assert.ok(new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4)).size > 1);

  const second = new T.Scene(), before = new T.Group(), after = new T.Group(), stale = new T.Group();
  second.add(before);
  const applied = e.quality.contentChanged(second);
  assert.equal(e.scene, second);
  second.add(after); scene.add(stale);
  assert.equal(e.thing(before).object, before);
  assert.equal(e.thing(after).object, after);
  assert.throws(() => e.thing(stale), { code: 'thing-id' });
  assert.deepEqual(e._gameLights.list(), []);
  await runFrames(e, 2);
  await applied;
  assert.throws(() => { e.scene = {}; }, { code: 'native-view-swap' });
  assert.equal(e.quality.scenePass.scene, second);
  e.scene = scene;
  await runFrames(e, 2);
  assert.deepEqual(e._gameLights.list(), [light]);
  assert.equal(e.thing(stale).object, stale);

  state.score++;
  const cancel = e.ops.define('round.cancel', { atomic: true, run() {
    state.score = -10; state.bag.length = 0;
    return { ok: false, code: 'cancel' };
  } });
  assert.equal(e.ops.run('round.cancel').code, 'cancel');
  cancel.remove();
  assert.deepEqual(state, { score: 1, bag: [{ n: 1 }] });
  const snapshot = e.saves.collect();
  state.bag[0].n++;
  assert.equal(snapshot.parts.round.bag[0].n, 1);
  assert.ok(await e.saves.save('slot'));
  state.score = 9; state.obsolete = true;
  assert.ok(await e.saves.load('slot'));
  assert.equal(score(), 1);
  assert.deepEqual(state, { score: 1, bag: [{ n: 2 }] });
  snapshot.versions.round = 1;
  snapshot.parts.round = { score: 3 };
  assert.ok(await e.saves.apply(snapshot));
  assert.deepEqual(state, { score: 3, bag: [] });
  assert.ok(await e.session.newGame());
  assert.deepEqual(state, { score: 0, bag: [{ n: 1 }] });
  assert.equal(mesh.parent, scene);
  assert.equal(light.parent, scene);
  state.score = 8;
  h.remove();
  let adopted;
  e.saves.define('round', { version: 2, save: () => adopted, load: d => { adopted = d; } });
  assert.equal(adopted.score, 8);
  console.log('PASS Three view, ownership, content change, JS snapshots, slot, migration, reset and custom replacement');
} finally {
  const texture = new T.Texture();
  scene.background = scene.environment = texture;
  await e.dispose();
  assert.equal(scene.background, texture);
  assert.equal(scene.environment, texture);
  texture.dispose();
  mesh.geometry.dispose(); mesh.material.dispose();
}
