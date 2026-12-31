// Exercise the exact caster stream and tile selector without a device.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { CascadeReuse } = await import('../src/scene/cascadeReuse.js');
const { updateRegions } = await import('../src/scene/shadowRegions.js');
const { CascadeFit } = await import('../src/scene/cascadeFit.js');
const { SecondaryViews } = await import('../src/scene/secondaryViews.js');
const { meshBounds } = await import('../src/scene/opaqueInputs.js');

const cache = new CascadeReuse(), entry = {};
const gather = { workCount: 0, serial: 0 };
const target = { width: 512, height: 512 };
const camera = new T.OrthographicCamera(-4, 4, 4, -4, .1, 20);
const geometry = new T.BoxGeometry(.1, .1, .1);
geometry.computeBoundingSphere();
function caster(x) {
  const o = new T.Mesh(geometry, new T.MeshBasicMaterial());
  o.castShadow = true;
  o.frustumCulled = false;
  o.position.set(x, 0, -5);
  o.updateMatrixWorld();
  return o;
}
function select(objects, reuse) {
  gather.objects = objects;
  gather.n = objects.length;
  gather.serial++;
  const inputs = cache.inputsFor(gather, false);
  return updateRegions(entry, inputs, gather, target, camera, reuse);
}
const prefix = Array.from({ length: 5 }, () => caster(-.5));
const tail = Array.from({ length: 25 }, () => caster(0));
const untouched = caster(2), removed = caster(3.5), kept = caster(-3.5), added = caster(-1.2);
select([untouched, ...prefix, removed, kept, ...tail], false);
const previous = entry.tiles.footprints.slice(28, 32);
// Five extra culling spheres and two alpha inputs grow the prefix by
// exactly one old opaque caster (5 * 4 + 2 * 11 fields). The unchanged
// mesh now matches the same stream offset but a different footprint slot.
for (const o of prefix) o.frustumCulled = true;
prefix[0].material.transparent = prefix[1].material.transparent = true;
const items = [untouched, ...prefix, kept, added, ...tail];
const region = select(items, true);
assert.ok(region);
assert.equal(region.skip.has(kept), false, 'redraw the caster occupying the cleared old slot');
assert.ok(region.skip.has(untouched));
assert.deepEqual(entry.tiles.footprints.slice(24, 28), previous);
assert.ok(region.rects.some((edge, i) => i % 4 === 2 && edge === target.width), 'clear the removed caster at the right edge');
assert.equal(select(items, true), null, 'unchanged inputs add no dirty tiles');
added.position.x = -2;
added.updateMatrixWorld();
const local = select(items, true);
assert.ok(local.skip.has(kept) && local.skip.has(tail[0]) && !local.skip.has(added), 'local movement remains local');
console.log('PASS shadow region caster order, variable length inputs and local recovery');

function projected(mode) {
  const fit = new CascadeFit(), scene = new T.Scene();
  const view = new T.PerspectiveCamera(45, 1, .1, 10);
  const source = new T.DirectionalLight(), l = new T.DirectionalLight();
  scene.add(source, source.target, l, l.target);
  source.position.set(0, 0, 20);
  l.position.copy(source.position);
  l.target.position.set(0, 0, 19);
  const o = caster(0);
  o.frustumCulled = true;
  if (mode === 'sphere') {
    o.geometry = geometry.clone();
    o.geometry.boundingSphere = new T.Sphere(new T.Vector3(6.1, 0, 0), .01);
  }
  scene.add(o);
  const objects = [o];
  if (mode.startsWith('tower')) {
    const tower = caster(30);
    tower.position.z = 20;
    tower.scale.z = 8;
    scene.add(tower);
    objects.push(tower);
  }
  if (mode === 'depthEdge') o.position.z = 19.94;
  if (mode === 'receiverEdge') {
    view.fov = 75;
    view.updateProjectionMatrix();
    o.scale.x = 200;
  }
  scene.updateMatrixWorld();
  const s = l.shadow;
  s.camera = new T.OrthographicCamera(-6, 6, 6, -6, .1, 50);
  s.updateMatrices(l);
  const node = { camera: view, breaks: [1], maxFar: 10, light: source, lights: [l], lightMargin: 20 };
  if (mode === 'blendEdge') {
    // The penultimate split can fade beyond maxFar when the custom
    // last split is narrow. That overlap is not clamped by the shader.
    view.far = 30;
    view.updateProjectionMatrix();
    node.breaks = [.99, 1];
    node.fade = true;
    s.camera.far = 30.5;
    s.camera.updateProjectionMatrix();
  }
  const renderer = { info: { frame: 1 }, shadowMap: {}, frame: { views: { anchoredCascades: 0 } },
    _nativeDrawing: { cascades: new CascadeReuse() } };
  const frame = { camera: view, scene, renderer };
  const g = { workCount: 0, n: objects.length, objects, serial: 1 };
  fit.place(frame, node, g, false, null);
  renderer.info.frame++;
  g.serial++;
  if (mode === 'manual') {
    source.matrixAutoUpdate = false;
    source.position.x = 1;
  }
  // Reproduce r188's local-space light direction and a snapped 8-texel pan.
  const direction = new T.Vector3().subVectors(source.target.position, source.position).normalize();
  view.position.x = l.position.x = 8 * 12 / s.mapSize.x;
  view.position.z = .2;
  l.position.z += .2;
  if (mode === 'towerEnters') objects[1].position.x = 1;
  if (mode === 'towerHook') objects[1].onBeforeShadow = () => {};
  if (mode === 'towerBias') s.bias = 1;
  if (mode === 'towerSkew') s.camera.matrixWorldInverse.elements[4] = .01;
  if (mode === 'towerScale') view.scale.y = 2;
  if (mode === 'towerLarge') objects[1].position.x = 1e12;
  if (mode === 'towerInvalid') objects[1].position.x = NaN;
  if (mode === 'towerDirty') s.needsUpdate = true;
  if (mode === 'towerFilter') s.filterNode = {};
  l.target.position.copy(l.position).add(direction);
  scene.updateMatrixWorld();
  view.updateMatrixWorld();
  const desired = s.camera.clone();
  desired.position.copy(l.position);
  desired.lookAt(l.target.position);
  desired.updateMatrixWorld();
  const visible = c => new T.Frustum().setFromProjectionMatrix(
    new T.Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse)).intersectsObject(o);
  if (mode === 'sphere') assert.ok(visible(desired) && !visible(s.camera), 'sphere crosses the shadow frustum');
  fit.place(frame, node, g, false, null);
  s.updateMatrices(l);
  assert.equal(visible(s.camera), visible(desired), mode + ' keeps the desired caster selection');
  assert.ok(new T.Vector3().subVectors(l.target.position, l.position).distanceTo(direction) < 1e-12,
    mode + ' respects the current source direction');
  return renderer.frame.views.anchoredCascades;
}
assert.equal(projected('ordinary'), 1, 'valid bounds and a stable light can anchor');
assert.equal(projected('manual'), 0, 'manual source light retains its authored projection');
assert.equal(projected('sphere'), 0, 'a conflicting culling sphere prevents anchoring');
assert.equal(projected('receiverEdge'), 0, 'a receiver can lie beyond the previous map without casting');
assert.equal(projected('depthEdge'), 0, 'the desired near plane admits geometry clipped in the old view');
assert.equal(projected('towerEnters'), 0, 'a newly relevant caster straddles the depth boundary');
assert.equal(projected('towerHook'), 0, 'do not speculate on a caster callback');
assert.equal(projected('towerBias'), 0, 'depth bias reaches beyond the common interval');
assert.equal(projected('towerOutside'), 1, 'a distant object cannot invalidate an unrelated depth interval');
assert.equal(projected('blendEdge'), 0, 'a receiver in the split overlap exceeds shadow depth');
for (const mode of ['towerSkew', 'towerScale', 'towerLarge', 'towerInvalid', 'towerDirty', 'towerFilter'])
  assert.equal(projected(mode), 0, mode);
console.log('PASS cascade fit controls, manual source and conflicting culling sphere');

// Use the installed r188 placement and real split overlap. A wide, thin
// floor spans both depth planes, but its part within each footprint may not.
const { CSMShadowNode } = await import('three/addons/csm/CSMShadowNode.js');
const { initCascadeShadowNode } = await import('../../engine/render/threeCompat.js');
function oblique(sun, reversed) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(55, 1.78, .1, 300);
  const light = new T.DirectionalLight(), fit = new CascadeFit();
  const renderer = { coordinateSystem: T.WebGPUCoordinateSystem, reversedDepthBuffer: reversed,
    info: { frame: 0 }, frame: { views: { anchoredCascades: 0 } }, shadowMap: {}, _nativeDrawing: { cascades: new CascadeReuse() } };
  scene.add(light, light.target);
  light.position.set(...sun).multiplyScalar(80);
  light.shadow.mapSize.set(1024, 1024);
  Object.assign(light.shadow.camera, { near: 1, far: 180 });
  camera.coordinateSystem = renderer.coordinateSystem;
  camera._reversedDepth = reversed;
  const node = new CSMShadowNode(light, { maxFar: 80, lightMargin: 20, cascades: 4 });
  node.fade = true;
  initCascadeShadowNode(node, camera, renderer);
  const floor = new T.Mesh(new T.BoxGeometry(1000, .1, 1000), new T.MeshBasicMaterial());
  floor.castShadow = true;
  floor.geometry.computeBoundingSphere();
  scene.add(floor);
  const g = { workCount: 0, n: 1, objects: [floor], serial: 0 };
  for (const l of node.lights) {
    l.shadow.camera.coordinateSystem = renderer.coordinateSystem;
    l.shadow.camera._reversedDepth = reversed;
    l.shadow.camera.updateProjectionMatrix();
  }
  for (let i = 0; i < 40; ++i) {
    renderer.info.frame++;
    g.serial++;
    camera.position.set(.015*i, 1.8, 7);
    camera.updateMatrixWorld();
    scene.updateMatrixWorld();
    node.updateBefore();
    fit.place({ scene, camera, renderer }, node, g, false, null);
    for (const l of node.lights) l.shadow.updateMatrices(l);
  }
  return renderer.frame.views.anchoredCascades;
}
for (const reversed of [false, true]) {
  assert.equal(oblique([.5, 1, .5], reversed), 39 * 4, 'oblique floor is covered within all four footprints');
  assert.equal(oblique([1, .3, -1], reversed), 0, 'grazing light can clip the floor inside the map');
}
console.log('PASS moving r188 CSM, fade, oblique plane and grazing rejection');

const cloud = new T.InstancedMesh(geometry, new T.MeshBasicMaterial(), 1024);
const tr = new T.Matrix4().makeScale(-3, 2, .5);
tr.elements[4] = .3;
cloud.setMatrixAt(100, tr.setPosition(40, 20, 0));
cloud.instanceMatrix.needsUpdate = true;
cloud.computeBoundingBox();
const firstBox = meshBounds(cloud);
assert.ok(firstBox.min.distanceTo(cloud.boundingBox.min) < 1e-6);
assert.ok(firstBox.max.distanceTo(cloud.boundingBox.max) < 1e-6);
cloud.position.z = 12; cloud.updateMatrixWorld();
assert.equal(meshBounds(cloud), firstBox);
cloud.setMatrixAt(100, tr.makeTranslation(123, 0, 0));
cloud.instanceMatrix.needsUpdate = true;
assert.ok(meshBounds(cloud).max.x > 123);
cloud.count = 80;
assert.ok(meshBounds(cloud).max.x < 1);
cloud.geometry = new T.BoxGeometry(10, 1, 1);
assert.equal(meshBounds(cloud).max.x, 5);
cloud.instanceMatrix.array[15] = .5;
cloud.instanceMatrix.needsUpdate = true;
assert.equal(meshBounds(cloud), null, 'perspective instance invalidates the local box');
console.log('PASS cached instance bounds, version, count, geometry and affine validation');
const watched = caster(0);
watched.material.alphaTest = .4;
watched.material.map = new T.Texture();
watched.material.map.onUpdate = () => {};
const check = () => cache.inputsFor({ workCount: 0, n: 1, objects: [watched], serial: 1 }, false);
assert.equal(check(), null, 'a cutout upload callback is always live');
watched.material.map = null;
watched.geometry = geometry.clone();
watched.geometry.attributes.position.onUpload(() => {});
assert.equal(check(), null, 'a custom vertex upload must not be skipped');
console.log('PASS observable shadow uploads');

// A mipmapped alpha test can change coverage when only renderer policy changes.
// Use the same real cache and scheduler, with no GPU or native addon.
function sampling() {
  const scene = new T.Scene(), main = new T.PerspectiveCamera();
  scene.matrixWorldAutoUpdate = false;
  const lights = [new T.DirectionalLight(), new T.DirectionalLight()];
  const light = new T.DirectionalLight();
  const children = lights.map(l => {
    const { shadow } = l;
    const t = shadow.map = new T.RenderTarget(512, 512, { count: 0 });
    t.depthTexture = new T.DepthTexture(512, 512);
    const child = new T.ShadowNode(l, shadow);
    child.shadowMap = t;
    return child;
  });
  const node = { isEngineCascade: true, light, lights, _shadowNodes: children };
  light.shadow.shadowNode = node;
  const objects = Array.from({ length: 20 }, (_, i) => caster(i ? 3 : -3));
  objects[0].material.alphaTest = .5;
  objects[0].material.alphaMap = new T.Texture();
  const g = { objects, n: objects.length, workCount: 1, work: [light], workLight: [true], epoch: 0, serial: 0 };
  const secondary = new SecondaryViews(), cascades = new CascadeReuse();
  const pipe = { secondary, cascades, _gathers: new WeakMap([[scene, g]]) };
  const backend = { _stream: {}, _pendingPipelines: new Set(), textureLodBias: 0, materialAnisotropy: 1, get: () => ({ id: 42 }) };
  const child = children[1], map = child.shadowMap;
  const r = { backend, _nativeDrawing: pipe, drawingPipeline: pipe, _renderDepth: 2, _renderEpoch: 0,
    records: { enabled: true }, info: { frame: 0 }, frame: { views: { deferredCascades: 0 } },
    shadowMap: { type: T.PCFShadowMap, enabled: true }, _textures: new WeakSet(children.map(n => n.shadowMap.depthTexture)),
    getRenderObjectFunction: () => child.getShadowRenderObjectFunction(r, child.shadow), getRenderTarget: () => map,
    getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, getClearDepth: () => 1 };
  secondary.engine = { scene, quality: { camera: main }, camera: main, _cascades: node, view: { adaptive: { on: true } } };
  function render() {
    ++g.serial;
    const result = cascades.before(r, scene, child.shadow.camera, g);
    if (result && result !== true) result.valid = true;
    return result;
  }
  render(); render();
  assert.equal(render(), true);
  backend.unreadyDraws = 0;
  backend._pendingPipelines.add({});
  assert.equal(render(), true, 'unrelated compilation keeps valid shadow depth');
  backend._pendingPipelines.clear();
  cascades.written(map.depthTexture);
  const incomplete = render();
  backend.unreadyDraws++;
  incomplete.valid = incomplete.view.sameViewState(backend);
  assert.equal(incomplete.valid, false, 'a pipeline miss invalidates the whole map');
  assert.notEqual(render(), true);
  assert.equal(render(), true);
  // Region planning writes versions as it goes. Failure on a later caster
  // must not hide a change to an earlier one when the same frame is retried.
  objects[0].matrixWorld.elements[12] += .1;
  objects[1].geometry = geometry.clone();
  const attr = objects[1].geometry.attributes.position;
  const original = T.Box3.prototype.setFromArray;
  try {
    T.Box3.prototype.setFromArray = function (array) {
      if (array === attr.array) throw Error('failed bounds');
      return original.call(this, array);
    };
    assert.throws(render, /failed bounds/);
  } finally {
    T.Box3.prototype.setFromArray = original;
  }
  assert.equal(render().region, null, 'failed planning requires a full depth refresh');
  assert.equal(render(), true);
  backend.textureLodBias = -1;
  assert.notEqual(render(), true, 'an upscaler LOD bias change redraws cutouts');
  render();
  assert.equal(render(), true);
  objects[1].matrixWorld.elements[12] += .5;
  backend.materialAnisotropy = 8;
  assert.ok(!render()?.region, 'new filtering also refreshes distant unchanged cutout tiles');
  render();
  assert.equal(render(), true);
  ++g.serial;
  cascades.inputsFor(g, false); // the preceding cascade already sampled this gather
  const earlier = lights[0].shadow;
  earlier.updateMatrices = function (sun) {
    T.LightShadow.prototype.updateMatrices.call(this, sun);
    objects[0].onBeforeShadow = () => {};
  };
  earlier.updateMatrices(lights[0]);
  assert.equal(cascades.before(r, scene, child.shadow.camera, g), null,
    'custom sibling update can install a live shadow callback between cascades');
  delete earlier.updateMatrices;
  assert.equal(cascades.before(r, scene, child.shadow.camera, g), null,
    'a hook that removes itself cannot revalidate the same gather');
  delete objects[0].onBeforeShadow;
  secondary.level = 1;
  const frame = { renderer: r, scene, camera: main };
  function advance(changeAfterScheduling = false) {
    g.epoch = ++r._renderEpoch;
    ++g.serial;
    ++r.info.frame;
    main.matrixWorld.elements[12] += .01;
    secondary.cascades(frame, node);
    if (changeAfterScheduling) backend.textureLodBias = 0;
    if (secondary.hold(frame, child)) return true;
    const state = secondary.depth.get(r.getRenderTarget().depthTexture);
    if (state) state.accepted = true;
    secondary.depthReady(r);
    return false;
  }
  advance(); advance();
  assert.equal(advance(), true, 'far cascade holds when inputs match');
  advance();
  backend.materialAnisotropy = 2;
  assert.equal(advance(), false, 'a changed sampler cannot defer a depth refresh');
  advance();
  assert.equal(advance(true), false, 'a late change vetoes an already scheduled hold');
  advance();
  earlier.updateMatrices = () => {};
  assert.equal(advance(), false, 'custom shadow updates cannot be skipped by the scheduler');
}
sampling();
console.log('PASS cutout sampler changes across retained, partial and adaptive depth');
