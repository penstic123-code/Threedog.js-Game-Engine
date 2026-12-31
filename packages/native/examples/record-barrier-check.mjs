// Real Three dispatch, no device. Inspect replay eligibility at _queueObject.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import '../src/register.js';
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon)
    return { shortCircuit: true, url: 'data:text/javascript,export const native={},isDeviceLost=()=>false' };
  return next(spec, ctx);
} });
const { default: NativeRenderer } = await import('../src/NativeRenderer.js').finally(() => hooks.deregister());
const { default: NativeBackend } = await import('../src/NativeBackend.js');
const { RecordTable } = await import('../src/scene/records.js');
const { PathEvidence } = await import('../src/scene/optimizationReport.js');
const { default: RenderObject } = await import('three/src/renderers/common/RenderObject.js');
const { BufferAttributeNode } = await import('three/webgpu');
const { referenceAttribute, materialReference } = await import('three/tsl');
const { default: StandardDrawingPipeline } = await import('three/src/renderers/common/StandardDrawingPipeline.js');
const T = await import('three/webgpu');
const { beforeSettled, reflectionViews } = await import('../src/scene/reflection.js');

test('texture policy changes only rebuild dependent groups and explicit updates still win', () => {
  const backend = Object.create(NativeBackend.prototype);
  const u = { isUniformBuffer: true }, tex = { isSampledTexture: true, texture: {} };
  const pure = { bindings: [u] }, mixed = { bindings: [u, tex] };
  const data = new Map([[u, { id: 3 }], [tex.texture, { id: 7 }], [pure, {}], [mixed, {}]]);
  backend.get = x => data.get(x);
  backend._texReallocGen = 1;
  backend._groupScratch = [];
  const built = [];
  backend._buildBindGroup = group => {
    built.push(group);
    return NativeBackend.prototype._buildBindGroup.call(backend, group);
  };
  backend.createBindings(pure);
  backend.createBindings(mixed);
  built.length = 0;
  backend.textureLodBias = -1;
  data.get(tex.texture).id = 8;
  const groups = backend._collectGroups([pure, mixed]);
  assert.deepEqual(built, [mixed]);
  assert.deepEqual([...groups[1]], [3, 8]);
  data.get(u).id = 9;
  backend.updateBindings(pure);
  assert.deepEqual([...backend._getBindGroup(pure).ids], [9]);
  pure.bindings.push(tex);
  backend.updateBindings(pure);
  data.get(tex.texture).id = 10;
  backend.materialAnisotropy = 4;
  assert.deepEqual([...backend._getBindGroup(pure).ids], [9, 10]);
});

test('spans can only skip the current NodeFrame’s completed work', () => {
  const frame = new T.NodeFrame(), secondary = { level: 0 }, shared = new T.Node();
  const nodes = { nodeFrame: frame, updateBefore() {}, getNodeFrame() {}, getNodeFrameForRender() {} };
  const r = { _nodes: nodes, _nativeDrawing: { secondary } };
  reflectionViews(frame, secondary, nodes);
  frame.renderId = frame.frameId = 1;
  const ok = () => beforeSettled(r, [shared]);
  shared.updateBeforeType = T.NodeUpdateType.RENDER;
  let calls = 0;
  shared.updateBefore = () => ++calls > 1;
  assert.equal(ok(), false);
  frame.updateBeforeNode(shared);
  assert.equal(ok(), false, 'retry requested');
  frame.updateBeforeNode(shared);
  assert.equal(ok(), true);
  assert.equal(calls, 2);
  frame.renderId++;
  assert.equal(ok(), false);
  shared.updateBeforeType = T.NodeUpdateType.FRAME;
  frame.updateBeforeNode(shared);
  frame.renderId++;
  assert.equal(ok(), true);
  shared.onReference(() => shared);
  assert.equal(ok(), false, 'observable reference');
  delete shared.updateReference;
  assert.equal(ok(), true);
  const original = nodes.updateBefore;
  nodes.updateBefore = () => {};
  assert.equal(ok(), false, 'replaced manager method');
  nodes.updateBefore = original;
  shared.updateBeforeType = T.NodeUpdateType.OBJECT;
  assert.equal(ok(), false, 'per-object work');
  shared.updateBeforeType = T.NodeUpdateType.FRAME;
  frame.frameId++;
  assert.equal(ok(), false);
});

test('borrowed shadow nodes must also be solid in the current Three version cache', () => {
  const { r, list, material, spans, seen, draw } = shadowFixture();
  // Setting transparent does not advance version. A transparent map from
  // a previous view can still have a borrowed shadow node in r188.
  material.map = new T.Texture();
  material.transparent = true;
  assert.ok(r._getShadowNodes(material).colorNode);
  material.transparent = false;
  draw();
  assert.equal(seen.length, list.length);
  assert.deepEqual(spans, []);
  r._cacheShadowNodes.delete(material);
  draw();
  assert.ok(spans.length);
});

test('a stale native gather cannot authorize a new fallback render list', () => {
  const { r, gather, seen, list, draw, spans } = shadowFixture();
  gather.epoch = 54;
  r._renderEpoch = 55;
  draw();
  assert.equal(seen.length, list.length);
  assert.deepEqual(spans, []);
  gather.epoch = 55;
  draw();
  assert.ok(spans.length);
});

test('a custom model handedness method runs only at the ordinary draw boundary', () => {
  const { r, list, draw, seen, spans } = shadowFixture();
  const called = [], special = list[7].object;
  special.matrixWorld.determinantAffine = () => { called.push(seen.length); return 1; };
  r._queueObject = object => {
    if (object === special) object.matrixWorld.determinantAffine();
    seen.push(object);
  };
  draw();
  assert.deepEqual(called, [7]);
  assert.equal(seen.length, list.length);
  assert.deepEqual(spans, [6,12]);
});

test('re-entering inspection cannot overwrite a prefix or use the old leader', () => {
  const { list, table, override, camera, gather, spans, draw, seen } = shadowFixture();
  const { ro } = table._byObject.get(list[8].object)[0];
  Object.defineProperty(ro, 'needsGeometryUpdate', { configurable: true, get() {
    delete ro.needsGeometryUpdate;
    table.trySpan(list, 9, null, camera, ro.scene, null, null, gather, override);
    return false;
  } });
  draw();
  assert.deepEqual(seen.map(o => o.id), list.map(it => it.object.id));
  assert.deepEqual(spans, []);
  assert.equal(table.revision, 1);
});

function fixture() {
  const r = Object.create(NativeRenderer.prototype);
  r.drawingPipeline = new StandardDrawingPipeline();
  r._nativeDrawing = { policy: { replay: true, runs: false }, stats: { plain: 0 } };
  r._currentRenderObjectFunction = r.renderObject;
  r._handleObjectFunction = r._renderObjectDirect;
  r._currentSourceMaterial = null;
  const t = r.records = { enabled: true, inCallback: false, revision: 0, barrier() { this.revision++; } };
  r.backend = { _stream: { step: false } };
  const material = new T.MeshBasicMaterial(), geometry = new T.PlaneGeometry();
  const list = [0,1].map(() => ({ object: new T.Mesh(geometry, material), geometry, material, group: null, clippingContext: null }));
  list[0].object.onAfterRender = () => { material.colorWrite = false; };
  const observed = [];
  r._queueObject = () => observed.push([material.colorWrite, t.inCallback, t.revision]);
  const draw = () => r._submitObjects(list, new T.PerspectiveCamera(), new T.Scene(), null, null);
  return { r, t, draw, list, observed };
}

test('an alternate drawing pipeline cannot reuse the leader across callbacks', () => {
  const { draw, observed, t } = fixture();
  draw();
  assert.deepEqual(observed.map(x => x[0]), [true, false]);
  assert.ok(observed[1][1] || observed[1][2] !== observed[0][2], 'stale representative');
  assert.equal(t.inCallback, false);
  assert.ok(t.revision > 0);
});

test('exceptional dispatch restores the outer boundary and invalidates stale slots', () => {
  for (const nested of [false, true]) {
    const { draw, t, list } = fixture();
    t.inCallback = nested;
    list[0].object.onAfterRender = () => { throw Error('hook'); };
    assert.throws(draw, /hook/);
    assert.equal(t.inCallback, nested);
    assert.ok(t.revision > 0);
  }
});

test('single stepping retains the original fallback diagnostic', () => {
  const { draw, observed, r } = fixture();
  r.backend._stream.step = true;
  draw();
  assert.ok(observed.every(x => !x[1]));
});

test('an alternate pipeline still allows ordinary draws to reuse records', () => {
  const { draw, list, observed } = fixture();
  delete list[0].object.onAfterRender;
  draw();
  assert.deepEqual(observed, [[true, false, 0], [true, false, 0]]);
});

test('changing the handler during dispatch protects the following draw', () => {
  const { draw, list, observed, r } = fixture();
  list[0].object.onAfterRender = () => {
    r._handleObjectFunction = function (...args) { return this._renderObjectDirect(...args); };
  };
  draw();
  assert.equal(observed[1][1], true);
});

// Warm real RenderObjects' record class and Three's stock shadow handler.
// Only resource allocations and the final command writer are stand-ins.
function shadowFixture(mixed = false, reference = null, direct = false, detailIndex = -1) {
  const r = Object.create(NativeRenderer.prototype), light = new T.DirectionalLight();
  const scene = new T.Scene(), camera = light.shadow.camera;
  const pass = new T.ShadowNode(light), override = scene.overrideMaterial = direct ? null : pass.getShadowMaterial();
  const material = new T.MeshStandardMaterial(), geometry = new T.PlaneGeometry();
  const list = Array.from({ length: 20 }, (_, i) => {
    const object = new T.Mesh(i === detailIndex ? new T.PlaneGeometry(1, 1, 2, 2) : geometry, material);
    object.castShadow = true;
    return { object, geometry: object.geometry, material, group: null, clippingContext: null };
  });
  const seen = [], spans = [];
  const gather = { db: {}, workCount: 1, workLight: [true], work: [light], matrixSlot: o => list.findIndex(it => it.object === o) };
  r.drawingPipeline = r._nativeDrawing = { policy: { runs: false, replay: true }, stats: { plain: 0 }, _gathers: new WeakMap([[scene, gather]]) };
  r._handleObjectFunction = r._renderObjectDirect;
  r._currentSourceMaterial = r._currentRenderBundle = null;
  r.shadowMap = { type: T.PCFShadowMap };
  r._cacheShadowNodes = new WeakMap();
  r._currentRenderObjectFunction = direct ? r.renderObject : pass.getShadowRenderObjectFunction(r);
  r._currentRenderContext = {};
  r._nativeView = 3;
  r._nodes = { nodeFrame: new T.NodeFrame() };
  r.frame = { views: { shadowSpanDraws: 0, shadowSkippedCasters: 0 } };
  r.contextNode = {};
  r.drawnAt = new WeakMap();
  r.getMRT = () => null;
  r._attributes = { get: a => a };
  r.info = new class { frame = 1; update(o) { seen.push(o); } }();
  const state = { updateBeforeNodes: [], updateAfterNodes: [], updateNodes: reference ? [reference] : [], observer: { hasNode: !!reference } };
  const other = { ...state, updateAfterNodes: [] };
  const table = r.records = new RecordTable(r);
  const backend = r.backend = { get: x => x, _stream: {
    spans: true, batchStats: { spanDraws: 0 }, canSubmitSpan: () => true,
    submit() {},
    submitSpan(records, n) { this.batchStats.spanDraws += n; spans.push(n); return true; },
  } };
  for (const [id, { object, geometry }] of list.entries()) {
    const binding = { id, isNodeUniformsGroup: true, groupNode: { shared: false }, uniforms: [] };
    const ro = backend._lastDrawRo = { renderer: r, object, camera, scene, geometry, material: override ?? material,
      version: (override ?? material).version, sourceMaterialVersion: material.version, clippingContext: null, attributes: [],
      get needsGeometryUpdate() { geometry.getAttribute('position'); return false; },
      pipeline: { pipeline: 5 }, getNodeBuilderState: () => mixed && id % 2 ? other : state, getMonitor: () => state.observer,
      getBindings: () => [{ bindings: [binding] }], getVertexBuffers: () => [], getIndex: () => geometry.index,
      getDrawParameters: () => ({ vertexCount: geometry.index.count, instanceCount: 1 }) };
    backend._lastPacket = { draw: Uint32Array.of(5, 0, 5, 6, 1, 0, 0) };
    r._currentSourceMaterial = direct ? null : material;
    table.capture(undefined, object, ro.material, null, null, null, null);
    r._currentSourceMaterial = null;
  }
  r._queueObject = object => seen.push(object);
  const draw = () => r._submitObjects(list, camera, scene, null, null);
  return { r, table, override, material, geometry, camera, list, seen, spans, draw, other, gather };
}

test('a release during inspection invalidates earlier records before either submission path', () => {
  for (const change of ['buffer', 'sampler', 'texture', 'packet']) {
    const { table, r, list, camera, gather, spans } = shadowFixture(false, null, true);
    const first = table._byObject.get(list[1].object)[0];
    const last = table._byObject.get(list.at(-1).object)[0];
    r._attributes.has = () => true; // a different buffer can be released during this draw
    r._nativeDrawing.evidence = new PathEvidence();
    let submissions = 0;
    r.backend._stream.submit = () => submissions++;
    Object.defineProperty(last.ro, 'needsGeometryUpdate', { get() {
      if (change === 'buffer') r._attributes.disposeVersion = 1;
      if (change === 'sampler') r.backend._texReallocGen = 1;
      if (change === 'texture') NativeBackend.prototype._releaseTexture.call({ renderer: r, _sync() {} }, {});
      if (change === 'packet') table._drop(first);
      return false;
    } });
    assert.equal(table.trySpan(list, 1, null, camera, first.ro.scene, null, null, gather), 0, change);
    assert.equal(spans.length + submissions, 0, change);
    assert.equal(r._nativeDrawing.evidence.snapshot().blocks['span.invalidated'].count, 1, change);
    assert.equal(table._inspecting, false);
  }
});

test('adaptive shadow detail keeps ordered spans on both sides of a paired mesh', async () => {
  const { pairDetail, DetailDraws } = await import('../src/scene/detail.js');
  const { r, camera, list, spans, draw, seen } = shadowFixture(false, null, false, 10);
  const high = list[10].object, low = new T.Mesh(new T.PlaneGeometry(), high.material);
  high.geometry.computeBoundingSphere();
  const scene = r.records._byObject.get(high)[0].ro.scene;
  const schedule = r._nativeDrawing.secondary = { engine: { scene }, adaptive: true, level: 0, detail: new DetailDraws() };
  r._detailView = true;
  r.frame.views.detailDraws = 0;
  r.getRenderTarget = () => ({ height: 96 });
  r._queueObject = o => seen.push(schedule.detail.select(r, schedule, o, camera, scene, null));
  const check = (expected, reduced) => {
    spans.length = seen.length = 0;
    r.info.frame++;
    draw();
    assert.deepEqual(spans, expected);
    assert.equal(seen.length, list.length);
    for (let i = 0; i < seen.length; ++i) assert.equal(seen[i].geometry, reduced && i === 10 ? low.geometry : list[i].geometry);
  };
  check([19], false);
  pairDetail([high], [low]);
  for (const level of [0, 1, 2, 0]) {
    schedule.level = level;
    check([9, 9], level === 2);
    assert.equal(schedule.lastLOD, r.info.frame);
  }
  assert.equal(r.frame.views.detailDraws, 1);
  low.geometry.dispose();
  check([19], false);
  schedule.detail.retire(Infinity);
});

test('short or unsupported projections never look up extra heads', () => {
  for (const [length, supported] of [[12, true], [20, false]]) {
    const { r, draw, list, table, gather, spans } = shadowFixture();
    list.length = length;
    gather.orderVersion = 1;
    r.backend._stream.projectedSpans = supported;
    const find = table._find;
    let probes = 0;
    table._find = function (...args) { probes++; return find.apply(this, args); };
    draw();
    assert.deepEqual(spans, [length - 1]);
    assert.equal(probes, length - 1);
  }
});

test('only a complete ordered hit skips projection head lookups', () => {
  for (const mixed of [false, true]) {
    const { r, draw, list, table, gather, spans } = shadowFixture(mixed);
    gather.orderVersion = 1;
    Object.assign(r.backend._stream, { projectedSpans: true, templateEpoch: 7 });
    const records = list.map(({ object }) => table._byObject.get(object)[0]);
    const span = { count: list.length - 1, offset: 200, epoch: 7, temporal: false,
      ids: mixed ? null : records[1].slot.ids.slice() };
    for (const [i, rec] of records.entries()) {
      Object.assign(rec.packet, { templateEpoch: span.epoch, template: i });
      if (i) Object.assign(rec, { span, ordinal: i - 1, projection: i, spanTemplate: i,
        spanSource: mixed ? rec.slot.ids.slice() : null });
    }
    const find = table._find, matrix = gather.matrixSlot;
    let probes, slots;
    table._find = function (...args) { probes++; return find.apply(this, args); };
    gather.matrixSlot = (...args) => { slots++; return matrix(...args); };
    function check(heads) {
      probes = slots = spans.length = 0;
      draw();
      assert.deepEqual(spans, [list.length - 1]);
      assert.equal(probes, list.length - 1 + heads);
      assert.equal(slots, probes);
    }
    check(0);
    const tail = list.pop();
    check(1);
    list.push(tail);
    span.temporal = true;
    check(1);
    span.temporal = false;
    const source = span.ids ?? records[1].spanSource;
    source[0]++;
    check(1);
    source[0]--;
    check(0);
  }
});

test('a required representative pays for one live record lookup when spans miss', () => {
  const { r, draw, table, list, seen, spans } = shadowFixture(false, null, true);
  delete r._queueObject;
  const find = table._find;
  let lookups = 0;
  table._find = function (...a) { lookups++; return find.apply(this, a); };
  // No representative publishes a reusable packet. Each entry must draw.
  table.prepare = rec => { assert.ok(rec); seen.push(rec.ro.object); return true; };
  r._nodes.nodeFrame.renderId++;
  draw();
  assert.deepEqual(seen, list.map(x => x.object));
  assert.deepEqual(spans, []);
  assert.equal(lookups, list.length);
  assert.equal(table.work.spanLeaderReuses, list.length - 3);
});

test('a span validates shared TSL references at its boundaries, once per program', () => {
  const ref = materialReference('opacity', 'float');
  const { table, draw, spans, seen, list } = shadowFixture(true, ref);
  let checks = 0;
  const base = ref.getUpdateType;
  Object.defineProperty(ref, 'getUpdateType', { configurable: true, get() { checks++; return base; } });
  try {
    draw();
    assert.deepEqual(spans, [list.length - 1]);
    assert.equal(checks, 4);
    assert.equal(table.work.spanProgramChecks, 4);
    assert.equal(table.work.spanProgramReuses, list.length - 3);
    ref.onReference(f => f.object);
    spans.length = seen.length = 0;
    draw();
    assert.deepEqual(spans, []);
    assert.equal(seen.length, list.length);
    delete ref.updateReference;
    draw();
    assert.deepEqual(spans, [list.length - 1]);
  } finally { delete ref.getUpdateType; delete ref.updateReference; }
});

test('a temporary coverage change between two geometry reads stops the pending span', () => {
  const { r, list, draw, material, geometry, spans, seen } = shadowFixture();
  // Both the ordinary draw and the candidate path read the position stream.
  r._queueObject = o => { o.geometry.getAttribute('position'); seen.push(o); };
  const position = geometry.attributes.position;
  let reads = 0;
  Object.defineProperty(geometry.attributes, 'position', { configurable: true, get() {
    if (++reads === 6) material.alphaHash = true;
    if (reads === 7) material.alphaHash = false;
    return position;
  } });
  draw();
  assert.ok(reads >= 7);
  assert.equal(material.alphaHash, false);
  assert.equal(seen.length, list.length);
  assert.ok(!spans.includes(list.length - 1));
});

test('a late change to the shared override source cancels the pending span and can recover', () => {
  const { list, table, draw, material, spans, seen } = shadowFixture();
  const tail = table._byObject.get(list.at(-1).object)[0].ro;
  Object.defineProperty(tail, 'needsGeometryUpdate', { configurable: true, get() {
    material.maskNode = new T.Node();
    return false;
  } });
  draw();
  assert.deepEqual(spans, []);
  assert.equal(seen.length, list.length);
  delete tail.needsGeometryUpdate;
  delete material.maskNode;
  seen.length = 0;
  draw();
  assert.deepEqual(spans, [list.length - 1]);
});

test('a reference redirected at the end of inspection invalidates the entire pending span', () => {
  const ref = materialReference('opacity', 'float');
  const { table, draw, spans, seen, list } = shadowFixture(false, ref);
  const tail = table._byObject.get(list.at(-1).object)[0].ro;
  Object.defineProperty(tail, 'needsGeometryUpdate', { get() {
    ref.onReference(f => f.object);
    return false;
  } });
  try {
    draw();
    assert.deepEqual(spans, []);
    assert.equal(seen.length, list.length);
  } finally { delete ref.updateReference; }
});

test('program changes retain their own packets and do not bypass per-program work', () => {
  const { r, draw, spans, list, seen, other } = shadowFixture(true);
  draw();
  assert.equal(seen.length, list.length);
  assert.equal(r.frame.views.shadowSpanDraws, list.length - 1);
  spans.length = seen.length = 0;
  other.updateAfterNodes.push(new T.Node());
  draw();
  assert.deepEqual(spans, []);
  assert.equal(seen.length, list.length);
});

test('swapping the list owner preserves a known stock shadow but never authorizes its wrapper', () => {
  const { draw, r, table, spans, seen, list } = shadowFixture();
  draw();
  assert.ok(spans.length);
  spans.length = seen.length = 0;
  const revision = table.revision;
  r.drawingPipeline = new StandardDrawingPipeline();
  list[1].object.castShadow = false;
  draw();
  assert.equal(table.revision, revision, 'stock shadow traversal does not invalidate outer material records');
  assert.equal(seen.length, list.length - 1);
  assert.deepEqual(spans, [], 'only the native list can use its projection');
  const stock = r._currentRenderObjectFunction;
  r._currentRenderObjectFunction = (...args) => stock(...args);
  draw();
  assert.ok(table.revision > revision, 'a replacement still separates material updates');
});

test('a managed split uses its real shadow handler and rechecks sibling overrides', () => {
  const { draw, camera, spans, gather: g } = shadowFixture();
  const source = new T.DirectionalLight(), sibling = new T.ShadowNode(new T.DirectionalLight());
  const split = new T.ShadowNode(g.work[0]);
  split.shadow = g.work[0].shadow;
  sibling.shadow = sibling.light.shadow;
  assert.equal(split.shadow.camera, camera);
  g.serial = 1;
  g.work[0] = source;
  source.shadow.shadowNode = { isEngineCascade: true, _shadowNodes: [split, sibling] };
  draw();
  assert.ok(spans.length > 0);
  spans.length = 0;
  sibling.renderShadow = () => {};
  draw();
  assert.deepEqual(spans, []);
});

test('stock solid shadows use spans without crossing a hook, skipped tile or non-caster', () => {
  const { r, spans, seen, list, draw } = shadowFixture();
  list[7].object.castShadow = false;
  r._shadowEntry = { active: true, region: { skip: new Set([list[8].object]) } };
  list[14].object.onBeforeShadow = () => seen.push('before');
  list[14].object.onAfterShadow = () => seen.push('after');
  draw();
  const expected = list.filter((_, i) => i !== 7 && i !== 8).flatMap(({ object }) =>
    object === list[14].object ? ['before', object, 'after'] : [object]);
  assert.deepEqual(seen.map(x => x.id ?? x), expected.map(x => x.id ?? x));
  assert.ok(spans.some(n => n >= 4), 'no native shadow submission');
  assert.equal(r.frame.views.shadowSkippedCasters, 1);
  assert.equal(r.frame.views.shadowSpanDraws, spans.reduce((a, b) => a + b, 0));
});

test('speculative replay never calls a custom geometry accessor', () => {
  const { table, override, geometry, list, camera, r } = shadowFixture();
  r._currentSourceMaterial = list[0].material;
  geometry.getAttribute = () => { throw Error('observed speculative lookup'); };
  assert.equal(table.tryFast(list[0].object, override, camera, null, null, null, null), false);
});

function attributeFixture() {
  const f = shadowFixture(), { list, r, material, table, override, geometry } = f;
  r._currentSourceMaterial = material;
  const object = list[1].object;
  const rec = table._find(object, override, r._currentRenderContext, null, material, null);
  const ro = rec.ro, node = new BufferAttributeNode(geometry.attributes.position, 'vec3');
  rec.state.observer.renderObjects = new WeakMap();
  rec.state.nodeAttributes = [{ node }];
  ro.attributesId = {};
  ro.attributes.push(node.attribute);
  Object.defineProperty(ro, 'needsGeometryUpdate', Object.getOwnPropertyDescriptor(RenderObject.prototype, 'needsGeometryUpdate'));
  list[2].object.onBeforeRender = () => {};
  r.backend._stream.submit = () => {};
  const fast = () => table.tryFast(object, override, f.camera, null, null, null, null);
  return { ...f, object, rec, ro, node, fast };
}

test('bypassing a warmed packet restores Three uniforms, even on a failed draw and re-enable', t => {
  for (const mode of ['policy', 'table', 'step']) for (const fail of [false, true]) {
    const { r, object, table, ro, rec, override, material, camera } = attributeFixture();
    const values = ro.getBindings()[0].bindings[0].values = Float32Array.of(11, 22);
    const cache = ro.getMonitor().renderObjects;
    cache.set(ro, {});
    rec.jsStale = true;
    ro.getBindings = () => assert.fail('the captured uniform groups already identify the patched bytes');
    if (mode === 'policy') r._nativeDrawing.policy.replay = false;
    if (mode === 'table') table.enabled = false;
    if (mode === 'step') r.backend._stream.step = true;
    const base = Object.getPrototypeOf(NativeRenderer.prototype);
    const hook = t.mock.method(base, '_renderObjectDirect', () => {
      assert.ok(values.every(Number.isNaN), mode);
      assert.equal(cache.has(ro), false, mode);
      if (fail) throw Error('interrupted');
    });
    const draw = () => NativeRenderer.prototype._queueObject.call(r, object, override, ro.scene, camera, null, null, null, null);
    if (fail) assert.throws(draw, /interrupted/);
    else draw();
    assert.equal(hook.mock.callCount(), 1);
    hook.mock.restore();
    assert.equal(table.inCallback, false);
    assert.equal(table._pending, undefined);
    table.enabled = r._nativeDrawing.policy.replay = true;
    r.backend._stream.step = false;
    assert.equal(table._find(object, override, r._currentRenderContext, null, material, null), rec, mode);
    assert.equal(rec.packet, null, mode);
    assert.equal(rec.slot, null, mode);
    assert.equal(table.tryFast(object, override, camera, null, null, null, null), false);
  }
});

test('replay evidence snapshots the first fallback without retaining objects or invoking accessors', () => {
  const { r, table, object, fast } = attributeFixture();
  const { id } = object;
  object.name = 'live';
  table.inCallback = true;
  assert.equal(fast(), false);
  object.name = 'later';
  assert.equal(fast(), false);
  assert.deepEqual(table.summary().reasons, [{ reason: 'render callback', count: 2, example: { id, name: 'live' } }]);
  ++r.info.frame;
  assert.equal(table.summary().js, 2, 'legacy caller may inspect the last completed frame');
  assert.equal(table.summary(true).js, 0, 'idle frame has no JS draw');
  Object.defineProperty(object, 'name', { get() { throw Error('diagnostic side effect'); } });
  assert.equal(fast(), false);
  assert.deepEqual(table.summary(true).reasons[0].example, { id, name: 'Mesh' });
});

test('a failed span and fast lookup must not call a dynamic node attribute before Three', () => {
  const { list, r, table, ro, node, camera, override, fast } = attributeFixture();
  const gather = r._nativeDrawing._gathers.get(ro.scene);
  let calls = 0;
  node.getObjectAttribute = function () { ++calls; return this.attribute; };
  assert.equal(table.trySpan(list, 1, null, camera, ro.scene, null, null, gather, override), 0);
  assert.equal(calls, 0);
  assert.equal(fast(), false);
  assert.equal(calls, 0);
  assert.equal(ro.needsGeometryUpdate, false);
  assert.equal(calls, 1);
  delete node.getObjectAttribute;
  assert.equal(fast(), true);
});

test('a self-removing attribute node enters the normal callback boundary on the Three path', () => {
  const { r, table, ro, node, camera, override, object } = attributeFixture();
  const log = [];
  node.getObjectAttribute = function () {
    delete this.getObjectAttribute;
    log.push(table.inCallback);
    throw Error('node attribute');
  };
  r._objects = { get() { void ro.needsGeometryUpdate; return ro; } };
  assert.throws(() => NativeRenderer.prototype._queueObject.call(r, object, override, ro.scene, camera, null, null, null, null), /node attribute/);
  assert.deepEqual(log, [true]);
  assert.equal(table.inCallback, false);
  assert.equal(table.revision, 1);
});

test('first binding a TSL attribute protects nested work even before capture', () => {
  const { r, table, ro, node, camera, object } = attributeFixture();
  const material = new T.MeshBasicNodeMaterial();
  r._currentSourceMaterial = null;
  const log = [];
  node.getObjectAttribute = function () {
    delete this.getObjectAttribute;
    log.push(table.inCallback);
    assert.equal(table.tryFast(object, material, camera, null, null, null, null), false);
    assert.equal(table.guardAttributes(object, material), false, 'the outer draw owns the boundary');
    throw Error('first TSL lookup');
  };
  ro.attributes = null;
  r._objects = { get() { RenderObject.prototype.getAttributes.call(ro); return ro; } };
  assert.throws(() => NativeRenderer.prototype._queueObject.call(r, object, material, ro.scene, camera, null, null, null, null), /first TSL lookup/);
  assert.deepEqual(log, [true]);
  assert.equal(table.inCallback, false);
  assert.equal(table.revision, 1);
});

test('stock instance reference attributes stay fast, redirected reads use Three', () => {
  const { object, rec, ro, fast } = attributeFixture();
  object.isInstancedMesh = true;
  object.instanceColor = new T.InstancedBufferAttribute(new Float32Array(3), 3);
  const ref = referenceAttribute('instanceColor', 'vec3');
  const node = ref.setup({ object, getDataFromNode: () => ({}) });
  node.setup({ object });
  ro.attributes.push(node.attribute);
  rec.state.nodeAttributes = [{ node }];
  assert.equal(fast(), true);
  ref.getValueFromReference = () => { throw Error('speculative node reference'); };
  assert.equal(fast(), false);
});

test('an ordinary source can acquire a shadow node without changing its material class', () => {
  for (const key of ['maskShadowNode', 'castShadowPositionNode', 'colorNode']) {
    const { table, override, material, list, camera, r } = shadowFixture();
    r._currentSourceMaterial = material;
    r.backend._stream.submit = () => {};
    material[key] = { isNode: true };
    assert.equal(table.tryFast(list[0].object, override, camera, null, null, null, null), false, key);
    delete material[key];
    assert.equal(table.tryFast(list[0].object, override, camera, null, null, null, null), true, key);
  }
});

test('a first or warm attribute lookup can remove itself and re-enter rendering', () => {
  for (const warm of [false, true]) for (const alternate of [false, true]) {
    const { r, list, draw, t } = fixture();
    if (!alternate) r.drawingPipeline = r._nativeDrawing;
    const { object, geometry, material } = list[0];
    delete object.onAfterRender;
    const ro = Object.assign(Object.create(RenderObject.prototype), {
      object, geometry, attributes: null, vertexBuffers: null,
      getNodeBuilderState: () => ({ nodeAttributes: [{ name: 'position' }] }),
    });
    if (warm) ro.getAttributes();
    const log = [];
    geometry.getAttribute = function (key) {
      delete this.getAttribute;
      material.depthWrite = false;
      log.push(['lookup', t.inCallback]);
      r._submitObjects([list[1]], new T.PerspectiveCamera(), new T.Scene(), null, null);
      return this.attributes[key];
    };
    r._queueObject = o => {
      if (o === object) {
        if (warm) assert.equal(ro.needsGeometryUpdate, false);
        else ro.getAttributes();
      }
      log.push([o === object ? 'first' : 'other', t.inCallback, t.revision, material.depthWrite]);
    };
    draw();
    assert.deepEqual(log, [['lookup', true], ['other', true, 0, false],
      ['first', true, 0, false], ['other', false, 1, false]]);
    assert.equal(t.inCallback, false);
  }
});

test('a throwing geometry accessor restores the prior callback state', () => {
  for (const nested of [false, true]) {
    const { r, t, list, draw } = fixture();
    delete list[0].object.onAfterRender;
    t.inCallback = nested;
    list[0].geometry.getAttribute = function () { delete this.getAttribute; throw Error('attribute'); };
    r._queueObject = o => o.geometry.getAttribute('position');
    assert.throws(draw, /attribute/);
    assert.equal(t.inCallback, nested);
    assert.equal(t.revision, 1);
  }
});

test('a self-removing shadow accessor cannot authorize a span from the previous leader', () => {
  const { r, table, list, geometry, material, draw, spans } = shadowFixture(true);
  geometry.getAttribute = function (key) {
    delete this.getAttribute;
    material.depthWrite = false;
    return this.attributes[key];
  };
  r._queueObject = o => o.geometry.getAttribute('position');
  draw();
  assert.deepEqual(spans, []);
  assert.equal(table.revision, 1);
});

test('a short validated prefix is never inspected again after a boundary', () => {
  const { r, table, list, draw, spans, seen } = shadowFixture();
  // An omitted caster is a boundary without invalidating later representatives.
  const skip = new Set([4, 8, 12, 16].map(i => list[i].object));
  r._shadowEntry = { active: true, region: { skip } };
  const reads = new Map();
  for (const { object } of list) {
    const ro = table._byObject.get(object)[0].ro;
    Object.defineProperty(ro, 'needsGeometryUpdate', { get() {
      reads.set(object.id, (reads.get(object.id) ?? 0) + 1);
      return false;
    } });
  }
  draw();
  assert.deepEqual(seen.map(o => o.id), list.filter(t => !skip.has(t.object)).map(t => t.object.id));
  assert.ok(reads.size > 0);
  assert.equal(Math.max(...reads.values()), 1);
  assert.deepEqual(spans, []);
});

test('an ordered span explains the first incompatible member without disabling single record replay', () => {
  const { r, table, list, draw, spans } = shadowFixture();
  const evidence = r._nativeDrawing.evidence = new PathEvidence();
  const dense = list[2].object;
  table._byObject.get(dense)[0].vertexCount = 131072;
  draw();
  const state = evidence.snapshot();
  assert.ok(state.spanAttempts > spans.length);
  assert.equal(state.blocks['span.ranges'].example.id, dense.id);
  assert.ok(spans.length > 0);
  assert.equal(table.revision, 0);
});

test('training a shadow sequence via ordinary draws does not count as a span hit', () => {
  const { r, draw, seen, list } = shadowFixture();
  r.backend._stream.submitSpan = () => true;
  draw();
  assert.equal(seen.length, list.length);
  assert.equal(r.frame.views.shadowSpanDraws, 0);
});

test('a cutout, custom shadow function or disabled policy cannot enter a solid shadow span', () => {
  for (const mode of ['cutout', 'custom', 'bypass']) {
    const { r, draw, seen, spans, list, material } = shadowFixture();
    if (mode === 'cutout') material.alphaTest = .5;
    if (mode === 'custom') {
      const stock = r._currentRenderObjectFunction;
      r._currentRenderObjectFunction = (...args) => stock(...args);
    }
    if (mode === 'bypass') r._nativeDrawing.policy.replay = false;
    draw();
    assert.equal(seen.length, list.length);
    assert.deepEqual(spans, []);
  }
});

function ordinaryGeometryFixture() {
  const { r, table, list, geometry, camera, material } = shadowFixture(false, null, true);
  const { object } = list[0], prior = table._byObject.get(object)[0], lights = new T.Node();
  const state = { ...prior.state, nodeAttributes: ['position', 'normal', 'uv'].map(name => ({ name, node: null })) };
  Object.assign(r._nodes, { getCacheKey: () => 0, getCustomProgramCacheKey: () => '', getForRender: () => state });
  const geometries = { getIndex: () => geometry.index, deleteNodeAttributes() {}, deleteVertexState() {} };
  const ro = new RenderObject(r._nodes, geometries, r, object, material, prior.ro.scene, camera, lights, r._currentRenderContext, null);
  ro.pipeline = prior.ro.pipeline;
  ro._bindings = prior.ro.getBindings();
  ro.drawRange = geometry.drawRange;
  r._attributes = new Map([...ro.getAttributes(), geometry.index].map(a => [a, { version: a.version, generation: 1 }]));
  r._attributes.disposeVersion = 0;
  r.backend._lastDrawRo = ro;
  r.backend._lastPacket = { draw: prior.draw.slice() };
  table.capture(undefined, object, material, lights, null, null, null);
  const rec = table._find(object, material, r._currentRenderContext, lights, null, null);
  const fast = () => table.tryFast(object, material, camera, lights, null, null, null);
  assert.equal(fast(), true);
  return { r, rec, ro, geometry, state, fast };
}

test('ordinary geometry validates attribute identity, upload and lifetime on a warm packet', () => {
  const { r, rec, geometry, fast } = ordinaryGeometryFixture();
  const { position, normal } = geometry.attributes;
  geometry.setAttribute('position', position.clone());
  assert.equal(fast(), false, 'replacement with the same version');
  geometry.setAttribute('position', position);
  geometry.deleteAttribute('normal');
  assert.equal(fast(), false, 'missing non-position attribute');
  geometry.setAttribute('normal', normal);
  assert.equal(fast(), true);
  position.needsUpdate = true;
  assert.equal(fast(), false, 'pending upload');
  r._attributes.get(position).version = position.version;
  assert.equal(fast(), true, 'uploaded by a preceding draw');
  assert.equal(rec.directAttributes, true);
  r._attributes.disposeVersion++;
  r._attributes.get(position).generation++;
  assert.equal(fast(), false, 'recreated shared buffer');
});

test('a disposal from an attribute read cannot certify an obsolete generation', () => {
  const { r, geometry, fast } = ordinaryGeometryFixture();
  const { position, normal } = geometry.attributes;
  Object.defineProperty(geometry.attributes, 'normal', { configurable: true, get() {
    Object.defineProperty(geometry.attributes, 'normal', { value: normal, writable: true });
    r._attributes.delete(position);
    r._attributes.disposeVersion++;
    return normal;
  } });
  assert.equal(fast(), false);
  assert.equal(fast(), false, 'the following draw must still see the deleted owner');
});

test('ordinary geometry respects late node callbacks and RenderObject overrides', () => {
  const { ro, geometry, state, fast } = ordinaryGeometryFixture();
  const node = new BufferAttributeNode(geometry.attributes.position, 'vec3');
  node.getObjectAttribute = () => assert.fail('speculative node callback');
  state.nodeAttributes[0].node = node;
  assert.equal(fast(), false);
  state.nodeAttributes[0].node = null;
  assert.equal(fast(), true);
  let reads = 0;
  Object.defineProperty(ro, 'needsGeometryUpdate', { configurable: true, get() { reads++; return true; } });
  assert.equal(fast(), false);
  assert.equal(reads, 1);
  delete ro.needsGeometryUpdate;
  assert.equal(fast(), true);
  geometry.dispose();
  assert.equal(ro.attributes, null);
  assert.equal(fast(), false);
});
