// Real host / fixed High / no upscaling. No stopwatch or frame rate checks.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
assert.throws(() => createEngine({ sceneContract: 'unknown' }), /sceneContract/);
const e = createEngine({ sceneContract: 'resident', headless: true, threads: 0, width: 320, height: 192,
  urlState: false, autoExposure: false, renderProfile: { lighting: 'default', exposure: 'fixed' },
  quality: { preset: 'high', rt: false, ddgi: true, upscaler: 'off', postBuffers: true, log: false } });
const { renderer: r, scene, camera, renderWorld: world } = e;
const geo = new T.BoxGeometry(.42, .42, .42);
const map = new T.DataTexture(new Uint8Array([145, 175, 125, 255]), 1, 1);
map.needsUpdate = true;
const mat = new T.MeshStandardMaterial({ map }), basic = new T.MeshBasicMaterial({ color: 0x6341fb });
const rows = new T.Group();
scene.add(rows);
for (let i = 0; i < 10; ++i) {
  const mesh = new T.Mesh(geo, i % 2 ? mat : basic);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.position.set((i % 5 - 2) * .8, i < 5 ? .45 : -.45, -5);
  rows.add(mesh);
}
camera.position.set(0, 0, 0);
camera.lookAt(0, 0, -5);
async function sample(n, label) {
  await runFrames(e, n);
  const f = r.frame.describe(), stats = f.scene.renderWorld;
  assert.equal(f.memory.aliasViolations, 0);
  assert.equal(f.scene.unreadyDraws, 0);
  assert.ok(f.scene.optimizations.paths.replay.evidence.renderWorld);
  console.log(label, JSON.stringify(stats));
  return stats;
}
try {
  await e.start();
  r.backend._stream.step = false;
  await sample(12, 'register');
  camera.position.x += .2;
  const stable = await sample(1, 'camera');
  assert.ok(r.engineGI.ddgi);
  assert.equal(stable.rasterReads, 0);
  assert.equal(stable.raysReused, 1);
  assert.equal(stable.byView[1], rows.children.length);
  assert.equal(stable.byView[2], rows.children.length);
  // The lifetime boundary is a specific GPU allocation. Retiring an
  // unrelated instance stream must not force a scene-wide rebuild.
  const { AttributeType } = await import('three/src/renderers/common/Constants.js');
  const scratch = new T.InstancedBufferAttribute(new Float32Array(16), 16);
  r._attributes.update(scratch, AttributeType.VERTEX);
  r._attributes.delete(scratch);
  const untouched = await sample(1, 'unrelated stream');
  assert.equal(untouched.raysReused, 1);
  assert.equal(untouched.byView[1], rows.children.length);
  assert.equal(untouched.byView[2], rows.children.length);
  geo.attributes.position.dispose();
  const released = await sample(1, 'shared position');
  assert.equal(released.rayScans, 1);
  assert.equal(released.byView[1], 0);
  assert.equal((await sample(3, 'buffer restored')).byView[1], rows.children.length);
  map.dispose();
  assert.equal((await sample(1, 'release')).rayScans, 1);
  const renewed = await sample(3, 'renewed');
  assert.equal(renewed.raysReused, 1);
  assert.equal(renewed.byView[1], rows.children.length);
  // Record the actual TLAS input, including the next full update. Both
  // paths must place the moved mesh at the same slot and world position.
  const build = native.buildTLAS;
  let latest;
  native.buildTLAS = function (...args) {
    if (args[0] > 0) latest = args[1].slice(0, args[0] * 12);
    return build.apply(this, args);
  };
  try {
    const single = rows.children[3];
    world.edit(single).setTransform({ position: single.position.clone().add(new T.Vector3(.123, 0, 0)) });
    const delta = await sample(1, 'single ray pose');
    assert.equal(delta.rayScans, 0);
    assert.equal(delta.rayVisits, 0);
    assert.equal(delta.rayPatches, 1);
    assert.ok(latest && latest.some((v, k) => k % 12 === 3 && v === Math.fround(single.matrixWorld.elements[12])));
    const expected = latest;
    latest = null;
    world.edit(single).setTransform({ scale: new T.Vector3(.01, .01, .01) });
    assert.equal((await sample(1, 'below probe size')).rayScans, 1);
    assert.ok(latest.length < expected.length);
    world.edit(single).setTransform({ scale: new T.Vector3(1, 1, 1) });
    assert.equal((await sample(1, 'restore probe size')).rayScans, 1);
    assert.deepEqual(latest, expected);
  } finally { native.buildTLAS = build; }
  world.edit(rows).setTransform({ position: new T.Vector3(.8, 0, 0) });
  const groupPose = await sample(1, 'pose');
  assert.equal(groupPose.rayScans, 0);
  assert.equal(groupPose.rayVisits, 0);
  assert.equal(groupPose.rayPatches, rows.children.length);
  assert.equal((await sample(2, 'recovery')).raysReused, 1);
  world.edit(rows.children[1]).setTexture('map', null);
  assert.equal((await sample(1, 'texture')).rayScans, 1);
  assert.equal((await sample(3, 'settled')).raysReused, 1);
} finally {
  scene.remove(rows);
  geo.dispose(); mat.dispose(); basic.dispose(); map.dispose();
  await e.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.outstanding.total + v.liveHandles + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('resident host OK', v.adapter, v.observed, v.counts);
