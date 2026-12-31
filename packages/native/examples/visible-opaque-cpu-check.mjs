// No backend. Feed sorted opaque items and exercise only the culling decision.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { default: RenderObject } = await import('three/src/renderers/common/RenderObject.js');
const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js');
const { Occlusion } = await import('../../engine/render/occlusion.js');
const { output, velocity } = await import('three/tsl');
const { visibleOpaque } = await import('../src/scene/visibleOpaque.js');
const scene = new T.Scene(), camera = new T.PerspectiveCamera(60, 1, .1, 100);
camera.coordinateSystem = T.WebGPUCoordinateSystem;
camera._reversedDepth = true;
camera.setViewOffset(600, 500, 30, 0, 500, 500);
camera.updateMatrixWorld();
const target = { width: 500, height: 500, depthBuffer: true };
const occlusion = new Occlusion({ events: { on() { return { remove() {} }; } } });
const engine = { scene, quality: { camera, scenePass: { renderTarget: target } }, gfx: { occlusion } };
const stats = { occluded: 0, coveragePasses: 0, coverageSources: 0, coverageTests: 0 };
const r = { _nativeDrawing: { policy: { resident: true, ranges: true }, resident: { stats }, secondary: { engine } },
  records: { enabled: true }, backend: { _pendingPipelines: new Set(), _stream: {}, get: () => ({ pipeline: 1 }) },
  _currentRenderContext: { depth: true }, _nativeView: 1, opaque: true, reversedDepthBuffer: true,
  getRenderTarget: () => target, getMRT: () => ({ outputNodes: { output } }) };
const item = (g, z, x = 0) => {
  const object = new T.Mesh(g, new T.MeshStandardMaterial());
  object.position.set(x, 0, z);
  object.updateMatrixWorld();
  scene.add(object);
  return { object, geometry: g, material: object.material, group: null, clippingContext: null };
};
const wall = item(new T.PlaneGeometry(4, 4), -5);
const hidden = Array.from({ length: 32 }, (_, i) => item(new T.BoxGeometry(), -10 - i * .2));
const outside = item(new T.BoxGeometry(), -10, 5);
const list = [wall, ...hidden, outside];
const run = (src = list) => visibleOpaque(r, src, camera, scene, null, null);
function capture(o, m) {
  const ro = Object.assign(Object.create(RenderObject.prototype), {
    camera, scene, object: o, geometry: o.geometry, version: m.version, pipeline: {},
    attributes: null, vertexBuffers: null, getNodeBuilderState: () => ({ nodeAttributes: [{ name: 'position' }] })
  });
  return { pso: 1, cls: { ok: true }, ro, attributes: ro.getAttributes(),
    index: o.geometry.index, vertexCount: (o.geometry.index ?? o.geometry.attributes.position).count,
    instanceCount: 1, group: null, clipping: null };
}
r.records._find = capture;
assert.deepEqual(run().map(x => x.object.id), [wall, outside].map(x => x.object.id));
assert.equal(stats.occluded, hidden.length);
assert.equal(stats.coveragePasses, 1);
assert.equal(stats.coverageSources, 1);
assert.equal(stats.coverageTests, hidden.length + 1);
{
  const { default: StandardNodeLibrary } = await import('three/src/renderers/webgpu/nodes/StandardNodeLibrary.js');
  const { bool, vec3 } = await import('three/tsl');
  const library = new StandardNodeLibrary();
  wall.material.maskNode = bool(false);
  assert.equal(library.fromMaterial(wall.material).maskNode, wall.material.maskNode);
  assert.equal(run().length, list.length, 'a classic material can discard every wall fragment');
  delete wall.material.maskNode;
  hidden[0].material.positionNode = vec3(5, 0, 0);
  assert.ok(run().includes(hidden[0]), 'classic candidate vertices can move outside the wall');
  delete hidden[0].material.positionNode;
  Object.defineProperty(wall.material, 'vertexNode', { configurable: true, get() { throw Error('speculative read'); } });
  assert.equal(run().length, list.length, 'a custom slot should not be evaluated during coverage');
  delete wall.material.vertexNode;
  assert.equal(run().length, 2);
}
{
  const g = wall.geometry, original = g.attributes.position;
  const side = new T.PlaneGeometry(.1, .1).translate(1.5, 0, 0).attributes.position;
  g.getAttribute = function (name) { return name === 'position' ? side : this.attributes[name]; };
  let rec = capture(wall.object, wall.material);
  r.records._find = () => rec;
  assert.equal(rec.ro.getVertexBuffers()[0], side);
  assert.equal(rec.ro.needsGeometryUpdate, false);
  assert.equal(run().length, list.length, 'the actual bound face leaves the centre open');
  delete g.getAttribute;
  g.setAttribute('position', side);
  assert.equal(run().length, list.length, 'ordinary small face');
  g.setAttribute('position', original);
  assert.equal(rec.ro.needsGeometryUpdate, true);
  assert.equal(run().length, list.length, 'new position requires a matching draw record');
  rec = capture(wall.object, wall.material);
  assert.equal(run().length, 2, 'new position is now bound');
  rec.pso = null;
  const lookup = r.backend.get;
  r.backend.get = () => ({ pipeline: null });
  assert.equal(run().length, list.length, 'two unready handles do not prove a wall was drawn');
  r.backend.get = lookup;
  rec.pso = 1;
  rec.ro.attributes = null;
  assert.equal(run().length, list.length, 'disposed geometry must be bound again');
  r.records._find = capture;
  const other = hidden[0].geometry;
  const outsidePosition = other.attributes.position.clone();
  for (let i = 0; i < outsidePosition.count; i++) outsidePosition.setX(i, outsidePosition.getX(i) + 5);
  other.getAttribute = function (name) { return name === 'position' ? outsidePosition : this.attributes[name]; };
  assert.equal(capture(hidden[0].object, hidden[0].material).ro.getVertexBuffers()[0], outsidePosition);
  assert.ok(run().includes(hidden[0]), 'candidate binds a shape outside the wall');
  delete other.getAttribute;
  assert.equal(run().length, 2, 'ordinary candidates do not require their own records');
}
wall.material.map = new T.Texture();
assert.equal(run().length, 2, 'plain texture alpha alone cannot discard opaque fragments');
wall.material.map.onUpdate = () => {};
assert.equal(run().length, list.length, 'a map upload may change a later object');
wall.material.map = null;
hidden[2].material.roughnessMap = new T.Texture();
hidden[2].material.roughnessMap.onUpdate = () => {};
assert.ok(run().includes(hidden[2]), 'hidden objects retain texture callbacks');
hidden[2].material.roughnessMap = null;
assert.equal(list.length, 34);
function bypass(owner, key, value) {
  const prior = owner[key];
  owner[key] = value;
  assert.equal(run().length, list.length, key);
  owner[key] = prior;
}
for (const [key, value] of Object.entries({ depthWrite: false, depthTest: false, alphaTest: .5, alphaHash: true,
  side: T.BackSide, transparent: true, wireframe: true, polygonOffset: true, stencilWrite: true, colorWrite: false,
  depthFunc: T.AlwaysDepth, onBeforeRender() {} })) bypass(wall.material, key, value);
bypass(wall.object, 'onBeforeRender', () => {});
bypass(wall.object, 'material', [wall.material]);
bypass(wall.geometry.drawRange, 'count', 3);
bypass(wall.geometry.index, 'count', 3);
bypass(wall.geometry.attributes.position, 'isStorageBufferAttribute', true);
bypass(r.records, '_find', () => undefined);
bypass(r._nativeDrawing.policy, 'ranges', false);
bypass(r._nativeDrawing.policy, 'resident', false);
bypass(r._nativeDrawing.policy, 'replay', false);
bypass(r, '_nativeView', 4);
bypass(r._currentRenderContext, 'depth', false);
bypass(r._currentRenderContext, 'viewport', true);
bypass(r._currentRenderContext, 'scissor', true);
bypass(r.backend, '_pendingPipelines', new Set([{}]));
bypass(r, 'getMRT', () => ({ outputNodes: { output, custom: true } }));
{
  // r188 stores object motion per camera. A reveal must see the last hidden transform.
  const { default: VelocityNode } = await import('three/src/nodes/accessors/VelocityNode.js');
  const read = new VelocityNode(), object = hidden[0].object, initial = object.position.x;
  read.update({ frameId: 3, camera, object });
  const other = camera.clone();
  read.update({ frameId: 3, camera: other, object });
  const prior = r.getMRT, real = velocity.previousModelWorldMatrix.value.clone();
  r.getMRT = () => ({ outputNodes: { output, velocity } });
  r._nodes = { nodeFrame: { frameId: 4 } };
  object.position.x = .15;
  object.updateMatrixWorld();
  assert.deepEqual(run().map(i => i.object.id), [wall.object.id, outside.object.id],
    'unpacked stock motion keeps same-view occlusion');
  assert.ok(velocity.previousModelWorldMatrix.value.equals(real), 'leave the live velocity uniform alone');
  const previous = object.matrixWorld.clone();
  object.position.x = initial;
  object.updateMatrixWorld();
  read.update({ frameId: 5, camera, object });
  assert.ok(read.previousModelWorldMatrix.value.equals(previous), 'reveal uses last hidden frame');
  read.update({ frameId: 5, camera: other, object });
  assert.ok(read.previousModelWorldMatrix.value.equals(object.matrixWorld), 'do not change another view');
  bypass(r, 'getMRT', () => ({ outputNodes: { output, velocity: new VelocityNode() } }));
  bypass(r, 'getMRT', () => ({ outputNodes: { output, velocity, extra: output } }));
  bypass(VelocityNode.prototype, 'update', () => { throw Error('inherited custom velocity should not be called'); });
  bypass(velocity, 'update', () => { throw Error('custom velocity should not be called'); });
  r.getMRT = prior;
}
const gap = [item(new T.PlaneGeometry(3, 6), -5, -1.7), item(new T.PlaneGeometry(3, 6), -5, 1.7), ...hidden];
assert.equal(run(gap).length, gap.length, 'two faces cannot close a gap');
const piercing = item(new T.BoxGeometry(1, 1, 5), -6);
assert.ok(run([wall, piercing, ...hidden]).includes(piercing));
const overwrite = item(new T.PlaneGeometry(5, 5), -14);
overwrite.material.depthFunc = T.AlwaysDepth;
assert.equal(run([wall, overwrite, ...hidden]).length, 34, 'intervening depth overwrite breaks coverage');
const upload = item(new T.BoxGeometry(), -12);
upload.geometry.attributes.normal.onUpload(() => {});
assert.equal(run([wall, upload, ...hidden]).length, 34, 'a custom upload must execute');
wall.geometry.attributes.position.needsUpdate = true;
assert.equal(run().length, list.length, 'edited wall vertices cannot use a stale shape');
wall.geometry = wall.object.geometry = new T.PlaneGeometry(4, 4);
const callback = hidden[5];
callback.object.onBeforeRender = () => {};
assert.ok(run().includes(callback));
delete callback.object.onBeforeRender;
const loaded = item(new T.BufferGeometry().copy(new T.BoxGeometry(6, 6, .3)), -5);
assert.equal(run([loaded, ...hidden]).length, 1, 'imported indexed geometry');
const trim = Array.from({ length: 20 }, (_, i) => new T.BoxGeometry(.1, .1, .1).translate(i/8-1, 2.6, 0));
const joined = mergeGeometries([...trim, new T.PlaneGeometry(4, 4)]);
const opening = mergeGeometries([...trim, new T.PlaneGeometry(2, 4).translate(-1.45,0,0),
  new T.PlaneGeometry(2, 4).translate(1.45,0,0), new T.PlaneGeometry(1, 1).translate(0, 1.5, 0)]);
for (const indexed of [true, false]) {
  const face = item(indexed ? joined : joined.toNonIndexed(), -5);
  const door = item(indexed ? opening : opening.toNonIndexed(), -5);
  assert.equal(run([face, ...hidden]).length, 1, 'complete face inside combined geometry');
  assert.equal(run([door, ...hidden]).length, 33, 'an opening inside one mesh remains open');
  face.geometry.setDrawRange(0, 6);
  assert.equal(run([face, ...hidden]).length, 33, 'a partial draw cannot fill the cache');
}
bypass(r.backend._stream, 'step', true);
bypass(r.records, 'enabled', false);
bypass(r.records, 'probe', true);
const instanced = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicMaterial(), 2);
const earlier = { object: instanced, geometry: instanced.geometry, material: instanced.material, group: null };
assert.equal(run([earlier, wall, ...hidden]).length, 2, 'ordinary instances can precede a wall');
// A texture upload may run game code that changes a later draw. Check
// both the current and the velocity stream, then remove the callback.
const skin = new T.SkinnedMesh(instanced.geometry, instanced.material);
skin.bind(new T.Skeleton([new T.Bone()]));
for (const [object, owner, names] of [
  [skin, skin.skeleton, ['boneTexture', 'previousBoneTexture']],
  [instanced, instanced, ['morphTexture', 'previousMorphTexture']]
]) {
  const draws = [{ ...earlier, object }, wall, ...hidden];
  for (const name of names) {
    const tex = owner[name] = new T.DataTexture();
    assert.equal(run(draws).length, 2, name);
    tex.onUpdate = () => assert.fail('visibility must not invoke an upload callback');
    assert.equal(run(draws).length, draws.length, name + ' upload is an ordering boundary');
    tex.onUpdate = null;
    assert.equal(run(draws).length, 2, name + ' can recover');
    owner[name] = null;
    tex.dispose();
  }
}
const bg = item(new T.SphereGeometry(), 0);
bg.material = bg.object.material = new T.MeshBasicNodeMaterial();
r._background = { has: () => true, get: () => ({ backgroundMesh: bg.object }) };
assert.equal(run([bg, wall, ...hidden]).length, 2, 'skip the renderer background by identity');
assert.equal(run([{ ...bg, object: bg.object.clone() }, wall, ...hidden]).length, 34, 'a custom node is a boundary');
wall.object.rotation.y = .22;
wall.object.updateMatrixWorld();
assert.equal(run([wall, ...hidden]).length, 1, 'oblique opaque wall');
wall.object.rotation.y = Math.PI;
wall.object.updateMatrixWorld();
assert.equal(run([wall, ...hidden]).length, hidden.length + 1, 'back-facing surface');
wall.object.rotation.y = 0;
wall.object.updateMatrixWorld();
wall.object.userData.static = false;
assert.equal(run().length, list.length);
delete wall.object.userData.static;
hidden[0].object.userData.batch = false;
assert.ok(run().includes(hidden[0]));
delete hidden[0].object.userData.batch;
const customBatch = new T.Group();
customBatch.userData.static = false;
customBatch.add(wall.object);
assert.equal(run().length, list.length, 'parent veto');
scene.add(wall.object);
const near = item(new T.BoxGeometry(3, 3, 2), -1);
assert.equal(run([near, ...hidden]).length, hidden.length + 1, 'near-plane crossing');
// Model translation and vertex coordinates are separately rounded on the
// device. Subtraction in f64 would produce a very different visible face.
const big = 1e8;
function rebasedPlane(size, x, z) {
  const g = new T.PlaneGeometry(size, size), p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    p.setX(i, p.getX(i) + x);
    p.setZ(i, z);
  }
  return g;
}
const front = item(new T.BoxGeometry(.4, .4, .4), -6);
const behind = item(rebasedPlane(4, 0, big), -big - 5);
assert.equal(Math.fround(behind.object.position.z) + big, -8);
assert.ok(run([behind, front, ...hidden]).includes(front), 'rounded wall is farther away than the candidate');
const clipped = item(rebasedPlane(.2, 0, big), -big - .2);
assert.equal(Math.fround(clipped.object.position.z) + big, 0);
assert.ok(run([clipped, front, ...hidden]).includes(front), 'rounded wall falls through the near plane');
const shifted = item(rebasedPlane(8, big + 4, 0), -5, -big - 4);
const left = item(new T.BoxGeometry(.4, .4, .4), -6, -2);
assert.equal(Math.fround(shifted.object.position.x) + big, 0);
assert.ok(run([shifted, left, ...hidden]).includes(left), 'rounded wall leaves the left edge open');
const advanced = item(rebasedPlane(.5, 0, big), -big - 11);
const closer = item(new T.PlaneGeometry(8, 8), -10);
assert.equal(Math.fround(advanced.object.position.z) + big, -8);
assert.ok(run([closer, advanced, ...hidden]).includes(advanced), 'check candidate precision as well as wall precision');
const shallow = item(new T.PlaneGeometry(.5, .5), -5.003);
const depth16 = z => Math.round(new T.Vector3(0, 0, z).applyMatrix4(camera.projectionMatrix).z * 65535);
assert.equal(depth16(-5), depth16(-5.003));
assert.ok(run([wall, shallow, ...hidden]).includes(shallow), 'near-equal depths may quantize to the same D16 sample');
wall.object.position.x = 6; wall.object.updateMatrixWorld();
assert.equal(run().length, list.length, 'movement immediately opens the view');
wall.object.position.x = 0; wall.object.updateMatrixWorld();
occlusion.enabled = false;
assert.equal(run().length, list.length, 'explicit false on a default-off query path');
console.log('PASS same-view coverage, depth, cutouts, callbacks, grouping and explicit bypass');
