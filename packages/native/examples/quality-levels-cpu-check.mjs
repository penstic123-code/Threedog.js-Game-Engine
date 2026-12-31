// Exercise Quality's real scene visitor, camera sync and pre-ray selection without a device.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { Quality } = await import('../src/quality.js');
const { inspectOptimizations } = await import('../src/scene/optimizationReport.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { CascadeReuse } = await import('../src/scene/cascadeReuse.js');
const { driveLevels, passRays, unpair, levelLayout } = await import('../../engine/core/assets/assetLod.js');
const { collectRayDraws } = await import('../src/raySceneRules.js');
const { drawOnly } = await import('../../engine/core/scene/drawOnly.js');
const { isHeldFar } = await import('../../engine/render/occlusion.js');
// A reversible host stage must restore a partially changed output. An
// error after publication must still schedule the new scene's inspection.
{
  const a = new T.Scene(), b = new T.Scene(), output = {};
  const quality = Object.assign(Object.create(Quality.prototype), {
    prepared: true, scene: a, renderer: {}, scenePass: { scene: a }, _aoSet: { prePass: { scene: a } },
    _pipeline: { outputNode: output }, invalidatePostCandidates() {},
    _postBuild() { this._pipeline.outputNode = {}; throw Error('partial post'); },
    resetHistory() { throw Error('published reset'); },
  });
  assert.throws(() => quality.prepareSceneSwap(b), /partial post/);
  assert.equal(quality.scene, a);
  assert.equal(quality._pipeline.outputNode, output);
  quality._postBuild = null;
  const stage = quality.prepareSceneSwap(b);
  assert.throws(() => stage.commit(), /published reset/);
  stage.retire();
  assert.equal(quality.scene, b);
  assert.equal(quality._contentDirty, true);
}
const scene = new T.Scene(), camera = new T.PerspectiveCamera(50);
const renderer = { backend: { isNativeBackend: true }, xr: {} };
const engine = { scene, camera, renderer };
const q = engine.quality = Object.assign(Object.create(Quality.prototype), {
  renderer, scene, camera: camera.clone(), _owner: engine, prepared: true,
  _written: { shadows: new Map() }, caps: { path: 'raster' }, _flushContent() {},
  _readLevels() {}, _signature() {}, _syncAO() {}, _syncExposure() {},
  _postTx: { commitAtFrameBoundary() {} },
});
q._watchScene(scene);
const root = new T.Group(), full = new T.Group(), part = new T.Group(), low = new T.Group();
const high = new T.Mesh(new T.BoxGeometry(1,1,1,4,4,4), new T.MeshBasicMaterial());
const simple = new T.Mesh(new T.BoxGeometry(), high.material);
const lod = new T.LOD();
driveLevels(lod, engine);
full.add(part); part.add(high); low.add(simple);
// The author can center and simplify each level independently.
simple.position.y = .1;
passRays(low, [high], [simple]);
lod.addLevel(full, 0); lod.addLevel(low, 10);
root.add(lod); scene.add(root);
const gather = new SceneGather(), cache = new CascadeReuse();
let draws;
q._pipeline = { render() {
  draws = [];
  scene.traverseVisible(o => collectRayDraws(o, draws));
  gather.collect(scene);
  if (lod.autoUpdate) lod.update(q.camera);
} };
const render = () => q.render(scene, camera);
const activity = () => inspectOptimizations(engine).services.rendering.authoredLods;
camera.position.z = 50;
render();
assert.deepEqual(activity(), { observed: 1, selected: 1, reduced: 1, manual: 0, incompatible: 0, excluded: 0 });
assert.equal(lod.getCurrentLevel(), 1, 'the Quality camera must select the authored far level before ray collection');
assert.deepEqual(draws.map(o => o.id), [simple.id]);
assert.equal(isHeldFar(high), true);
assert.equal(gather.workCount, 0, 'a managed choice must not force custom projection of the entire subtree');
assert.ok(cache.inputsFor(gather, false), 'authored LOD and cascade caching can cooperate');
gather.collect(scene);
assert.equal(gather.workCount, 1, 'outside the managed render the LOD can run its own update');
high.layers.set(2); render();
assert.equal(lod.getCurrentLevel(), 0);
assert.equal(activity().incompatible, 1);
assert.ok(inspectOptimizations(engine).actions.some(hint => hint.includes('LOD')));
assert.equal(high.layers.mask, 4);
high.layers.set(0); render();
assert.equal(lod.getCurrentLevel(), 1);
high.userData.raytrace = false;
render();
assert.equal(lod.getCurrentLevel(), 0); assert.equal(draws.length, 0);
delete high.userData.raytrace;
part.visible = false; render();
assert.equal(draws.length, 0, 'a hidden parent cannot reappear as a low mesh');
part.visible = true;
high.onBeforeRender = () => {};
render(); assert.equal(lod.getCurrentLevel(), 0);
delete high.onBeforeRender;
render(); assert.equal(lod.getCurrentLevel(), 1);
high.material.onBeforeRender = () => {};
render(); assert.equal(lod.getCurrentLevel(), 0, 'material callback keeps the source identity');
delete high.material.onBeforeRender;
const attachment = new T.Mesh(high.geometry, high.material);
part.add(attachment);
render(); assert.equal(lod.getCurrentLevel(), 0, 'an unpaired attachment must not disappear');
assert.deepEqual(draws.map(o => o.id), [high.id, attachment.id]);
part.remove(attachment);
render(); assert.equal(lod.getCurrentLevel(), 1);
function edited(label) {
  render();
  assert.equal(lod.getCurrentLevel(), 0, label);
  assert.deepEqual(draws.map(o => o.id), [high.id]);
  assert.equal(isHeldFar(high), false);
}
high.position.x = 1; edited('moving a full part invalidates its pair');
const changedCopy = lod.clone();
root.add(changedCopy); render();
assert.equal(changedCopy.getCurrentLevel(), 0, 'a clone of an edited part must not take a new baseline');
root.remove(changedCopy);
high.position.x = 0; render(); assert.equal(lod.getCurrentLevel(), 1);
const unchangedCopy = lod.clone();
root.add(unchangedCopy); render();
assert.equal(unchangedCopy.getCurrentLevel(), 1, 'cloning the original shapes preserves authored selection');
root.remove(unchangedCopy);
part.rotation.z = .5; edited('an intermediate parent can also move');
part.rotation.z = 0;
part.pivot = new T.Vector3(1, 0, 0); part.scale.set(2, 1, 1);
edited('pivoted ancestor changes are measured in local space');
part.pivot = null; part.scale.setScalar(1);
part.updateMatrix = function () { this.matrix.makeTranslation(3, 0, 0); };
edited('an authored transform hook owns the source hierarchy');
delete part.updateMatrix;
simple.position.y = .4; edited('moving the authored low slot invalidates the pair');
simple.position.y = .1;
low.updateMatrix(); low.matrixAutoUpdate = false; low.matrix.elements[12] = 3;
edited('a manual matrix affects the entire reduced level');
low.matrix.identity(); low.matrixAutoUpdate = true;
const sourceGeo = high.geometry, reducedGeo = simple.geometry;
high.geometry = sourceGeo.clone(); edited('a replacement source geometry must not borrow stale low detail');
high.geometry = sourceGeo;
simple.geometry = reducedGeo.clone(); edited('a replacement low geometry is not validated');
simple.geometry = reducedGeo;
lod.position.x = 2; lod.scale.setScalar(2);
render(); assert.equal(lod.getCurrentLevel(), 1, 'ordinary placement can move the entire LOD');
lod.position.x = 0; lod.scale.setScalar(1);
camera.position.z = 2;
lod.autoUpdate = false;
part.position.y = 1;
render(); assert.equal(lod.getCurrentLevel(), 1, 'manual selection');
assert.deepEqual(activity(), { observed: 1, selected: 0, reduced: 0, manual: 1, incompatible: 0, excluded: 0 });
part.position.y = 0;
lod.autoUpdate = true;
render(); assert.equal(lod.getCurrentLevel(), 0);
assert.equal(activity().incompatible, 0, 'near full detail should not be labelled incompatible');
camera.position.z = 50;
const original = lod.update;
let custom = 0;
lod.update = () => { custom++; };
render(); assert.equal(custom, 1, 'the renderer alone invokes custom updates');
assert.equal(activity().excluded, 1);
assert.equal(gather.workCount, 1);
lod.update = original;
const repaint = high.material;
high.material = new T.MeshBasicMaterial({ color: 0x55aadd }); render();
assert.equal(lod.getCurrentLevel(), 1);
assert.equal(simple.material === high.material, true, 'material propagation keeps its own existing contract');
high.material = repaint;
reducedGeo.index.needsUpdate = true;
edited('new low indices invalidate the level');
unpair(low);
assert.equal(simple.raycast, T.Mesh.prototype.raycast, 'release removes ray forwarding');
const baseline = levelLayout(full);
high.position.x = 2;
passRays(low, [high], [simple], baseline);
edited('an edit during asynchronous level delivery cannot be accepted as the authored pose');
high.position.x = 0;
render(); assert.equal(lod.getCurrentLevel(), 1, 'a freshly paired level can recover');
const vertices = sourceGeo.attributes.position;
vertices.setX(0, 1.4); vertices.needsUpdate = true;
edited('uploaded vertex edit invalidates the original pair');
unpair(low);
passRays(low, [high], [simple]);
render(); assert.equal(lod.getCurrentLevel(), 1, 'a new source generation has a fresh baseline');
drawOnly(high);
render(); assert.equal(lod.getCurrentLevel(), 0);
scene.remove(root); render();
assert.equal(q._managedLods.size, 0);
assert.equal(activity().observed, 0);
engine.draw = () => {};
assert.equal(activity(), null, 'custom draws cannot inherit managed level counts');
q._watch.remove();
console.log('PASS managed camera LOD, local edits, clone and reload safety, manual controls, callbacks and layers');
