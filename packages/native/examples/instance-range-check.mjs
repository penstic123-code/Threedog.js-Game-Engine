// A native draw may skip off-screen ends of a static instance buffer. Neither
// the source buffer nor its IDs may change, even as a record changes views.
import assert from 'node:assert/strict';
import '../src/register.js';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { instanceRange } = await import('../src/scene/instanceRange.js');
const r = await new NativeRenderer({ width: 224, height: 128 }).init();
const scene = new T.Scene(), camera = new T.OrthographicCamera(-4, 4, 2, -2, .1, 50);
scene.add(new T.HemisphereLight(0xffffff, 0xaaaaff, 1.8));
const geometry = new T.SphereGeometry(.36, 24, 16);
const basic = new T.MeshBasicMaterial(), lit = new T.MeshStandardMaterial();
const batches = [basic, basic, lit, lit].map((mat, row) => {
  const m = new T.InstancedMesh(geometry, mat, 48);
  m.position.y = row - 1.5;
  for (let i = 0; i < m.count; i++) {
    const x = 30 * (Math.floor(i / 16) - 1) + (i % 16 - 7.5) * .45;
    m.setMatrixAt(i, new T.Matrix4().makeTranslation(x, 0, 0));
    m.setColorAt(i, new T.Color().setHSL(i / 48, 1, .5));
  }
  scene.add(m);
  return m;
});
const calls = [], update = r.info.update;
r.info.update = function (obj, n, k) {
  if (obj.isInstancedMesh) calls.push(k);
  return update.call(this, obj, n, k);
};
function render(x, cull) {
  calls.length = 0;
  for (const m of batches) m.frustumCulled = cull;
  camera.position.set(x, 0, 8);
  r.beginFrame(); r.render(scene, camera);
  return Buffer.from(r.readPixels());
}
function compare(x, expected) {
  const reference = render(x, false);
  assert.deepEqual(calls, batches.map(m => m.count));
  assert.equal(r.frame.describe().scene.trimmedInstances, 0);
  assert.ok(render(x, true).equals(reference), 'instance data, colours and order match full draws');
  assert.deepEqual(calls, expected.filter(n => n > 0), 'one draw per nonempty batch, only the visible span');
  assert.equal(r.frame.describe().scene.trimmedInstances, batches.reduce((n, m, i) => n + m.count - expected[i], 0));
  return reference;
}
try {
  const before = batches.map(m => m.instanceMatrix.array.slice());
  const center = compare(0, [16, 16, 16, 16]);
  if (!r.backend._stream.step) assert.ok(r.records.summary().fast >= 2, 'also covers replay');
  assert.ok(!compare(30, [16, 16, 16, 16]).equals(center));
  compare(14, [0, 0, 0, 0]);
  r.records.probe = true;
  compare(-30, [16, 16, 16, 16]);
  assert.deepEqual(r.records.probeLog, []);
  r.records.probe = false;
  for (const [i, m] of batches.entries()) {
    assert.equal(m.count, 48);
    assert.deepEqual(m.instanceMatrix.array, before[i]);
    m.setMatrixAt(0, new T.Matrix4().makeTranslation(0, 0, 1));
    m.instanceMatrix.needsUpdate = true;
    m.computeBoundingSphere();
  }
  compare(0, [32, 32, 32, 32]);
  const shear = new T.Matrix4().set(1, 1, 1, 4.6, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  batches[0].setMatrixAt(0, shear);
  batches[0].instanceMatrix.needsUpdate = true;
  batches[0].computeBoundingSphere();
  compare(0, [32, 32, 32, 32]);   // support in X is sqrt(3) times the radius
  const many = new T.InstancedMesh(geometry, basic, 16384);
  try {
    const mat = new T.Matrix4();
    for (let i = 0; i < many.count; i++) many.setMatrixAt(i, mat.makeTranslation(i % 2 ? -30 : 30, 0, 0));
    const ro = { object: many, material: basic, geometry, camera, renderer: r };
    const span = instanceRange(ro, geometry.index.count, many.count);
    assert.ok(span.first > 0 && span.count >= many.count - 2048, 'bound the CPU work on sparse large buffers');
    many.frustumCulled = false;
    assert.equal(instanceRange(ro, geometry.index.count, many.count), null);
    many.frustumCulled = true;
    assert.equal(instanceRange({ ...ro, material: new T.MeshBasicNodeMaterial() }, geometry.index.count, many.count), null);
  } finally { many.dispose(); }
  r.records.enabled = false;
  compare(30, [16, 16, 16, 16]);
  for (const m of batches) m.instanceMatrix.setUsage(T.DynamicDrawUsage);
  compare(0, [48, 48, 48, 48]);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('Native instance range OK');
} finally {
  for (const m of batches) m.dispose();
  geometry.dispose(); basic.dispose(); lit.dispose();
  await r.dispose();
}
