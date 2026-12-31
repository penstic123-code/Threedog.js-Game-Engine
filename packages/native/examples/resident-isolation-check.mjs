// Permanent isolation gate. Check owners as well as counters: dropping an
// unrelated packet and immediately rebuilding it must not pass this test.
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
r.backend._stream.step = false;
const resources = [], keep = v => (resources.push(v), v);
function texture(rgb) {
  const map = keep(new T.DataTexture(new Uint8Array([...rgb, 255]), 1, 1));
  map.needsUpdate = true;
  return map;
}
const geo = keep(new T.BoxGeometry(.56, .55, .4));
const flat = keep(new T.MeshBasicMaterial({ color: 0x209840 }));
const lit = keep(new T.MeshStandardMaterial({ color: 0x37bafd }));
const paint = keep(new T.MeshBasicMaterial({ map: texture([235, 72, 25]) }));
const other = keep(new T.MeshBasicMaterial({ color: 0x3151bd }));
const group = new T.Group();
scene.add(new T.AmbientLight(0xffffff, 2), group);
const objects = Array.from({ length: 12 }, (_, i) => {
  const o = new T.Mesh(geo, i < 2 ? paint : i % 2 ? lit : flat);
  o.position.set((i % 6 - 2.5) * .89, i < 6 ? .56 : -.56, 0);
  group.add(o);
  return o;
});
function frame() {
  r.beginFrame();
  r.render(scene, camera);
  const image = Buffer.from(r.readPixels()), f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  assert.equal(f.scene.unreadyDraws, 0);
  return { image, w: f.scene.renderWorld };
}
function owners() {
  const items = new Map();
  for (const v of r._worldViews.views) if (v.camera === camera && !v.dead && v.bindings)
    for (const entry of v.bindings.entries.values()) items.set(entry.rec.ro.object, entry);
  return items;
}
const failures = [];
function only(label, changed, action, expectDifference = true) {
  const before = frame(), stable = owners();
  assert.equal(stable.size, group.children.length, label + ' starts with a registered view');
  action();
  const first = frame();
  const after = owners();
  const lost = [...stable].filter(([o, entry]) => !changed.includes(o) && after.get(o) !== entry).length;
  // Render the exact same scene and camera without any replay.
  r.records.enabled = false;
  const ref = frame();
  r.records.enabled = true;
  assert.ok(first.image.equals(ref.image), label + ' wrong first frame');
  if (expectDifference) assert.ok(!first.image.equals(before.image), label + ' not visible');
  const warmed = frame();
  const end = frame();
  assert.ok(end.image.equals(ref.image), label + ' stale pixels after recovery');
  const total = first.w.published + warmed.w.published + end.w.published;
  console.log(label, JSON.stringify({ lost, total, cold: first.w.coldViews, retired: first.w.retiredSlots,
    restored: end.w.draws, fallback: first.w.reason }));
  if (lost || total > changed.length || end.w.draws !== group.children.length) failures.push(label);
}
try {
  for (let j = 0; j < 6; ++j) frame();
  only('shared texture', objects.slice(0, 2), () => world.edit(objects[0]).setTexture('map', texture([5, 210, 55])));
  only('texture release', objects.slice(0, 2), () => paint.map.dispose(), false);
  only('material replacement', [objects[3]], () => world.edit(objects[3]).setMaterial(other));
  only('geometry replacement', [objects[4]], () => world.edit(objects[4]).setGeometry(keep(new T.SphereGeometry(.31, 10, 8))));
  only('middle removal', [objects[2]], () => world.edit(objects[2]).remove());
  only('reinsert', [objects[2]], () => world.edit(group).add(objects[2]));
  let visits = 0;
  objects[7].onBeforeRender = () => ++visits;
  world.edit(objects[7]).touch();
  const hook = frame();
  assert.equal(visits, 1);
  assert.ok(hook.w.draws > 0 || hook.w.fallback === 'objectHook', 'opaque callbacks must run in order or explicitly block');
  delete objects[7].onBeforeRender;
  world.edit(objects[7]).touch();
  frame();
  assert.equal(frame().w.draws, 12);
  // A palette proxy uses a white material. The original colors are
  // dependencies too, even when the proxy owns a separate GPU stream.
  const palette = new T.Group(), colors = [0x35ccab, 0xd46120].map(color => keep(new T.MeshBasicMaterial({ color })));
  for (let i = 0; i < 24; i++) {
    const m = new T.Mesh(geo, colors[i % 2]);
    m.position.set((i % 12 - 5.5) * .57, i < 12 ? 1.6 : -1.6, 0);
    palette.add(m);
  }
  world.edit(scene).add(palette);
  for (let i = 0; i < 4; i++) frame();
  const tinted = frame();
  assert.ok(tinted.w.mergedDraws >= 23, 'palette must actually merge');
  world.edit(palette.children[1]).setTexture('map', texture([12, 18, 24]));
  const mapped = frame();
  r.records.enabled = false;
  const normal = frame();
  r.records.enabled = true;
  assert.ok(!tinted.image.equals(normal.image), 'palette edit must affect pixels');
  assert.ok(mapped.image.equals(normal.image), 'palette source change must retire its proxy');
} finally {
  for (const item of resources.reverse()) item.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
assert.deepEqual(failures, [], 'unrelated packets retired or re-registered');
console.log('resident isolation OK', v.adapter, v.counts);
