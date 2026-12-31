import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { RenderWorld } = await import('../src/scene/renderWorld.js');
const { SceneWorld } = await import('../src/scene/world.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { ResidentScenes } = await import('../src/scene/resident.js');
const { sceneVisitor, reenter } = await import('../../engine/core/scene/sceneDelta.js');
const { native } = await import('../src/addon.js');
const { attachRenderWorld, prepareRenderWorldSwap } = await import('../src/scene/residentViews.js');
const { NativeDrawingPipeline } = await import('../src/scene/NativeDrawingPipeline.js');

// A render epoch spans nested projections. Its value alone cannot certify
// the attachment, a pending write or a callback's next untracked mutation.
{
  const pipe = new NativeDrawingPipeline(), root = new T.Scene(), mesh = new T.Mesh();
  root.add(mesh);
  const camera = new T.PerspectiveCamera();
  pipe.renderer = { _renderDepth: 1, _renderEpoch: 4 };
  const db = pipe.resident.get(root);
  const gather = () => pipe._gatherFor(root, camera);
  const bind = () => {
    const c = db.contract = new RenderWorld(root);
    c.beginFrame();
    assert(pipe.worldFor(root).update(root));
    return c;
  };
  try {
    const first = bind();
    assert.equal(gather().n, 1);
    const serial = gather().serial;
    assert.equal(gather().serial, serial);
    first.dispose();
    mesh.visible = false;
    const second = bind();
    assert.equal(second.revision, first.revision);
    assert.equal(gather().n, 0, 'same revision, distinct attachment');
    second.edit(mesh).setVisible(true);
    assert.equal(gather().n, 1, 'unconsumed descriptor change');
    assert(pipe.worldFor(root).update(root));
    assert.equal(gather().contract, second);
    second.block('objectHook');
    mesh.visible = false;
    assert.equal(gather().n, 0, 'a callback may change a nested view');
    mesh.visible = true;
    assert.equal(gather().n, 1, 'an active callback can write again');
    second.invalidate('restore');
    second.beginFrame();
    assert(pipe.worldFor(root).update(root));
    assert.equal(gather().contractRevision, second.revision);
    const restored = gather().serial;
    assert.equal(gather().serial, restored);
  } finally { db.contract.dispose(); pipe.disposeScenes(); }
}

{
  const first = new T.Scene(), second = new T.Scene(), m = new T.Mesh();
  first.add(m);
  const create = () => {
    const renderer = { _nativeDrawing: { resident: new ResidentScenes() } };
    const renderWorld = attachRenderWorld(renderer, first);
    return renderWorld.engine = { renderer, renderWorld };
  };
  const owner = create(), independent = create(), { renderer } = owner;
  const swap = scene => prepareRenderWorldSwap(renderer, owner, scene);
  const release = engine => {
    engine.renderer._worldViews.dispose();
    engine.renderer._nativeDrawing.resident.dispose();
  };
  try {
    const original = owner.renderWorld.edit(m), other = independent.renderWorld.edit(m);
    const initial = renderer._worldViews;
    const aborted = swap(second);
    assert.equal(renderer._worldViews, initial);
    aborted.rollback();
    original.setVisible(true);
    assert.equal(owner.renderWorld, initial.world);
    const invalid = new T.Scene();
    second.add(invalid);
    assert.throws(() => swap(invalid), /root Scene/);
    assert.equal(owner.renderWorld, initial.world);
    second.remove(invalid);
    const change = swap(second);
    change.commit();
    assert.throws(() => original.setVisible(true), /disposed/);
    assert.equal(owner.renderWorld, renderer.renderWorld);
    change.retire();
    const back = swap(first);
    back.commit();
    back.retire();
    assert.throws(() => original.touch(), /disposed/);
    assert.notEqual(owner.renderWorld.edit(m), original);
    const current = owner.renderWorld.edit(m);
    release(independent);
    assert.throws(() => other.setVisible(true), /disposed/);
    current.setVisible(true);
  } finally {
    if (independent.renderer._worldViews) release(independent);
    release(owner);
  }
}

// The same tracker also supplies ordinary visitors. A material replacement
// refreshes their dependency but does not end an attachment generation.
{
  const root = new T.Scene(), group = new T.Group(), mesh = new T.Mesh();
  root.add(group);
  group.add(mesh);
  const c = new RenderWorld(root), events = [];
  const other = sceneVisitor(root, { enter(o) { if (o === mesh) events.push('+'); },
    leave(o) { if (o === mesh) events.push('-'); } });
  try {
    other.sync();
    c.beginFrame();
    const handle = c.edit(mesh);
    handle.setMaterial(new T.MeshBasicMaterial()).setVisible(false);
    other.sync();
    reenter(mesh, () => {});
    handle.setVisible(true);
    other.sync();
    assert.deepEqual(events, ['+', '-', '+', '-', '+']);
    for (const detach of [() => root.remove(group), () => c.edit(group).remove()]) {
      const old = c.edit(mesh);
      old.setMaterial(new T.MeshStandardMaterial());
      detach();
      root.add(group);
      assert.throws(() => old.setVisible(true), /Stale/, 'a pending material swap cannot revive a detached descendant');
      assert.notEqual(c.edit(mesh), old);
    }
    other.sync();
    assert.deepEqual(events, ['+', '-', '+', '-', '+', '-', '+']);
    const young = new T.Mesh();
    group.add(young);
    const fresh = c.edit(young);
    group.remove(young).add(young);
    assert.throws(() => fresh.touch(), /Stale/, 'a removal before the first visitor flush');
    const instances = new T.InstancedMesh(mesh.geometry, mesh.material, 3);
    group.add(instances);
    const matrices = c.edit(instances), data = Float32Array.from(new T.Matrix4().elements);
    for (const i of [0, 2, 0, 2]) matrices.setInstances(i, data);
    assert.deepEqual(instances.instanceMatrix.updateRanges, [{ start: 0, count: 16 }, { start: 32, count: 16 }]);
    matrices.setInstances(1, data);
    assert.deepEqual(instances.instanceMatrix.updateRanges, [{ start: 0, count: 48 }]);
  } finally { c.dispose(); other.remove(); }
}

const scene = new T.Scene(), parent = new T.Group(), geo = new T.BoxGeometry(), mat = new T.MeshStandardMaterial();
const a = new T.Mesh(geo, mat), b = new T.Mesh(geo, mat), inst = new T.InstancedMesh(geo, mat, 2);
const camera = new T.PerspectiveCamera();
a.castShadow = true;
parent.add(a, b);
scene.add(parent, inst, new T.DirectionalLight(), camera);
const pool = new ResidentScenes(), db = pool.get(scene), contract = db.contract = new RenderWorld(scene);
const stats = { reusedWorlds: 0, worlds: 0, worldNodes: 0, worldFallback: 0, reusedCulls: 0 };
const world = new SceneWorld(stats, new Set(), db), g = new SceneGather(db);
function frame() {
  pool.beginFrame();
  contract.beginFrame();
  assert(world.update(scene));
  g.collect(scene);
}
try {
  frame();
  assert.equal(g.n, 3);
  assert.equal(contract.fallback, null);
  assert.equal(g.contractRevision, 1);
  const rays = () => {
    const entries = [];
    assert(world.visible(o => entries.push(o)));
    return entries;
  };
  assert(rays().includes(b));
  const first = contract.revision;
  assert.equal(contract.content, first);
  contract.edit(a).setVisible(true).setTransform({ position: a.position.clone() }).setLayers(1).setGeometry(geo).setMaterial(mat);
  assert.throws(() => contract.edit(parent).setParent(a));
  assert.equal(contract.pending, false);
  const fail = () => assert.fail('unexpected stable node scan');
  const saved = world.tree.sameBranch;
  g.tree.sameBranch = world.tree.sameBranch = fail;
  camera.position.x = 5;
  frame();
  assert.equal(camera.matrixWorld.elements[12], 5);
  assert.equal(contract.stats.worldReads, 2);
  assert.equal(contract.stats.rasterReads, 0);
  world.tree.role = fail;
  assert(rays().includes(a));
  delete world.tree.role;
  assert.equal(contract.revision, first);
  assert.equal(db.stats.jsRasterNodes, 0);
  assert.equal(world.canReuse(scene), true);
  contract.edit(parent).setTransform({ position: new T.Vector3(3, 0, 0) }).setTransform({ scale: new T.Vector3(-1, 1, 1) });
  frame();
  assert.equal(contract.revision, first + 1);
  assert.equal(contract.content, first, 'rigid motion must preserve stable packets');
  assert.equal(a.matrixWorld.elements[12], 3);
  assert.equal(a.matrixWorld.elements[0], -1);
  assert.equal(db.stats.transforms, 1);
  assert.equal(db.stats.bounds, 2);
  assert.equal(db.stats.jsRasterNodes, 0);
  g.tree.sameBranch = world.tree.sameBranch = saved;
  // A pose and a level decision reach the same consumer in one batch.
  contract.edit(b).setTransform({ position: new T.Vector3(.25, 0, 0) });
  contract.beginFrame();
  contract.projectChange('levelSelection');
  assert(world.update(scene));
  assert.equal(b.matrixWorld.elements[12], 2.75);
  assert.equal(contract.stats.worldReads, 3, 'level selection must preserve the pending sparse pose');
  g.collect(scene);
  contract.edit(b).setTransform({ position: new T.Vector3() });
  frame();
  const cam = new Float64Array(48);
  new T.Matrix4().toArray(cam);
  cam[40] = 1;
  assert.equal(g.cull(cam, 0, false, true, stats), 3);
  const order = g.orderVersion;
  assert(order > 0);
  assert.equal(g.cull(cam, 0, true, true, stats), 1);
  assert(g.orderVersion > order);
  assert.equal(g.cull(cam, 0, false, true, stats), 3);
  const latest = g.orderVersion;
  cam[47] = 0;
  g.cull(cam, 0, false, true, stats);
  assert.equal(cam[47], latest);
  assert.equal(g.orderLife, 0);
  contract.edit(parent).setVisible(false);
  frame();
  assert.equal(g.n, 1);
  assert.equal(contract.content, contract.revision);
  assert(!rays().includes(a));
  contract.edit(parent).setVisible(true);
  contract.edit(a).setLayers(2);
  frame();
  assert.equal(g.cull(cam, 0, false, true, stats), 2);
  const h = contract.edit(inst);
  h.setInstances(1, new Float32Array(new T.Matrix4().makeTranslation(12, 0, 0).elements));
  h.setInstances(1, new Float32Array(new T.Matrix4().makeTranslation(13, 0, 0).elements));
  assert.deepEqual(inst.instanceMatrix.updateRanges, [{ start: 16, count: 16 }]);
  assert.throws(() => h.setInstances(2, new Float32Array(16)));
  frame();
  assert(inst.boundingSphere.radius > 6);
  assert.equal(db.stats.jsRasterNodes, 1);
  assert.equal(db.stats.bounds, 1);
  assert.equal(contract.content, contract.revision, 'changed instance data must invalidate the snapshot');
  assert.equal(db.stats.drawables, 1, 'one instance edit is one descriptor update');
  // Out-of-order edits must become sorted, unique dense slots.
  contract.edit(b).setLayers(2);
  contract.edit(a).setLayers(1).setGeometry(new T.BoxGeometry(6, 6, 6));
  frame();
  assert.equal(db.stats.jsRasterNodes, 2);
  assert.equal(db.stats.bounds, 2);
  assert.equal(g.cull(cam, 0, false, true, stats), 2);
  assert.deepEqual([...g.changed.subarray(0, 2)], [0, 1]);
  contract.edit(parent).setVisible(false);
  frame();
  contract.edit(b).setLayers(1);
  frame();
  contract.edit(parent).setVisible(true);
  frame();
  assert.equal(g.cull(cam, 0, false, true, stats), 3);
  const texture = new T.Texture();
  contract.edit(a).setTexture('map', texture);
  frame();
  assert.equal(b.material.map, texture);
  assert.equal(db.stats.jsRasterNodes, 0);
  contract.edit(a).setMaterial(new T.MeshBasicMaterial()).setGeometry(new T.BoxGeometry(4, 4, 4)).setParent(scene);
  assert.throws(() => contract.edit(parent).setParent(b));
  frame();
  assert.equal(a.matrixWorld.elements[12], 0);
  assert.equal(a.material.map, null);
  h.remove();
  assert.throws(() => h.setVisible(true));
  frame();
  assert.equal(g.n, 2);
  contract.edit(scene).add(inst);
  frame();
  assert.equal(g.n, 3);
  assert.throws(() => h.setVisible(true), /Stale/);
  // A skipped consumer cannot replay only the most recent set of edits.
  contract.edit(a).setTransform({ position: new T.Vector3(7, 0, 0) });
  contract.beginFrame();
  contract.edit(b).setTransform({ position: new T.Vector3(1, 0, 0) });
  frame();
  assert.equal(a.matrixWorld.elements[12], 7);
  assert.equal(b.matrixWorld.elements[12], 2);
  contract.edit(b).setLayers(4);
  contract.beginFrame();
  assert(world.update(scene));
  contract.edit(a).setLayers(4);
  frame();
  assert.equal(g.cull(cam, 0, false, true, stats), 1);
  const retry = new T.BoxGeometry();
  contract.edit(a).setGeometry(retry);
  retry.computeBoundingSphere = () => { throw new Error('interrupted'); };
  assert.throws(frame, /interrupted/);
  delete retry.computeBoundingSphere;
  frame();
  assert.equal(g.synced, db.revision);
  assert.equal(g.contractRevision, contract.revision);
  a.onBeforeRender = () => {};
  contract.edit(a).touch();
  frame();
  assert(contract.fallback);
  b.visible = false;
  frame();
  assert.equal(g.n, 2);
  delete a.onBeforeRender;
  contract.invalidate('restore');
  frame();
  assert.equal(contract.fallback, null);
  b.visible = true;
  contract.edit(b).touch();
  frame();
  assert.equal(g.n, 3);
  scene.remove(a);
  const walk = native.sceneWalk, orderLog = [];
  db.beforeSync = () => orderLog.push('flush');
  native.sceneWalk = (...args) => {
    if (args[1] === false) orderLog.push('raster');
    return walk(...args);
  };
  try {
    frame();
    assert.equal(orderLog[0], 'flush', 'pending draws still refer to slots before sceneWalk remaps them');
  } finally { native.sceneWalk = walk; delete db.beforeSync; }
  assert.equal(g.n, 2);
  scene.add(a);
  frame();
  assert.equal(g.n, 3);
  // A hook can write between the rays and the colour pass. Do not defer it
  // for a whole frame or force a full read of unrelated objects.
  contract.edit(a).setTransform({ position: new T.Vector3(24, 0, 0) });
  const before = contract.stats.worldReads;
  assert(world.update(scene));
  g.collect(scene);
  assert.equal(a.matrixWorld.elements[12], 24);
  assert.equal(contract.stats.worldReads - before, 3);
  assert.equal(g.contractRevision, contract.revision);
  assert(!contract.pending);
  const late = new T.Mesh(geo, mat);
  scene.add(late);
  assert.equal(world.canReuse(scene, true), false, 'a late add breaks the paired guide even without solvers');
  frame();
  assert.equal(g.n, 4);
  scene.remove(late);
  frame();
  contract.dispose();
  assert.throws(() => contract.edit(a));
  assert.throws(() => h.setVisible(true));
  db.contract = null;
  b.visible = false;
  a.position.x = 12;
  assert(world.update(scene));
  g.collect(scene);
  assert.equal(g.n, 2);
  assert.equal(a.matrixWorld.elements[12], 12);
} finally {
  contract.dispose();
  pool.dispose();
}

// The real placement filter and query layer can start after publication.
// Their original hierarchy remains available to the ray collector.
{
  const { Batching } = await import('../../engine/core/stream/Batching.js');
  const { ownsWorldWalk } = await import('../../engine/render/staticGeometry.js');
  const { Occlusion } = await import('../../engine/render/occlusion.js');
  const { driveLevels, prepareLevel, releaseLod, passRays } = await import('../../engine/core/assets/assetLod.js');
  const { canDisplayLevel } = await import('../src/scene/detail.js');
  const scene = new T.Scene(), pool = new ResidentScenes(), db = pool.get(scene);
  const engine = { scene, camera: new T.PerspectiveCamera(), gfx: {}, renderer: { drawingPipeline: { [ownsWorldWalk]: () => true } },
    events: { on: () => ({ remove() {} }) }, onBeforeDraw: () => ({ remove() {} }) };
  const q = engine.gfx.occlusion = new Occlusion(engine);
  const batch = engine.gfx.batching = new Batching(engine, { minCount: 2 });
  const c = db.contract = new RenderWorld(scene);
  c.engine = engine;
  const world = new SceneWorld(stats, new Set(), db), g = new SceneGather(db);
  g.tree.occlusion = q;
  const root = new T.Group(), m = new T.MeshBasicMaterial(), x = new T.Mesh(geo, m), y = new T.Mesh(geo, m);
  root.add(x, y);
  scene.add(root);
  function step(filtered = true) {
    batch.update();
    c.beginFrame();
    if (filtered) batch.skip();
    try {
      assert(world.update(scene));
      g.collect(scene);
      return g.objects.slice(0, g.n);
    } finally { batch.unskip(); }
  }
  try {
    assert.deepEqual(step(), [x, y]);
    assert.equal(c.fallback, null);
    root.userData.batch = true;
    batch.refresh(root);
    const [proxy] = step();
    assert(proxy.isInstancedMesh);
    assert.equal(c.fallback, null);
    assert.equal(step()[0], proxy);
    assert.equal(c.stats.rasterReads, 0);
    const raw = step(false);
    assert(raw.includes(proxy) && raw.includes(x) && raw.includes(y));
    assert.deepEqual(step(), [proxy]);
    const rayItems = [];
    assert(world.visible(o => rayItems.push(o)));
    assert(rayItems.includes(x) && rayItems.includes(y));
    c.edit(x).setVisible(false);
    assert.deepEqual(step(), [y]);
    c.edit(x).setVisible(true);
    const [replacement] = step();
    assert(replacement.isInstancedMesh && replacement !== proxy);
    batch.tint(x, 0xff0000);
    const before = c.revision;
    assert.equal(step()[0], replacement);
    assert(c.revision > before);
    batch.enabled = false;
    assert.deepEqual(step(), [x, y]);
    assert.equal(c.fallback, null);
    const watch = q.watch([x]);
    q.enabled = true;
    const item = [...q._items][0];
    q._hide(item);
    step();
    assert.equal(c.fallback, 'queryOcclusion');
    assert(g.hiddenFromView(x, engine.camera));
    assert(!g.hiddenFromView(x, new T.PerspectiveCamera()));
    q._show(item);
    step();
    assert(!g.hiddenFromView(x, engine.camera));
    watch.remove();
    q.enabled = false;
    step();
    assert.equal(c.fallback, null);
    const lod = new T.LOD(), full = new T.Group(), low = new T.Group();
    const detailed = new T.Mesh(geo, m), reduced = new T.Mesh(geo, m);
    full.add(detailed);
    low.add(reduced);
    driveLevels(lod, engine);
    passRays(low, [detailed], [reduced]);
    lod.addLevel(full, 0);
    lod.addLevel(low, 9);
    scene.add(lod);
    batch.enabled = true;
    let previous, packetVersion;
    for (const z of [2, 2, 26, 26, 2]) {
      engine.camera.position.z = z;
      engine.camera.updateMatrixWorld();
      if (z === 26 && z !== previous) c.edit(root).setTransform({ position: new T.Vector3(8, 0, 0) });
      const state = prepareLevel(lod, engine, canDisplayLevel);
      assert(state);
      try {
        const objects = step();
        assert(objects.some(o => o.isInstancedMesh));
        assert.equal(c.fallback, null);
        assert.equal(c.stats.rasterReads === 0, previous === z);
        if (c.stats.reason === 'levelSelection' && previous !== undefined) {
          assert.equal(c.content, packetVersion, 'selecting another authored level preserves the packet generation');
        }
        packetVersion = c.content;
        previous = z;
        assert.equal(objects.includes(reduced), z > 9);
        assert.equal(g.info[g.slots[g.indices.get(detailed)] * 4 + 1] === 1, z < 9);
        if (z === 26) assert.equal(x.matrixWorld.elements[12], 8);
      } finally { state.held = false; }
    }
    step();
    assert.equal(c.fallback, 'unmanagedLOD');
    const again = prepareLevel(lod, engine, canDisplayLevel);
    step();
    assert.equal(c.fallback, null);
    c.beginFrame();
    scene.onBeforeRender = () => {};
    assert(world.update(scene));
    g.collect(scene);
    assert(c.pending);
    assert.equal(g.contractRevision, -1);
    delete scene.onBeforeRender;
    step();
    assert.equal(c.fallback, null);
    again.held = false;
    releaseLod(lod);
    scene.remove(lod);
    step();
    assert.equal(c.fallback, null);
  } finally {
    batch.dispose();
    q.dispose();
    c.dispose();
    pool.dispose();
  }
}

// Measure accesses, never wall time. No JS drawable read is allowed for a
// changed external camera, including when the scene grows by an order.
for (const n of [1000, 10000]) {
  const scene = new T.Scene(), pool = new ResidentScenes(), db = pool.get(scene);
  for (let i = 0; i < n; i++) scene.add(new T.Mesh(geo, mat));
  const c = db.contract = new RenderWorld(scene);
  const world = new SceneWorld(stats, new Set(), db), g = new SceneGather(db);
  try {
    c.beginFrame();
    assert(world.update(scene));
    g.collect(scene);
    const guard = { get(array, key) {
      if (typeof key === 'string' && /^\d+$/.test(key) && array[key] !== scene) assert.fail('unexpected JS slot access');
      return array[key];
    } };
    for (const t of [world.tree, g.tree]) t.nodes = new Proxy(t.nodes, guard);
    g.objects = new Proxy(g.objects, guard);
    const cam = new Float64Array(48);
    new T.Matrix4().toArray(cam);
    cam[40] = 1;
    for (let x = 1; x <= 2; x++) {
      cam[12] = x;
      c.beginFrame();
      assert(world.update(scene));
      g.collect(scene);
      assert.equal(c.stats.worldReads + c.stats.rasterReads, 0);
      assert.equal(g.cull(cam, 0, false, true, stats), n);
    }
  } finally {
    c.dispose();
    pool.dispose();
  }
}
console.log('render-world-check passed');
