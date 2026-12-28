// Exposure belongs to a continuous shot. A new scene or a new camera starts a new shot.
import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const e = createEngine({ autoExposure: true, headless: true, warp: true, width: 128, height: 96, lights: false,
  saveDir: './out/m0-cut', ao: false, quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false, log: false } });
const floor = new T.PlaneGeometry(30, 30);
const mat = new T.MeshBasicMaterial({ color: new T.Color().setScalar(.006) });
const plane = new T.Mesh(floor, mat);
const draw = async () => {
  await runFrames(e, 1);
  return { red: e.renderer.readPixels()[4 * (48 * 128 + 64)], exposure: await e.quality.readExposure() };
};
try {
  e.camera.position.set(0, 0, 3); e.camera.lookAt(0, 0, 0);
  e.scene.add(plane);
  await e.start();
  await runFrames(e, 24);
  const dark = await draw();
  mat.color.setScalar(.18);
  const continuous = await draw();
  const next = new T.Scene();
  next.add(plane);
  e.scene = next;
  const first = await draw();
  e.quality.resetExposure();
  const reference = await draw();
  mat.color.setScalar(.006);
  await runFrames(e, 24);
  mat.color.setScalar(.18);
  e.camera = e.camera.clone();
  const lens = await draw();
  mat.color.setScalar(.006);
  await runFrames(e, 24);
  mat.color.setScalar(.18);
  e.camera.position.x += .1;
  e.quality.resetHistory();
  const teleport = await draw();
  const camera = e.camera;
  assert.throws(() => { e.camera = new T.OrthographicCamera(); }, {code:'native-quality-camera-type'});
  assert.equal(e.camera, camera);
  e.gfx.post.antialias = 'fxaa';
  await draw();
  const method = e.gfx.post.antialias;
  e.gfx.post.antialias = 'off';
  await draw();
  const off = e.gfx.post.antialias;
  console.log(JSON.stringify({ dark, continuous, first, reference, lens, teleport, method, off }));
  assert.ok(continuous.exposure > reference.exposure * 1.2);
  for (const actual of [first, lens, teleport]) {
    assert.ok(Math.abs(actual.red - reference.red) <= 1);
    assert.ok(Math.abs(actual.exposure - reference.exposure) < .01);
  }
  assert.equal(method, 'fxaa');
  assert.equal(off, 'off');
} finally {
  await e.dispose();
  mat.dispose(); floor.dispose();
}
