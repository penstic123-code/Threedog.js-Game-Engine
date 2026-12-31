// Exact depth reuse on the engine's automatic cascades. Compare each
// changed frame immediately with a full redraw, including moving instances.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const e = createEngine({ batching: false, headless: true, width: 320, height: 192, urlState: false,
  renderProfile: { lighting: 'default', exposure: 'fixed' }, autoExposure: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
await e.start();
const { scene, camera, renderer: r } = e;
const geo = new T.BoxGeometry(.8, 1, .8), mat = new T.MeshStandardMaterial({ color: 0x934835 });
const floor = new T.Mesh(new T.BoxGeometry(16, .2, 16), new T.MeshStandardMaterial({ color: 0xcdcdcd }));
floor.receiveShadow = true;
const box = new T.Mesh(geo, mat), batch = new T.InstancedMesh(geo, mat, 3);
box.position.set(0, .6, 0);
box.castShadow = batch.castShadow = true;
const tr = new T.Matrix4();
for (let i = 0; i < 3; i++) batch.setMatrixAt(i, tr.makeTranslation(-2 + 2*i, .6, -2));
batch.instanceMatrix.needsUpdate = true;
scene.add(floor, box, batch);
camera.position.set(3, 6, 7);
camera.lookAt(0, 0, 0);
const step = async () => { await runFrames(e, 1); return r.frame.describe(true).scene; };
const pixels = () => Buffer.from(r.readPixels());
async function compare(label, expectMiss = true) {
  const changed = await step();
  assert.ok(changed.mainDraws > 0 && changed.mainTriangles > 0);
  assert.ok(changed.mainDraws + changed.aoGuideDraws + changed.shadowDraws + changed.reflectionDraws <= r.info.render.drawCalls);
  assert.ok(changed.mainTriangles + changed.aoGuideTriangles + changed.shadowTriangles + changed.reflectionTriangles <= r.info.render.triangles);
  if (expectMiss) assert.equal(changed.reusedCascades, 0, label + ' must redraw all maps');
  if (expectMiss) assert.ok(changed.shadowDraws > 0 && changed.shadowTriangles > 0, label + ' measured shadow draws');
  const actual = pixels();
  if (label === 'view' || label === 'sun' || label === 'visible caster') {
    // Adding a newly visible bound can also expand the engine's shadow fit.
    await step(); // first stationary view records the new caster inputs
    assert.ok(pixels().equals(actual), label + ' baseline after motion');
  }
  const settled = await step();
  assert.equal(settled.reusedCascades, e._cascades.lights.length, label + ' must settle');
  assert.equal(settled.shadowDraws + settled.shadowTriangles, 0, 'cached views submit no new shadow geometry');
  assert.equal(settled.reflectionDraws + settled.reflectionTriangles, 0);
  assert.ok(pixels().equals(actual), label + ' retained image');
  r.records.enabled = false;
  try {
    assert.equal((await step()).reusedCascades, 0);
    assert.ok(pixels().equals(actual), label + ' reference image');
  } finally { r.records.enabled = true; }
  await step(); await step();
  return actual;
}
try {
  if (r.backend._stream.step) { await step(); r.backend._stream.step = false; }
  for (let i = 0; i < 35; i++) await step();
  const initial = await step();
  console.log('steady', initial);
  assert.ok(e._cascades.lights.length >= 2);
  const schedule = r._nativeDrawing.secondary;
  assert.notEqual(e.quality.camera, e.camera);
  assert.equal(schedule.camera, e.quality.camera);
  assert.equal(schedule.describe().mode, 'fixed');
  assert.equal(schedule.describe().cascadesSeen, true, 'actual Quality scene pass reached the scheduler');
  assert.equal(initial.deferredCascades, 0);
  assert.equal(initial.reusedCascades, e._cascades.lights.length, 'every unchanged cascade is reused');
  const first = await compare('unchanged', false);
  const count = e._cascades.lights.length;
  const target = e._cascades.lights[0].shadow.map;
  const saved = r.getRenderTarget();
  r.setRenderTarget(target);
  try { r.clear(false, true, false); }
  finally { r.setRenderTarget(saved); }
  const cleared = await step();
  assert.equal(cleared.reusedCascades, count - 1, 'external depth clear redraws only that target');
  assert.ok(cleared.skippedNonCasters > 0, 'stock sun selection omits the non-casting receiver');
  assert.ok(pixels().equals(first), 'redraw after external clear');
  assert.equal((await step()).reusedCascades, count);
  // r188 ShadowNode calls setSize before every render. An edit made
  // outside that render gets reset, so observe the actual submitted view.
  target.viewport.z--;
  assert.equal((await step()).reusedCascades, count);
  assert.equal(target.viewport.z, target.width);
  const render = r.render;
  r.render = function (...args) {
    if (this.getRenderTarget() === target) target.viewport.z--;
    return render.apply(this, args);
  };
  try { assert.equal((await step()).reusedCascades, count - 1, 'changed submitted viewport must redraw'); }
  finally { delete r.render; }
  assert.equal((await step()).reusedCascades, count - 1, 'restored viewport must redraw');
  assert.ok(pixels().equals(first));
  await step(); await step();
  target.scissorTest = true;
  assert.equal((await step()).reusedCascades, count - 1, 'scissored target must redraw');
  target.scissorTest = false;
  assert.equal((await step()).reusedCascades, count - 1, 'redo full target after scissor');
  await step();
  let sceneCalls = 0;
  scene.onBeforeRender = () => { sceneCalls++; };
  assert.equal((await step()).reusedCascades, 0, 'scene callback prevents reuse');
  assert.ok(sceneCalls >= count);
  delete scene.onBeforeRender;
  await step(); await step();
  box.visible = false;
  await compare('hidden caster');
  box.visible = true;
  await compare('visible caster');
  box.position.x = .8;
  assert.ok(!(await compare('caster pose')).equals(first));
  batch.setMatrixAt(1, tr.makeTranslation(-2, .7, 1.5));
  batch.instanceMatrix.needsUpdate = true;
  batch.computeBoundingSphere();
  await compare('instance matrix upload');
  batch.count = 2;
  await compare('instance count');
  box.castShadow = false;
  await compare('removed caster');
  box.castShadow = true;
  await compare('returned caster');
  camera.position.x -= 1.2;
  await compare('view');
  e._cascades.light.position.x += 6;
  await compare('sun');
  e._cascades.light.shadow.needsUpdate = true;
  await compare('explicit refresh');
  geo.attributes.position.needsUpdate = true;
  await compare('position buffer');
  const alpha = new T.DataTexture(new Uint8Array([255, 40, 255, 255, 255, 255, 255, 255]), 2, 1);
  alpha.needsUpdate = true;
  mat.alphaTest = .5; mat.alphaMap = alpha; mat.needsUpdate = true;
  await compare('alpha cutout');
  alpha.offset.x = .5;
  await compare('texture transform');
  alpha.image.data[1] = 255; alpha.needsUpdate = true;
  await compare('texture upload');
  let hits = 0;
  box.onBeforeShadow = () => { hits++; };
  await step(); hits = 0;
  const hooked = await step();
  assert.equal(hooked.reusedCascades, 0);
  assert.equal(hooked.skippedNonCasters, 0, 'a shadow hook may change later casters');
  assert.ok(hits > 0, 'custom shadow callbacks run even on an unchanged frame');
  delete box.onBeforeShadow;
  await compare('callbacks removed');
  const adaptive = e.view.adaptive, views = adaptive.registered.get('native.views').step;
  assert.equal(views.down(), false, 'fixed preset never reduces cadence');
  adaptive.on = true;
  assert.ok(views.down());
  let deferred = 0;
  for (let n = 0; n < 5; ++n) {
    camera.position.x += .015;
    const moved = await step();
    assert.ok(moved.deferredCascades < count, 'the near cascade stays current during a slow pan');
    deferred += moved.deferredCascades;
  }
  assert.ok(deferred > 0, 'the live shadow node deferred a distant cascade');
  camera.position.x += 2;
  assert.equal((await step()).deferredCascades, 0, 'a camera cut invalidates history');
  views.up(); adaptive.on = false;
  assert.equal((await step()).deferredCascades, 0);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  alpha.dispose();
} finally {
  batch.dispose(); geo.dispose(); mat.dispose(); floor.geometry.dispose(); floor.material.dispose();
  await e.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('cascade-reuse-check: ok', receipt.observed, receipt.counts);
