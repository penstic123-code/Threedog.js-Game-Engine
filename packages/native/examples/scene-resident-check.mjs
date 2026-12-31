// CPU only. Compare the retained scene with Three and the stateless addon.
// A camera move, a different set of lights or a second renderer must never
// become a reason to copy an unchanged scene back into C++.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { native } = await import('../src/addon.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { SceneWorld } = await import('../src/scene/world.js');
const { Occlusion, holdFar, releaseFar } = await import('../../engine/render/occlusion.js');
const { freezeContent, thawContent, fixedParts } = await import('../../engine/render/staticGeometry.js');
const { RESERVED_LAYERS } = await import('../../engine/render/layers.js');
assert.equal(typeof native.sceneCreate, 'function', 'a renderer can allocate a C++ scene');
const { ResidentScenes } = await import('../src/scene/resident.js');
const pool = new ResidentScenes();
const scene = new T.Scene(), group = new T.Group();
const tri = new T.BoxGeometry(), lit = new T.MeshStandardMaterial(), flat = new T.MeshBasicMaterial();
const meshes = Array.from({ length: 40 }, (_, i) => {
  const o = new T.Mesh(tri, i % 2 ? lit : flat);
  o.position.set(i * .25 - 5, 0, -4);
  o.castShadow = i % 2 === 0;
  return o;
});
scene.add(group, new T.PointLight());
group.add(...meshes);
const stats = { worlds: 0, worldNodes: 0, reusedWorlds: 0, rayWalks: 0, worldFallback: 0 };
const db = pool.get(scene), world = new SceneWorld(stats, null, db), g = new SceneGather(db);
assert.equal(pool.get(scene), db);
const ref = new SceneGather(), cam = new Float64Array(43);
cam[0] = cam[5] = cam[10] = cam[15] = cam[40] = 1;
cam[16] = 1; cam[19] = 2;
function compare(casters = false) {
  ref.collect(scene);
  if (casters) assert.equal(g.canSkipNonCasters(), ref.canSkipNonCasters());
  const n = g.cull(cam, 2, casters, false, stats), skipped = cam[42];
  assert.equal(n, ref.cull(cam, 2, casters, false, stats));
  assert.equal(cam[42], skipped);
  for (const key of ['outIdx', 'outZ', 'outGroupOrder']) assert.deepEqual(g[key].slice(0, n), ref[key].slice(0, n), key);
  assert.deepEqual(g.groupOrders.slice(0, g.groupCount), ref.groupOrders.slice(0, ref.groupCount));
  return n;
}
function sync() {
  pool.beginFrame();
  assert.equal(world.update(scene), true);
  const a = [], b = [];
  assert.ok(world.visible(o => a.push(o.id)));
  scene.traverseVisible(o => b.push(o.id));
  assert.deepEqual(a, b);
  g.collect(scene);
  compare();
  return pool.describe();
}
const first = sync();
assert.equal(first.transforms, 43);
// The optional in-place result writes only after validating all inputs.
// Fewer pose edits than descendants must not turn into a short output.
{
  const h = native.sceneCreate(), bits = Uint32Array.of(3, 3, 3, 3);
  const links = Int32Array.of(1,2,0, 3,1,0, 4,0,0, 4,0,0);
  const poses = new Float64Array(64), local = poses.slice(), models = local.slice();
  for (let i = 0; i < 64; i += 16) poses.fill(1, i+6, i+10);
  const apply = (a, slots, ...opts) => native.sceneWorld(h, 4, a, slots, a ? 4 : 1, bits, poses, local, models, ...opts);
  try {
    assert.equal(apply(links, Uint32Array.of(0,1,2,3)), 4);
    poses[16] = 7;
    const small = Uint32Array.of(1);
    assert.throws(() => apply(null, small, true), /short/);
    assert.equal(models[60], 0);
    const out = Uint32Array.of(1, 99, 99, 99);
    assert.equal(apply(null, out, true), 2);
    assert.deepEqual([...out], [1, 3, 99, 99]);
    assert.equal(models[60], 7);
    assert.equal(apply(null, small), 2, 'existing compact input still accepted');
    assert.equal(small[0], 1);
    const visits = Uint32Array.of(0xffffffff);
    assert.equal(apply(null, out, true, visits), 2);
    assert.equal(visits[0], 2, 'native traversal only visits the moved subtree');
  } finally { native.sceneRelease(h); }
}
assert.equal(first.drawables, 40);
assert.equal(first.registrations, 2);
assert.equal(first.groups, 1);
cam[19] = -1;
const steady = sync();
assert.equal(steady.transforms + steady.drawables + steady.groups + steady.registrations, 0);
assert.equal(steady.reusedWalks, 2);
assert.equal(steady.nodes, 43);
assert.equal(steady.items, 40);
// Count actual JS visits after validation, separately from C++ products.
// Every public matrix is still writable, even without a pose edit.
{
  const leaf = meshes[19], manual = meshes[20];
  const watch = world.tree.nodes;
  let reads = 0;
  world.tree.nodes = new Proxy(watch, { get(target, key) {
    if (typeof key === 'string' && /^\d+$/.test(key)) ++reads;
    return target[key];
  } });
  try {
    assert.ok(world.update(scene));
    assert.ok(reads <= 3 * watch.length, 'one shape + pose walk, including parent checks');
  } finally { world.tree.nodes = watch; }
  assert.equal(steady.jsWorldApplies, 0);
  leaf.position.y = 9;
  assert.equal(sync().jsWorldApplies, 1);
  assert.equal(leaf.matrixWorld.elements[13], 9);
  manual.matrixWorld.elements[12] = -22;
  manual.matrix.elements[0] = -0;
  leaf.position.y = 0;
  assert.equal(sync().jsWorldApplies, 2);
  assert.equal(manual.matrix.elements[0], 1);
  assert.equal(manual.matrixWorld.elements[12], 0);
  group.position.z = 4;
  const affected = sync();
  assert.equal(affected.computed, 41);
  assert.equal(affected.jsWorldApplies, 41);
  assert.ok(meshes.every(o => o.matrixWorld.elements[14] === 0));
  group.position.z = 0;
  sync();
  assert.equal(sync().jsWorldApplies, 0);
}
// Stable transforms and AO validation should not start a separate shape walk.
{
  const sync = world.tree._sync;
  let full = 0;
  world.tree._sync = function (...args) { full++; return sync.apply(this, args); };
  try {
    assert.ok(world.update(scene));
    assert.ok(world.canReuse(scene));
    assert.equal(full, 0);
    // Same children count and parent links, but a different sibling order.
    group.children.reverse();
    assert.equal(world.canReuse(scene), false);
    assert.ok(world.update(scene));
    assert.equal(world.tree.nodes[world.slots.get(meshes[0])], meshes[0]);
    group.children.reverse();
    assert.ok(world.update(scene));
    assert.ok(world.canReuse(scene));
    g.collect(scene);
    compare();
  } finally { delete world.tree._sync; }
}
// A live, matching slot can be validated directly. Customized projections
// and post-sort filtering still need the identity map on disagreement.
const lookups = { world: 0, raster: 0 };
for (const [map, name] of [[world.slots, 'world'], [g.indices, 'raster']]) {
  map.get = o => { lookups[name]++; return WeakMap.prototype.get.call(map, o); };
}
try {
  g.collect(scene);
  const mesh = g.objects[0], matrix = mesh.matrixWorld.elements;
  assert.equal(g.matrixSlot(mesh, matrix, 0), g.slots[0]);
  assert.deepEqual(lookups, { world: 0, raster: 0 });
  assert.equal(g.matrixSlot(mesh, matrix, 6), g.slots[0]);
  assert.equal(lookups.raster, 1, 'a stale or reordered hint is not an identity');
  assert.equal(g.matrixSlot(mesh, matrix.with(12, 1000), 0), -1);
  db.revision++;
  assert.equal(g.matrixSlot(mesh, matrix, 0), -1);
  db.revision--;
} finally { delete world.slots.get; delete g.indices.get; }
compare(true);
// Only the stock camera-specific occlusion predicate can coexist with
// native projection. A shader, custom layer test or parent keeps Three.
const camera = new T.PerspectiveCamera(), sun = new T.OrthographicCamera();
const occlusion = new Occlusion({ renderer: {}, camera, events: { on() {} } });
const occluded = { meshes: [meshes[0]], hidden: false };
g.tree.occlusion = occlusion;
occlusion._hide(occluded);
g.collect(scene);
assert.equal(g.n, 40, 'stock occlusion must not force a custom projection');
assert.equal(g.hiddenFromView(meshes[0], camera), true);
assert.equal(g.hiddenFromView(meshes[0], sun), false);
occlusion._show(occluded);
meshes[0].layers.test = () => true;
occlusion._hide(occluded);
g.collect(scene);
assert.equal(g.n, 39, 'an authored test still owns its subtree');
occlusion._show(occluded);
delete meshes[0].layers.test;
sync();
meshes[0].position.y = 3;
meshes[0].rotation.x = .4;
meshes[0].pivot = new T.Vector3(.2, -.4, .5);
const one = sync();
assert.equal(one.transforms, 1);
assert.equal(one.drawables, 0, 'one pose change leaves the drawable binding intact');
assert.equal(one.bounds, 1);
assert.equal(one.registrations, 0);
assert.equal(one.computed, 1);
assert.equal(meshes[0].matrixWorld.elements[13], meshes[0].matrix.elements[13]);
// Merge two publications before the projection consumes them. A descendant
// can be in both a changed subtree and the explicit slot stream. Deduplicate
// changes without disturbing the parent-first writeback order.
{
  const child = new T.Mesh(tri, flat);
  meshes[0].add(child);
  sync();
  pool.beginFrame();
  meshes[0].position.x += .3;
  meshes[4].position.y += .2;
  child.position.z += .7;
  assert(world.update(scene));
  assert.equal(db.stats.computed, 3);
  meshes[0].position.x += .5;
  meshes[3].position.x -= .5;
  assert(world.update(scene));
  meshes[4].layers.set(3);
  g.collect(scene);
  assert.equal(db.stats.bounds, 4, 'one bound per affected mesh across two updates and a descriptor change');
  assert.equal(world.visits[0], 3);
  assert.equal(g.visits[0], 4);
  compare();
  meshes[4].layers.set(0);
  meshes[0].remove(child);
  sync();
}
group.position.y++;
const moved = sync();
assert.equal(moved.transforms, 1);
assert.equal(moved.computed, 41, 'C++ propagates one parent delta through all children');
assert.equal(moved.bounds, 40);
assert.equal(moved.drawables, 0, 'no model matrices bounced back through JS');
group.renderOrder = -2;
meshes[1].castShadow = true;
meshes[2].layers.set(3);
meshes[3].renderOrder = 9;
const props = sync();
assert.equal(props.groups, 1);
assert.equal(props.drawables, 3);
compare(true);
meshes[4].visible = false;
const hidden = sync();
assert.equal(hidden.registrations, 0);
assert.equal(hidden.drawables, 0, 'unrelated slots keep their C++ descriptors when one item disappears');
meshes[4].visible = true;
assert.equal(sync().drawables, 0, 'the hidden slot retains its descriptor');
meshes[4].visible = false;
sync();
meshes[4].renderOrder = 17;
meshes[4].visible = true;
assert.equal(sync().drawables, 1, 'hidden edits are detected on re-entry');
group.children.reverse();
assert.equal(sync().registrations, 2);
scene.add(meshes[1]);
sync();
const hook = meshes[10];
hook.updateMatrixWorld = function () { this.matrixWorld.makeTranslation(1, 2, 3); };
assert.equal(world.update(scene), false);
scene.updateMatrixWorld();
g.collect(scene);
compare();
delete hook.updateMatrixWorld;
assert.ok(sync().registrations > 0, 'safe re-entry after a custom update');
const saved = g.mats.slice();
g.mats.fill(NaN); g.spheres.fill(NaN); g.info.fill(0); g.renderOrder.fill(NaN); g.groups.fill(NaN);
compare(); // Native projection must not consult staging storage.
g.mats.set(saved);
const other = new ResidentScenes();
assert.notEqual(other.get(scene).handle, db.handle);
// Engine-owned scenes have a manual identity root. A moving branch must
// neither visit the idle siblings nor turn a deferred local into a world.
{
  const root = new T.Scene(), mover = new T.Group(), leaf = new T.Object3D();
  const parent = new T.Group(), barrier = new T.Group(), pending = new T.Object3D();
  root.matrixAutoUpdate = parent.matrixAutoUpdate = pending.matrixAutoUpdate = false;
  barrier.matrixAutoUpdate = barrier.matrixWorldAutoUpdate = false;
  pending.matrix.makeTranslation(7, 0, 0);
  root.add(mover.add(leaf), parent.add(barrier.add(pending)));
  const w = new SceneWorld(stats, null, other.get(root));
  function check(force = false) {
    const expected = root.clone();
    expected.updateMatrixWorld(force);
    assert.ok(w.update(root, force));
    const actual = [];
    root.traverse(o => actual.push(o.matrixWorld.elements));
    let i = 0;
    expected.traverse(o => assert.deepEqual(actual[i++], o.matrixWorld.elements));
  }
  check();
  mover.position.x = 3;
  check();
  assert.equal(w.visits[0], 2, 'automatic subtree under a manual root');
  mover.matrixAutoUpdate = false;
  mover.position.x = 4;
  mover.updateMatrix();
  check();
  assert.equal(w.visits[0], 2, 'a solver can also publish a dirty local');
  assert.equal(pending.matrixWorld.elements[12], 0);
  parent.matrixAutoUpdate = true;
  check();
  assert.equal(pending.matrixWorld.elements[12], 7, 'new force crosses a manual world');
  parent.matrixAutoUpdate = false;
  parent.matrix.makeTranslation(8, 0, 0);
  check();
  assert.equal(parent.matrixWorld.elements[12], 0, 'manual edit without dirty is deferred');
  check(true);
  assert.equal(parent.matrixWorld.elements[12], 8);
}
{
  const root = new T.Scene(), manual = new T.Group(), leaf = new T.Mesh(tri, flat);
  manual.add(leaf);
  root.add(manual, new T.Mesh(tri, lit));
  const w = new SceneWorld(stats, null, other.get(root));
  const check = force => {
    const copy = root.clone();
    copy.updateMatrixWorld(force);
    assert(w.update(root, force));
    assert.deepEqual(leaf.matrixWorld.elements, copy.children[0].children[0].matrixWorld.elements);
  };
  check(false);
  manual.matrixWorldAutoUpdate = false;
  manual.matrixWorld.makeTranslation(6, 0, 0);
  check(false);
  assert.equal(w.visits[0], 2, 'manual world propagates through the affected branch');
  root.matrixAutoUpdate = manual.matrixAutoUpdate = leaf.matrixAutoUpdate = false;
  manual.matrixWorldAutoUpdate = true;
  leaf.matrix.makeTranslation(2, 0, 0);
  check(false);
  check(true);
  assert.equal(leaf.matrixWorld.elements[12], 2);
}
{
  const held = new T.Group(), parent = new T.Group(), tree = new T.Scene(), item = new T.Mesh(tri, flat);
  tree.matrixAutoUpdate = parent.matrixAutoUpdate = false;
  item.position.x = 8;
  held.add(item);
  parent.add(held);
  tree.add(parent, new T.Mesh(tri, lit));
  const transforms = new SceneWorld(stats, null, other.get(tree));
  freezeContent(held);
  try {
    assert.equal(transforms.update(tree), false, 'Three initializes the frozen tree');
    tree.updateMatrixWorld();
    assert.ok(transforms.update(tree), 'a ready, unchanged engine-owned tree can stay resident');
    assert.ok(transforms.canReuse(tree));
    assert.equal(item.matrixWorld.elements[12], 8);
    item.position.x = 23;
    item.updateMatrix();
    assert.equal(transforms.canReuse(tree), false);
    assert.equal(transforms.update(tree), false, 'pending descendant changes belong to the frozen walk');
    tree.updateMatrixWorld();
    assert.equal(item.matrixWorld.elements[12], 8);
    assert.equal(item.matrixWorldNeedsUpdate, true);
    parent.position.x = 10;
    parent.updateMatrix();
    if (!transforms.update(tree)) tree.updateMatrixWorld();
    assert.equal(item.matrixWorld.elements[12], 33, 'parent forces the changed child');
    assert.equal(item.matrixWorldNeedsUpdate, false);
    assert.ok(transforms.update(tree));
    parent.position.x = 11;
    parent.updateMatrix();
    assert.ok(transforms.update(tree));
    assert.equal(item.matrixWorld.elements[12], 34, 'parent forces a clean held branch in C++');
    const own = held.updateMatrixWorld;
    held.updateMatrixWorld = () => {};
    assert.equal(transforms.canReuse(tree), false);
    assert.equal(transforms.update(tree), false, 'a user replacement is never the engine adapter');
    held.updateMatrixWorld = own;
    assert.ok(transforms.update(tree));
    item.matrixAutoUpdate = true;
    assert.equal(transforms.update(tree), false);
    item.matrixAutoUpdate = false;
    held.add(new T.Mesh(tri, flat));
    assert.equal(fixedParts(held), undefined, 'topology edit thaws the original hierarchy');
    assert.ok(transforms.update(tree));
    assert.ok(transforms.canReuse(tree));
  } finally { thawContent(held); }
}
// The stand-in owns default layers only. A held Group can still contain a
// child visible to a camera: Three always descends through a layer mismatch.
const level = new T.Scene(), a = new T.Group(), b = new T.Group(), child = new T.Group();
const left = new T.Mesh(tri, flat), right = new T.Mesh(tri, flat);
child.add(left); a.add(child); b.add(right); level.add(a, b);
left.layers.test = () => true;
freezeContent(a); freezeContent(b);
const owner = { fixed: new Map([[a, fixedParts(a)], [b, fixedParts(b)]]) };
for (const parts of owner.fixed.values()) for (const p of parts) holdFar(p, owner);
const raster = new SceneGather(other.get(level));
raster.tree.occlusion = occlusion;
const collect = () => raster.collect(level);
collect();
assert.equal(raster.work[0] === left, true, 'a held parent cannot hide a custom layer predicate');
delete left.layers.test;
collect();
assert.equal(raster.n + raster.workCount + raster.groupCount, 0, 'ordinary held trees are skipped as a unit');
collect(); assert.equal(raster.tree.reused, true);
left.layers.set(0);
collect();
assert.equal(raster.n, 1, 'an authored layer change revives only the affected tree');
assert.equal(raster.objects[0] === left, true);
const item = { meshes: [left], hidden: false };
occlusion._hide(item); collect();
assert.equal(raster.hiddenFromView(left, camera), true);
assert.equal(raster.hiddenFromView(left, sun), false);
occlusion._show(item);
left.layers.set(RESERVED_LAYERS.batched); right.layers.test = () => true;
collect();
assert.equal(raster.n, 0);
assert.equal(raster.work[0] === right, true, 'a later held root can independently enter fallback');
delete right.layers.test; left.layers.test = () => true;
collect();
assert.equal(raster.work[0] === left, true, 'multiple role changes remain ordered');
delete left.layers.test;
collect();
assert.equal(raster.n + raster.workCount + raster.groupCount, 0);
// An array edit bypasses childadded and does not thaw the generated tree.
const added = new T.Mesh(tri, flat);
child.children.push(added); collect();
assert.ok(raster.objects.slice(0, raster.n).includes(added), 'new raster children keep their own layers');
child.children.pop(); collect();
assert.equal(raster.n + raster.groupCount, 0);
left.intersectsFrustum = () => false; collect();
assert.equal(raster.work[0] === left, true, 'custom projection retains Three fallback');
delete left.intersectsFrustum; collect();
assert.equal(raster.n + raster.workCount + raster.groupCount, 0);
for (const [root, parts] of owner.fixed) {
  for (const p of parts) releaseFar(p, owner);
  thawContent(root);
}
collect(); assert.equal(raster.n, 2, 'unload releases both trees');
const handle = db.handle;
assert.throws(() => native.sceneRelease({}), /scene/i);
pool.dispose();
assert.throws(() => native.sceneRelease(handle), /scene/i);
other.dispose();
tri.dispose(); lit.dispose(); flat.dispose();
console.log('scene-resident-check: retained traversal, world deltas, cull and lifecycle OK');
