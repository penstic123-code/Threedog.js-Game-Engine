// Temporal sampling may move the image by a subpixel, never replace the project's framing.
import assert from 'node:assert/strict';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
import { createEngine, THREE as T } from 'threedog-native/core';
const { UpscaleNode, renderSizeOf } = await import('../src/upscale/UpscaleNode.js');
const { slFrameConstants } = await import('../src/slCamera.js');

const camera = new T.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
camera.zoom = 1.4;
camera.filmOffset = 2;
camera.setViewOffset(1920, 1080, 480, 75, 1200, 720);
const renderer = { info: { frame: 1 } };
const constants = reset => slFrameConstants(renderer, camera, camera.projectionMatrix, [0, 0], reset);
const initial = constants(true);
camera.position.x = 20;
camera.updateMatrixWorld();
renderer.info.frame++;
const cut = constants(false);
const errors = [];
for (const mode of ['dlss', 'fsr3', 'dlss-rr']) {
  const up = new UpscaleNode({ camera, setResolutionScale() {} }, { mode });
  for (const quality of ['quality', 'balanced', 'performance']) {
    up.setQuality(quality);
    camera.setViewOffset(1920, 1080, 480, 75, 1200, 720);
    up.clearViewOffset();
    assert.ok(camera.view?.enabled);
    const [w, h] = renderSizeOf(up.ratio, 1365, 767);
    const before = camera.projectionMatrix.clone(), view = camera.view, lens = JSON.stringify(view);
    const center = new T.Vector3(0, 0, -5).applyMatrix4(before);
    let max = 0;
    for (let i = 0; i < 8; ++i) {
      up.setViewOffset(1365, 767);
      const current = new T.Vector3(0, 0, -5).applyMatrix4(camera.projectionMatrix);
      const [dx, dy] = up.jitter;
      max = Math.max(max, Math.abs((current.x - center.x) * w / 2 - dx), Math.abs((center.y - current.y) * h / 2 - dy));
      up.clearViewOffset();
      if (camera.view !== view || JSON.stringify(view) !== lens || !camera.projectionMatrix.equals(before))
        errors.push('framing changed');
    }
    console.log(mode, quality, 'max residual px', max);
    if (max > 1e-8) errors.push('sample drift');
  }
  const view = camera.view;
  up.setViewOffset(1365, 767);
  up.setViewOffset(1365, 767);
  up.passNode.camera = new T.PerspectiveCamera();
  up.dispose();
  assert.equal(camera.view, view);
  assert.equal(up.passNode.camera.view, null);
}
console.log('cut after reset', cut.reset, 'reported aspect/fov', initial.aspect, initial.fovY);
assert.deepEqual([...new Set(errors)], []);
assert.ok(cut.reset);
assert.ok(Math.abs(initial.fovY - 2 * Math.atan(1 / camera.projectionMatrix.elements[5])) < 1e-8);
assert.ok(Math.abs(initial.aspect - camera.projectionMatrix.elements[5] / camera.projectionMatrix.elements[0]) < 1e-8);
assert.equal(initial.orthographicProjection, false);
const ortho = new T.OrthographicCamera(-4, 4, 3, -3, 0.1, 100);
ortho.setViewOffset(960, 540, 100, 50, 640, 280);
ortho.position.set(3, 4, 5); ortho.rotation.y = Math.PI / 2; ortho.scale.set(-4, 2, 1);
const lens = ortho.projectionMatrix, next = () => {
  ++renderer.info.frame;
  return slFrameConstants(renderer, ortho, lens, [0, 0], false);
};
const old = next();
assert.equal(old.orthographicProjection, true);
assert.equal(old.fovY, 0);
assert.ok(Math.abs(old.aspect - lens.elements[5] / lens.elements[0]) < 1e-8);
assert.ok(new T.Vector3(...old.cameraFwd).distanceTo(new T.Vector3(-1, 0, 0)) < 1e-8);
assert.ok(new T.Vector3(...old.cameraRight).distanceTo(new T.Vector3(0, 0, -1)) < 1e-8);
const origin = () => new T.Vector4(0, 0, 0, 1).applyMatrix4(ortho.matrixWorldInverse).applyMatrix4(lens);
const last = origin();
ortho.position.y += 0.3;
const motion = next(), now = origin();
assert.ok(now.clone().applyMatrix4(new T.Matrix4().fromArray(motion.clipToPrevClip)).sub(last).length() < 1e-8);
assert.ok(last.clone().applyMatrix4(new T.Matrix4().fromArray(motion.prevClipToClip)).sub(now).length() < 1e-8);
console.log('PASS temporal framing and camera cuts');

const requested = process.argv.find(arg => arg.startsWith('--gpu='))?.slice(6);
if (requested) {
  const width = 640, height = 360;
  isolateTestSession();
  const devRoot = tempProject('threedog-framing-');
  const e = createEngine({ tools: true, headless: true, width, height, devRoot, saveDir: devRoot,
    renderProfile: 'unlit-flat', quality: { preset: 'medium', upscaler: requested, rt: false, ddgi: false } });
  const target = new T.Mesh(new T.PlaneGeometry(0.5, 0.5), new T.MeshBasicMaterial({ color: 0xffffff }));
  try {
    e.scene.background = new T.Color(0);
    e.scene.add(target);
    e.camera.position.set(0, 0, 5);
    e.camera.lookAt(0, 0, 0);
    e.camera.zoom = 1.2;
    e.camera.setViewOffset(960, 540, 240, 60, width, height);
    const reference = e.camera.clone();
    await e.start();
    assert.equal(e.quality.upscaleMode, requested);
    const errors = [];
    for (let i = 0; i < 24; i++) {
      e.camera.position.x += 0.008;
      reference.position.x += 0.008;
      reference.updateMatrixWorld();
      await e.dev.step(1 / 60);
      assert.deepEqual(e.quality.camera.view, reference.view);
      if (i !== 0 && (i < 4 || i % 4 !== 3)) continue;
      const p = target.position.clone().project(reference);
      const pixels = e.renderer.readPixels();
      let sum = 0, x = 0, y = 0;
      for (let j = 0; j < width * height; ++j) if (pixels[4 * j] > 128) {
        x += j % width + 0.5; y += Math.floor(j / width) + 0.5; sum++;
      }
      assert.ok(sum > 100);
      const error = Math.hypot(x / sum - (1 + p.x) * width / 2, y / sum - (1 - p.y) * height / 2);
      errors.push(error);
      console.log(requested, i, 'projected pixel error', error);
    }
    assert.ok(Math.max(...errors) < 2);
    console.log('PASS moving camera', requested);
    // Three runs its after-pipeline callbacks only on success. A failed draw must return the lens and output.
    const q = e.quality, r = e.renderer, quad = q._pipeline._quadMesh;
    const saved = quad.render, lens = JSON.stringify(q.camera.view);
    const color = [r.outputColorSpace, r.toneMapping, r.xr.enabled];
    try {
      quad.render = () => { throw Error('interrupted render'); };
      assert.throws(() => q.render(e.scene, e.camera), /interrupted render/);
    } finally { quad.render = saved; }
    assert.equal(JSON.stringify(q.camera.view), lens);
    assert.deepEqual([r.outputColorSpace, r.toneMapping, r.xr.enabled], color);
    await e.dev.step(1 / 60);
    console.log('PASS interrupted draw recovery');
  } finally {
    target.material.dispose();
    target.geometry.dispose();
    await e.dispose();
  }
}
