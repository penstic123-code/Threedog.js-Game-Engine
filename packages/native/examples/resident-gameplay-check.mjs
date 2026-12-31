// Run serially with the other Native GPU checks. Measures work, never wall time.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const { world, colliders, rigid } = await import('threedog');
const { characters } = await import('@threedog/kits');

const e = createEngine({ sceneContract: 'resident', headless: true, threads: 0, width: 320, height: 192,
  gameplay: true, streaming: true, urlState: false, autoExposure: false,
  renderProfile: { lighting: 'default', exposure: 'fixed' },
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false } });
const { renderer: r, camera, scene } = e;
const geo = new T.BoxGeometry(.22, .22, .22);
const lit = new T.MeshStandardMaterial({ color: 0x339977 });
const flat = new T.MeshBasicMaterial({ color: 0x9999bb });
const rows = new T.Group(), visible = 256;
const failures = [];
let reads = null, blend = 1;
function check(ok, message) {
  if (!ok) failures.push(new Error(message));
}

// Observe every static mesh, including culled ones. Keep normal writable
// properties and prototype methods. Do not read these probes in assertions.
function observe(mesh, prefix = '') {
  for (const key of ['matrix', 'matrixWorld', 'material', 'geometry', 'visible', 'children']) {
    let value = mesh[key];
    const label = prefix + key;
    Object.defineProperty(mesh, key, { configurable: true, enumerable: true,
      get() { if (reads) reads[label] = (reads[label] ?? 0) + 1; return value; },
      set(next) { value = next; } });
  }
}

function grow(count) {
  while (rows.children.length < count) {
    const i = rows.children.length, mesh = new T.Mesh(geo, i % 2 ? lit : flat);
    mesh.position.set((i % 16 - 7.5) * .35 + (i < visible ? 0 : 500 + Math.floor(i / visible) * 8),
      (Math.floor(i / 16) % 16 - 7.5) * .31 + 1.5, -4);
    observe(mesh);
    rows.add(mesh);
  }
}

// One static stream across both scales. The two instances at either end
// must be clipped while the middle eight remain visible to the main
// camera and to the guide pass when present. None cast shadows.
const canopy = new T.SphereGeometry(.12, 16, 12);
// Preserve the stock data descriptors used by instance stream admission.
const trees = new Proxy(new T.InstancedMesh(canopy, lit, 12), {
  get(target, key, receiver) {
    if (reads && (key === 'instanceMatrix' || key === 'count')) {
      const label = 'trees.' + key;
      reads[label] = (reads[label] ?? 0) + 1;
    }
    return Reflect.get(target, key, receiver);
  }
});
for (let i = 0; i < trees.count; i++) {
  const x = i < 2 ? -50 : i >= 10 ? 50 : (i - 5.5) * .48;
  trees.setMatrixAt(i, new T.Matrix4().makeTranslation(x, .25, -1));
}
const stream = trees.instanceMatrix, version = stream.version;
observe(trees, 'trees.');
let positionId;
// The production frame has no JS per-camera packets. Check the real
// published GPU binding and independently guard against re-publication.
function treePacket() { return r._worldViews.sequence.geometry.get(canopy); }

async function phase(name, steps, actors = null, pinned = null) {
  // Registration is allowed after scene membership changes only.
  await runFrames(e, 5);
  const initial = r.frame.describe().scene.renderWorld.rebuilds;
  const packet = treePacket();
  positionId ??= packet.vertex;
  const publications=r.frame.describe().scene.renderWorld.framePublications;
  for (const alpha of steps) {
    blend = alpha;
    const tag = rows.children.length + ' ' + name + ' blend=' + alpha;
    const x = actors?.hero.position.x, y = actors?.crate.position.y;
    const prior = actors && [actors.hero.root, actors.crate].map(o =>
      ({ o, p: o.position.clone(), q: o.quaternion.clone() }));
    camera.position.x += .015;
    const observed = reads = {};
    try { await runFrames(e, 1); } finally { reads = null; }
    const f = r.frame.describe(), s = f.scene.renderWorld;
    const { fallback, worldReads, worldVisits, rasterReads, rebuilds, published, coldItems, byView, patched } = s;
    console.log(tag, JSON.stringify({ fallback, worldReads, worldVisits, rasterReads, rebuilds, published,
      coldItems, byView, patched, observed, trimmed: f.scene.trimmedInstances,
      x: actors?.hero.position.x, y: actors?.crate.position.y }));
    check(!fallback && !s.pending, tag + ' fallback ' + (fallback || 'pending'));
    check(rebuilds === initial && !published && !coldItems, tag + ' registration or cold items');
    check(Object.keys(observed).length === 0, tag + ' static JS reads ' + JSON.stringify(observed));
    check(rasterReads === 0 && worldReads <= (actors ? 8 : 2), tag + ' raster/world work');
    // A short JS delta must not become a native walk through the static rows.
    // Only the character's model below the moving root adds a descendant.
    check(Number.isInteger(worldVisits) && worldVisits <= worldReads + (actors ? 1 : 0) &&
      (!actors || worldVisits > 0), tag + ' native world visits ' + worldVisits);
    check(byView[1] === visible + 1 + (actors ? 3 : pinned ? 1 : 0), tag + ' native main draws');
    check(r.drawnAt.get(trees) === r.info.frame, tag + ' instances missing');
    check(f.scene.trimmedInstances === (byView[2] ? 8 : 4), tag + ' offscreen tree ranges');
    check(s.framePublications===publications && packet && packet === treePacket(), tag + ' lost main instance packet');
    check(trees.instanceMatrix === stream && stream.version === version && trees.count === 12 &&
      positionId && treePacket().vertex === positionId, tag + ' lost tree resources');
    check(!f.memory.aliasViolations && !f.scene.unreadyDraws, tag + ' invalid frame');
    if (pinned) {
      const { fixed, anchor, handle } = pinned;
      check(handle.body.isFixed() && fixed.position.equals(anchor) &&
        new T.Vector3().setFromMatrixPosition(fixed.matrixWorld).equals(anchor), tag + ' fixed-only pose');
      check(r.drawnAt.get(fixed) === r.info.frame, tag + ' fixed-only missing');
    }
    if (!actors) continue;
    const { hero, crate, fixed, anchor, body, model } = actors;
    check(hero.position.x > x && crate.position.y < y, tag + ' character and body must both move');
    check(Math.abs(body.body.translation().y - crate.position.y) < 1e-5, tag + ' Rapier pose');
    check(fixed.position.equals(anchor) && fixed.matrixWorld.elements[12] === anchor.x, tag + ' fixed pose');
    for (const [o, index, before, after] of [[hero.root, 12, x, hero.position.x], [crate, 13, y, crate.position.y]]) {
      const expected = before + alpha * (after - before);
      check(Math.abs(o.matrixWorld.elements[index] - expected) < 1e-5 && o.matrixAutoUpdate,
        tag + ' interpolated world matrix ' + index + ' expected ' + expected + ' got ' + o.matrixWorld.elements[index]);
    }
    // Both actor roots are direct scene children. Reconstruct their full
    // draw matrices from the two gameplay samples, including facing.
    for (const { o, p, q } of prior) {
      const expected = new T.Matrix4().compose(p.lerp(o.position, alpha), q.slerp(o.quaternion, alpha), o.scale);
      check(expected.elements.every((n, i) => Math.abs(n - o.matrixWorld.elements[i]) < 1e-5),
        tag + ' stale actor matrix ' + o.id);
    }
    // The procedural rig animates the hips below the interpolated root.
    const hips = new T.Matrix4().compose(model.position, model.quaternion, model.scale);
    const expectedModel = hero.root.matrixWorld.clone().multiply(model.parent.matrix).multiply(hips);
    check(expectedModel.elements.every((n, i) => Math.abs(n - model.matrixWorld.elements[i]) < 1e-5),
      tag + ' stale procedural rig');
    for (const o of [model, crate, fixed]) check(r.drawnAt.get(o) === r.info.frame, tag + ' actor not drawn ' + o.id);
    check(patched > 0, tag + ' missing moving packet updates');
  }
  blend = 1;
}

try {
  e.use(world(), colliders(), characters({ npcs: false }), rigid());
  scene.add(rows, trees);
  camera.position.set(0, 1.5, 8);
  camera.lookAt(0, 1.5, 0);
  grow(1000);
  await e.start();
  r.backend._stream.step = false;
  // runFrames forces stepBlend=1 before each fixed step. Supply the
  // real-loop fraction after simulation, before the engine's StepPoses.draw.
  e.onFrame(() => { e.time.stepBlend = blend; });
  for (const count of [1000, 10000]) {
    grow(count);
    await phase('camera', [1, 1]);
    const crate = new T.Mesh(geo, lit), fixed = new T.Mesh(geo, flat);
    crate.position.set(1, 3, 0);
    fixed.position.set(2, 1, 0);
    scene.add(fixed);
    const anchor = fixed.position.clone();
    const pinned = e.rigid.add(fixed, { fixed: true });
    await phase('fixed-only', [1, .5, 1], null, { fixed, anchor, handle: pinned });
    scene.add(crate);
    const body = e.rigid.add(crate, { mass: 2 });
    const model = new T.Mesh(new T.CapsuleGeometry(.24, .9), new T.MeshStandardMaterial({ color: 0xbf6923 }));
    model.position.y = .8;
    const root = new T.Group();
    root.add(model);
    const player = e.players.add({ body: { spawn: { x: -1, z: 0 }, rig: { root, body: model } },
      drive: () => ({ x: 1, z: 0, run: false }) });
    try {
      // The Native audio service is optional. Use real player listeners,
      // including a landing, even on routes shorter than a complete stride.
      assert.equal(e.audio, undefined);
      e.events.emit('character:step', { character: player.character });
      e.events.emit('character:land', { character: player.character, impact: 4 });
      await phase('moving', [1, .25, .75, 1], { hero: player.character, crate, fixed, anchor, body, model });
    } finally {
      player.remove();
      body.remove();
      pinned.remove();
      scene.remove(crate, fixed);
    }
    check(e._poses.map.size === 0, count + ' leftover step poses');
    await phase('released', [1, 1]);
  }
} finally {
  scene.remove(rows, trees);
  trees.dispose(); canopy.dispose();
  geo.dispose(); lit.dispose(); flat.dispose();
  await e.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.outstanding.total + v.liveHandles + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
if (failures.length) throw new AggregateError(failures, failures.map(err => err.message).join('\n'));
console.log('resident gameplay OK', v.adapter, v.observed, v.counts);
