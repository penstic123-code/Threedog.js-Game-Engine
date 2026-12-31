// Camera-only disocclusion. Compare the first affected frame, not just warm replay.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { attachRenderWorld } = await import('../src/scene/residentViews.js');
const r = await new NativeRenderer({ width: 288, height: 192 }).init();
const scene = new T.Scene(), camera = new T.OrthographicCamera(-6, 6, 4, -4, .1, 20);
camera.position.set(-1, 0, 5);
const geo = new T.PlaneGeometry(.35, .35);
const flat = new T.MeshBasicMaterial({ color: 0xa3deff });
const lit = new T.MeshStandardMaterial({ color: 0x734012 });
const skin = new T.PlaneGeometry(.72, .45);
const bone = new T.Bone(), skeleton = new T.Skeleton([bone]);
const count = skin.attributes.position.count;
skin.setAttribute('skinIndex', new T.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
skin.setAttribute('skinWeight', new T.Float32BufferAttribute(Array.from({ length: count * 4 }, (_, i) => +(i % 4 === 0)), 4));
const world = attachRenderWorld(r, scene);
r.backend._stream.step = false;
scene.add(new T.AmbientLight(0xffffff, 2));
const meshes = Array.from({ length: 317 }, (_, j) => {
  const o = new T.Mesh(geo, j % 2 ? flat : lit);
  o.renderOrder = j + 1;
  o.position.set(j === 20 || j === 260 ? 5.6 : (j % 21 - 10) * .45, (Math.floor(j / 21) - 7) * .45, 0);
  scene.add(o);
  return o;
});
function frame() {
  r.beginFrame();
  r.render(scene, camera);
  const image = Buffer.from(r.readPixels()), f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  assert.equal(f.scene.unreadyDraws, 0);
  const w = f.scene.renderWorld;
  return { image, w, items: f.scene.jsListItems };
}
function reference(expected) {
  r.records.enabled = false;
  try { assert.ok(expected.image.equals(frame().image), 'first affected frame differs from ordinary submission'); }
  finally { r.records.enabled = true; }
}
function sharedSkeleton() {
  world.edit(scene).add(bone);
  for (const [x, order] of [[-1, 53], [1, 243]]) {
    const actor = new T.SkinnedMesh(skin, flat);
    actor.bindMode = T.DetachedBindMode;
    actor.position.set(x, 0, 1);
    actor.renderOrder = order;
    actor.bind(skeleton, new T.Matrix4());
    world.edit(scene).add(actor);
  }
  for (let i = 0; i < 4; i++) frame();
  const before = frame();
  // Count unrelated reads independently of instrumentation in the gather.
  let reads = 0;
  for (const o of meshes) {
    const geometry = o.geometry;
    Object.defineProperty(o, 'geometry', { configurable: true, get() { ++reads; return geometry; } });
  }
  bone.rotation.z = .9;
  const next = frame();
  assert.equal(reads, 0, 'a pose must not reread static geometry');
  for (const o of meshes) Object.defineProperty(o, 'geometry', { configurable: true, writable: true, value: geo });
  reference(next);
  assert.ok(!next.image.equals(before.image), 'bone pose did not change pixels');
  assert.equal(next.w.draws, 317, 'shared skeleton must not evict unrelated opaque packets');
  assert.equal(next.w.partialViews, 1);
  assert.equal(next.w.coldItems, 0, 'live poses must not re-register static or dynamic objects');
  assert.ok(next.items <= 3);
  assert.equal(next.w.rasterReads, 2, 'only the two deforming bounds');
}
function exceptionalMaterial() {
  const target = meshes[3], wire = flat.clone();
  wire.wireframe = true;
  world.edit(target).setMaterial(wire);
  const changed = frame();
  reference(changed);
  const next = frame();
  assert.equal(next.w.reusedItems, 316, 'one live wireframe cannot displace standard records');
  assert.equal(next.w.coldItems, 0, 'a known exception never retries admission while unchanged');
  assert.equal(next.w.partialViews, 1);
  world.edit(target).setMaterial(flat);
  reference(frame());
  assert.equal(frame().w.draws, 317, 'the restored material rejoins automatic submission');
  wire.dispose();
}
function clippedHead() {
  const row = new T.Group();
  for (let i = 0; i < 19; i++) {
    const o = new T.Mesh(geo, flat);
    o.position.set(i ? 5.1 : 6.6, (i - 9) * .37, .3);
    row.add(o);
  }
  camera.position.x = 1;
  world.edit(scene).add(row);
  for (let i = 0; i < 4; i++) frame();
  const all = frame();
  assert.equal(all.w.mergedDraws, 18, 'compatible new arrivals must still form one run');
  // The new top-level sibling precedes the children in breadth-first slot
  // order. Every retained member moves, including the old head.
  const spacer = new T.Group();
  world.edit(scene).add(spacer);
  const relocated = frame();
  assert.ok(relocated.image.equals(all.image), 'tree remap preserves a live run');
  assert.equal(relocated.w.mergedDraws, 18);
  assert.equal(relocated.w.coldItems, 0);
  camera.position.x = 0;
  const clipped = frame();
  reference(clipped);
  assert.equal(clipped.w.reusedItems, 317, 'clipping the head cannot evict unrelated records');
  assert.equal(clipped.w.coldItems, 18);
  assert.equal(clipped.w.nativeSegments, 2, 'one contiguous gap requires one pause');
  assert.equal(frame().w.mergedDraws, 17, 'remaining members regroup in order');
  world.edit(row).remove();
  world.edit(spacer).remove();
  camera.position.x = 0;
  frame();
}
try {
  for (let j = 0; j < 4; j++) frame();
  const start = frame();
  assert.equal(start.w.draws, 315);
  camera.position.x = 0;
  const first = frame(), w = first.w;
  console.log('newly visible', w, first.items);
  assert.ok(!first.image.equals(start.image));
  for (const o of meshes) assert.equal(r.drawnAt.get(o), r.info.frame);
  reference(first);
  assert.equal(w.coldItems, 2, 'only the two missing records may reach registration');
  assert.equal(w.published, 2);
  assert.equal(w.reusedItems, 315);
  assert.equal(w.missingItems, 2);
  assert.equal(w.partialViews, 1);
  assert.equal(w.requests, w.partialViews + w.compatViews + w.abortedViews + w.fullViews);
  assert.ok(first.items <= 3, 'stable objects must not be enumerated by the JS list');
  assert.equal(frame().w.draws, 317, 'both records persist');
  // An arbitrary callback may change a later object. It cannot be preflighted as a hole.
  let visits = 0;
  meshes[20].onBeforeRender = () => { visits++; meshes[260].material = flat; };
  world.edit(meshes[20]).touch();
  const hook = frame();
  assert.equal(visits, 1);
  assert.ok(hook.w.fallback || hook.w.compatViews);
  delete meshes[20].onBeforeRender;
  world.edit(meshes[20]).touch();
  world.edit(meshes[260]).touch();
  frame();
  assert.equal(frame().w.draws, 317);
  clippedHead();
  exceptionalMaterial();
  sharedSkeleton();
} finally {
  skeleton.dispose(); skin.dispose();
  geo.dispose(); flat.dispose(); lit.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('resident order OK', v.adapter, v.counts);
