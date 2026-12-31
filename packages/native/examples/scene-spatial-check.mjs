// Native resident projections against the existing dense entry point.
// No graphics device or game. Input order is intentionally non-spatial.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { SceneGather } = await import('../src/scene/gather.js');
const { ResidentScenes } = await import('../src/scene/resident.js');
const scene = new T.Scene(), root = new T.Group();
const pool = new ResidentScenes(), db = pool.get(scene);
const live = new SceneGather(db), reference = new SceneGather();
const box = new T.BoxGeometry(), mat = new T.MeshBasicMaterial(), lit = new T.MeshStandardMaterial();
const bench = process.argv.includes('--bench'), linear = process.argv.includes('--linear');
const n = bench ? 16384 : 4096;
const meshes = Array.from({ length: n }, (_, i) => {
  const o = new T.Mesh(box, i % 3 ? mat : lit);
  const k = (i * 1151) % n;
  o.position.set(k % 128 - 64, (k >> 7) - n / 256, (i % 7) - 8);
  o.castShadow = !!(i % 3);
  o.renderOrder = i % 4;
  if (i % 23 === 0) o.layers.set(1);
  return o;
});
root.add(...meshes); scene.add(root);
const cam = new Float64Array(linear ? 43 : 47);
cam[0] = cam[5] = cam[10] = cam[15] = cam[40] = 1;
cam.set([1,0,0,7, -1,0,0,7, 0,1,0,10, 0,-1,0,10, 0,0,1,12, 0,0,-1,0],16);
const stats = {};
function collect() {
  scene.updateMatrixWorld();
  live.collect(scene); reference.collect(scene);
}
function check(casters = false) {
  if (casters) assert.equal(live.canSkipNonCasters(), reference.canSkipNonCasters());
  const count = live.cull(cam, 2, casters, false, stats);
  const refCam = cam.slice(0, 43);
  assert.equal(count, reference.cull(refCam, 2, casters, false, stats));
  if (casters) assert.equal(cam[42], refCam[42], 'filter count follows layers');
  for (const k of ['outIdx','outZ','outGroupOrder']) assert.deepEqual(live[k].slice(0, count), reference[k].slice(0, count), k);
  return count;
}
function benchmark() {
  const us = [];
  let culled = 0, total = 0;
  for (let i = -70; i < 600; ++i) {
    const x = Math.sin(.064*i) * 40;
    cam[19] = 7 - x; cam[23] = 7 + x;
    const t = performance.now();
    const seen = live.cull(cam, 2, false, false, stats);
    const dt = performance.now() - t;
    if (i >= 0) { us.push(dt * 1000); total += seen; culled += cam[44] ?? 0; }
  }
  us.sort((a,b) => a-b);
  console.log('moving resident cull', JSON.stringify({ linear, n, views: us.length, total, culled, medianUs: us[300], p95Us: us[570] }));
}
function exercise() {
  for (let i = 0; i < 7; ++i) check();
  assert.ok(cam[43] > 0 && cam[44] > n/2, 'offscreen partitions are rejected before item tests');
  assert.equal(pool.stats.spatialBuilds, 1);
  // One changing visibility bit must not trigger an O(n log n) build
  // in every multi-view frame. Test layer and non-caster accounting too.
  const views = () => { check(); check(true); check(); check(true); };
  for (let i = 0; i < 8; ++i) {
    meshes[3].visible = meshes[39].visible = !!(i % 2);
    meshes[3].position.y += 1;
    collect(); views();
  }
  assert.equal(pool.stats.spatialBuilds, 1, 'stable tree slots survive visibility edits');
  cam[41] = 1;
  check(true);
  const o = meshes[0];
  o.position.set(0,0,-4); o.layers.set(0);
  collect(); check();
  assert.ok(cam[46] > 0 && cam[46] < cam[43], 'only the moved leaf is refitted');
  assert.equal(cam[45], 0);
  assert.ok(live.outIdx.slice(0,check()).includes(0), 'moved into view');
  o.position.set(500,0,0); o.frustumCulled = false;
  collect(); assert.ok(live.outIdx.slice(0,check()).includes(0), 'explicit bypass survives');
  o.frustumCulled = true;
  o.scale.set(-1000,1,1); collect(); check(true); check();
  o.geometry = box.clone(); o.geometry.boundingSphere = new T.Sphere(new T.Vector3(), NaN);
  collect(); check();
  o.geometry = box; o.visible = false;
  collect(); check(); check(true);
  o.visible = true; root.renderOrder = 3; cam[40] = 3;
  collect(); for (let i = 0; i < 7; ++i) check(i%2 === 1);
  cam[16] = 2; cam[19] = 0; check();
  cam[16] = 0; cam[19] = NaN; check();
  cam[16] = 1; cam[19] = 7;
  const built = pool.stats.spatialBuilds, refits = pool.stats.spatialRefits;
  for (let i = 0; i < 6; ++i) {
    const moving = i % 2 ? n / 3 : n / 5;
    for (let j = 0; j < moving; ++j) meshes[j].position.x += .25;
    collect(); views();
  }
  assert.equal(pool.stats.spatialBuilds, built, 'wholesale motion stays linear across views');
  assert.equal(pool.stats.spatialRefits, refits, 'widespread motion avoids a mass refit');
  for (let i = 0; i < 100; ++i) check();
  assert.equal(pool.stats.spatialBuilds, built + 1, 'stable projections relearn without a sync');
  root.scale.set(-2,1,3); collect(); check();
  root.clear(); collect(); assert.equal(check(), 0);
  console.log('PASS native spatial projection, masks, order, motion, opt-out, invalid bounds and removal');
}
try { collect(); if (bench) benchmark(); else exercise(); }
finally { box.dispose(); mat.dispose(); lit.dispose(); pool.dispose(); }
