// M2 Step 7 (03 · A / Task 3): Hardware raster verification for asset leases, Batching hold edges,
// far-LOD authored layer mask preservation during hot swap, and real pixel readback.
import '../src/register.js';
import assert from 'node:assert/strict';
import { tempProject } from './fixtures/tempProject.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { createEngine, runFrames, THREE: T } = await import('threedog-native/core');
const { holdFar, authoredLayerMask } = await import('../../engine/render/occlusion.js');

const tmpDir = tempProject('3dog-batch-lease-');
const objFile = join(tmpDir, 'quad.obj');
// Front-facing quad in XY plane at z=0
const writeObj = (scale = 1) => writeFileSync(objFile, [
  `v ${-scale} ${-scale} 0`,
  `v ${scale} ${-scale} 0`,
  `v ${scale} ${scale} 0`,
  `v ${-scale} ${scale} 0`,
  'vn 0 0 1',
  'f 1//1 2//1 3//1',
  'f 1//1 3//1 4//1',
].join('\n') + '\n');

const watchDispose = r => {
  let count = 0;
  r.addEventListener('dispose', () => count++);
  return () => count;
};
const firstMesh = root => root.getObjectByProperty('isMesh', true);

writeObj(0.8);

const e = createEngine({
  headless: true,
  width: 96,
  height: 64,
  saveDir: join(tmpDir, 'saves'),
  assets: { bake: false },
  batching: { minCount: 2, cell: 64 },
  rays: true,
  renderProfile: 'unlit-flat',
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false },
});

try {
  e.scene.background = new T.Color(0x000000);
  e.scene.add(new T.AmbientLight(0xffffff, 1.0));
  const dir = new T.DirectionalLight(0xffffff, 2.0);
  dir.position.set(2, 2, 5);
  e.scene.add(dir);
  e.camera.position.set(2, 0, 4);
  e.camera.lookAt(2, 0, 0);
  await e.start();

  // 1. Spawn 3 static copies in the same positive batch cell (0,0) so Batching builds 1 InstancedMesh of 3 instances
  const copies = [];
  for (let i = 0; i < 3; i++) {
    const c = await e.assets.model(objFile, { batch: false });
    c.userData.batch = true;
    c.position.set(0.2 + i * 1.8, 0, 0);
    e.scene.add(c);
    copies.push(c);
  }
  const sharedGeo = firstMesh(copies[0]).geometry;
  const sharedMat = firstMesh(copies[0]).material;
  const geoDisposed = watchDispose(sharedGeo);
  const matDisposed = watchDispose(sharedMat);

  // Step frames so Batching promotes the 3 copies into 1 InstancedMesh batch
  await runFrames(e, 3);
  const statsBatched = e.gfx.batching.stats;
  assert.ok(statsBatched.batches >= 1 && statsBatched.instances >= 3,
    `expected real batching (>=1 batch, >=3 instances), got ${JSON.stringify(statsBatched)}`);

  // Real pixel readback at center (copy[1] at x=0) must be non-black
  const centerPx = () => {
    const rgba = e.renderer.readPixels();
    const off = 4 * (32 * 96 + 48);
    return [rgba[off], rgba[off + 1], rgba[off + 2]];
  };
  const pxBatched = centerPx();
  assert.ok(pxBatched[0] > 20 || pxBatched[1] > 20 || pxBatched[2] > 20, `batched copy must render non-black center pixel, got ${pxBatched}`);

  // 2. Release copy 0 while copies 1 & 2 stay batched: resources stay alive and copy 1 still renders!
  e.assets.release(copies[0]);
  await runFrames(e, 2);
  assert.equal(geoDisposed(), 0);
  assert.equal(matDisposed(), 0);
  const pxAfterOne = centerPx();
  assert.ok(pxAfterOne[0] > 20 || pxAfterOne[1] > 20 || pxAfterOne[2] > 20, `remaining batched copies must stay drawable, got ${pxAfterOne}`);

  // 3. Test Batching hold edge directly: release copies 1 & 2 (all asset copies gone) ->
  //    batch dissolves on frame update -> 1->0 edge releases batching lease -> disposed exactly once!
  e.assets.release(copies[1]);
  e.assets.release(copies[2]);
  await runFrames(e, 2);
  assert.equal(e.gfx.batching.stats.batches, 0);
  assert.equal(geoDisposed(), 1, 'shared geometry must dispose exactly once after all copies and batch release');
  assert.equal(matDisposed(), 1, 'shared material must dispose exactly once after all copies and batch release');

  // 4. Far-LOD / far-hold hot swap test:
  //    Create a copy with authored layer 0, place it under holdFar (simulating far LOD on BATCH_LAYER),
  //    hot-reload the asset while far-held, then bring it near -> authored layer mask (1) must be preserved,
  //    visible, raycastable, and rendered non-black!
  const lodCopy = await e.assets.model(objFile, { batch: false });
  lodCopy.position.set(2, 0, 0);
  e.scene.add(lodCopy);
  const farToken = { name: 'simulated-far-lod' };
  const meshBefore = firstMesh(lodCopy);
  assert.equal(meshBefore.layers.mask, 1);
  holdFar(meshBefore, farToken);
  assert.notEqual(meshBefore.layers.mask, 1, 'mesh must be moved to BATCH_LAYER while held far');
  assert.equal(authoredLayerMask(meshBefore), 1, 'authoredLayerMask must still report layer 0 (mask=1)');

  // Hot-reload while held far
  writeObj(0.9);
  const reloaded = await e.assets.reload(objFile);
  assert.equal(reloaded, true);

  const meshAfter = firstMesh(lodCopy);
  assert.equal(meshAfter.layers.mask, 1, 'reloaded mesh must restore authored layer mask (1), not stay trapped on BATCH_LAYER');
  assert.equal(meshAfter.userData.batched, undefined, 'transient userData.batched must be stripped');
  assert.equal(meshAfter.userData.lodLevel, undefined, 'transient userData.lodLevel must be stripped');

  await runFrames(e, 2);
  const pxNear = centerPx();
  assert.ok(pxNear[0] > 20 || pxNear[1] > 20 || pxNear[2] > 20, `far-reloaded copy brought near must render visible, got ${pxNear}`);

  // Verify raycast hits the reloaded mesh cleanly
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2(0, 0), e.camera);
  const hits = ray.intersectObject(lodCopy, true);
  assert.ok(hits.length > 0, 'raycast must hit far-reloaded copy once near');

  const finalGeoDisposed = watchDispose(meshAfter.geometry);
  e.assets.release(lodCopy);
  assert.equal(finalGeoDisposed(), 1);

  console.log('PASS asset-batch-lease-check:', {
    statsBatched,
    pxBatched,
    pxAfterOne,
    pxNear,
    rayHits: hits.length,
    geoDisposed: geoDisposed(),
    matDisposed: matDisposed(),
  });
} finally {
  await e.dispose();
}
