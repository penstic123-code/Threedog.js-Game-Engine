// The AO guide and its paired main pass may share one native gather's transform walk.
import assert from 'node:assert/strict';
import './fixtures/tempProject.mjs';
await import('../src/register.js');
const { Scene, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera, Group } = await import('three/webgpu');
const { ScenePass } = await import('../src/quality/ScenePass.js');
const { NativeDrawingPipeline } = await import('../src/scene/NativeDrawingPipeline.js');
const { setFramePass } = await import('../../engine/render/passCompile.js');
const scene = new Scene(), camera = new PerspectiveCamera(), root = new Group();
const mesh = new Mesh(undefined, new MeshStandardMaterial()), other = new Mesh(undefined, new MeshBasicMaterial());
scene.add(root); root.add(mesh, other);
const p = new NativeDrawingPipeline(), pass = new ScenePass(scene, camera);
const guide = pass._matrixGuide = { camera: Object.create(camera), renderTarget: {}, id: 42 };
const r = { _renderEpoch: 1, _renderDepth: 1, drawingPipeline: p, _nativeDrawing: p, getRenderTarget: () => guide.renderTarget };
p.renderer = r;
setFramePass(r, pass);
const parent = Object.getPrototypeOf(ScenePass.prototype), original = parent.updateBefore;
let calls = 0, fail = false;
parent.updateBefore = function () {
  if (this.scene.matrixWorldAutoUpdate) { calls++; this.scene.updateMatrixWorld(); }
  if (fail) throw Error('draw failed');
};
function draw(reuse, view = guide.camera) {
  r._renderEpoch++;
  root.position.x += 2;
  if (!p.worldFor(scene).update(scene)) scene.updateMatrixWorld();
  p._gatherFor(scene, view);
  calls = 0;
  pass.updateBefore({ renderer: r });
  assert.equal(calls, reuse ? 0 : 1, 'second scene walk');
  assert.equal(scene.matrixWorldAutoUpdate, true);
  assert.equal(mesh.matrixWorld.elements[12], root.position.x);
}
try {
  draw(true);
  draw(true);
  draw(false, new PerspectiveCamera());
  other.visible = false;
  other.updateMatrixWorld = function (force) { return Mesh.prototype.updateMatrixWorld.call(this, force); };
  draw(false);
  delete other.updateMatrixWorld;
  mesh.onAfterRender = () => {};
  draw(false);
  delete mesh.onAfterRender;
  draw(true);
  r._renderEpoch++;
  root.position.x = 31;
  pass.updateBefore({ renderer: r });
  assert.equal(mesh.matrixWorld.elements[12], 31, 'no guide this frame');
  function between(edit) {
    ++r._renderEpoch;
    assert.ok(p.worldFor(scene).update(scene));
    p._gatherFor(scene, guide.camera);
    edit();
    calls = 0;
    pass.updateBefore({ renderer: r });
    return p._gatherFor(scene, camera);
  }
  const moved = between(() => { root.position.x = 47; });
  assert.equal(calls, 1, 'a changed pose invalidates guide matrices');
  assert.equal(mesh.matrixWorld.elements[12], 47);
  assert.equal(moved.mats[moved.slots[0] * 16 + 12], 47, 'projection uses the new matrix even after a direct Three update');
  const visible = between(() => { other.visible = true; });
  assert.equal(visible.n, 2, 'newly visible mesh reaches the main view');
  const changedLayers = between(() => { other.layers.set(5); });
  assert.equal(changedLayers.info[changedLayers.slots[1] * 4 + 1], 32);
  between(() => { mesh.matrixWorld.elements[12] = 888; });
  assert.equal(mesh.matrixWorld.elements[12], 47, 'direct world writes follow automatic matrix ownership');
  root.matrixAutoUpdate = false;
  between(() => { root.matrix.elements[12] = 53; });
  assert.equal(mesh.matrixWorld.elements[12], 53, 'automatic scene root propagates a manual local edit');
  root.matrixAutoUpdate = true;
  fail = true;
  assert.throws(() => draw(true), /draw failed/);
  assert.equal(scene.matrixWorldAutoUpdate, true, 'restored on errors');
  console.log('Native scene matrix reuse OK');
} finally {
  parent.updateBefore = original;
  p.disposeScenes();
  pass.dispose();
}
