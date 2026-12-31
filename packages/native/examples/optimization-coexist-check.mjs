// One live renderer crosses the five Native optimization gates. Placement
// batching, authored LOD, a resource job and the fixed preset keep their owners.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const { driveLevels, passRays } = await import('../../engine/core/assets/assetLod.js');
const { optimizationPolicy, featureNames } = await import('../src/scene/optimizationPolicy.js');

const bench = process.argv.includes('--bench');
const resident = process.argv.includes('--resident');
const e = createEngine({ headless: true, threads: 0, width: bench ? 1600 : 320, height: bench ? 900 : 192, urlState: false, autoExposure: false,
  ...(bench && process.argv.includes('--actors') ? { gameplay: true, streaming: true, audio: {} } : {}),
  ...(resident ? { sceneContract: 'resident' } : {}),
  renderProfile: { lighting: 'default', exposure: 'fixed' },
  quality: { preset: 'high', rt: false, ddgi: bench, upscaler: 'off', postBuffers: true, log: false } });
const { scene, camera, renderer: r } = e, pipe = r._nativeDrawing;
const resources = new Set(), roots = [];
const keep = item => { resources.add(item); return item; };
const add = o => { scene.add(o); roots.push(o); return o; };
const box = (...size) => keep(new T.BoxGeometry(...size));
const basic = color => keep(new T.MeshBasicMaterial({ color }));
const texture = rgb => {
  const map = keep(new T.DataTexture(new Uint8Array([...rgb, 255]), 1, 1));
  map.needsUpdate = true;
  return map;
};
const wallMat = basic(0xffffff);
wallMat.map = texture([170, 180, 190]);
const wall = add(new T.Mesh(box(2.6, 2.6, .2), wallMat));
wall.position.z = -5;
const ground = add(new T.Mesh(box(14, .1, 14), keep(new T.MeshStandardMaterial({ color: 0x999999 }))));
ground.position.set(0, -2.3, -7);
ground.receiveShadow = true;
// Shared material but distinct buffers behind a wall. Their shadows remain observable.
const red = basic(0xe24025), hidden = add(new T.Group());
for (let i = 0; i < 24; i++) {
  const m = new T.Mesh(box(.3, .3, .3), red);
  m.position.set((i % 6 - 2.5) * .38, (Math.floor(i / 6) - 1.5) * .38, -10);
  m.castShadow = true;
  hidden.add(m);
}
// An ordinary sorted run below the wall and a separate explicit placement batch above.
const row = add(new T.Group()), placed = add(new T.Group());
placed.userData.batch = true;
const unit = box(.17, .28, .17), blue = basic(0x3080fc);
for (const group of [row, placed]) {
  const count = group === row ? 24 : 10;
  for (let i = 0; i < count; i++) {
    const m = new T.Mesh(unit, blue);
    m.position.set((i - (count - 1) / 2) * .23, group === row ? -2 : 2, -6);
    m.castShadow = group === row;
    group.add(m);
  }
}
const lod = new T.LOD(), full = new T.Group(), reduced = new T.Group();
const high = new T.Mesh(box(.7, .7, .7, 8, 8, 8), blue), low = new T.Mesh(box(.7, .7, .7), blue);
full.add(high); reduced.add(low);
driveLevels(lod, e);
passRays(reduced, [high], [low]);
lod.addLevel(full, 0); lod.addLevel(reduced, 9, .1);
lod.position.set(2, 0, -4);
add(lod);
camera.position.set(0, 0, 0);
camera.lookAt(0, 0, -1);

const failures = [];
async function sample(label, mode, level, covered, { frames = 5, reference } = {}) {
  const disabled = mode === 'auto' ? [] : mode === 'off' ? featureNames : [mode.slice(3)];
  pipe.policy = optimizationPolicy(mode);
  // Compare before any later frame can repair stale pixels or depth. Cache
  // activity is only required at the end of the stabilization interval.
  if (reference) {
    await runFrames(e, 1);
    assert.deepEqual(r.frame.describe().scene.optimizations.disabled, disabled, label + ' first frame policy');
    same(reference, capture(), label + ' first frame');
  }
  await runFrames(e, reference ? frames - 1 : frames);
  const f = r.frame.describe(), s = f.scene, report = s.optimizations;
  const { paths, services } = report, res = s.resident;
  console.log(label, JSON.stringify({ mode: report.mode, nodes: res.nodes, items: res.items, culls: res.culls,
    linked: res.linked, fallback: res.fallback, reasons: res.reasons, replay: s.fast, runs: s.mergedDraws,
    placed: paths.runs.evidence.staticBatching?.instances, hidden: res.occluded,
    draws: s.mainDraws, shadows: s.shadowDraws, reused: s.reusedCascades, lod: services.rendering.authoredLods, world: s.renderWorld,
    jobs: services.scheduler.jobs?.done, unready: s.unreadyDraws }));
  assert.equal(f.memory.aliasViolations, 0, label);
  assert.equal(s.unreadyDraws, 0, label);
  assert.equal(s.secondaryViews.mode, 'fixed');
  assert.equal(s.deferredCascades + s.detailDraws, 0);
  assert.deepEqual(report.disabled, disabled);
  for (const key of featureNames) assert.equal(paths[key].status === 'disabled', disabled.includes(key), label + ' ' + key);
  assert.equal(services.rendering.occlusion.control, 'auto');
  assert.deepEqual(s.secondaryViews.authoredLods, { selected: 1, reduced: level });
  assert.equal(lod.getCurrentLevel(), level);
  assert.equal(services.rendering.authoredLods.reduced, level);
  const ray = new T.Raycaster(new T.Vector3(lod.position.x, 0, 0), new T.Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(level ? reduced : full, true)[0]?.object === high, true, label + ' original pick');
  assert.equal(paths.runs.evidence.staticBatching.instances, placed.children.length, label + ' retained placement');
  assert.equal(row.children.length, 24);
  assert.equal(paths.ranges.evidence.coverageHidden, res.occluded);
  assert.equal(paths.views.evidence.reusedCascades, s.reusedCascades);
  // Collect ownership failures after the full round trip, including recovery.
  if (disabled.includes('resident')) {
    if (res.nodes || res.items || res.culls || res.matrices || res.linked) failures.push({ label, resident: res });
  } else if (mode === 'auto' && !(res.nodes > 0 && res.linked > 0 && res.fallback === 0)) {
    failures.push({ label, resident: res });
  }
  if (mode === 'auto') {
    assert.ok(res.culls > 0 && res.items > 0 && (s.fast || s.renderWorld?.draws), label + ' resident and replay');
    if (resident && covered) assert.ok(s.renderWorld.byView[1], label + ' resident main ' + s.renderWorld.reason);
    assert.ok(s.mergedDraws > 0, label + ' runtime run');
    assert.equal(res.occluded > 0, covered, label + ' main-view coverage');
    assert.ok(s.reusedCascades > 0, label + ' stable shadow depth');
  }
  if (disabled.includes('replay')) assert.equal(s.fast + s.prepared, 0, label);
  if (disabled.includes('runs')) assert.equal(s.mergedDraws, 0, label);
  if (disabled.includes('resident') || disabled.includes('replay') || disabled.includes('ranges')) assert.equal(res.occluded, 0, label);
  if (disabled.includes('ranges')) assert.equal(s.trimmedInstances + s.trimmedTriangles + s.extraSpans, 0, label);
  if (disabled.includes('views')) {
    assert.equal(s.reusedCascades + s.shadowRegionViews, 0, label);
    assert.ok(s.shadowDraws > 0, label + ' complete shadow reference');
  }
  return { ...capture(), draws: s.mainDraws, done: services.scheduler.jobs.done };
}
function capture() {
  const depth = e._cascades.lights.map(({ shadow: { map } }) => Buffer.from(native.readTexture(
    r.backend.get(map.depthTexture).id, map.width, map.height, { width: map.width, height: map.height, raw: true })));
  return { pixels: Buffer.from(r.readPixels()), depth };
}
function same(a, b, label) {
  assert.ok(a.pixels.equals(b.pixels), label + ' main pixels');
  assert.ok(a.depth.length > 0 && a.depth.length === b.depth.length, label);
  a.depth.forEach((d, i) => assert.ok(d.equals(b.depth[i]), label + ' shadow depth ' + i));
}

async function verify() {
  const start = await sample('auto near', 'auto', 0, true, { frames: 30 });
  if (resident) {
    // Even never-drawn candidates need invalidation when a shared
    // surface changes. Some texture slots can change their bounds.
    const main = [...r._worldViews.views].find(v => v.kind === 1 && v.target && !v.dead);
    assert.ok(main);
    const removed = new Set(), remove = native.sceneViewRemove;
    native.sceneViewRemove = (db, id, slots) => {
      if (id === main.id) for (const slot of slots) removed.add(slot);
      return remove(db, id, slots);
    };
    try {
      e.renderWorld.edit(hidden.children[0]).setTexture('map', texture([255, 255, 255]));
      await runFrames(e, 1);
      for (const m of hidden.children) assert.ok(removed.has(main.g.tree.nodes.indexOf(m)), 'missing coverage dependency');
    } finally { native.sceneViewRemove = remove; }
    e.renderWorld.edit(hidden.children[0]).setTexture('map', null);
    await runFrames(e, 3);
    // Reveal previously hidden surfaces. The opaque run below the
    // occluder must survive a change elsewhere in the sorted list.
    camera.position.x = 2.7;
    camera.lookAt(0, 0, -6);
    await runFrames(e, 1);
    const changed = r.frame.describe().scene;
    assert.ok(changed.resident.occluded < hidden.children.length, 'camera reveals geometry');
    assert.ok(changed.mergedDraws > 0, 'existing instanced run');
    await runFrames(e, 3);
    const steady = r.frame.describe().scene;
    assert.ok(steady.renderWorld.byView[1] > 0, 'recovered after visibility change');
    const moved = capture();
    await sample('off moved', 'off', 0, false, { reference: moved });
    camera.position.x = 0;
    camera.lookAt(0, 0, -1);
    await sample('auto returned', 'auto', 0, true, { reference: start });
    // A level switch changes the visible slots, not the other meshes'
    // resources. Include simultaneous motion and compare the transition
    // frames to a full draw at exactly the same projection.
    for (const z of [-11, -4]) {
      e.renderWorld.edit(lod).setTransform({ position: new T.Vector3(2, 0, z) });
      await runFrames(e, 1);
      assert.equal(lod.getCurrentLevel(), z === -4 ? 0 : 1);
      const switched = r.frame.describe().scene.renderWorld;
      console.log('level transition', z, JSON.stringify(switched));
      assert.equal(switched.lastInvalidation, 'levelSelection');
      assert.ok(switched.selections > 0, 'existing views were queried');
      // Both active views need the unseen mesh on the first trip.
      if (z === -4) assert.ok(switched.hits > 0, 'restored mesh already has packets');
      assert.equal(switched.coldViews, 0, 'level switch retired unrelated views ' + JSON.stringify(switched));
      assert.ok(switched.published <= 6, 'only the newly selected mesh can require admission per view');
      const first = capture();
      r.records.enabled = false;
      try {
        await runFrames(e, 1);
        same(first, capture(), 'resident level ' + z);
      } finally { r.records.enabled = true; }
      await runFrames(e, 2);
    }
    // The first frame must already use the new run transforms in all views.
    for (const x of [.12, .23]) {
      e.renderWorld.edit(row).setTransform({ position: new T.Vector3(x, 0, 0) });
      await runFrames(e, 1);
      const current = r.frame.describe().scene;
      assert.equal(current.unreadyDraws, 0);
      console.log('moving run', x, JSON.stringify(current.renderWorld));
      assert.ok(current.mergedDraws >= row.children.length - 1, 'moving run still merged');
      assert.ok(current.renderWorld.byView[1] > 0, 'a rigid run must not evict the main view');
      assert.equal(current.renderWorld.coldItems, 0, 'no repeat admissions for stable membership');
    }
    const shifted = capture();
    assert.ok(!shifted.pixels.equals(start.pixels), 'row moved');
    await sample('off shifted', 'off', 0, false, { reference: shifted });
    e.renderWorld.edit(row).setTransform({ position: new T.Vector3() });
    await sample('auto restored', 'auto', 0, true, { reference: start });
  }
  const job = e.jobs.add(() => texture([36, 170, 60]), {
    label: 'wall texture', lag: 1, apply(map) {
      if (resident) e.renderWorld.edit(wall).setTexture('map', map);
      else wallMat.map = map;
    },
  });
  const painted = await sample('auto resource', 'auto', 0, true);
  assert.equal(wallMat.map === await job, true);
  assert.ok(painted.done > start.done && !painted.pixels.equals(start.pixels), 'resource job reached the draw');
  const reference = await sample('off near', 'off', 0, false, { reference: painted });
  same(painted, reference, 'auto to off');
  assert.ok(reference.draws > painted.draws);
  wall.position.x = 6;
  lod.position.set(5, 0, -14);
  hidden.children[0].position.y += .4;
  if (resident) e.renderWorld.edit(scene).touch();
  const open = await sample('off edits', 'off', 1, false);
  assert.ok(!open.pixels.equals(reference.pixels));
  const resumed = await sample('auto edits', 'auto', 1, false, { reference: open });
  same(open, resumed, 'edits during bypass');
  wall.position.x = 0;
  lod.position.set(2, 0, -4);
  hidden.children[0].position.y -= .4;
  if (resident) e.renderWorld.edit(scene).touch();
  const restored = await sample('auto restored', 'auto', 0, true);
  same(painted, restored, 'full recovery');
  assert.equal(restored.draws, painted.draws);
  for (const key of featureNames) {
    const mode = 'no-' + key;
    same(reference, await sample(mode, mode, 0, false, { reference }), mode);
    const label = 'auto after ' + mode;
    same(reference, await sample(label, 'auto', 0, true, { reference }), label);
  }
}

try {
  if (bench) {
    const { measure } = await import('./optimization-route-bench.mjs');
    await measure(e, { keep, add, texture, row, hidden, placed });
  } else {
    await e.start();
    r.backend._stream.step = false;
    await verify();
  }
} finally {
  scene.remove(...roots);
  for (const resource of resources) resource.dispose();
  await e.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
assert.deepEqual(failures, [], 'resident ownership or fallback changed');
console.log('optimization-coexist-check: ok', receipt.observed, receipt.counts);
