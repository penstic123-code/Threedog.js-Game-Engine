// Stable GPU constants survive reordered views without trusting old CBV offsets.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { optimizationPolicy } = await import('../src/scene/optimizationPolicy.js');
const { attachRenderWorld } = await import('../src/scene/residentViews.js');
const { ViewBindings } = await import('../src/scene/viewBindings.js');
const r = await new NativeRenderer({ width: 168, height: 96 }).init();
r.backend._stream.step = false;
const camera = new T.OrthographicCamera(-3,3,2,-2,.1,30);
camera.position.z = 6;
const g = new T.PlaneGeometry(.75, .75);
const mat = new T.MeshBasicMaterial({ color: 0xe34031 });
const lit = new T.MeshStandardMaterial({ color: 0x385a2d });
const scene = new T.Scene(), objects = [];
for (let i = 0; i < 24; ++i) {
  const o = new T.Mesh(g, i < 12 ? mat : lit);
  o.position.set(i % 6 - 2.5, Math.floor(i/6) - 1.5, 0);
  o.renderOrder = i + 1;
  objects.push(o); scene.add(o);
}
scene.add(new T.AmbientLight(0xffffff, 3));
function draw() { r.beginFrame(); r.render(scene, camera); }
function pixels() { draw(); return Buffer.from(r.readPixels()); }
function compare(label) {
  const actual = pixels();
  r.records.enabled = false;
  try {
    assert.ok(actual.equals(pixels()), label);
    assert.equal(r.frame.describe(true).scene.uniformResidentHits, 0, 'reference never borrows GPU pages');
  } finally { r.records.enabled = true; }
  return actual;
}
try {
  let promoted = 0;
  for (let i = 0; i < 9; ++i) {
    draw();
    promoted += r.frame.describe(true).scene.uniformPromotedBytes;
  }
  assert.ok(promoted >= 256 * objects.length, 'page copies are counted when recorded');
  const start = pixels();
  const steady = r.frame.describe(true).scene;
  console.log('material bindings', JSON.stringify({ hits: steady.uniformResidentHits, bytes: steady.uniformResidentBytes,
    reused: steady.uniformReuseBytes, descriptors: steady.uniformDescriptorReuses, upload: steady.uniformUploadBytes }));
  assert.ok(steady.uniformResidentHits >= objects.length, 'stable uniforms use dedicated GPU memory');
  assert.equal(steady.uniformPromotedBytes, 0, 'no repeated promotion');
  assert.ok(steady.uniformResidentBytes >= 256 * objects.length);
  assert.ok(steady.uniformUploadBytes <= 1024, 'no repeated full-set material upload');
  for (let i = 0; i < 4; ++i) {
    objects[0].visible = !!(i & 1);
    objects[10].renderOrder += 3;
    compare('order and offsets changed');
  }
  objects[0].visible = true;
  mat.color.setHex(0x218eea);
  objects[6].position.x += .22;
  assert.ok(!start.equals(compare('new material value and new model')));
  for (let i = 0; i < 6; i++) draw();
  const marker = objects[2];
  marker.onAfterRender = () => { mat.colorWrite = false; };
  const change = pixels();
  mat.colorWrite = true;
  r.records.enabled = false;
  assert.ok(change.equals(pixels()), 'two inputs in one frame');
  delete marker.onAfterRender;
  r.records.enabled = true;
  mat.colorWrite = true;
  lit.dispose(); g.dispose();
  compare('dispose and recreate');
  for (let i = 0; i < 7; ++i) draw();
  const original = pixels();
  const moved = objects[7], x = moved.position.x;
  moved.position.x += .3;
  assert.ok(!original.equals(pixels()), 'a fast patch really changed the model');
  moved.position.x = x;
  r._nativeDrawing.policy = optimizationPolicy('no-replay');
  assert.ok(original.equals(pixels()), 'bypass restores the previous Three value on the first draw');
  assert.equal(r.frame.describe().scene.uniformResidentHits, 0);
  mat.color.setHex(0xab5122);
  const ordinary = pixels();
  assert.ok(!ordinary.equals(original));
  r._nativeDrawing.policy = optimizationPolicy();
  for (let i = 0; i < 5; i++) assert.ok(ordinary.equals(pixels()), 're-enable using the current material');
  assert.ok(r.frame.describe().scene.fast > 0);
  r.beginFrame();
  const idle = r.frame.describe().scene;
  assert.equal(idle.fast + idle.js + idle.prepared + idle.representatives, 0, 'idle frame uses current counts');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);

  // Fixed draws have no instance ranges. Neither binding residency nor
  // promotion may depend on a geometry optimization being enabled.
  const world = attachRenderWorld(r, scene);
  r._nativeDrawing.policy = optimizationPolicy('no-ranges');
  for (let i = 0; i < 9; ++i) draw();
  assert.ok(ordinary.equals(pixels()), 'unchanged color across submission strategies');
  const fixed = r.frame.describe(true).scene;
  assert.equal(fixed.renderWorld.draws, objects.length);
  assert.ok(fixed.uniformResidentHits >= objects.length, 'fixed resident packets should also use GPU pages');
  assert.equal(fixed.uniformPromotedBytes, 0, 'no repeated promotion of stable slots');
  assert.equal(fixed.renderWorld.layoutUpdates, 0, 'no standard layout representative refresh');
  for (let i = 1; i <= 5; ++i) {
    world.edit(moved).setTransform({ position: new T.Vector3(x + i * .04, moved.position.y, 0) });
    camera.position.x += .02;
    const frame = pixels(), data = r.frame.describe(true).scene;
    assert.equal(data.renderWorld.draws, objects.length);
    assert.ok(data.uniformResidentHits >= objects.length - 1, 'other objects stay resident');
    assert.equal(data.uniformPromotedBytes, 0, 'the moving uniform stays on the ring');
    assert.ok(!frame.equals(ordinary));
    r.records.enabled = false;
    try {
      assert.ok(frame.equals(pixels()), 'moving model and camera match direct draw');
      assert.equal(r.frame.describe(true).scene.uniformResidentHits, 0);
    } finally { r.records.enabled = true; }
  }

  // Exercise an actual page collision, not just a ring slot reuse. Reserve
  // CPU-only IDs until the new object will map to the first live owner.
  const backend = r.backend;
  const find = object => {
    for (const view of r._worldViews.views) for (const entry of view.bindings?.entries.values() ?? [])
      if (entry.rec.ro.object === object) return backend.get(entry.owners[0]).id;
  };
  const old = find(objects[0]), newcomer = new T.Mesh(g, mat);
  assert.ok(old);
  newcomer.position.set(.3, 0, .2);
  newcomer.renderOrder = 100;
  world.edit(scene).add(newcomer);
  ViewBindings.releasePool(r);
  const create = backend.createUniformBuffer;
  let aligned = false;
  backend.createUniformBuffer = function (owner) {
    if (!aligned && Object.hasOwn(owner, 'onUniformRejected')) {
      aligned = true;
      for (let k = 0; k < 4096; ++k) {
        const id = native.createBuffer(256, 'uniform');
        native.release(id);
        if ((id + 1) % 4096 === old % 4096) break;
      }
    }
    return create.call(this, owner);
  };
  try { for (let i = 0; i < 4; ++i) draw(); }
  finally { backend.createUniformBuffer = create; }
  const added = find(newcomer);
  assert.equal(find(objects[0]), old);
  assert.notEqual(added, old);
  assert.equal(added % 4096, old % 4096);
  const collision = compare('colliding owner uses upload ring');
  assert.ok(!collision.equals(ordinary));
  for (let i = 0; i < 3; ++i) {
    const current = pixels(), data = r.frame.describe(true).scene;
    assert.equal(data.renderWorld.draws, objects.length + 1);
    assert.ok(current.equals(collision), 'active owner not overwritten by colliding slot');
    assert.equal(data.uniformPromotedBytes, 0, 'no repeated eviction');
  }
  // A shared texture edit changes the shader and retires all users,
  // including the colliding late arrival. Compare the transition itself.
  const tex = new T.DataTexture(Uint8Array.of(48, 255, 48, 255), 1, 1);
  tex.needsUpdate = true;
  try {
    world.edit(objects[0]).setTexture('map', tex);
    const mapped = compare('new texture first draw');
    assert.ok(!mapped.equals(collision));
    for (let i = 0; i < 4; ++i) assert.ok(mapped.equals(pixels()), 'textured warm frame');
    assert.equal(r.frame.describe(true).scene.renderWorld.draws, objects.length + 1);
    world.edit(newcomer).setTexture('map', null);
    assert.ok(compare('texture removed').equals(collision));
  } finally { tex.dispose(); }
  lit.color.setHex(0x2d65b8);
  world.edit(objects.at(-1)).touch();
  const recolored = compare('reported in-place edit of shared standard material');
  assert.ok(!recolored.equals(collision));
  for (let i = 0; i < 4; ++i) assert.ok(recolored.equals(pixels()), 'updated material on recovered path');
  assert.equal(r.frame.describe(true).scene.renderWorld.draws, objects.length + 1);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
} finally {
  mat.dispose(); lit.dispose(); g.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption, 0);
assert.equal(receipt.outstanding.total + receipt.liveHandles + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('resident-uniform-check: ok', receipt.adapter, receipt.observed, receipt.counts);
