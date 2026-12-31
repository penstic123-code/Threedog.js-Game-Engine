// A light owns the cascade split buffer. An unrelated user uniform with the
// same name can still be per-object. Check actual replay, not just eligibility.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T, TSL } = await import('../src/index.js');
const e = createEngine({ batching: false, headless: true, width: 320, height: 180, urlState: false,
  renderProfile: { lighting: 'default', exposure: 'fixed' },
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
await e.start();
try {
  const { scene, camera, renderer } = e, table = renderer.records;
  const geo = new T.BoxGeometry(.68, .8, .65);
  // Transparency forces the forward receiver path even with deferred lighting.
  const mat = new T.MeshStandardMaterial({ color: 0xb58954, transparent: true, opacity: .93 });
  const boxes = [];
  const n = process.argv.includes('--bench') ? 18 : 5;
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const m = new T.Mesh(geo, mat);
    m.position.set(x - n / 2, 0, z - n / 2);
    m.receiveShadow = m.castShadow = true;
    scene.add(m); boxes.push(m);
  }
  camera.position.set(0, n * 1.25, n);
  camera.lookAt(0, 0, 0);
  const attempt = table.tryFast;
  let hits = 0, instanceHits = 0;
  table.tryFast = function (obj, material, ...args) {
    const fast = attempt.call(this, obj, material, ...args);
    if (fast && material === mat) hits++;
    if (fast && material === mat && obj.isInstancedMesh) instanceHits++;
    return fast;
  };
  const step = async () => { hits = instanceHits = 0; await runFrames(e, 1); };
  if (renderer.backend._stream.step) { await step(); renderer.backend._stream.step = false; }
  for (let i = 0; i < 40; i++) await step();
  console.log(table.summary(), hits);
  if (n > 5) {
    const times = [], start = process.cpuUsage();
    for (let i = 0; i < 120; i++) {
      const t = performance.now();
      await step();
      times.push(performance.now() - t);
    }
    const cost = process.cpuUsage(start);
    times.sort((a, b) => a - b);
    console.log({ median: times[59], p95: times[113], cpu: (cost.user + cost.system) / 120000 });
  }
  assert.ok(hits >= boxes.length - 1, 'shared receivers must replay');
  const compare = async () => {
    for (let i = 0; i < 3; i++) await step();
    assert.ok(hits > 0);
    const a = Buffer.from(renderer.readPixels());
    table.enabled = false;
    await step();
    const b = Buffer.from(renderer.readPixels());
    table.enabled = true;
    assert.ok(a.equals(b), 'same pixels through Three and replay');
    return a;
  };
  const a = await compare();
  camera.far = 49;
  camera.updateProjectionMatrix();
  camera.position.x += .57;
  boxes[2].position.y += .7;
  e.gfx.lights.sun.position.x *= -1;
  const b = await compare();
  assert.ok(!a.equals(b), 'light, camera and transform changes reach the image');
  table.probe = true;
  await step();
  table.probe = false;
  assert.deepEqual(table.probeLog, []);
  // The same material on different instance streams cannot borrow the
  // representative's data. Check this separately from the plain meshes.
  // Exceed the 64 KiB uniform buffer limit to exercise vertex-backed matrices.
  const instances = new T.InstancedMesh(geo, mat, 1025);
  instances.count = 2;
  instances.receiveShadow = true;
  instances.setMatrixAt(0, new T.Matrix4().makeTranslation(0, 1, 0));
  instances.setMatrixAt(1, new T.Matrix4().makeTranslation(1, 1, 0));
  const otherBatch = instances.clone();
  otherBatch.position.set(-1, .32, .6);
  scene.add(instances, otherBatch);
  await compare();
  await step();
  await step();
  assert.ok(instanceHits > 0, 'cascade receivers replay with distinct instance streams');
  otherBatch.setMatrixAt(0, new T.Matrix4().makeTranslation(-1, 1, 0));
  otherBatch.instanceMatrix.needsUpdate = true;
  otherBatch.computeBoundingSphere();
  await compare();
  assert.ok(!table.summary().reasons.some(r => r.reason === 'cascade instances'));
  const custom = new T.MeshBasicNodeMaterial();
  const visited = new Set();
  const other = TSL.uniformArray([new T.Vector2(1, 0)], 'vec2').setGroup(TSL.renderGroup).setName('cascades');
  other.onObjectUpdate(({ object }) => {
    visited.add(object);
    other.array[0].x = object.position.x > 0 ? .97 : .12;
  });
  custom.colorNode = TSL.vec3(other.element(0), .1);
  for (const mesh of boxes.slice(0, 3)) mesh.material = custom;
  for (let i = 0; i < 5; i++) await step();
  visited.clear();
  await step();
  assert.ok(boxes.slice(0, 3).every(m => visited.has(m)), 'per-object array updated');
  assert.ok(table.summary().reasons.some(r => r.reason === 'object node UniformArrayNode cascades' && r.count >= 3));
  console.log('records-cascade-check: ok');
} finally { await e.dispose(); }
