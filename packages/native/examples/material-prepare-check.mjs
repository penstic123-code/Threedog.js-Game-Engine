// Count real r188 manager traversals on warm representatives and compare GPU output.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { reference, vec3 } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 192, height: 128 }).init();
const scene = new T.Scene(), camera = new T.PerspectiveCamera(45, 1.5, .1, 30);
camera.position.z = 5;
const g = new T.PlaneGeometry(.55, 1);
const mats = Array.from({ length: 8 }, (_, i) => new T.MeshBasicMaterial({ color: 0x2233bb + 0x120000 * i }));
const meshes = mats.map((m, i) => {
  const o = new T.Mesh(g, m);
  o.position.x = (i - 3.5) * .65;
  o.renderOrder = i;
  o.userData.tint = .05 + i * .1;
  scene.add(o);
  return o;
});
const custom = new T.MeshBasicNodeMaterial();
const tint = reference('tint', 'float', { tint: .12 });
custom.colorNode = vec3(tint, .1, .2);
const render = () => { r.beginFrame(); r.render(scene, camera); return Buffer.from(r.readPixels()); };
function compare() {
  const current = render();
  r.records.enabled = false;
  try { assert.ok(current.equals(render()), 'prepared and ordinary draws must match'); }
  finally { r.records.enabled = true; }
  return current;
}
const failures = [];
try {
  if (r.backend._stream.step) { render(); r.backend._stream.step = false; }
  render(); render(); render();
  const counts = { shared: 0, full: 0, scans: 0, geometry: 0 };
  const restore = [];
  function watch(owner, name, count) {
    const fn = owner[name];
    owner[name] = function (ro, ...args) {
      const result = fn.call(this, ro, ...args);
      if (meshes.includes(ro.object)) count(result);
      return result;
    };
    restore.push(() => { owner[name] = fn; });
  }
  watch(r._nodes, 'needsRefresh', mode => {
    if (mode === T.RenderObjectRefreshType.SHARED) counts.shared++;
    if (mode === T.RenderObjectRefreshType.FULL) counts.full++;
  });
  watch(r._bindings, 'updateSharedForRender', () => counts.scans++);
  watch(r._geometries, 'updateForRender', () => counts.geometry++);
  try {
    camera.position.y = .15;
    render();
    for (const o of meshes) o.position.y = .2;
    render();
  } finally { for (const fn of restore) fn(); }
  console.log('representatives', counts, r.records.summary());
  if (!counts.shared || counts.scans) failures.push('stable shared binding scans');
  if (counts.full < meshes.length || counts.geometry !== 1) failures.push('duplicate geometry traversals');
  const before = compare();
  g.attributes.position.setY(0, .1);
  g.attributes.position.needsUpdate = true;
  assert.ok(!compare().equals(before), 'changed vertex data is uploaded');
  g.dispose();
  compare();
  for (const o of meshes) o.material = custom;
  render(); render();
  const same = render();
  assert.ok(r.records.summary().fast >= meshes.length - 1, 'stock fixed references are eligible');
  tint.onReference(function (frame) { return this.reference = frame.object.userData; });
  const actual = render();
  console.log('live reference', r.records.summary());
  r.records.enabled = false;
  const expected = render();
  assert.ok(!same.equals(expected), 'custom references produce distinct colors');
  if (!actual.equals(expected)) failures.push('late onReference');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
} finally {
  g.dispose(); custom.dispose();
  for (const m of mats) m.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
console.log('material-prepare-check', receipt.adapter, receipt.observed, receipt.counts, failures);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.unreleasedAtShutdown.total + receipt.outstanding.total, 0);
assert.deepEqual(failures, []);
