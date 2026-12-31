// The addon owns the ordered walk. JS supplies Three identities and mutable properties.
import '../src/register.js';
import assert from 'node:assert/strict';
const { BoxGeometry, Group, Mesh, MeshBasicMaterial, MeshBasicNodeMaterial, MeshStandardMaterial, PointLight, Scene, LOD } = await import('three/webgpu');
const { native } = await import('../src/addon.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { drawRoots } = await import('../../engine/render/staticGeometry.js');

const root = new Scene(), left = new Group(), nested = new Group(), right = new Group();
const geo = new BoxGeometry(), pbr = new MeshStandardMaterial(), basic = new MeshBasicMaterial();
const a = new Mesh(geo, pbr), b = new Mesh(geo, basic), c = new Mesh(geo, pbr);
const sun = new PointLight(), fill = new PointLight(), lod = new LOD();
root.add(left, right);
left.add(a, nested, sun);
nested.add(lod, b);
right.add(fill, c);
let walks = 0;
const walk = native.sceneWalk;
native.sceneWalk = (...args) => { walks++; return walk(...args); };
const g = new SceneGather();
const check = (objects, groups, work) => {
  const before = walks;
  g.collect(root);
  assert.equal(walks, before + 1, 'one native scene walk per collection');
  assert.deepEqual(g.objects.slice(0, g.n).map(x => x.id), objects.map(x => x.id));
  assert.deepEqual(objects.map((_, i) => g.info[i * 4 + 2]), groups);
  assert.deepEqual(g.work.slice(0, g.workCount).map(x => x.id), work.map(x => x.id));
};
check([a, b, c], [0, 1, 2], [lod, sun, fill]);
assert.equal(g.workGroup[0], 1);
const revisions = g.tree.rebuilds;
left.visible = false;
a.geometry = null; // must not inspect a hidden mesh, even after it was registered
check([c], [0], [fill]);
left.visible = true;
a.geometry = geo;
nested.renderOrder = -8;
b.layers.set(2);
check([a, b, c], [0, 1, 2], [lod, sun, fill]);
assert.equal(g.groups[5], -8);
assert.equal(g.info[5], 4);
assert.equal(g.tree.rebuilds, revisions, 'visibility and layer changes do not rebuild the tree');
root.children.reverse(); // same length, no Three events
check([c, a, b], [0, 1, 2], [fill, lod, sun]);
right.add(nested);
check([c, b, a], [0, 1, 2], [fill, lod, sun]);
nested.layers.test = () => false;
check([c, a], [0, 1], [fill, nested, sun]);
delete nested.layers.test;
drawRoots.set(root, { drawn: [left] });
check([a], [0], [sun]);
drawRoots.delete(root);
check([c, b, a], [0, 1, 2], [fill, lod, sun]);
root.clear();
check([], [], []);
assert.ok(!g.objects.includes(a) && !g.work.includes(lod) && !g.tree.nodes.includes(nested));
root.children.push(left);
left.children.push(root);
assert.throws(() => g.collect(root), /cyclic/);
left.children.pop(); root.children.pop();
check([], [], []); // a bad tree must not poison the next collection
// No C++ recursion or JS stack dependency. Keep the Three construction iterative too.
let child = c;
for (let i = 0; i < 12000; i++) child = new Group().add(child);
root.add(child);
check([c], [11999], []);
assert.throws(() => walk(10, new Int32Array(0), new Int32Array(20)), /sceneWalk/);
assert.throws(() => walk(1, Int32Array.of(0, 1, 1), new Int32Array(2)), /sceneWalk/);
const rootOnly = Int32Array.of(1, 0, 6), matrix = new Float64Array(16);
assert.throws(() => walk(1, rootOnly, rootOnly), /sceneWalk/);
assert.throws(() => native.sceneWorld(1, rootOnly, new Uint32Array(1), matrix, matrix), /sceneWorld/);
assert.throws(() => native.sceneWorld(1, rootOnly, new Uint32Array(1), new Float64Array(15), matrix), /sceneWorld/);
const storage = new Float64Array(32);
assert.throws(() => native.sceneWorld(1, rootOnly, new Uint32Array(1), matrix, storage, storage), /sceneWorld/);
assert.throws(() => native.sceneWorld(1, rootOnly, new Uint32Array(1), matrix, storage, new Float64Array(31)), /sceneWorld/);
// A single pass resolves the inherited orders for both native draws and
// custom subtrees, including groups that don't match the camera layers.
const camera = new Float64Array(42), orders = new Float64Array(3);
camera[40] = 1;
const resolve = groups => native.sceneCull(0, matrix, matrix, new Int32Array(0), matrix, groups, camera,
  new Int32Array(0), matrix, matrix, orders, 3, 91);
resolve(Float64Array.of(2, -1, 8, 1, 0, -7, 4, 1, 38));
assert.deepEqual([...orders], [91, -7, -7]);
assert.throws(() => resolve(Float64Array.of(0, -1, 0, 0, 1, 0, 0, 1, 0)), /sceneCull/);
assert.throws(() => resolve(new Float64Array(3)), /sceneCull/);
const sunView = new Float64Array(43);
sunView[40] = 1;
const onlySun = (view, filter) => native.sceneCull(1, matrix, matrix, Int32Array.of(4, 1, -1, 1), matrix,
  new Float64Array(0), view, new Int32Array(1), matrix, matrix, orders, 0, 0, filter);
assert.equal(onlySun(camera, false), 1, 'the ordinary camera draws non-casters');
assert.equal(onlySun(sunView, true), 0);
assert.equal(sunView[42], 1);
assert.throws(() => onlySun(camera, true), /sceneCull/);
// Paired passes may have different camera objects with identical inputs.
// A new gather, mask, projection, inherited order or shadow predicate must
// invalidate the result even when C++ returns an empty list.
const pair = new SceneGather(), pairedScene = new Scene().add(a);
const totals = { reusedCulls: 0 };
pair.collect(pairedScene);
assert.equal(pair.nonCasters, -1, 'ordinary projection does not scan shadow hooks');
assert.ok(pair.canSkipNonCasters());
a.castShadow = true;
assert.equal(pair.canSkipNonCasters(), false, 'a previous view enabled this caster');
a.castShadow = false;
const project = (cam, order = 0, shadow = false, reuse = true) => pair.cull(cam, order, shadow, reuse, totals);
assert.equal(project(sunView), 1);
assert.equal(project(sunView.slice()), 1);
assert.equal(totals.reusedCulls, 1);
sunView[40] = 2;
assert.equal(project(sunView), 0);
assert.equal(project(sunView), 0);
sunView[40] = 1;
assert.equal(project(sunView), 1);
assert.equal(project(sunView, 1), 1);
sunView[0] = 2;
assert.equal(project(sunView, 1), 1);
assert.equal(project(sunView, 1, true), 0);
assert.equal(project(sunView, 1), 1);
assert.equal(project(sunView, 1, false, false), 1);
assert.equal(project(sunView, 1), 1);
pairedScene.clear();
pair.collect(pairedScene);
assert.equal(project(sunView, 1), 0);
assert.equal(totals.reusedCulls, 2);
const only = new Mesh(geo, a.material);
only.castShadow = true;
pairedScene.add(only);
pair.collect(pairedScene);
Object.defineProperty(only, 'material', { get() { throw Error('no non-casters, no scan'); } });
assert.equal(pair.canSkipNonCasters(), false);
pairedScene.remove(only);
const pane = new Mesh(geo, new MeshBasicNodeMaterial());
pairedScene.add(a, pane);
pair.collect(pairedScene);
assert.ok(pair.canSkipNonCasters(), 'the non-casting pane does not run its material');
pane.castShadow = true;
pair.collect(pairedScene);
assert.equal(pair.canSkipNonCasters(), false);
pane.castShadow = false;
a.castShadow = true;
a.onBeforeShadow = () => { pane.castShadow = true; };
pair.collect(pairedScene);
assert.equal(pair.canSkipNonCasters(), false, 'a callback may change later casters');
console.log('scene-walk-check: native DFS, live topology, visibility, overrides and depth OK');
