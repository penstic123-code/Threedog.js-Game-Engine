// Ordinary transparent items must preserve Three's sort and blending without
// de-publishing unrelated opaque packets. Run serially with Native GPU checks.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { attachRenderWorld } = await import('../src/scene/residentViews.js');

const scene = new T.Scene(), camera = new T.PerspectiveCamera(52, 1.5, .1, 40);
camera.position.z = 6;
const r = await new NativeRenderer({ width: 192, height: 128 }).init();
r.backend._stream.step = false;
const world = attachRenderWorld(r, scene);
const geo = new T.BoxGeometry(.58, .58, .24);
const lit = new T.MeshStandardMaterial({ color: 0x338844 });
const flat = new T.MeshBasicMaterial({ color: 0x364de2 });
const other = new T.MeshLambertMaterial({ color: 0xffb900 });
const glass = color => new T.MeshBasicMaterial({ color, transparent: true, opacity: .52, depthWrite: false });
const a = new T.Mesh(geo, glass(0xff4455)), b = new T.Mesh(geo, glass(0x22bbff));
const blocker = new T.Mesh(geo, other);
blocker.position.set(2.95, 0, 1.4);
const opaque = 12, errors = [];
scene.add(new T.AmbientLight(0xffffff, 2), blocker);
for (let i = 0; i < opaque; ++i) {
  const o = new T.Mesh(geo, i % 2 ? lit : flat);
  o.position.set((i % 6 - 2.5) * .72, i < 6 ? .36 : -.36, 0);
  scene.add(o);
}
function render() {
  r.beginFrame();
  r.render(scene, camera);
  const pixels = Buffer.from(r.readPixels()), f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  assert.equal(f.scene.unreadyDraws, 0);
  return { pixels, stats: f.scene.renderWorld, frame: r.info.frame };
}
function expect(ok, reason) { if (!ok) errors.push(reason); }
function compare(label, resident, shown = []) {
  const { pixels, stats: s, frame } = render();
  console.log(label, JSON.stringify({ draws: s.draws, reason: s.reason, published: s.published, coldItems: s.coldItems }));
  if (resident) {
    expect(s.draws >= opaque && !s.fallback && !s.pending, label + ' lost opaque packets');
    expect(s.published === 0 && s.coldItems === 0, label + ' re-registered packets');
  }
  for (const o of shown) expect(r.drawnAt.get(o) === frame, label + ' missing mesh ' + o.id);
  r.records.enabled = false;
  try {
    const ref = render();
    assert.equal(ref.stats.draws, 0);
    expect(ref.pixels.equals(pixels), label + ' pixels differ from ordinary submission');
  } finally { r.records.enabled = true; }
  return pixels;
}
try {
  render();
  compare('visible Lambert', false, [blocker]);
  // Camera only. The unsupported mesh stays in the scene. No material,
  // membership or revision change can incidentally clear a blocked view.
  camera.position.x = -1.2;
  render();
  compare('Lambert culled', true);
  camera.position.x = 0;
  compare('Lambert returns', false, [blocker]);
  camera.position.x = -1.2;
  render();
  compare('Lambert culled again', true);

  world.edit(blocker).remove();
  camera.position.x = 0;
  render();
  const bare = compare('opaque control', true);
  a.position.set(-.18, .36, 1);
  b.position.set(.1, .36, 1.5);
  world.edit(scene).add(a);
  world.edit(scene).add(b);
  render();
  let last = compare('mixed', true, [a, b]);
  expect(!last.equals(bare), 'glass did not affect the image');
  // Reverse depth order while the two colors overlap. Then leave the frustum
  // and return, keeping the opaque geometry, material and camera unchanged.
  for (const [x, z] of [[-.18, 2], [.23, 1], [12, 1], [.18, 2]]) {
    world.edit(a).setTransform({ position: new T.Vector3(x, .36, z) });
    const next = compare('glass ' + x + '/' + z, true, x === 12 ? [b] : [a, b]);
    expect(!last.equals(next), 'glass movement did not change pixels ' + x);
    last = next;
  }
  // The dense slot of a hidden child is reused by a later mesh. Its old
  // transparent classification must still be invalidated while hidden.
  const group = new T.Group(), saved = a.material;
  world.edit(scene).add(group);
  world.edit(a).setParent(group);
  world.edit(scene).add(new T.Mesh(geo, flat));
  render();
  render();
  world.edit(group).setVisible(false);
  render();
  world.edit(a).setMaterial(flat);
  render();
  world.edit(group).setVisible(true);
  render();
  expect(render().stats.draws === opaque + 2, 'hidden glass retained stale classification');
  compare('hidden edit', true, [a, b]);
  saved.dispose();
} finally {
  for (const resource of [geo, lit, flat, other, a.material, b.material]) resource.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.outstanding.total + v.liveHandles + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
assert.deepEqual(errors, []);
console.log('resident mixed OK', v.adapter, v.observed, v.counts);
