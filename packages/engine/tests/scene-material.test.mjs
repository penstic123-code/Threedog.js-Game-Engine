import test from 'node:test';
import assert from 'node:assert/strict';
import { InstancedMesh, Mesh, MeshBasicMaterial, MeshStandardMaterial, Scene } from 'three/webgpu';
import { sceneVisitor } from '../core/scene/sceneDelta.js';
import { threePatches } from '../core/scene/threePatches.js';

const descriptor = o => Object.getOwnPropertyDescriptor(o, 'material');

test('scene tracking keeps one material accessor for new meshes, with independent storage', () => {
  const scene = new Scene(), log = [];
  const old = new Mesh(), a = new MeshBasicMaterial(), b = new MeshStandardMaterial();
  const view = sceneVisitor(scene, {
    enter(o) { if (o.isMesh) log.push(['+', o, o.material]); },
    leave(o) { if (o.isMesh) log.push(['-', o, o.material]); },
  });
  try {
    const x = new Mesh(old.geometry, a), y = x.clone();
    const z = new InstancedMesh(old.geometry, b, 3);
    const shape = descriptor(x);
    scene.add(old, x, y, z);
    view.sync();
    assert.equal(log.length, 4);
    assert.equal(typeof shape.get, 'function', 'install once at construction, no data-to-accessor conversion on entry');
    for (const o of [x, y, z]) {
      assert.deepEqual(descriptor(o), shape);
      assert.ok(Object.keys(o).includes('material'));
    }
    log.length = 0;
    x.material = a;
    assert.equal(log.length, 0);
    x.material = b;
    assert.deepEqual(log, [['-', x, a]]);
    assert.equal(y.material, a);
    x.material = [a, b];
    view.sync();
    assert.deepEqual(log, [['-', x, a], ['+', x, x.material]]);
    scene.remove(x);
    x.material = b;
    scene.add(x);
    view.sync();
    assert.deepEqual(log.at(-1), ['+', x, b]);
    assert.equal(view.walks, 1);
    log.length = 0;
    const previous = old.material;
    old.material = b;
    view.sync();
    assert.deepEqual(log, [['-', old, previous], ['+', old, b]]);
  } finally { view.remove(); }
});

test('a library material accessor still runs and is not confused with the shared one', () => {
  class Derived extends Mesh {
    get material() { return this.actual; }
    set material(value) { this.actual = value.clone(); }
  }
  const scene = new Scene(), log = [];
  const v = sceneVisitor(scene, { enter(o) { if (o.isMesh) log.push(o.material); } });
  try {
    const o = new Derived(), a = o.material;
    scene.add(o);
    v.sync();
    o.material = a;
    v.sync();
    assert.notEqual(o.material, a);
    assert.deepEqual(log, [a, o.material]);
  } finally { v.remove(); }
});

test('turning off material tracking restores plain construction without disconnecting existing meshes', () => {
  const scene = new Scene(), log = [];
  const v = sceneVisitor(scene, { enter(o) { if (o.isMesh) log.push(o); } });
  try {
    const first = new Mesh();
    scene.add(first);
    v.sync();
    threePatches.off('mesh-material-accessor');
    const second = new Mesh();
    scene.add(second);
    v.sync();
    assert.equal(descriptor(second).value, second.material);
    log.length = 0;
    second.material = first.material;
    first.material = new MeshBasicMaterial();
    v.sync();
    assert.deepEqual(log, [first]);
  } finally { v.remove(); }
});
