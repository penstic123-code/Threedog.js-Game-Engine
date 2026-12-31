import '../src/register.js';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Use r188's real node, uniform and record owners. No native module or GPU.
const stub = 'data:text/javascript,' + encodeURIComponent('export const native = {}, isDeviceLost = () => false;');
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(id, ctx, next) {
  if (id.endsWith('/addon.js') && new URL(id, ctx.parentURL).href === addon) return { shortCircuit: true, url: stub };
  return next(id, ctx);
} });
const { default: Renderer } = await import('../src/NativeRenderer.js');
const { ViewBindings } = await import('../src/scene/viewBindings.js');
hooks.deregister();
const { native } = await import(stub);
const T = await import('three/webgpu');
const { default: RenderContext } = await import('three/src/renderers/common/RenderContext.js');
for (const name of ['sceneWalk','sceneWorld','sceneCull','sceneCreate','sceneRelease','sceneSync']) {
  native[name] = () => assert.fail(name);
}
const r = new Renderer({ width: 64, height: 64 });
const b = r.backend;
b._stream.step = false; // exercise packet creation even from a DEBUG test runner
let next = 100;
const releases = [];
native.createSampler = native.createBuffer = () => ++next;
native.release = id => releases.push(id);
native.writeBuffer = native.executeStream = () => {};
b.init = async () => { b.renderer = r; };
b.createTexture = t => { b.get(t).id = ++next; };
b.updateTexture = b.generateMipmaps = () => {};
b.createProgram = () => {};
b.createRenderPipeline = ro => { b.get(ro.pipeline).pipeline = ++next; };
b._passDepth = 1;
await r.init();
const camera = new T.PerspectiveCamera(), scene = new T.Scene(), geo = new T.BoxGeometry();
const lights = r._renderLists.get(scene, camera, r.lighting).lightsNode;
const light = new T.DirectionalLight();
light.castShadow = r.shadowMap.enabled = true;
lights.setLights([light]);
let shadowCalls = 0;
r.render = () => { shadowCalls++; };
scene.add(light);
const { CascadeNode } = await import('../../engine/render/cascades.tsl.js');
const host = { renderer: r, scene, camera };
host._cascades = new CascadeNode(host, light, { cascades: 2, maxFar: 80, split: 'practical', lightMargin: 20, fade: false });
host.quality = { camera };
r._renderDepth = 1;
r._nativeDrawing.secondary.engine = host;
const ctx = r._currentRenderContext = new RenderContext();
const { mrt, output, velocity } = await import('three/tsl');
const target = new T.RenderTarget(64, 64, { count: 2 });
target.textures[0].name = 'output';
target.textures[1].name = 'velocity';
r.setRenderTarget(target);
r.setMRT(mrt({output, velocity}));
const frame = r._nodes.nodeFrame;
frame.renderId = 1;
function draw(m, x, count = 0) {
  const o = count ? new T.InstancedMesh(geo, m, count) : new T.Mesh(geo, m);
  o.castShadow = o.receiveShadow = true;
  o.position.x = x;
  o.updateMatrixWorld();
  scene.add(o);
  r._renderObjectDirect(o, m, scene, camera, lights, null, null, null);
  return r.records._find(o, m, ctx, lights, null, null);
}
const m = new T.MeshStandardMaterial({ map: Object.assign(new T.DataTexture(new Uint8Array(4), 1, 1), { needsUpdate: true }), alphaTest: 0.5 });
const a = draw(m, 3), c = draw(m, 5), d = draw(new T.MeshBasicMaterial(), 7);
const inst = draw(m, 9, 3);
const view = new ViewBindings(r);
const upload = b.updateBinding.bind(b);
const staticBytes = [];
b.updateBinding = group => { staticBytes.push(group.buffer.slice()); upload(group); };
const submit = rec => r._renderObjectDirect(rec.ro.object, rec.material, scene, camera, lights, null, null, null);
submit(a);
submit(c);
assert.ok(c.jsStale);
const expected = c.groups[0].buffer.slice();
c.groups[0].buffer.fill(-999);
assert.equal(view.add(a, 11), null);
assert.equal(view.add(c, 12), null);
assert.deepEqual(staticBytes[1], expected);
assert.equal(view.add(d, 13), null);
const motion = view.motionWords();
assert.ok(motion instanceof Uint32Array);
assert.deepEqual([...motion], [a, c, d].flatMap((rec, i) =>
  [11 + i, rec.cls.groupCount, rec.cls.patches.length / 3, b.get(view.owned[i]).id, ...rec.cls.patches]));
const first = view.finish();
assert.equal(view.motionWords().length, 0);
assert.deepEqual([...first.slice(0, 4)], [1, 3, 11, a.draw.length]);
assert.equal(view.add(inst, 14), null);
assert.deepEqual([...view.finish().slice(0, 4)], [1, 1, 14, inst.draw.length]);
assert.deepEqual([...view.finish()], [1, 0]);
assert.equal(view.layouts.size, 3);
const owned = view.owned.map(u => b.get(u).id);
assert.equal(new Set(owned).size, 4);
assert.ok(first.includes(owned[0]));
assert.ok(!first.includes(a.ids[0]));
assert.ok(first.includes(b.get(a.uniforms[0]).id));

// Only installed slots sharing a dependency should retire. Identity
// follows slot swaps, including a record used by multiple entries.
const local = new ViewBindings(r);
for (const [slot, rec] of [[1, a], [2, a], [3, c], [4, d]]) assert.equal(local.add(rec, slot), null);
local.finish();
local.invalidateResource({});
assert(local.valid);
assert(!local.exclusiveBuffer(b.get(m.map)));
local.invalidateResource(a);
assert(!local.valid);
assert.deepEqual(local.dirtySlots, new Set([1, 2]));
assert(!local.remap(new Map([[1, 3]])));
assert(!local.remap(new Map([[1, 0], [2, 0]])));
assert(local.remap(new Map([[1, 3], [3, 1], [2, 0], [99, 98]])));
assert.deepEqual(local.dirtySlots, new Set([3, 0]));
assert.equal(local.entries.get(1).rec, c);
assert(local.remove(0));
assert(a.views.has(local));
assert(!local.valid);
assert(local.remove(3));
assert(!a.views.has(local));
assert(local.valid);
assert(local.exclusiveBuffer(b.get(m.map)));
local.invalidateResource(a);
assert(local.valid);
local.invalidateResource(m.map);
assert.deepEqual(local.dirtySlots, new Set([1]));
assert(local.remove(1));
assert(local.valid);
assert(!b.get(m.map).viewReaders.has(local));
local.invalidateResource(geo);
assert.deepEqual(local.dirtySlots, new Set([4]));
local.invalidateResource(null);
assert(local.remove(4));
assert(!local.valid);
local.dispose();
const shared = new ViewBindings(r);
assert.equal(shared.add(a, 1), null);
assert.equal(shared.add(c, 2), null);
assert.equal(shared.add(d, 3), null);
shared.finish();
shared.invalidateResource(m);
assert.deepEqual(shared.dirtySlots, new Set([1, 2]));
assert(shared.remove(1));
assert(!shared.valid);
assert(shared.remove(2));
assert(shared.valid);
assert.equal(shared.entries.get(3).rec, d);
shared.dispose();

const nextFrame = () => { ++frame.renderId; ++frame.frameId; ++r._renderEpoch; };
const calls = shadowCalls;
const renderGroup = a.uniforms[0];
const viewMatrix = renderGroup.uniforms.find(u => u.nodeUniform.node.name === 'cameraViewMatrix');
const writes = [];
b.updateBinding = group => { writes.push(group); upload(group); };
const regular = r._nodes.updateForRender;
const move = (rec, x) => {
  rec.ro.object.position.x = x;
  rec.ro.object.updateMatrixWorld();
};
const alternate = new T.PerspectiveCamera();
move(a, 81);
velocity.update({ frameId: frame.frameId, camera: alternate, object: a.ro.object });
const oldVelocity = velocity.previousModelWorldMatrix.value.clone();
move(a, 17); // representative is culled, only c will be requested
r._nodes.updateForRender = () => assert.fail('per-object update during refresh');
for (const x of [4, 6]) {
  nextFrame();
  camera.position.x = x;
  camera.updateMatrixWorld();
  assert.equal(view.refresh(camera), null);
  assert.equal(renderGroup.buffer[viewMatrix.offset + 12], -x);
  if (x === 4) {
    assert.equal(view.previous(Uint32Array.of(12), camera)[12], 5);
    move(a, 19);
  } else {
    const slots = Uint32Array.of(12, 11);
    const history = view.previous(slots, camera);
    assert.ok(history instanceof Float64Array);
    assert.deepEqual([...history], [5, 3].flatMap(v => new T.Matrix4().makeTranslation(v, 0, 0).elements));
    assert.deepEqual(view.previous(slots, camera), history);
    assert.equal(view.previous(slots, new T.PerspectiveCamera()), null);
    assert.equal(view.previous(Uint32Array.of(99), camera), null);
    assert.ok(velocity.previousModelWorldMatrix.value.equals(oldVelocity));
    velocity.update({ frameId: frame.frameId, camera: alternate, object: a.ro.object });
    assert.equal(velocity.previousModelWorldMatrix.value.elements[12], 81);
    velocity.update({ frameId: frame.frameId, camera, object: a.ro.object });
    assert.equal(velocity.previousModelWorldMatrix.value.elements[12], 3);
  }
}
assert.equal(velocity.previousCameraViewMatrix.value.elements[12], -4);
assert.equal(shadowCalls, calls + 4);
assert.ok(writes.every(u => u.groupNode.shared));
assert.ok(writes.includes(a.uniforms[1]), 'cascade splits');
assert.equal(view.refresh(new T.PerspectiveCamera()), 'pass');
r._nodes.updateForRender = regular;
const rebuilt = new ViewBindings(r);
assert.equal(rebuilt.add(a, 1), null, 'non-stationary history at installation');
assert.equal(rebuilt.add(c, 2), null);
assert.equal(rebuilt.add(inst, 3, true), null);
assert.deepEqual([...rebuilt.motionWords()], [a,c].flatMap((rec, i) =>
  [i+1, rec.cls.groupCount, rec.cls.patches.length / 3, b.get(rebuilt.owned[i]).id, ...rec.cls.patches]));
rebuilt.finish();
assert.equal(rebuilt.previous(Uint32Array.of(3), camera), null);
const oldIds = rebuilt.owned.map(u => b.get(u).id);
assert.ok(oldIds.every(id => !owned.includes(id)));
const proxyData = b.get(inst.ro.object.instanceMatrix);
assert.ok(proxyData.viewReaders.has(rebuilt));
assert.equal(rebuilt.remove(3), true);
assert.ok(!proxyData.viewReaders.has(rebuilt));
assert.ok(proxyData.viewReaders.has(view));
assert.equal(rebuilt.remove(1), true);
assert.ok(!a.views.has(rebuilt) && !inst.views.has(rebuilt) && c.views.has(rebuilt));
assert.ok(b.get(m.map).viewReaders.has(rebuilt));
assert.ok(b.get(c.attrs[0]).viewReaders.has(rebuilt));
assert.equal(rebuilt.refresh(camera), null);
assert.equal(rebuilt.layouts.get(c.state).ro, c.ro);
nextFrame();
assert.equal(view.refresh(camera), null);
assert.equal(view.previous(Uint32Array.of(11), camera)[12], 19);
rebuilt.dispose();
assert.ok(!b.get(m.map).viewReaders.has(rebuilt));
assert.ok(!b.get(c.attrs[0]).viewReaders.has(rebuilt));
const recycled = new ViewBindings(r);
const tempGeneration = b._texReallocGen;
if (b._samplerGeneration !== undefined) {
  ++b._texReallocGen;
  assert.equal(view.refresh(camera), null, 'unrelated texture reallocation');
  b._texReallocGen = tempGeneration;
}
move(a, 21);
const { PATCH_MAT4, PATCH_PREV } = await import('../src/scene/records.js');
let recycledBytes;
const track = b.updateBinding;
b.updateBinding = group => { recycledBytes = group.buffer.slice(); track(group); };
assert.equal(recycled.add(a, 4), null);
b.updateBinding = track;
assert.ok(oldIds.includes(b.get(recycled.owned[0]).id));
const translations = new Map();
for (let i = 0; i < a.cls.patches.length; i += 3) {
  const kind = a.cls.patches[i + 1];
  if (kind === PATCH_MAT4 || kind === PATCH_PREV)
    translations.set(kind, recycledBytes[a.cls.patches[i + 2] / 4 + 12]);
}
assert.equal(translations.get(PATCH_MAT4), 21);
assert.equal(translations.get(PATCH_PREV), 19);
assert.equal(recycled.previous(Uint32Array.of(4), camera)[12], 19);
b._stream.onUniformRejected(b.get(recycled.owned[0]));
assert.equal(recycled.valid, false);
assert.equal(view.valid, true);
recycled.dispose();
move(a, 3);

// Simulate a cold edge-trimmed draw. The resident packet must contain
// all instances, with enough data to repeat conservativeClip after a turn.
const { instanceRange } = await import('../src/scene/instanceRange.js');
const grain = new T.SphereGeometry(.075, 16, 12);
grain.computeBoundingSphere();
const cloud = new T.InstancedMesh(grain, d.material, 12);
cloud.position.set(3, -4, -8);
cloud.rotation.y = .6;
cloud.updateMatrixWorld();
for (let i = 0; i < cloud.count; ++i)
  cloud.setMatrixAt(i, new T.Matrix4().makeTranslation(i < 2 ? -30 : i >= 10 ? 30 : i * .1, 0, 0));
let reference;
native.instanceEdges = (stream, clip) => { reference = clip.slice(); return 2 | (2 << 16); };
native.surfaceRanges = native.instanceRanges = () => assert.fail('unexpected split dispatch');
r._renderObjectDirect(cloud, cloud.material, scene, camera, lights, null, null, null);
const batch = r.records._find(cloud, cloud.material, ctx, lights, null, null);
assert.equal(batch.draw[4], 8);
const ranged = new ViewBindings(r);
assert.equal(ranged.add(batch, 20), null);
const packet = ranged.finish(), at = batch.draw.length + 4;
assert.deepEqual([...packet.slice(0, 4)], [2, 1, 20, batch.draw.length]);
assert.equal(packet[4 + 4], 12);
assert.equal(packet[4 + 6], 0);
assert.equal(packet[at], 16 + 12 * 16);
assert.deepEqual(packet.slice(at + 17), new Uint32Array(cloud.instanceMatrix.array.buffer));
const terms = new Float64Array(packet.slice(at + 1, at + 17).buffer);
for (const x of [6, 20, 1e7]) {
  camera.position.x = x;
  camera.updateMatrixWorld();
  instanceRange(batch.ro, batch.vertexCount, batch.instanceCount);
  const projection = ranged.projection(camera);
  const padded = new T.Matrix4().fromArray(projection).multiply(cloud.matrixWorld).elements;
  const error = k => projection[k+16]*terms[4] + projection[k+20]*terms[5] +
    projection[k+24]*terms[6] + projection[k+28]*terms[7];
  if (!projection[32]) padded[14] += error(2);
  padded[15] += error(3) + Math.max(error(0), error(1), projection[32] ? error(2) : 2*error(2));
  assert.deepEqual([...reference], [...padded, ...terms.slice(0, 4), projection[32]]);
}
camera.position.x = 6;
camera.updateMatrixWorld();
assert.equal(instanceRange(batch.ro, 32768, 12, true), null);
assert.equal(instanceRange(batch.ro, 98304, 12, true), null);
ranged.dispose();

// A direct r188 refresh in the same view must pack identical shared bytes.
for (const rec of [a, c, d, inst]) {
  const before = rec.uniforms.filter(u => u.groupNode.shared).map(u => u.buffer.slice());
  r._nodes.updateForRender(rec.ro);
  const data = rec.uniforms.filter(u => u.groupNode.shared);
  data.forEach((u, i) => { u.update(); assert.deepEqual(u.buffer, before[i]); });
}

// Resource, pass, callback and descriptor changes must fail closed.
const blocked = new ViewBindings(r);
assert.equal(blocked.add(undefined, 1), 'missing record');
const flags = d.draw[1];
d.draw[1] |= 4;
assert.equal(blocked.add(d, 1), 'draw range');
d.draw[1] = flags;
const index = 11 + d.draw[9], saved = d.draw[index];
d.draw[index] = 0;
assert.equal(blocked.add(d, 1), 'binding handle');
d.draw[index] = saved;
d.ro.object.onAfterRender = () => assert.fail('callback');
assert.equal(blocked.add(d, 1), 'object');
delete d.ro.object.onAfterRender;
r.records.inCallback = true;
assert.equal(blocked.add(d, 1), 'pass');
r.records.inCallback = false;
assert.deepEqual([...blocked.finish()], [1, 0]);
blocked.dispose();
r.records.enabled = false;
submit(a);
submit(c);
r.records.enabled = true;
nextFrame();
submit(a);
submit(c);
const resumed = new ViewBindings(r);
assert.equal(resumed.add(c, 1), null);
b._stream.onUniformRejected(b.get(resumed.owned[0]));
assert.equal(resumed.valid, false);
resumed.dispose();

const previous = r.getMRT();
r.setMRT(null);
assert.equal(view.refresh(camera), 'pass');
const shadow = a.state.updateBeforeNodes.find(n => n.shadowMap?.depthTexture);
scene.overrideMaterial = shadow.getShadowMaterial();
const obj = d.ro.object;
r.renderObject(obj, scene, camera, geo, obj.material, null, lights);
const caster = r.records._find(obj, scene.overrideMaterial, ctx, lights, obj.material, null);
const depth = new ViewBindings(r);
assert.equal(depth.add(caster, 17), null);
depth.finish();
nextFrame();
assert.equal(depth.refresh(camera), null);
depth.invalidateResource(obj.material);
assert.deepEqual(depth.dirtySlots, new Set([17]));
assert(depth.remove(17));
assert(depth.valid);
scene.overrideMaterial = null;
assert.equal(depth.refresh(camera), 'pass');
depth.dispose();
r.setMRT(previous);
const textured = new ViewBindings(r);
assert.equal(textured.add(a, 0), null);
assert.equal(textured.add(d, 2), null);
textured.finish();
const other = new ViewBindings(r);
assert.equal(other.add(d, 1), null);
b._releaseTexture(b.get(m.map));
assert.equal(textured.valid, false);
assert.deepEqual(textured.dirtySlots, new Set([0]));
assert(textured.remove(0));
assert(textured.valid);
assert.equal(other.valid, true);
textured.dispose();
b.textureLodBias = -1;
assert.equal(view.refresh(camera), 'resource generation');
assert.equal(other.refresh(camera), 'resource generation', 'sampler policy change');
view.dispose();
view.dispose();
ViewBindings.releasePool(r);
ViewBindings.releasePool(r);
for (const id of [...owned, ...oldIds]) assert.equal(releases.filter(handle => handle === id).length, 1);
assert.equal(view.valid, false);
assert.equal(view.add(a, 1), 'resource generation');
d.material.dispose();
assert.equal(other.valid, false);
assert.deepEqual(other.dirtySlots, new Set([1]));
other.dispose();
ViewBindings.releasePool(r);

// The preceding cases ran without the new capability. Give the stub the
// same word-based scatter contract as the addon and compare every live
// field against Three, including when the first owner disappears.
const patched = new Map();
let patchCalls = 0;
native.scenePatchViewGroups = (ranges, source) => {
  ++patchCalls;
  assert.equal(b._stream.pos, 0, 'earlier ordered writes must drain first');
  const words = new Uint32Array(source.buffer, source.byteOffset, source.length);
  for (let p = 0; p < ranges.length;) {
    const id = ranges[p++], count = ranges[p++], out = new Uint32Array(512);
    assert.ok(!releases.includes(id));
    for (let j = 0; j < count; j++) {
      const src = ranges[p++], dst = ranges[p++], size = ranges[p++];
      out.set(words.subarray(src, src + size), dst);
    }
    patched.set(id, out);
  }
};
const ambient = new T.AmbientLight(), sun = new T.DirectionalLight();
const sky = new T.HemisphereLight(), point = new T.PointLight();
lights.setLights([ambient, sun, sky, point]);
nextFrame();
const standard = new T.MeshStandardMaterial();
const records = [draw(standard, 1), draw(standard, 2), draw(new T.MeshBasicMaterial(), 3), draw(standard, 4, 3)];
const warm = new ViewBindings(r);
for (const [slot, rec] of records.entries()) assert.equal(warm.add(rec, slot), null);
const packets = warm.finish(), ids = [];
for (let p = 2; p < packets.length;) {
  const slot = packets[p++], length = packets[p++], rec = records[slot];
  ids.push(packets[p + rec.draw.indexOf(b.get(rec.uniforms[0]).id, 11 + rec.draw[9])]);
  p += length;
}
function verifyWarm(first) {
  nextFrame();
  ambient.intensity += .25;
  sun.position.x += .5;
  sun.updateMatrixWorld();
  sky.groundColor.g += .1;
  point.distance += .5;
  point.position.y += .3;
  point.updateMatrixWorld();
  camera.position.x++;
  camera.updateMatrixWorld();
  const cost = { layoutUpdates: 0, sharedUpdates: 0, sharedGroups: 0 };
  const get = r._nodes.getNodeFrameForRender;
  let representatives = 0;
  r._nodes.getNodeFrameForRender = function (...args) { ++representatives; return get.apply(this, args); };
  const calls = patchCalls;
  try { assert.equal(warm.refresh(camera, cost), null); }
  finally { r._nodes.getNodeFrameForRender = get; }
  assert.equal(representatives, 0, 'standard sources must not revisit render objects');
  assert.equal(cost.layoutUpdates, 0);
  assert.equal(patchCalls, calls + 1);
  assert.ok(cost.sharedUpdates > 0 && cost.sharedGroups >= 2);
  for (let i = first; i < records.length; ++i) {
    const rec = records[i], group = rec.uniforms[0];
    r._nodes.updateForRender(rec.ro);
    group.update();
    assert.notEqual(ids[i], b.get(group).id, 'keep Three shadow ownership separate');
    const expected = new Uint32Array(group.buffer.buffer);
    for (const u of group.uniforms) assert.deepEqual(patched.get(ids[i]).slice(u.offset, u.offset + u.itemSize),
      expected.slice(u.offset, u.offset + u.itemSize), 'shared input ' + u.nodeUniform.node.id);
  }
}
verifyWarm(0);
assert.ok(warm.remove(0));
verifyWarm(1);
assert.ok(warm.remove(1));
verifyWarm(2);
const source = records[2].uniforms[0].uniforms.find(u => u.nodeUniform.node.name === 'cameraViewMatrix').nodeUniform.node;
const savedReference = source.updateReference;
source.updateReference = () => assert.fail('changed callback cannot be consumed by a shared plan');
try { assert.ok(warm.refresh(camera), 'unstable callback rejects the plan before patching'); }
finally { source.updateReference = savedReference; }
verifyWarm(2);
// A failed flush can leave the source pack newer than the native shadow.
// A same-frame retry must publish even if no input changes again.
nextFrame();
camera.position.x++;
camera.updateMatrixWorld();
const flush = b._stream.flush;
b._stream.viewport(0, 0, 64, 64);
b._stream.flush = () => { b._stream.discard(); throw new Error('rejected prior command'); };
const oldPatchCount = patchCalls;
try { assert.throws(() => warm.refresh(camera), /rejected prior command/); }
finally { b._stream.flush = flush; }
assert.equal(patchCalls, oldPatchCount);
assert.equal(warm.refresh(camera), null);
assert.equal(patchCalls, oldPatchCount + 1, 'retry interrupted publication');
assert.equal(warm.refresh(camera), null);
assert.equal(patchCalls, oldPatchCount + 1, 'unchanged private data stays resident');
warm.dispose();
// A stock TSL light input can have its render callback replaced *before*
// capture. Keep its first consumer and render frequency even then.
const { lightPosition } = await import('three/tsl');
const position = lightPosition(sun), updatePosition = position.update;
const receivers = [], custom = new ViewBindings(r);
try {
  position.onRenderUpdate(({ object, material }, self) => {
    receivers.push([object, material]);
    return self.value.setFromMatrixPosition(sun.matrixWorld);
  });
  for (const [i, rec] of records.entries()) assert.equal(custom.add(rec, i), null);
  custom.finish();
  receivers.length = 0;
  for (const slot of [0, 1, 3]) {
    nextFrame();
    assert.equal(custom.refresh(camera), null);
    assert.equal(custom.refresh(camera), null);
    assert.equal(receivers.length, 1);
    assert.equal(receivers[0][0] === records[slot].ro.object, true, 'preserve callback object');
    assert.equal(receivers[0][1] === records[slot].ro.material, true, 'preserve callback material');
    receivers.length = 0;
    assert.ok(custom.remove(slot));
  }
} finally {
  position.update = updatePosition;
  custom.dispose();
}
ViewBindings.releasePool(r);
for (const id of new Set(ids)) assert.equal(releases.filter(handle => handle === id).length, 1);
console.log('view bindings CPU checks passed');

