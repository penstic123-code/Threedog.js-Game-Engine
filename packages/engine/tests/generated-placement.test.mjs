import { freezeContent, FROZEN } from '../render/staticGeometry.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { reloadAssets } from '../core/assets/assetHot.js';
import { buildModel, unbuildModel } from '../modules/content/models.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

for (const direct of [false, true]) test('drawable to group and back keeps the placement and child transforms: ' + (direct ? 'model' : 'content'), async () => {
  const { e, a, handle, make, pack } = fixture(true);
  const setups = [];
  a.onModel(o => setups.push(o));
  const root = direct ? await a.model('block') : await make();
  root.position.set(7, 8, 9);
  const extra = new T.Group();
  root.add(extra);
  e.scene.add(root);
  const drawn = () => {
    const out = [];
    root.traverse(o => { if (o.isMesh) out.push(o); });
    return out;
  };
  await reloadAssets(e, pack(() => {
    const part = new T.Mesh(new T.ConeGeometry(), new T.MeshBasicMaterial());
    part.position.x = 3;
    return new T.Group().add(new T.Mesh(new T.BoxGeometry()), part);
  }));
  assert.equal(drawn().length, 2);
  assert.equal(drawn()[1].getWorldPosition(new T.Vector3()).x, 10);
  assert.equal(extra.parent, root);
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  assert.equal(drawn().length, 1);
  assert.equal(drawn()[0].geometry.type, 'SphereGeometry');
  assert.equal(extra.parent, root);
  assert.deepEqual(root.position.toArray(), [7, 8, 9]);
  assert.equal(setups.length, 3);
  assert.ok(setups.every(o => o === root));
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
});

test('a rebuild cannot remap its freshly installed geometry or material a second time', async () => {
  const { e, a, handle, make, pack } = fixture(false);
  const shared = new T.BoxGeometry(), paint = new T.MeshStandardMaterial();
  const reused = () => new T.Mesh(shared, paint);
  await reloadAssets(e, pack(() => new T.Group().add(reused())));
  const root = await make();
  e.scene.add(root);
  await reloadAssets(e, pack(() => new T.Group().add(new T.Mesh(new T.ConeGeometry()), reused())));
  assert.equal(root.children.length, 2);
  assert.equal(root.children[0].geometry.type, 'ConeGeometry');
  assert.equal(root.children[1].geometry, shared);
  assert.equal(root.children[1].material, paint);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
});

for (const direct of [false, true]) test('rebuild follows authored child identity: ' + (direct ? 'model' : 'content'), async () => {
  const { e, a, handle, make, pack } = fixture(false);
  await reloadAssets(e, pack(() => new T.Group().add(new T.Mesh(new T.BoxGeometry()))));
  const root = direct ? await a.model('block') : await make();
  const owned = root.children[0], extra = new T.Mesh(owned.geometry, new T.MeshBasicMaterial());
  const edited = new T.SphereGeometry(), paint = new T.MeshBasicMaterial();
  owned.geometry = edited; owned.material = paint;
  root.add(extra);
  e.scene.add(root);
  await reloadAssets(e, pack(() => new T.Group().add(new T.Mesh(), new T.Mesh())));
  assert.equal(extra.parent === root, true);
  assert.equal(owned.parent === null, true);
  assert.equal(root.children.length, 3);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
  edited.dispose(); paint.dispose(); extra.material.dispose();
});

test('simultaneous in-place swap leaves a newly rebuilt sibling intact', async () => {
  const { e, a, handle, make, pack, holder } = fixture(false);
  const shared = new T.BoxGeometry(), paint = new T.MeshStandardMaterial();
  const reused = () => new T.Mesh(shared, paint);
  const models = (block, other) => ({ ...pack(block), models: { block, other } });
  await reloadAssets(e, models(() => new T.Group().add(new T.Mesh()), () => reused()));
  const root = await make();
  const other = await buildModel(e, holder, { position: new T.Vector3(), ground: false }, 'other', {});
  root.add(other);
  e.scene.add(root);
  await reloadAssets(e, models(() => new T.Group().add(reused(), new T.Mesh()), () => new T.Mesh(new T.ConeGeometry())));
  assert.equal(firstMesh(other).geometry.type, 'ConeGeometry');
  const fresh = root.children.find(o => o !== other);
  assert.equal(fresh.geometry === shared, true);
  assert.equal(fresh.material === paint, true);
  unbuildModel(e, other); unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
});

test('structural reload drops an incompatible far level and sets up the same wrapper', async () => {
  const { e, a, holder, handle, pack } = fixture(true);
  const setups = [];
  a.onModel(o => setups.push(o));
  const low = { name: 'low', type: 'model', opts: {} };
  low.load = { owner: low, type: 'model', users: 0, settled: true, value: { scene: new T.Mesh(), animations: [] } };
  a.entries.set('low', low);
  a.entries.get('block').opts.lods = ['low'];
  a._bare = async () => a._copy(low);
  const lod = await buildModel(e, holder, { position: new T.Vector3(), ground: false, lod: [10] }, 'block', {});
  e.scene.add(lod);
  const full = lod.levels[0].object;
  assert.equal(low.load.users, 1);
  await reloadAssets(e, pack(() => new T.Group().add(new T.Mesh(), new T.Mesh())));
  assert.equal(lod.levels[0].object, full);
  assert.equal(full.children.length, 2);
  assert.equal(lod.levels.length, 1);
  assert.equal(low.load.users, 0);
  assert.equal(setups.length, 2);
  assert.ok(setups.every(o => o === lod));
  unbuildModel(e, lod); handle.remove(); await tick(); a.dispose();
});

for (const direct of [true, false]) test('same-count edit updates frozen pivots and static rays: ' + (direct ? 'direct' : 'content'), async () => {
  const { a, e, make, pack, handle } = fixture(false);
  const seen = [];
  e.rays = { addStatic(root) {
    seen.push(firstMesh(root).getWorldPosition(new T.Vector3()).x);
    return { remove() {} };
  } };
  const group = x => {
    const pivot = new T.Group(), socket = new T.Object3D();
    pivot.position.x = x;
    socket.position.y = x;
    const child = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    child.position.z = x;
    return new T.Group().add(pivot.add(child), socket);
  };
  await reloadAssets(e, pack(() => group(1)));
  const root = direct ? await a.model('block', { static: true }) : await make();
  root.position.x = 7;
  const mesh = firstMesh(root), paint = new T.MeshStandardMaterial();
  mesh.material = paint;
  mesh.rotation.y = 0.75;
  const extra = new T.Group();
  root.children[1].add(extra);
  e.scene.add(root);
  freezeContent(root);
  await reloadAssets(e, pack(() => group(3)));
  assert.equal(firstMesh(root), mesh);
  assert.equal(mesh.getWorldPosition(new T.Vector3()).x, 10);
  assert.equal(mesh.position.z, 3);
  assert.equal(mesh.rotation.y, 0.75);
  assert.equal(mesh.material, paint);
  assert.equal(extra.getWorldPosition(new T.Vector3()).y, 3);
  assert.equal(FROZEN.has(root), true);
  assert.equal(mesh.matrixAutoUpdate, false);
  assert.deepEqual(seen, [1, 10]);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose(); paint.dispose();
});

test('authored and project manual matrices remain separate', async () => {
  const { a, e, make, pack, handle } = fixture(false);
  const group = x => {
    const one = new T.Mesh(), two = new T.Mesh();
    one.matrixAutoUpdate = false;
    one.matrix.makeTranslation(x, 0, 0);
    two.position.x = x;
    return new T.Group().add(one, two);
  };
  await reloadAssets(e, pack(() => group(1)));
  const root = await make();
  e.scene.add(root);
  const [one, two] = root.children;
  two.matrixAutoUpdate = false;
  two.matrix.makeTranslation(42, 0, 0);
  await reloadAssets(e, pack(() => group(3)));
  assert.equal(one.matrix.elements[12], 3);
  assert.equal(two.matrix.elements[12], 42);
  assert.equal(two.matrixAutoUpdate, false);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
});

test('a new nested pivot with unchanged draw count updates the model in place', async () => {
  const { a, e, make, pack, handle } = fixture(true);
  const root = await make(), extra = new T.Group();
  root.add(extra); e.scene.add(root);
  root.position.x = 7;
  await reloadAssets(e, pack(() => {
    const pivot = new T.Group(), mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    pivot.position.x = 3; pivot.rotation.z = Math.PI / 2; mesh.position.y = 1;
    return new T.Group().add(pivot.add(mesh));
  }));
  assert.ok(Math.abs(firstMesh(root).getWorldPosition(new T.Vector3()).x - 9) < 1e-7);
  assert.equal(extra.parent, root);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
});

for (const nested of [false, true]) test('adopted level retains borrowed paint only while its original meshes survive: nested=' + nested, async () => {
  const { a, e, handle } = fixture(false);
  const meshGroup = () => new T.Group().add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial()));
  const pack = build => ({ name: 'tower', models: {
    full: { cache: false, build: meshGroup, lods: ['low'] },
    low: { cache: false, build },
  } });
  a.manifest(pack(meshGroup));
  const lod = await a.lod('full', { distances: [10] });
  const low = lod.levels[1].object, paint = firstMesh(low).material;
  const full = a.entries.get('full').load;
  lod.removeLevel(10);
  e.scene.add(low);
  a.dropCopy(lod);
  assert.equal(full.users, 1);
  await reloadAssets(e, pack(() => nested ? new T.Group().add(meshGroup()) : meshGroup()));
  assert.equal(firstMesh(low).material === paint, !nested);
  assert.equal(full.users, nested ? 0 : 1);
  low.removeFromParent(); a.dropCopy(low);
  assert.equal(full.users, 0);
  handle.remove(); await tick(); a.dispose();
});

for (const underExtra of [false, true]) test('authored slot follows its mesh across project reparenting: extra=' + underExtra, async () => {
  const { a, e, make, pack, handle } = fixture(false);
  const model = x => {
    const left = new T.Mesh(), right = new T.Mesh();
    left.position.x = x;
    right.position.x = 2 * x;
    return new T.Group().add(new T.Group().add(left), new T.Group().add(right));
  };
  await reloadAssets(e, pack(() => model(0)));
  const root = await make(), extra = new T.Group();
  const [left, right] = root.children, moved = right.children[0];
  root.add(extra); e.scene.add(root);
  (underExtra ? extra : left).add(moved);
  await reloadAssets(e, pack(() => model(3)));
  assert.equal(moved.position.x, 6);
  assert.equal(left.children[0].position.x, 3);
  await reloadAssets(e, pack(() => new T.Mesh()));
  assert.equal(extra.parent, root);
  assert.equal(extra.children.length, 0);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
});

test('manual drawable pose belongs to the placement alone', async () => {
  const { a, e, pack, handle } = fixture(false);
  await reloadAssets(e, pack(() => {
    const mesh = new T.Mesh();
    mesh.matrixAutoUpdate = false;
    mesh.matrix.makeTranslation(7, 0, 0);
    return mesh;
  }));
  const root = await a.model('block'), mesh = firstMesh(root);
  mesh.position.x = 2;
  assert.equal(mesh.getWorldPosition(new T.Vector3()).x, 9);
  a.dropCopy(root); handle.remove(); await tick(); a.dispose();
});

for (const visible of [true, false]) test('adopted content lod material survives away from wrapper: ' + visible, async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  const pack = build => ({ name: 'tower', models: {
    full: { cache: false, build, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  a.manifest(pack(mesh));
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  const low = lod.levels[1].object, paint = firstMesh(low).material;
  let freed = 0;
  paint.addEventListener('dispose', () => freed++);
  lod.removeLevel(10);
  (visible ? e.scene : new T.Group()).add(low);
  unbuildModel(e, lod);
  await reloadAssets(e, pack(() => mesh()));
  handle.remove(); await tick();
  assert.equal(firstMesh(low).material === paint, !visible);
  assert.equal(freed, visible ? 1 : 0);
  low.removeFromParent(); a.dropCopy(low); await tick();
  assert.equal(freed, 1);
  a.dispose();
});

test('adopted content level keeps the file load through wrapper teardown', async () => {
  const { a, e, holder, handle } = fixture(false);
  const scene = new T.Group().add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial()));
  const ent = { name: 'tower', type: 'model', opts: { lods: ['block'] } };
  const load = ent.load = { owner: ent, type: 'model', users: 0, settled: true, value: { scene, animations: [] } };
  a.entries.set('tower', ent);
  const bare = a._bare.bind(a);
  a._bare = async (name, ...args) => name === 'tower' ? a._copy(ent) : bare(name, ...args);
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'tower', {});
  const low = lod.levels[1].object;
  lod.removeLevel(10);
  new T.Group().add(low);
  handle.remove(); await tick();
  assert.equal(load.users, 1);
  let disposed = 0;
  firstMesh(scene).material.addEventListener('dispose', () => disposed++);
  a.release('tower');
  unbuildModel(e, lod);
  assert.equal(disposed, 0);
  assert.equal(load.users, 1);
  a.dropCopy(low);
  assert.equal(load.users, 0);
  assert.equal(disposed, 1);
  a.dispose();
});

for (const visible of [false, true]) test('content LOD clone retains its own generation, visible: ' + visible, async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  const pack = build => ({ name: 'tower', models: {
    full: { cache: false, build, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  a.manifest(pack(mesh));
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  lod.userData.custom = { flag: 3 };
  const middle = lod.clone(), low = middle.clone(), paint = firstMesh(low).material;
  a.dropCopy(middle);
  assert.deepEqual(low.userData.custom, { flag: 3 });
  assert.notEqual(low.userData.custom, lod.userData.custom);
  let freed = 0;
  paint.addEventListener('dispose', () => freed++);
  (visible ? e.scene : new T.Group()).add(low);
  unbuildModel(e, lod);
  await reloadAssets(e, pack(() => mesh()));
  handle.remove(); await tick();
  assert.equal(firstMesh(low).material === paint, !visible);
  assert.equal(freed, visible ? 1 : 0);
  low.removeFromParent(); a.dropCopy(low); await tick();
  assert.equal(freed, 1);
  a.dispose();
});

test('file content LOD clone transfers paint independently of the original wrapper', async () => {
  const { a, e, holder, handle } = fixture(false);
  const scene = new T.Group().add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial()));
  const ent = { name: 'tower', type: 'model', opts: { lods: ['block'] } };
  const load = ent.load = { owner: ent, type: 'model', users: 0, settled: true, value: { scene, animations: [] } };
  a.entries.set('tower', ent);
  const bare = a._bare.bind(a);
  a._bare = async (name, ...args) => name === 'tower' ? a._copy(ent) : bare(name, ...args);
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'tower', {});
  const copy = lod.clone(), low = copy.levels[1].object;
  unbuildModel(e, lod);
  copy.removeLevel(10);
  new T.Group().add(low);
  handle.remove(); await tick();
  assert.equal(load.users, 1);
  a.dropCopy(copy);
  assert.equal(load.users, 1);
  a.dropCopy(low);
  assert.equal(load.users, 0);
  a.dispose();
});

for (const clone of [false, true]) test('reparented full keeps its content generation: clone=' + clone, async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  const pack = build => ({ name: 'tower', models: {
    full: { cache: false, build, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  a.manifest(pack(mesh));
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  const owner = clone ? lod.clone() : lod, full = owner.levels[0].object, paint = firstMesh(full).material;
  let freed = 0;
  paint.addEventListener('dispose', () => freed++);
  owner.removeLevel(0);
  new T.Group().add(full);
  if (clone) a.dropCopy(owner);
  unbuildModel(e, lod);
  await reloadAssets(e, pack(() => mesh()));
  handle.remove(); await tick();
  assert.equal(freed, 0);
  full.removeFromParent(); a.dropCopy(full); await tick();
  assert.equal(freed, 1);
  a.dispose();
});

test('a detached full level releases its nested copies when the wrapper leaves', async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  a.manifest({ name: 'tower', models: {
    full: { cache: false, build: mesh, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  const full = lod.levels[0].object;
  full.add(await a.model('block'));
  const load = a.entries.get('block').load;
  lod.removeLevel(0);
  unbuildModel(e, lod);
  assert.equal(load.users, 0);
  handle.remove(); await tick(); a.dispose();
});

for (const direct of [false, true]) test('successive material edits split and merge authored slots: direct=' + direct, async () => {
  const { a, e, pack, handle, make } = fixture(false);
  const group = materials => () => new T.Mesh(new T.BoxGeometry(), materials);
  const setup = new T.MeshBasicMaterial();
  await reloadAssets(e, pack(group(setup)));
  const root = direct ? await a.model('block') : await make();
  e.scene.add(root);
  const mesh = firstMesh(root);
  let split;
  a._swapHooks = new Set([({ material }) => { split ??= material.has(setup); }]);
  const two = [setup.clone(), setup.clone()], three = [...two, setup.clone()];
  await reloadAssets(e, pack(group(two)));
  assert.equal(mesh.material.length, 2);
  await reloadAssets(e, pack(group(three)));
  assert.equal(mesh.material.length, 3);
  const single = setup.clone();
  await reloadAssets(e, pack(group(single)));
  assert.equal(mesh.material === single, true);
  assert.equal(split, false);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
});

for (const clone of [false, true]) test('reparented full returned before its wrapper: clone=' + clone, async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  const pack = build => ({ name: 'tower', models: {
    full: { cache: false, build, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  a.manifest(pack(mesh));
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  const owner = clone ? lod.clone() : lod, full = owner.levels[0].object, paint = firstMesh(full).material;
  let freed = 0;
  paint.addEventListener('dispose', () => freed++);
  owner.removeLevel(0);
  new T.Group().add(full);
  a.dropCopy(full);
  if (clone) a.dropCopy(owner);
  unbuildModel(e, lod);
  await reloadAssets(e, pack(() => mesh()));
  handle.remove(); await tick();

  assert.equal(freed, 1);
  a.dispose();
});

for (const direct of [false, true]) test('resize with a local material override: direct=' + direct, async () => {
  const { a, e, pack, handle, make } = fixture(false);
  const group = materials => () => new T.Mesh(new T.BoxGeometry(), materials);
  const setup = new T.MeshBasicMaterial();
  await reloadAssets(e, pack(group(setup)));
  const root = direct ? await a.model('block') : await make();
  e.scene.add(root);
  const mesh = firstMesh(root);
  let split;
  a._swapHooks = new Set([({ material }) => { split ??= material.has(setup); }]);
  const two = [setup.clone(), setup.clone()], three = [...two, setup.clone()];
  await reloadAssets(e, pack(group(two)));
  assert.equal(mesh.material.length, 2);
  const local = setup.clone();
  mesh.material[0] = local;
  await reloadAssets(e, pack(group(three)));
  assert.equal(mesh.material.length, 3);
  const single = setup.clone();
  await reloadAssets(e, pack(group(single)));
  assert.equal(mesh.material === local, true); local.dispose();
  assert.equal(split, false);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
});

for (const index of [0, 1]) test('dropping a LOD under a former level preserves the enclosing tree: ' + index, async () => {
  const { a, e, holder, handle } = fixture(false);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  a.manifest({ name: 'tower', models: {
    full: { cache: false, build: mesh, lods: ['low'] },
    low: { cache: false, build: mesh },
  } });
  const lod = await buildModel(e, holder, { lod: [10], ground: false, position: new T.Vector3() }, 'full', {});
  const level = lod.levels[index].object, parent = new T.Group();
  lod.removeLevel(index * 10);
  level.add(parent, await a.model('block'));
  parent.add(lod);
  const load = a.entries.get('block').load;
  const lease = lod.userData.lease;
  a.dropCopy(lod);
  if (!index) assert.equal(level.userData.lease, lease);
  assert.equal(load.users, 1);
  lod.removeFromParent();
  a.dropCopy(level);
  assert.equal(level.userData.lease, undefined);
  assert.equal(load.users, 0);
  handle.remove(); await tick(); a.dispose();
});

for (const direct of [true, false]) test('structural reload retains a nested independent model: direct=' + direct, async () => {
  const { a, e, pack, make, handle } = fixture(true);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  await reloadAssets(e, pack(() => {
    const pivot = new T.Group();
    pivot.scale.set(2, 3, 4);
    const part = mesh();
    part.rotation.y = 0.45;
    part.position.x = 2;
    return new T.Group().add(pivot.add(part));
  }));
  a.manifest({ name: 'attachment', models: { addon: { cache: false, build: mesh } } });
  const root = direct ? await a.model('block') : await make();
  e.scene.add(root);
  const extra = await a.model('addon');
  root.position.z = 7;
  extra.position.x = 3;
  const socket = firstMesh(root);
  socket.add(extra);
  root.updateMatrixWorld(true);
  const pose = extra.matrixWorld.clone();
  const load = a.entries.get('addon').load;
  assert.equal(load.users, 1);
  await reloadAssets(e, pack(() => new T.Group().add(mesh(), mesh())));
  assert.equal(load.users, 1);
  assert.ok(root.getObjectById(extra.id) === extra);
  assert.ok(!root.getObjectById(socket.id));
  assert.ok(firstMesh(root) !== firstMesh(extra));
  root.updateMatrixWorld(true);
  assert.ok(extra.matrixWorld.elements.every((x, i) => Math.abs(x - pose.elements[i]) < 1e-9));
  assert.equal(extra.position.x, 3);
  await reloadAssets(e, pack(() => new T.Group().add(mesh())));
  assert.ok(firstMesh(root) !== firstMesh(extra));
  assert.equal(load.users, 1);
  assert.ok(root.getObjectById(extra.id) === extra);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  assert.equal(load.users, 0);
  handle.remove(); await tick(); a.dispose();
});

test('LOD metadata selects new levels without rebuilding the full model or breaking existing copies', async () => {
  const { a, e, handle } = fixture(false);
  let builds = 0;
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  const build = () => { builds++; return mesh(); };
  const pack = lods => ({ name: 'tower', models: {
    full: Object.freeze({ cache: false, build, lods }),
    low: { cache: false, build: mesh }, far: { cache: false, build: mesh },
  } });
  a.manifest(pack(['low']));
  const before = await a.lod('full');
  await reloadAssets(e, pack(['far']));
  const after = await a.lod('full');
  assert.equal(builds, 1);
  assert.equal(a.entries.get('far').users, 1);
  assert.equal(a.entries.get('low').users, 1);
  a.dropCopy(before); a.dropCopy(after);
  assert.equal(a.entries.get('far').users, 0);
  assert.equal(a.entries.get('low').users, 0);
  handle.remove(); a.dispose();
});

test('preload edits change trim eligibility without rebuilding the cached model', async () => {
  const { a, e, handle } = fixture(false);
  let builds = 0;
  const build = () => { builds++; return new T.Group(); };
  const pack = preload => ({ name: 'props', models: { prop: Object.freeze({ build, cache: false, preload }) } });
  a.manifest(pack(false));
  a.dropCopy(await a.model('prop'));
  await reloadAssets(e, pack(true));
  assert.ok(!a.trim().includes('prop'));
  await reloadAssets(e, pack(false));
  assert.ok(a.trim().includes('prop'));
  assert.equal(builds, 1);
  handle.remove(); a.dispose();
});
