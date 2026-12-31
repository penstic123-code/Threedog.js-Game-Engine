// Exercise real TSL references and RecordTable without a GPU or a built addon.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import '../src/register.js';

const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon)
    return { shortCircuit: true, url: 'data:text/javascript,export const native={}' };
  return next(spec, ctx);
} });
const { RecordTable } = await import('../src/scene/records.js').finally(() => hooks.deregister());
const { Mesh, MeshBasicMaterial, MeshBasicNodeMaterial, NodeFrame, PlaneGeometry, PerspectiveCamera, ReferenceNode, Scene, Texture } = await import('three/webgpu');
const { reference, materialReference, rendererReference, userData, objectPosition, objectRadius, output, velocity } = await import('three/tsl');
const { canUseRuns, MeshRuns, runCandidate } = await import('../src/scene/meshRuns.js');
const { default: ModelNode } = await import('three/src/nodes/accessors/ModelNode.js');
const { default: NodeSampler } = await import('three/src/renderers/common/nodes/NodeSampler.js');
const { RenderObjectRefreshType: Refresh } = await import('three/src/constants.js');

function replay(create, expected, redirect = null, reusable = expected[0] === expected[1]) {
  const material = new MeshBasicNodeMaterial(), geometry = new PlaneGeometry();
  const scene = new Scene(), camera = new PerspectiveCamera();
  const a = new Mesh(geometry, material), b = new Mesh(geometry, material);
  a.userData.tint = .25;
  b.userData.tint = .75;
  a.matrixWorld.elements[12] = .25;
  b.matrixWorld.elements[12] = .75;
  const ref = create(a.userData, a, b);
  const uniform = ref.previousModelWorldMatrix ?? ref.uniformNode ?? ref.node;
  const value = () => {
    const v = (uniform ?? ref.node).value;
    if (v?.isMatrix4) return v.elements[12];
    return v?.isVector3 ? v.x : v;
  };
  const frame = new NodeFrame();
  frame.camera = camera;
  frame.material = material;
  const state = { updateBeforeNodes: [], updateAfterNodes: ref.updateAfterType === 'object' ? [ref] : [],
    updateNodes: [ref], observer: { hasNode: true } };
  let source;
  const backend = { _texReallocGen: 0, get: x => x, _stream: { submit(packet, ids) { source = ids?.[0]; } } };
  const renderer = { backend, contextNode: {}, _currentRenderContext: {}, _currentSourceMaterial: null,
    _currentRenderBundle: null, _nodes: { nodeFrame: frame, getNodeFrameForRender: () => frame,
      updateAfter: () => frame.updateAfterNode(ref) }, _attributes: { get: x => x }, info: { frame: 1, update() {} } };
  const table = new RecordTable(renderer);
  function capture(object, id) {
    frame.object = object;
    frame.updateNode(ref);
    const binding = { id, isUniformBuffer: true, isNodeUniformsGroup: true, groupNode: { shared: false },
      uniforms: [{ nodeUniform: { node: uniform ?? ref.node }, offset: 0 }] };
    const bindings = [binding];
    if (ref.node?.isTextureNode) {
      const sampler = new NodeSampler('map', ref.node, { updateType: 'object' });
      sampler.update();
      bindings.push(sampler);
    }
    backend._lastDrawRo = { renderer, object, material, geometry: object.geometry, scene, camera, clippingContext: null,
      pipeline: { pipeline: 55 }, version: material.version, attributes: [], getNodeBuilderState: () => state,
      getMonitor: () => state.observer,
      getBindings: () => [{ bindings }], getVertexBuffers: () => [], getIndex: () => object.geometry.index,
      getDrawParameters: () => ({ vertexCount: 6, instanceCount: 1 }) };
    backend._lastDrawRo.drawPacket = backend._lastPacket = { draw: Uint32Array.of(5, 0, 55, 6, 1, 0, 0) };
    table.capture(undefined, object, material, null, null, null, null);
    return value();
  }
  const values = [capture(a, 11), capture(b, 12)];
  assert.deepEqual(values, expected);
  assert.equal(table.tryFast(b, material, camera, null, null, null, null), reusable);
  assert.equal(source, reusable ? 11 : undefined);
  if (redirect) {
    redirect(ref);
    frame.updateNode(ref);
    assert.equal(value(), .75);
    assert.equal(table.tryFast(b, material, camera, null, null, null, null), false, 'late per-object reference');
  }
  const check = (expectedValue, canReplay) => {
    frame.updateNode(ref);
    assert.equal(ref.node.value, expectedValue);
    assert.equal(table.tryFast(b, material, camera, null, null, null, null), canReplay);
  };
  return { check, table, renderer, scene, camera, material, a, b, ref };
}

function fromObject(frame) { return this.reference = frame.object.userData; }
test('velocity reference redirects disable replay even after capture', () => {
  try {
    replay(() => velocity, [.25, .75], ref => ref.onReference(() => ref), true);
    replay(() => velocity, [.25, .75]);
  } finally { delete velocity.updateReference; }
});
test('velocity runs respect reference hooks installed after list admission', () => {
  const geometry = new PlaneGeometry(), material = new MeshBasicMaterial();
  const list = Array.from({ length: 16 }, () => ({ geometry, material, group: null, object: new Mesh(geometry, material) }));
  const frame = new NodeFrame(), runs = new MeshRuns(), camera = new PerspectiveCamera();
  const r = { backend: {}, getMRT: () => ({ outputNodes: { output, velocity } }), _nodes: { nodeFrame: frame },
    drawnAt: new WeakMap(), info: { frame: 1 }, frame: { mergedDraws: 0, views: { velocityMerged: 0 } }, _renderEpoch: 1 };
  const take = () => runs.take(r, list, 0, { skipTo: 0, singleTo: 0 }, camera);
  const seen = [];
  try {
    assert.ok(canUseRuns(r, list, {}));
    assert.equal(take().count, list.length);
    velocity.onReference(f => { seen.push(f.object); return velocity; });
    const proxy = take();
    frame.camera = camera;
    for (const item of proxy ? [{ object: proxy }] : list) { frame.object = item.object; frame.updateNode(velocity); }
    assert.equal(seen.length, list.length);
    assert.ok(seen.every((o, i) => o === list[i].object));
    assert.equal(canUseRuns(r, list, {}), false);
  } finally { delete velocity.updateReference; runs.dispose(); }
});
test('instance runs reserve only a suffix that can consume ordinary meshes', async () => {
  const { InstancedMesh } = await import('three/webgpu');
  const geometry = new PlaneGeometry(), material = new MeshBasicMaterial();
  const entry = object => ({ object, geometry, material, group: null, clippingContext: null });
  const scan = { skipTo: 0, singleTo: 0 };
  const list = Array.from({ length: 32 }, () => entry(new Mesh(geometry, material)));
  const existing = new InstancedMesh(geometry, material, 8);
  try {
    assert.ok(runCandidate(list, 0, scan));
    for (const i of [0, 1, 15]) assert.equal(runCandidate(list.with(i, entry(existing)), 0, scan), false);
    assert.ok(runCandidate(list.with(0, entry(existing)), 1, scan));
    list[1].object.count = 4;
    assert.equal(runCandidate(list, 0, scan), false);
  } finally { existing.dispose(); geometry.dispose(); material.dispose(); }
});

test('custom velocity after-update is not a stock motion pass', () => {
  try {
    velocity.updateAfterType = 'object';
    velocity.updateAfter = () => {};
    replay(() => velocity, [.25, .75]);
  } finally { velocity.updateAfterType = 'none'; delete velocity.updateAfter; }
});
test('cached classification is invalidated by a live reference override', () => {
  replay(data => reference('tint', 'float', data), [.25, .25], ref => ref.onReference(fromObject));
});
function trackObject(frame) { this.object3d = frame.object; return this; }
test('objectPosition can be redirected before or after capture', () => {
  replay((_, a) => objectPosition(a).onReference(trackObject), [.25, .75]);
  replay((_, a) => objectPosition(a), [.25, .25], ref => ref.onReference(trackObject));
});
test('a stock model position is patched but its live callback must run', () => {
  replay(() => new ModelNode(ModelNode.POSITION), [.25, .75], ref => ref.onObjectUpdate(function (frame) {
    this.uniformNode.value.x = frame.object.userData.tint;
  }), true);
});
test('r188 objectRadius reads the drawn geometry even for a fixed source', () => {
  replay((_, a, b) => {
    a.geometry = new PlaneGeometry(3, 4);
    b.geometry = new PlaneGeometry(6, 8);
    return objectRadius(a);
  }, [2.5, 5]);
});
test('fixed and material references retain replay', () => {
  replay(data => reference('tint', 'float', data), [.25, .25]);
  replay(data => userData('tint', 'float', data), [.25, .25]);
  replay(data => rendererReference('tint', 'float', data), [.25, .25]);
  replay(() => materialReference('opacity', 'float'), [1, 1]);
});
test('material references follow a replacement fixed material without a version change', () => {
  const fixed = new MeshBasicMaterial({ opacity: .25 });
  const replacement = new MeshBasicMaterial({ opacity: .75 });
  replay(() => materialReference('opacity', 'float', fixed), [.25, .25], ref => { ref.material = replacement; });
  replay(() => materialReference('opacity', 'float'), [1, 1], ref => { ref.material = replacement; });
});
test('material references read the live property path, including in-place edits', () => {
  const fixed = new MeshBasicMaterial({ opacity: .25 });
  fixed.userData = { before: .25, after: .75 };
  replay(() => materialReference('userData.before', 'float', fixed), [.25, .25], ref => {
    ref.properties[1] = 'after';
  });
  replay(() => materialReference('opacity', 'float', fixed), [.25, .25], ref => {
    ref.properties = ['userData', 'after'];
  });
});
test('a direct texture binding rejects redirected references and accepts the restored source', () => {
  const map = new Texture(), other = new Texture(), ref = materialReference('map', 'texture');
  const { check } = replay((_, a) => {
    a.material.map = map;
    a.material.normalMap = other;
    return ref;
  }, [map, map]);
  ref.material = new MeshBasicMaterial({ map: other });
  check(other, false);
  ref.material = null;
  ref.properties[0] = 'normalMap';
  check(other, false);
  ref.properties[0] = 'map';
  const original = ref.node;
  ref.node = null;
  check(map, false);
  ref.node = original;
  check(map, true);
});

function bindingFixture(map) {
  const setup = map ? replay((_, a) => {
    a.material.map = map;
    return materialReference('map', 'texture');
  }, [map, map]) : replay(() => materialReference('opacity', 'float'), [1, 1]);
  const { renderer: r, table, a, b, scene, camera, material } = setup;
  const draw = object => table.tryFast(object, material, camera, null, null, null, null);
  const calls = { scans: 0, draws: 0 };
  Object.assign(r._nodes, { needsRefresh: () => Refresh.FULL, updateForRender() {}, updateGroup: () => false });
  r._geometries = { updateForRender() {} };
  r._pipelines = { updateForRender() {}, isReady: () => true };
  r._bindings = { updateForRender() { calls.scans++; } };
  r.backend.draw = () => { calls.draws++; };
  function prepare() {
    r._nodes.nodeFrame.renderId++;
    assert.equal(draw(a), false, 'new representative');
    assert.ok(table.prepare(table.beforeSlow(), scene, camera, null, null, null));
  }
  return { ...setup, calls, prepare, replaySecond: () => draw(b) };
}

test('pure UBO draws keep their packet across texture reallocations while sampled draws refresh', () => {
  for (const map of [null, new Texture()]) {
    const { renderer, calls, prepare, replaySecond, table } = bindingFixture(map);
    renderer.backend._texReallocGen++;
    assert.equal(replaySecond(), !map);
    prepare();
    assert.deepEqual(calls, map ? { scans: 1, draws: 1 } : { scans: 0, draws: 0 });
    assert.equal(table.summary().prepared, map ? 0 : 1);
  }
});

test('shared refresh still delegates mixed bindings after a sampler policy change', () => {
  const { renderer, calls, prepare } = bindingFixture(new Texture());
  renderer._nodes.needsRefresh = () => Refresh.SHARED;
  renderer._bindings.updateSharedForRender = () => { calls.scans++; };
  renderer.backend._texReallocGen++;
  prepare();
  assert.deepEqual(calls, { scans: 1, draws: 1 });
});

test('released samplers and cleared source maps fall back for replay and full refresh', () => {
  const { renderer, material, ref, calls, prepare, replaySecond, table, a, b } = bindingFixture(new Texture());
  for (const object of [a, b]) {
    const rec = table._find(object, material, renderer._currentRenderContext, null, null, null);
    rec.textures[0].reset();
    rec.textures[0].release();
  }
  material.map = ref.node.value = null;
  assert.equal(replaySecond(), false);
  prepare();
  assert.deepEqual(calls, { scans: 1, draws: 1 });
});
test('a custom onReference can override an explicit source', () => {
  replay(data => reference('tint', 'float', data).onReference(fromObject), [.25, .75]);
});
test('material references can be redirected per object', () => {
  replay(() => materialReference('tint', 'float').onReference(fromObject), [.25, .75]);
});
test('inherited type and material flags do not prove reference semantics', () => {
  class DynamicReference extends ReferenceNode {
    updateReference(frame) { return fromObject.call(this, frame); }
  }
  replay(data => new DynamicReference('tint', 'float', data), [.25, .75]);
  replay(() => Object.assign(reference('userData.tint', 'float'), { isMaterialReferenceNode: true }), [.25, .75]);
});
test('a custom update can change an otherwise fixed value', () => {
  replay(data => reference('tint', 'float', data).onObjectUpdate(function (frame) {
    this.reference = frame.object.userData;
    this.updateValue();
  }), [.25, .75]);
});
