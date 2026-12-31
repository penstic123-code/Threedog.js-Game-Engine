// Dirty caster regions must match a complete redraw, including depth texels.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const { driveLevels, passRays } = await import('../../engine/core/assets/assetLod.js');
const resident = process.argv.includes('--resident');
const e = createEngine({ headless: true, width: 288, height: 176, urlState: false, batching: false,
  sceneContract: resident ? 'resident' : 'three',
  renderProfile: { lighting: 'default', exposure: 'fixed' }, autoExposure: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
const { renderer: r, scene, camera } = e;
const geo = new T.BoxGeometry(.45, 1, .45);
const m = new T.MeshStandardMaterial({ color: 0xb05f32 });
const ground = new T.Mesh(new T.BoxGeometry(60,.1,40), new T.MeshStandardMaterial({ color: 0xbababa }));
ground.receiveShadow = true;
scene.add(ground);
const parts = [];
for (let j = 0; j < 9; ++j) for (let i = 0; i < 11; ++i) {
  const mesh = new T.Mesh(geo, m);
  mesh.position.set((i-5) * 2.4, .55, (j-4) * 2.15);
  mesh.castShadow = true;
  scene.add(mesh);
  parts.push(mesh);
}
const moving = parts[49];
camera.position.set(0, 11, 15);
camera.lookAt(0, 0, 0);
const step = async () => {
  await runFrames(e, 1);
  const frame = r.frame.describe(true);
  assert.equal(frame.memory.aliasViolations, 0, JSON.stringify({ hazard: frame.memory.aliasLastConflict, frame: r.backend._frame,
    shadow: e._cascades.lights.map(l => r.backend.get(l.shadow.map.depthTexture).id) }));
  return frame.scene;
};
function depths() {
  return e._cascades.lights.map(({ shadow }) => {
    const { width, height, depthTexture } = shadow.map;
    return Buffer.from(native.readTexture(r.backend.get(depthTexture).id, width, height, { width, height, raw: true }));
  });
}
async function compare(label, partial, movingView = false) {
  const actual = await step();
  const image = Buffer.from(r.readPixels()), maps = depths();
  if (movingView) assert.ok(actual.anchoredCascades > 0, label + ' covered cascades');
  // Compare depth bytes at *the same* projection. Disabling all replay
  // also disables stabilization and by design may choose a different box.
  const cache = r._nativeDrawing.cascades;
  if (actual.anchoredCascades) cache.before = () => null;
  else r.records.enabled = false;
  try {
    const full = await step();
    assert.equal(full.reusedCascades + full.shadowRegionViews, 0, label + ' full reference');
    console.log(label, JSON.stringify({ actual: actual.shadowDraws, reference: full.shadowDraws, changed: actual.pathEvidence.cascadeChanges,
      anchored: actual.anchoredCascades, regions: actual.shadowRegionViews, saved: actual.shadowSavedTiles }));
    const reference = depths();
    for (let i = 0; i < maps.length; i++) assert.ok(maps[i].equals(reference[i]), label + ' depth ' + i);
    assert.ok(image.equals(Buffer.from(r.readPixels())), label + ' final pixels');
    if (partial) {
      assert.ok(actual.shadowRegionViews > 0 && actual.shadowSavedTiles > 0, label + ' retained tiles');
      assert.ok(actual.shadowDraws < full.shadowDraws, label + ' skipped unaffected casters');
    }
  } finally { delete cache.before; r.records.enabled = true; }
  await step(); await step();
  return actual;
}
async function verifyResident() {
  const edit = e.renderWorld.edit(moving);
  for (const x of [.85, -.39]) {
    edit.setTransform({ position: new T.Vector3(x, .55, 0) });
    const actual = await compare('resident caster ' + x, true);
    assert.ok(actual.renderWorld.byView[3] > 0, 'keeps native shadow packets');
    assert.ok(actual.shadowSkippedCasters > 0, 'retained tiles exclude casters at native submission');
    assert.equal(actual.shadowDraws + actual.shadowSkippedCasters, parts.length * e._cascades.lights.length);
  }
}
async function verifyThree(first) {
  const source = e._cascades.light;
  console.log('source', source.position.toArray(), source.target.position.toArray(), first.reusedCascades,
    e._cascades.lights.map(l => [l.shadow.map.width, r.backend.get(l.shadow.map.depthTexture).format]));
  const draw = await step();
  assert.equal(draw.reusedCascades, e._cascades.lights.length);
  camera.position.x += .2;
  const lateral = await step();
  console.log('lateral', lateral.pathEvidence.cascadeChanges, lateral.reusedCascades, lateral.shadowDraws);
  assert.ok(lateral.reusedCascades > 0 && lateral.anchoredCascades > 0, 'covered shadow volumes survive camera translation');
  const retained = depths(), frame = Buffer.from(r.readPixels());
  // Cached views submit nothing, so stable frames above cannot train a
  // packet sequence. Inspect each actual submission, including cold ones.
  const spans = [];
  for (let round = 0; round < 4; ++round) {
    for (const l of e._cascades.lights) r._nativeDrawing.cascades.written(l.shadow.map.depthTexture);
    const refreshed = await step();
    assert.equal(refreshed.reusedCascades, 0, 'forced redraw of every anchored map');
    assert.equal(refreshed.shadowDraws, parts.length * e._cascades.lights.length);
    spans.push(refreshed.shadowSpanDraws);
    for (const [i, d] of depths().entries()) assert.ok(d.equals(retained[i]), 'covered depth ' + i);
    assert.ok(frame.equals(Buffer.from(r.readPixels())), 'covered pixels after camera motion');
  }
  console.log('shadow replay', spans);
  assert.ok(spans.at(-1) > parts.length, 'eligible casters in multiple views share the native dispatch');
  // Independently measure pixel differences relative to Three's original
  // unanchored placement. Its raw depth numbers use a different origin.
  r.records.enabled = false;
  try {
    await step();
    const other = Buffer.from(r.readPixels());
    let changed = 0, max = 0, squared = 0;
    for (let j = 0; j < frame.length; ++j) {
      const d = Math.abs(other[j] - frame[j]);
      if (d) ++changed;
      max = Math.max(max, d); squared += d*d;
    }
    console.log('original moving placement', { channels: frame.length, changed, max, rms: Math.sqrt(squared / frame.length) });
    assert.ok(frame.equals(other), 'covered pan matches original placement in this scene');
  } finally { r.records.enabled = true; }
  await step(); await step();
  camera.position.x -= .05;
  assert.ok((await step()).anchoredCascades > 0);
  camera.position.z += 2;
  const cut = await step();
  assert.equal(cut.anchoredCascades, 0);
  assert.equal(cut.reusedCascades, 0);
  await step(); await step();
  moving.position.x += .85;
  await compare('moving caster', true);
  moving.position.z -= 3;
  moving.scale.set(-1.2, 1.5, 1);
  await compare('nonuniform and mirrored', true);
  parts[28].position.z -= 1.1;
  parts[81].rotation.z = .2;
  await compare('two separated dirty zones', true);
  moving.castShadow = false;
  await compare('caster removed', false);
  moving.castShadow = true;
  await compare('caster restored', false);
  const batch = new T.InstancedMesh(geo, m, 3);
  const tr = new T.Matrix4();
  for (let j = 0; j < batch.count; ++j) batch.setMatrixAt(j, tr.makeTranslation(j - 1, 1, 1));
  batch.instanceMatrix.needsUpdate = true;
  batch.castShadow = true;
  scene.add(batch);
  try {
    let stable = 0;
    for (let i = 0; i < 24; ++i) {
      const ready = await step();
      if (ready.reusedCascades === e._cascades.lights.length && !r.backend._pendingPipelines.size) ++stable;
      else stable = 0;
      if (stable >= 2) break;
      assert.ok(i < 23, 'new instancing pipeline and shadow history settled');
    }
    batch.setMatrixAt(1, tr.makeTranslation(.51, .51, 2));
    batch.instanceMatrix.needsUpdate = true;
    batch.computeBoundingSphere();
    camera.position.x += .07;
    await compare('moving view with instanced caster edits', true, true);
  } finally { scene.remove(batch); batch.dispose(); }
  // One remote caster extends the aggregate box across the near plane.
  // Its entire footprint is outside both views. Keep the local casters
  // and a non-casting receiver, and compare every depth texel after a pan.
  const remote = new T.Mesh(geo, m);
  remote.castShadow = true;
  remote.position.set(5 * Math.max(...e._cascades.lights.map(l => l.shadow.camera.far)), .55, 0);
  scene.add(remote);
  try {
    for (let i = 0; ; ++i) {
      if ((await step()).reusedCascades === e._cascades.lights.length) break;
      assert.ok(i < 23, 'remote caster settled');
    }
    camera.position.x += .12;
    const remoteFrame = await compare('remote caster outside moving depth footprint', false, true);
    assert.ok(remoteFrame.reusedCascades > 0, 'the stable projection reused actual depth');
  } finally { scene.remove(remote); }
  // A validated, already-selected LOD is a regular hierarchy during
  // the managed draw. Its mere presence must not disable shadow reuse.
  const lod = new T.LOD(), full = new T.Group(), reduced = new T.Group();
  const high = new T.Mesh(new T.BoxGeometry(1, 1, 1, 4, 4, 4), m);
  const low = new T.Mesh(new T.BoxGeometry(1, 1, 1), m);
  high.castShadow = true;
  driveLevels(lod, e);
  full.add(high); reduced.add(low);
  passRays(reduced, [high], [low]);
  lod.addLevel(full, 0); lod.addLevel(reduced, 9);
  lod.position.set(1.8, 1, 1.2);
  scene.add(lod);
  try {
    for (let i = 0; ; ++i) {
      const f = await step();
      assert.equal(lod.getCurrentLevel(), 1);
      if (f.reusedCascades === e._cascades.lights.length) break;
      assert.ok(i < 23, 'automatic LOD does not block cascade reuse');
    }
    lod.levels[1].distance = 64;
    await compare('authored LOD transition', false);
    assert.equal(lod.getCurrentLevel(), 0);
  } finally { scene.remove(lod); high.geometry.dispose(); low.geometry.dispose(); }
  await step(); await step(); await step();
  const point = geo.attributes.position;
  point.setX(0, .9);
  point.needsUpdate = true;
  await compare('shared geometry edited', false);
  source.position.z += 1;
  await compare('rotated light', false);
  m.opacity = .7; m.transparent = true; m.needsUpdate = true;
  await compare('coverage change', false);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
}
try {
  await e.start();
  r.backend._stream.step = false;
  await runFrames(e, 30);
  const first = await step();
  if (resident) await verifyResident();
  else await verifyThree(first);
} finally {
  scene.remove(...parts, ground);
  m.dispose(); geo.dispose(); ground.geometry.dispose(); ground.material.dispose();
  await e.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('shadow-region-check: ok', receipt.adapter, receipt.observed, receipt.counts);
