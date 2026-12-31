// Compare every bit of the affine transforms with upstream Object3D,
// including dirty propagation through manual and invisible parents.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { threePatches } = await import('../../engine/core/scene/threePatches.js');
const camera = new T.PerspectiveCamera(48, 1, .1, 50);
camera.position.z = 9;
const scene = new T.Scene(), root = new T.Group();
scene.add(root);
const geo = new T.BoxGeometry(.33, .4, .6), mat = new T.MeshBasicMaterial({ color: 0xeea030 });
const list = [scene, root];
for (let i = 0; i < 96; i++) {
  const m = i < 24 ? new T.Group() : new T.Mesh(geo, mat);
  m.position.set(Math.sin(i) * .25, Math.cos(i * .3), (i % 4) * .1);
  m.rotation.set(i * .13, .3, -.74);
  m.scale.set(i % 5 === 0 ? -1 : .92, 1.3, .63);
  if (i % 4 === 1) m.pivot = new T.Vector3(.3, -.1, .2);
  if (i % 6 === 0) { m.updateMatrix(); m.matrixAutoUpdate = false; m.matrix.elements[2] = .12; }
  if (i % 7 === 0) { m.matrixWorldAutoUpdate = false; m.matrixWorld.makeTranslation(i / 30, .3, .2); }
  if (i === 4) m.visible = false;
  list[Math.floor(i / 4) + 1].add(m);
  list.push(m);
}
// A scene often owns its camera. A scaled parent must not scale the view,
// and the two standard skin bind modes have different inverse matrices.
const nestedCamera = new T.PerspectiveCamera();
nestedCamera.position.set(2, -1, 5);
root.scale.set(1.5, 1.3, .6);
root.add(nestedCamera);
for (const mode of [T.AttachedBindMode, T.DetachedBindMode]) {
  const skin = new T.SkinnedMesh(geo, mat);
  skin.visible = false; // only the world pass needs to see this skeleton
  skin.bindMode = mode;
  skin.bindMatrix.makeTranslation(2, 4, 7);
  skin.position.set(.2, .4, 1);
  skin.add(new T.Bone());
  root.add(skin);
}
const reference = scene.clone(true);
const pairs = [];
function pair(a, b) {
  pairs.push([a, b]);
  for (let i = 0; i < a.children.length; i++) pair(a.children[i], b.children[i]);
}
pair(scene, reference);
const original = scene.updateMatrixWorld;
let calls = 0, worlds = 0, hooks = 0;
const world = native.sceneWorld;
native.sceneWorld = (...args) => { worlds++; return world(...args); };
scene.onBeforeRender = () => {
  hooks++;
  assert.equal(scene.updateMatrixWorld, original, 'no replacement method visible to project callbacks');
};
const r = await new NativeRenderer({ width: 128, height: 128 }).init();
function render() { r.beginFrame(); r.render(scene, camera); r.readPixels(); }
try {
  for (let f = 0; f < 9; ++f) {
    for (const start of [scene, reference]) {
      start.matrixAutoUpdate = f < 4;
      start.children[0].rotation.x = f / 9;
      if (f === 4) start.children[0].matrixAutoUpdate = false;
      if (f >= 4) {
        const o = start.children[0].children[0];
        o.matrixWorld.elements[12] += .1;
        o.matrixWorldNeedsUpdate = f === 5;
        if (f === 6) start.children[0].children.reverse();
      }
    }
    reference.updateMatrixWorld();
    render();
    // On 7 and 8 the rotated parent is manual. Its first child after
    // reverse() is automatic, so writing its world is undone, not synced.
    assert.equal(worlds, Math.min(f + 1, 7), 'only input or topology changes reach the native hierarchy');
    const snapshot = r.frame.describe(true).scene;
    assert.equal(snapshot.worldUpdates, 1, 'native world adapter owns all nine updates');
    if (f > 6) assert.equal(snapshot.resident.transforms, 0);
    for (const [a, b] of pairs) {
      assert.deepEqual(a.matrix.elements, b.matrix.elements);
      assert.deepEqual(a.matrixWorld.elements, b.matrixWorld.elements);
      if (a.isCamera) assert.deepEqual(a.matrixWorldInverse.elements, b.matrixWorldInverse.elements);
      if (a.isSkinnedMesh) assert.deepEqual(a.bindMatrixInverse.elements, b.bindMatrixInverse.elements);
      assert.equal(a.matrixWorldNeedsUpdate, b.matrixWorldNeedsUpdate);
    }
  }
  assert.equal(hooks, 9);
  // Restore automatic updates and warm a static tree. Edits to the
  // public matrices must never become edits to the retained C++ cache.
  for (const start of [scene, reference]) {
    start.matrixAutoUpdate = start.children[0].matrixAutoUpdate = true;
  }
  reference.updateMatrixWorld(); render();
  root.matrix.elements[0] = -123;
  root.matrixWorld.elements[13] = 456;
  render();
  assert.ok(r.frame.describe().scene.reusedWorlds > 2);
  assert.deepEqual(root.matrix.elements, reference.children[0].matrix.elements);
  assert.deepEqual(root.matrixWorld.elements, reference.children[0].matrixWorld.elements);
  // Reparent one unchanged child. Reuse by flat slot would give a
  // different transform from Three even with the same number of slots.
  for (const start of [scene, reference]) {
    const parent = start.children[0];
    parent.children[1].add(parent.children[2]);
  }
  reference.updateMatrixWorld(); render();
  for (const [a, b] of pairs) assert.deepEqual(a.matrixWorld.elements, b.matrixWorld.elements);
  const custom = list[12];
  custom.visible = false;
  custom.updateMatrixWorld = function (force) { calls++; original.call(this, force); };
  render();
  assert.equal(calls, 1, 'invisible custom subtree retains upstream dispatch');
  delete custom.updateMatrixWorld;
  scene.matrixWorldAutoUpdate = false;
  const last = worlds;
  render();
  assert.equal(worlds, last);
  scene.matrixWorldAutoUpdate = true;
  render();
  assert.equal(worlds, last + 1);
  assert.equal(Object.hasOwn(scene, 'updateMatrixWorld'), false);
  threePatches.off('native-scene-world');
  render();
  assert.equal(worlds, last + 1, 'opt-out uses Three');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('scene-world-check: exact world propagation and callback compatibility OK');
} finally { geo.dispose(); mat.dispose(); await r.dispose(); }
