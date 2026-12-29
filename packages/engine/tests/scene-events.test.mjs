import test from 'node:test';
import assert from 'node:assert/strict';
import { Group, Mesh, Scene } from 'three/webgpu';
import { onSceneRoot, sceneVisitor } from '../core/scene/sceneDelta.js';

function fixture(t) {
  const scene = new Scene(), roots = new Set(), seen = new Set();
  const watch = onSceneRoot(scene, o => roots.add(o), o => roots.delete(o));
  const view = sceneVisitor(scene, { enter: o => seen.add(o), leave: o => seen.delete(o) });
  view.sync();
  t.after(() => { view.remove(); watch.remove(); });
  return { scene, roots, seen, view };
}

for (const [method, event] of [['add', 'childadded'], ['attach', 'added'], ['remove', 'childremoved'], ['remove', 'removed']]) {
  test('a throwing ' + event + ' listener does not hide a completed ' + method + ' from scene tracking', t => {
    const { scene, roots, seen, view } = fixture(t);
    const root = new Group(), mesh = new Mesh(), other = new Group();
    root.add(mesh);
    const remove = method === 'remove';
    if (remove) scene.add(root, other);
    view.sync();
    const emitter = event.startsWith('child') ? scene : root;
    const err = Error('listener failed'), fail = () => { throw err; };
    emitter.addEventListener(event, fail);
    assert.throws(() => scene[method](root), e => e === err);
    emitter.removeEventListener(event, fail);
    assert.equal(root.parent === scene, !remove);
    assert.equal(roots.has(root), !remove);
    view.sync();
    assert.equal(seen.has(mesh), !remove);
    assert.equal(seen.has(other), remove);
    assert.equal(view.walks, 1);
  });
}

test('a failed detach during reparenting cannot report an attachment to the destination', t => {
  const src = fixture(t), dst = fixture(t), mesh = new Mesh();
  src.scene.add(mesh);
  src.view.sync();
  mesh.addEventListener('removed', () => { throw Error('detach'); });
  assert.throws(() => dst.scene.add(mesh), /detach/);
  assert.equal(mesh.parent, null);
  for (const { roots, seen, view } of [src, dst]) {
    view.sync();
    assert.equal(roots.has(mesh), false);
    assert.equal(seen.has(mesh), false);
  }
});

test('a sync inside a removed listener cannot hide a mesh that already rejoined the same scene', t => {
  const { scene, seen, roots, view } = fixture(t);
  const holder = new Group(), mesh = new Mesh();
  scene.add(holder, mesh);
  view.sync();
  mesh.addEventListener('removed', () => {
    holder.add(mesh);
    view.sync();
  });
  scene.remove(mesh);
  view.sync();
  assert.equal(mesh.parent, holder);
  assert.equal(roots.has(mesh), false);
  assert.equal(seen.has(mesh), true);
  assert.equal(view.walks, 1);
});
