// Exercise the same distance table as assets.lod through the managed
// renderer. No direct lod.update calls, baking or external files.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { driveLevels, passRays } = await import('../../engine/core/assets/assetLod.js');
const { native } = await import('../src/addon.js');
const e = createEngine({ width: 320, height: 192, headless: true, lights: false, autoExposure: false, batching: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
const { scene, camera, renderer: r } = e;
const material = new T.MeshBasicMaterial({ color: 0x8bc6a8 });
const high = new T.Mesh(new T.BoxGeometry(2, 2, 2, 8, 8, 8), material);
const low = new T.Mesh(new T.BoxGeometry(2, 2, 2), material);
const lod = new T.LOD(), full = new T.Group(), reduced = new T.Group();
full.add(high); reduced.add(low);
driveLevels(lod, e);
passRays(reduced, [high], [low]);
lod.addLevel(full, 0); lod.addLevel(reduced, 10, .1);
scene.add(lod);
const step = async (z, level, automatic = true) => {
  camera.position.set(0, 0, z);
  camera.lookAt(0, 0, 0);
  await runFrames(e, 1);
  const f = r.frame.describe();
  assert.equal(f.memory.aliasViolations, 0);
  assert.equal(lod.getCurrentLevel(), level);
  assert.equal(f.scene.secondaryViews.mode, 'fixed');
  if (automatic) assert.equal(f.scene.resident.custom, 0, 'a managed choice uses the resident projector');
  assert.equal(f.scene.detailDraws, 0);
  assert.deepEqual(f.scene.secondaryViews.authoredLods, { selected: +automatic, reduced: automatic ? level : 0 });
  const hit = new T.Raycaster(new T.Vector3(0, 0, 5), new T.Vector3(0, 0, -1)).intersectObject(full, true);
  if (!level) assert.equal(hit[0]?.object === high, true);
  else assert.equal(new T.Raycaster(new T.Vector3(0, 0, 5), new T.Vector3(0, 0, -1)).intersectObject(reduced, true)[0]?.object === high, true);
  return f.scene.mainTriangles;
};
try {
  camera.position.set(0, 0, 4);
  await e.start();
  r.backend._stream.step = false;
  await runFrames(e, 6);
  const near = await step(4, 0), far = await step(24, 1);
  assert.equal(near - far, 756);
  lod.autoUpdate = false;
  assert.equal(await step(4, 1, false), far);
  lod.autoUpdate = true;
  assert.equal(await step(4, 0), near);
  high.userData.raytrace = false;
  assert.equal(await step(24, 0), near);
  delete high.userData.raytrace;
  assert.equal(await step(24, 1), far);
  camera.zoom = 5; camera.updateProjectionMatrix();
  assert.equal(await step(24, 0), near);
  console.log('fixed High authored LOD', { near, far });
} finally {
  low.geometry.dispose(); high.geometry.dispose(); material.dispose();
  await e.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('quality-levels-check: ok', receipt.observed, receipt.counts);
