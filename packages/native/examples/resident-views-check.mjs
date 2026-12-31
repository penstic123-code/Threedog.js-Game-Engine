// Exercise the real projector, pass, resource invalidation and published queue.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { attachRenderWorld } = await import('../src/scene/residentViews.js');
const scene = new T.Scene(), camera = new T.PerspectiveCamera(52, 1.5, .1, 40);
camera.position.z = 6;
const r = await new NativeRenderer({ width: 192, height: 128 }).init();
const world = attachRenderWorld(r, scene);
// Keep the D3D12 validation layers. Single-command stepping deliberately
// disables all replay and therefore cannot exercise a published queue.
r.backend._stream.step = false;
const sun = new T.DirectionalLight(0xffddac, 2.8), parent = new T.Group();
sun.position.set(-2, 4, 3);
scene.add(sun, new T.AmbientLight(0xffffff, .4), parent);
const geo = new T.BoxGeometry(.64, .68, .45);
const sphere = new T.SphereGeometry(.09, 16, 12);
const lit = new T.MeshStandardMaterial({ color: 0x4cb877 });
const flat = new T.MeshBasicMaterial({ color: 0xc73a4b });
const objects = [];
for (let i = 0; i < 12; ++i) {
  const m = new T.Mesh(geo, i % 2 ? lit : flat);
  m.position.set((i % 6 - 2.5) * .88, i < 6 ? .6 : -.6, 0);
  parent.add(m);
  objects.push(m);
}
const render = () => {
  r.beginFrame();
  r.render(scene, camera);
  const image = Buffer.from(r.readPixels());
  const frame = r.frame.describe(true);
  assert.equal(frame.memory.aliasViolations, 0);
  return { image, data: frame.scene };
};
function check(label, expected = 12, verifyFirst = false) {
  const first = render();
  if (verifyFirst) {
    r.records.enabled = false;
    const reference = render();
    r.records.enabled = true;
    assert.ok(first.image.equals(reference.image), label + ' first frame');
  }
  camera.position.x += .14;
  const result = render();
  const { data } = result, s = data.renderWorld;
  assert.ok(s.worldReads <= 2, 'only engine-controlled lights may require live transforms');
  assert.equal(s.rasterReads, 0, label);
  assert.equal(s.draws, expected, label + ' ' + JSON.stringify(s));
  assert.ok(data.jsListItems <= 1, 'only the output quad may use the Three list');
  assert.equal(r.drawnAt.get(objects[3]), r.info.frame);
  const lastDraw = r.drawnAt.get(objects[0]);
  r.records.enabled = false;
  const reference = render();
  r.records.enabled = true;
  assert.ok(result.image.equals(reference.image), label + ' differs from ordinary submission');
  if (objects[0].visible) assert.ok(r.drawnAt.get(objects[0]) >= lastDraw);
  return result.image;
}
try {
  const before = check('published');
  world.edit(parent).setTransform({ position: new T.Vector3(0, .3, 0) });
  assert.ok(!check('parent').equals(before));
  world.edit(objects[1]).setTransform({ scale: new T.Vector3(-1, 1, 1) });
  check('mirrored', 12, true);
  world.edit(objects[1]).setTransform({ scale: new T.Vector3(1, 1, 1) });
  check('winding restored', 12, true);
  world.edit(objects[0]).setVisible(false);
  check('hidden', 11);
  world.edit(objects[0]).setVisible(true);
  world.edit(objects[1]).setMaterial(flat);
  check('replacement');
  flat.dispose();
  check('dispose and rebuild');
  world.edit(objects[2]).remove();
  check('detached', 11);
  world.edit(parent).add(objects[2]);
  check('restored');
  let visits = 0;
  objects[1].onBeforeRender = () => visits++;
  world.edit(objects[1]).touch();
  const custom = render();
  assert.equal(custom.data.renderWorld.draws, 0);
  assert.equal(visits, 1);
  delete objects[1].onBeforeRender;
  world.edit(objects[1]).touch();
  check('hook removed');
  for (let n = 1; n <= 4; ++n) {
    world.edit(objects[0]).setTransform({ position: new T.Vector3(-2.2, .6 - n * .1, 0) });
    const { data, image } = render();
    assert.equal(data.renderWorld.published, 0, 'moving one rigid source should not re-register the others');
    assert.equal(data.renderWorld.draws, 12);
    assert.ok(data.renderWorld.patched > 0);
    assert.equal(data.renderWorld.coldItems, 0);
    r.records.enabled = false;
    assert.ok(render().image.equals(image), 'cold reference agrees on moving geometry');
    r.records.enabled = true;
  }
  const instances = new T.InstancedMesh(sphere, lit, 12);
  for (let i = 0; i < instances.count; ++i) {
    const x = i < 2 ? -30 : i >= 10 ? 30 : (i - 6) * .3;
    instances.setMatrixAt(i, new T.Matrix4().makeTranslation(x, 0, .6));
  }
  world.edit(scene).add(instances);
  camera.position.x = 0;
  check('camera-dependent instance range', 13);
  const settled = render();
  assert.equal(settled.data.renderWorld.draws, 13);
  assert.equal(settled.data.trimmedInstances, 4);
  world.edit(instances).setInstances(0, new Float32Array(new T.Matrix4().makeTranslation(-1.2, 0, .6).elements));
  render(); render();
  assert.equal(render().data.trimmedInstances, 2);
  instances.dispose();
} finally {
  geo.dispose(); sphere.dispose(); lit.dispose(); flat.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption, 0);
assert.equal(v.liveHandles + v.outstanding.total, 0);
assert.equal(v.unreleasedAtShutdown.uniforms + v.unreleasedAtShutdown.resHandles, 0);
assert.equal(v.observed.deviceLost, false);
console.log('resident views OK', v.adapter, v.observed, v.counts);
