import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Group, InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3 } from 'three/webgpu';
import { viewForward } from '../core/scene/cameras.js';
import { Rays } from '../core/scene/Rays.js';
import { Batching } from '../core/stream/Batching.js';
import { buildJob } from '../core/stream/buildJob.js';
import { freezeContent } from '../render/staticGeometry.js';

test('top-down controls track the screen-up direction of a parented camera', () => {
  const camera = new PerspectiveCamera(), pivot = new Group();
  pivot.add(camera);
  camera.rotation.x = -Math.PI / 2;
  pivot.rotation.y = Math.PI / 2;
  const { x, z } = viewForward(camera);
  assert.ok(Math.abs(x + 1) < 1e-6 && Math.abs(z) < 1e-6);
});

test('a nested cast in another engine cannot change the outer provider ray', () => {
  const scene = new Scene(), box = new Mesh(new BoxGeometry());
  scene.add(box);
  const rays = new Rays({ scene, time: { tick: 0 } }), other = new Rays({ scene: new Scene(), time: { tick: 0 } });
  rays.addStatic(box);
  let seen;
  rays.addProvider((o, d) => { seen = [o.toArray(), d.toArray()]; }, { static: true });
  rays.cast([0, 0, 2], [0, 0, -1], { filter() { other.cast([2, 0, 0], [-1, 0, 0]); return false; } });
  rays.dispose();
  assert.deepEqual(seen, [[0, 0, 2], [0, 0, -1]]);
});

test('ray providers can unregister or register while casting', () => {
  const rays = new Rays({ scene: new Scene(), time: { tick: 0 } }), seen = [];
  const once = rays.addProvider(() => {
    seen.push('first');
    once.remove(); skip.remove();
    rays.addProvider(() => { seen.push('new'); });
  });
  const skip = rays.addProvider(() => { seen.push('removed'); });
  rays.addProvider(() => { seen.push('last'); });
  const cast = () => rays.cast([0, 0, 2], [0, 0, -1], { targets: 'all' });
  cast();
  assert.deepEqual(seen, ['first', 'last']);
  cast();
  assert.deepEqual(seen, ['first', 'last', 'last', 'new']);
});

for (const late of [false, true]) test('failed async preparation returns its unattached result exactly once, late=' + late, async () => {
  const item = {}, error = Error('prepare failed'), released = [], failures = [];
  const engine = { phase: 'running', _runtime: {}, gfx: { prepareStep: () => Promise.reject(error) } };
  buildJob(engine, {
    now: true, build: () => item, done: () => assert.fail('attached a failed build'),
    dispose: (obj, gone) => released.push([obj, gone]), fail: err => failures.push(err),
  });
  if (late) engine.phase = 'disposed';
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, [[item, late]]);
  assert.deepEqual(failures, late ? [] : [error]);
});

function fixture() {
  return { scene: new Scene(), gfx: { occlusion: { watch() {} } } };
}

for (const native of [false, true]) for (const frozen of [false, true]) {
  test('placement follows ' + (frozen ? 'an explicitly updated frozen group' : 'a mutable pivot') + ', Native=' + native, () => {
    const e = fixture(), scene = e.scene;
    e.renderer = { backend: { isWebGPUBackend: true, isNativeBackend: native } };
    scene.matrixAutoUpdate = false;
    const b = new Batching(e, { minCount: 2 });
    const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
    const a = new Mesh(geometry, material), other = new Mesh(geometry, material);
    a.castShadow = other.castShadow = true;
    const root = frozen ? new Group().add(a, other) : a;
    root.scale.x = 2;
    root.userData.batch = other.userData.batch = true;
    if (frozen) freezeContent(root);
    else scene.add(other);
    scene.add(root);
    const check = x => {
      b.update(); scene.updateMatrixWorld();
      const [slot] = b.of(a);
      assert.ok(slot && slot.mesh.castShadow && b.item(slot.mesh, slot.index) === root);
      const matrix = new Matrix4();
      slot.mesh.getMatrixAt(slot.index, matrix);
      matrix.premultiply(slot.mesh.matrixWorld);
      assert.equal(a.matrixWorld.elements[12], x);
      assert.equal(matrix.elements[12], x);
      return slot.mesh.instanceMatrix.version;
    };
    try {
      check(0);
      if (frozen) {
        root.position.x = 12;
        check(0); // TRS alone does not change a frozen matrix.
        root.updateMatrix();
        check(12);
        root.matrix.makeTranslation(7, 0, 0);
        root.updateMatrixWorld(true); // a pick or another view consumed the dirty flag
        check(7);
      } else {
        root.pivot = new Vector3(10, 0, 0);
        check(-10);
        root.pivot.x = 4;
        check(-4);
        root.pivot = null;
        check(0);
      }
      scene.position.x = 30;
      scene.updateMatrix();
      const x = frozen ? 37 : 30;
      const version = check(x);
      assert.equal(check(x), version, 'steady frames leave instance buffers alone');
      b.enabled = false;
      assert.equal(a.layers.mask, 1);
      assert.equal(b.of(a).length, 0);
      b.enabled = true;
      check(x);
    } finally {
      b.dispose(); scene.clear(); geometry.dispose(); material.dispose();
    }
  });
}

for (const native of [false, true]) test('a manual world matrix owns its branch until refreshed, Native=' + native, () => {
  const e = fixture(), root = new Group(), branch = new Group();
  e.renderer = { backend: { isWebGPUBackend: true, isNativeBackend: native } };
  const b = new Batching(e, { minCount: 2 });
  const g = new BoxGeometry(), mat = new MeshBasicMaterial();
  const [a, c, x, y] = Array.from({ length: 4 }, () => new Mesh(g, mat));
  root.userData.batch = true;
  root.add(a, c, branch);
  branch.matrixWorldAutoUpdate = false;
  branch.matrixWorld.makeTranslation(8, 0, 0);
  branch.add(x, y);
  e.scene.add(root);
  const check = (n, worldX) => {
    b.update(); e.scene.updateMatrixWorld();
    assert.equal(x.matrixWorld.elements[12], worldX);
    assert.equal(b.stats.instances, n);
    assert.equal(!!x.userData.batched, n === 4);
    if (n === 4) {
      const [{ mesh, index }] = b.of(x);
      assert.equal(mesh.instanceMatrix.array[index * 16 + 12], worldX);
    } else assert.equal(x.layers.mask, 1);
  };
  try {
    check(2, 8);
    branch.matrixWorldAutoUpdate = true;
    branch.position.x = 5;
    b.refresh(root);
    check(4, 5);
    branch.matrixWorldAutoUpdate = false;
    branch.matrixWorld.makeTranslation(22, 0, 0);
    check(2, 22);
    branch.matrixWorldAutoUpdate = true;
    b.refresh(root);
    check(4, 5);
    root.matrixWorldAutoUpdate = false;
    root.matrixWorld.makeTranslation(30, 0, 0);
    check(0, 35);
    root.matrixWorldAutoUpdate = true;
    b.refresh(root);
    check(4, 5);
  } finally {
    b.dispose(); e.scene.clear(); g.dispose(); mat.dispose();
  }
});

test('a frozen placement attaches under a moved scene without repeating its world walk', () => {
  const e = fixture(), b = new Batching(e), root = new Group();
  const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
  e.scene.matrixAutoUpdate = false;
  e.scene.position.x = 24;
  e.scene.updateMatrix();
  e.scene.updateMatrixWorld();
  for (let i = 0; i < 600; i++) root.add(new Mesh(geometry, material));
  freezeContent(root);
  e.scene.add(root);
  try {
    b.update(); e.scene.updateMatrixWorld();
    const [{ mesh }] = b.of(root.children[0]);
    assert.equal(mesh.matrixWorld.elements[12], 24);
    const version = mesh.instanceMatrix.version;
    let visits = 0;
    const last = root.children.at(-1), original = last.updateMatrixWorld;
    last.updateMatrixWorld = function(force) { visits++; return original.call(this, force); };
    for (let i = 0; i < 4; i++) { b.update(); e.scene.updateMatrixWorld(); }
    assert.equal(visits, 0);
    assert.equal(mesh.instanceMatrix.version, version);
    root.matrix.makeTranslation(3, 0, 0);
    root.matrixWorldNeedsUpdate = true;
    b.update(); e.scene.updateMatrixWorld();
    assert.equal(visits, 1);
    assert.equal(last.matrixWorld.elements[12], 27);
    assert.equal(mesh.instanceMatrix.array[b.of(last)[0].index * 16 + 12], 3);
    root.matrixWorldAutoUpdate = false;
    root.matrixWorld.makeTranslation(11, 0, 0);
    root.updateMatrixWorld(true);
    b.update();
    assert.equal(b.stats.instances, 0, 'a root-wide opt-out must not wait for the part sweep');
    assert.equal(last.matrixWorld.elements[12], 11);
  } finally {
    b.dispose(); e.scene.clear(); geometry.dispose(); material.dispose();
  }
});

test('a frozen mesh hidden and shown between two verification visits rejoins its batch', () => {
  const engine = fixture(), batching = new Batching(engine);
  const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
  for (let i = 0; i < 600; i++) {
    const m = new Mesh(geometry, material);
    engine.scene.add(m);
    freezeContent(m);
  }
  const first = engine.scene.children[0];
  batching.update();
  assert.equal(first.userData.batched, true);
  first.visible = false;
  batching.update();
  assert.equal(first.userData.batched, undefined);
  first.visible = true;
  for (let i = 0; i < 4; i++) batching.update();
  assert.equal(first.userData.batched, true);
  batching.dispose();
  engine.scene.clear();
});

test('disabled batching does not retain refreshed roots after removal', () => {
  const engine = fixture(), batching = new Batching(engine, false), obj = new Group();
  engine.scene.add(obj);
  batching.refresh(obj);
  obj.removeFromParent();
  assert.equal(batching.incoming.size, 0);
});

test('invalid batch dimensions fail on configuration', () => {
  for (const opts of [{ minCount: -1 }, { minCount: 1.5 }, { cell: Infinity }, { cell: 0 }]) {
    assert.throws(() => new Batching(fixture(), opts), { code: 'batching-option' });
  }
});

test('batch hints only discuss Native merging on the Native renderer', () => {
  const engine = fixture(), batching = new Batching(engine);
  batching._hintKey = 'mesh';
  batching.plain.set('mesh', { n: 8, name: 'house' });
  for (const native of [false, true]) {
    engine.renderer = { backend: { isWebGPUBackend: true, isNativeBackend: native } };
    assert.equal(batching.stats.hint.includes('Native'), native);
    assert.match(batching.stats.hint, /userData.batch/);
  }
});

test('placement preserves individual visibility predicates, HLOD ownership and ordered branches', () => {
  const e = fixture(), b = new Batching(e, { minCount: 2 });
  const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
  const root = new Group(), ordered = new Group();
  root.userData.batch = true;
  const [a, c, layers, bounds, late, part] = Array.from({ length: 6 }, () => new Mesh(geometry, material));
  layers.layers.test = () => false;
  bounds.intersectsFrustum = () => false;
  ordered.renderOrder = 5;
  ordered.add(part);
  root.add(a, c, layers, bounds, late, ordered);
  e.scene.add(root);
  b.update();
  assert.deepEqual([a, c, layers, bounds, late, part].map(o => !!o.userData.batched), [true, true, false, false, true, false]);
  late.userData.hlod = true;
  a.layers.test = () => false;
  b.update();
  assert.equal(b.stats.instances, 1);
  assert.equal(c.userData.batched, true);
  assert.equal(a.layers.mask, 1);
  assert.equal(a.layers.test(c.layers), false);
  assert.equal(late.userData.batched, undefined);
  b.dispose();
});

test('pending placements recheck custom culling before promotion, ray-only hints leave Web unchanged', () => {
  const e = fixture(), b = new Batching(e, { minCount: 2 });
  const g = new BoxGeometry(), m = new MeshBasicMaterial();
  const add = () => {
    const o = new Mesh(g, m);
    o.userData.batch = true;
    e.scene.add(o);
    return o;
  };
  const first = add();
  b.update();
  first.intersectsFrustum = () => false;
  const second = add();
  second.userData.raytrace = false;
  b.update();
  assert.equal(b.stats.instances, 0);
  const third = add();
  b.update();
  assert.equal(b.stats.instances, 2);
  third.intersectsFrustum = () => false;
  b.update();
  assert.equal(third.userData.batched, undefined);
  assert.equal(second.userData.batched, true);
  b.dispose();
});

test('placement never replaces a mesh with its own draw count, indirect draw or instance stream', () => {
  const e = fixture(), b = new Batching(e, { minCount: 2 });
  const root = new Group(), material = new MeshBasicMaterial();
  root.userData.batch = true;
  const pair = g => {
    const meshes = [new Mesh(g, material), new Mesh(g, material)];
    root.add(...meshes);
    return meshes;
  };
  const normal = pair(new BoxGeometry());
  for (const m of pair(new BoxGeometry())) m.count = 0;
  pair(new BoxGeometry().setIndirect({}));
  pair(new BoxGeometry().setAttribute('gain', new InstancedBufferAttribute(new Float32Array([1]), 1)));
  pair(new InstancedBufferGeometry().copy(new BoxGeometry()));
  e.scene.add(root);
  b.update();
  assert.equal(b.stats.instances, 2);
  normal[0].geometry.setAttribute('newInput', new InstancedBufferAttribute(new Float32Array([1]), 1));
  b.update();
  assert.equal(b.stats.instances, 0);
  b.dispose();
});
