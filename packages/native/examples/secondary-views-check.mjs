// Exercise history decisions without changing the user's graphics settings
// or relying on wall time. The draw/clear events use the renderer contract.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { SecondaryViews } = await import('../src/scene/secondaryViews.js');
const { CascadeReuse, textureWritten } = await import('../src/scene/cascadeReuse.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { pairDetail, detailGeometry } = await import('../src/scene/detail.js');

const schedule = new SecondaryViews(), scene = new T.Scene(), main = new T.PerspectiveCamera(50, 2, .1, 200);
main.position.set(0, 0, 10);
const mirrorCamera = main.clone(), plane = new T.Object3D();
const group = new T.Group(), geometry = new T.BoxGeometry(1, 1, 1, 3, 3, 3), mat = new T.MeshBasicMaterial();
const mesh = new T.Mesh(geometry, mat);
mesh.castShadow = true;
group.add(mesh); scene.add(group, plane);
const node = { bounces: false, hasOutput: true };
const view = { node, active: true, source: main, target: plane };
const mirror = new T.RenderTarget(256, 128), g = new SceneGather();
const pipe = { _gathers: new WeakMap([[scene, g]]), cascades: new CascadeReuse(), secondary: schedule };
let active = mirror, step, budget = false;
const r = {
  _nativeDrawing: pipe, drawingPipeline: pipe, _renderDepth: 2, _renderEpoch: 0, info: { frame: 0 },
  backend: { _stream: {}, _pendingPipelines: new Set() }, records: { enabled: true },
  frame: { views: { deferredCascades: 0, deferredReflections: 0, detailDraws: 0, reusedReflections: 0 } },
  autoClear: true, autoClearColor: true, autoClearDepth: true, sortObjects: true, opaque: true, transparent: true,
  shadowMap: { type: T.PCFShadowMap, enabled: true }, _textures: new WeakSet([mirror.texture]),
  getRenderTarget: () => active, getMRT: () => null, getRenderObjectFunction: () => null,
  getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, getClearAlpha: () => 1,
  getClearDepth: () => 1, getClearColor: c => c.set(0),
};
const sun = new T.DirectionalLight();
const lights = [new T.DirectionalLight(), new T.DirectionalLight()];
const children = lights.map(l => {
  const s = l.shadow, t = s.map = new T.RenderTarget(s.mapSize.x, s.mapSize.y, { count: 0 });
  t.depthTexture = new T.DepthTexture(t.width, t.height);
  r._textures.add(t.depthTexture);
  const child = new T.ShadowNode(l, s);
  child.shadowMap = t;
  return child;
});
const csm = { light: sun, lights, _shadowNodes: children };
const adaptive = { on: false, register(s, opts) {
  assert.equal(opts.at, 'lighting'); step = s;
  return { remove() { step = null; } };
} };
const engine = { scene, camera: main.clone(), quality: { camera: main }, renderer: r, _cascades: csm,
  _gameLights: { budgeted: () => budget }, view: { adaptive } };
schedule.attach(engine);
const frame = { scene, camera: main, renderer: r };
function advance(dx = 0) {
  active = mirror;
  main.position.x += dx;
  main.updateMatrixWorld(); scene.updateMatrixWorld();
  g.collect(scene);
  g.epoch = ++r._renderEpoch;
  r.info.frame++;
}
function reflection(retained = true, incomplete = false) {
  active = mirror;
  const entry = schedule.mirror(r, scene, mirrorCamera, view);
  if (entry && entry !== true) {
    schedule.written(mirror.texture);
    entry.accepted = retained;
    if (incomplete) r.backend.unreadyDraws++;
    schedule.mirrorReady(r, entry);
  }
  return entry === true;
}
function depth(retained = true) {
  schedule.cascades(frame, csm);
  return children.map(n => {
    if (schedule.hold(frame, n)) return true;
    active = n.shadowMap;
    schedule.written(active.depthTexture);
    const state = schedule.depth.get(active.depthTexture);
    if (state) state.accepted = retained;
    schedule.depthReady(r);
    return false;
  });
}
const both = [false, false];
const fit = schedule.fit;
let placements = 0;
schedule.fit = { place() { placements++; } };
engine.draw = () => {};
advance(); schedule.cascades(frame, csm);
engine.draw = null;
engine.quality.pending = true;
advance(); schedule.cascades(frame, csm);
assert.equal(placements, 0, 'custom draw and pending quality keep their own cascade poses');
engine.quality.pending = false;
advance();
g.checkGuide = true;
schedule.cascades(frame, csm);
assert.equal(placements, 0, 'a pending gather must not seed a cascade fit');
assert.equal(schedule.mirror(r, scene, mirrorCamera, view), null, 'a pending gather must not seed mirror history');
g.checkGuide = false;
schedule.fit = fit;
assert.equal(reflection(), false);
advance(); assert.equal(reflection(), true, 'unchanged unlit image');
Object.defineProperty(mat, 'fragmentNode', { configurable: true, get() { throw Error('speculative mirror read'); } });
advance(); assert.equal(reflection(), false, 'a custom fragment can change with no material version');
advance(); assert.equal(reflection(), false, 'a custom fragment cannot seed history');
delete mat.fragmentNode;
advance(); assert.equal(reflection(), false, 'the ordinary material needs its own baseline');
advance(); assert.equal(reflection(), true);
r.backend.unreadyDraws = 0;
r.backend._pendingPipelines.add({});
advance(); assert.equal(reflection(), true, 'unrelated shader work cannot evict a complete image');
schedule.written(mirror.texture);
advance(); assert.equal(reflection(true, true), false);
r.backend._pendingPipelines.clear();
advance(); assert.equal(reflection(), false, 'a skipped draw may not become the new baseline');
advance(); assert.equal(reflection(), true);
assert.ok(pipe.cascades.inputsFor(g, false));
geometry.getAttribute = () => { throw new Error('retention must not run a custom attribute accessor'); };
advance(); assert.equal(pipe.cascades.inputsFor(g, false), null, 'a custom binding can bypass the stored caster positions');
assert.equal(reflection(), false, 'a custom binding also invalidates color history');
advance(); assert.equal(reflection(), false, 'a second overridden frame cannot seed a hit');
delete geometry.getAttribute;
advance(); assert.ok(pipe.cascades.inputsFor(g, false));
assert.equal(reflection(), false);
advance(); assert.equal(reflection(), true);
r.backend.historyRevision = 1;
advance(); assert.equal(reflection(false), false, 'abandoned graph invalidates prior mirror image');
advance(); assert.equal(reflection(), false, 'a transient color attachment is not history');
advance(); assert.equal(reflection(), true);
r.backend.historyRevision++;
advance(); assert.equal(reflection(), false, 'a second failure invalidates rebuilt history');
assert.equal(step.down(), false, 'fixed preset never defers');
mat.color.set(0xaa3399);
advance(); assert.equal(reflection(), false, 'material change');
advance(); assert.equal(reflection(), true);
group.renderOrder++;
advance(); assert.equal(reflection(), false, 'group ordering');
schedule.written(mirror.texture);
advance(); assert.equal(reflection(), false, 'external write');
mat.map = new T.DataTexture(new Uint8Array([10, 100, 255, 255]), 1, 1);
mat.map.generateMipmaps = true;
mat.map.minFilter = T.LinearMipmapLinearFilter;
mat.map.magFilter = T.LinearFilter;
advance(); assert.equal(reflection(), false);
advance(); assert.equal(reflection(), true);
r.backend.textureLodBias = -1;
advance(); assert.equal(reflection(), false, 'sampler policy invalidates a retained mirror');
advance(); assert.equal(reflection(), true);
textureWritten(mat.map);
advance(); assert.equal(reflection(), false, 'a GPU copy can leave the JS version unchanged');
advance(); assert.equal(reflection(), true);
node.forceUpdate = true;
advance(); assert.equal(reflection(), false);
node.forceUpdate = false;
advance(); assert.equal(reflection(), false, 'forced frame is not a baseline');
adaptive.on = true;
assert.equal(step.down(), true);
const sky = new T.Mesh(new T.SphereGeometry(80, 12, 8), new T.MeshBasicMaterial({ side: T.BackSide, fog: false }));
scene.add(sky);
sky.position.copy(main.position);
advance(); assert.deepEqual(depth(), both); assert.equal(r.info.frame % 2, 1);
sky.position.x += .02;
advance(.02); assert.equal(reflection(), false); assert.deepEqual(depth(), both);
sky.position.x += .02;
advance(.02); assert.deepEqual(depth(), [false, true], 'only far cascade waits at slow speed');
assert.equal(reflection(), false);
sky.position.x += .02;
advance(.02); assert.equal(reflection(), true, 'one-frame mirror hold with a camera-centred sky');
assert.deepEqual(depth(), both);
advance(.12); assert.deepEqual(depth(), [true, true]);
assert.equal(reflection(), false, 'a held frame cannot feed another hold');
advance(.02); depth();
mesh.position.y = .25;
advance(.02); assert.deepEqual(depth(), both, 'changed caster draws now');
advance(.02); depth();
advance(4); assert.deepEqual(depth(), both, 'camera cut');
advance(.02); depth();
budget = true;
advance(.02); assert.deepEqual(depth(), both, 'authored budget has priority');
assert.equal(schedule.detailView(r, scene, children[0].shadow.camera, null, true), false);
pipe.evidence = { budgeted: 0 };
sun.shadow.autoUpdate = false; // normal ownership for an interval > 1
advance(.02); schedule.cascades(frame, csm);
assert.equal(pipe.evidence.budgeted, 1, 'a held budget stays visible to the profiler');
sun.shadow.autoUpdate = true;
delete pipe.evidence;
budget = false;
advance(.02); depth();
schedule.written(children[1].shadowMap.depthTexture);
advance(.02); assert.deepEqual(depth(), both, 'explicit depth write');

const low = new T.BoxGeometry();
const reduced = new T.Mesh(low, mat);
// The preceding invalidation check moved the source caster. A lower
// level with a different local origin is intentionally unsafe to reuse.
pairDetail([mesh], [reduced]);
assert.equal(detailGeometry(geometry), null, 'mismatched level transforms remain ineligible');
reduced.position.copy(mesh.position);
reduced.updateMatrix();
pairDetail([mesh], [reduced]);
assert.equal(detailGeometry(geometry), low);
low.getAttribute = () => { throw new Error('detail reuse must not invoke an override'); };
assert.equal(detailGeometry(geometry), null);
delete low.getAttribute;
assert.equal(detailGeometry(geometry), low);
active = mirror;
const select = () => schedule.detail.select(r, schedule, mesh, main, scene, null);
assert.equal(select(), mesh);
assert.equal(step.down(), true);
assert.equal(select().geometry, low);
assert.equal(mesh.geometry, geometry);
const m = new T.InstancedMesh(geometry, mat, 2);
m.setMatrixAt(0, new T.Matrix4().makeTranslation(-60, 0, 0));
m.setMatrixAt(1, new T.Matrix4().makeTranslation(60, 0, 0));
m.computeBoundingSphere();
const proxy = schedule.detail.select(r, schedule, m, main, scene, null);
assert.equal(proxy.geometry, low, 'size of distant copies, not size of the whole group');
assert.equal(proxy.instanceMatrix, m.instanceMatrix);
low.attributes.position.needsUpdate = true;
assert.equal(select(), mesh, 'edited level invalidates the pair');
step.up(); step.up();
assert.equal(schedule.level, 0);

// A scheduled child may be consumed after another node changed the
// camera, authored budget or target. Recheck at the actual hold boundary.
schedule.level = 1;
advance(.02); depth(false);
if (r.info.frame % 2) { advance(.02); depth(false); }
advance(.02); assert.deepEqual(depth(), both, 'a transient depth attachment is not history');
advance(.02); depth();
if (r.info.frame % 2) { advance(.02); depth(); }
advance(.02); schedule.cascades(frame, csm);
const far = children[1];
assert.equal(schedule.hold(frame, far), true);
g.checkGuide = true;
assert.equal(schedule.hold(frame, far), false, 'later descriptor invalidation vetoes a scheduled hold');
g.checkGuide = false;
assert.equal(schedule.hold(frame, far), true);
budget = true;
assert.equal(schedule.hold(frame, far), false, 'late authored budget');
budget = false;
sun.shadow.needsUpdate = true;
assert.equal(schedule.hold(frame, far), false, 'late explicit redraw');
sun.shadow.needsUpdate = false;
const savedTarget = far.shadowMap;
far.shadowMap = children[0].shadowMap;
assert.equal(schedule.hold(frame, far), false, 'late target switch');
far.shadowMap = savedTarget;
main.position.x += 4; main.updateMatrixWorld();
assert.equal(schedule.hold(frame, far), false, 'late camera cut');
schedule.level = 0;
adaptive.on = false;
scene.remove(sky);
const bench = process.argv.includes('--bench'), copies = [];
if (bench) {
  for (let i = 0; i < 1000; i++) copies.push(new T.Mesh(geometry, mat));
  scene.add(...copies);
}
advance(); assert.equal(reflection(), false);
advance(); assert.equal(reflection(), true);
const color = mat.color;
let reads = 0;
Object.defineProperty(mat, 'color', { configurable: true, get() { reads++; return color; } });
const samples = [];
for (let i = 0; i < (bench ? 60 : 8); i++) {
  advance(.02);
  const start = performance.now(), reused = reflection();
  if (bench && i >= 10) samples.push(performance.now() - start);
  assert.equal(reused, false);
}
if (bench) console.log('fixed mirror motion', { meshes: g.n, reads, medianMs: samples.sort((a, b) => a - b)[25] });
assert.equal(reads, 0, 'a moving fixed camera already requires a full mirror redraw');
color.set(0x553366);
advance(); assert.equal(reflection(), false, 'record fresh inputs after motion');
advance(); assert.equal(reflection(), true);
assert.ok(reads > 0);
Object.defineProperty(mat, 'color', { configurable: true, writable: true, value: color });
if (bench) scene.remove(...copies);

// A mirror may be scheduled after the shadow pass measured the camera.
adaptive.on = true;
schedule.level = 1;
if (!(r.info.frame % 2)) advance();
advance(); assert.equal(reflection(), false);
advance(); assert.equal(reflection(), false);
advance(.02);
schedule.cascades(frame, csm);
main.position.x += 4; main.updateMatrixWorld();
assert.equal(reflection(), false, 'same-epoch cut after shadow scheduling');
schedule.level = 0;
adaptive.on = false;

// Keep unchanged settings, light orientation and depth separate from XY.
const reasons = [];
pipe.evidence = { changedViews: 0, skip(code) { reasons.push(code); } };
sun.shadow.shadowNode = csm;
csm.isEngineCascade = true;
scene.add(sun);
scene.matrixWorldAutoUpdate = false;
advance();
const camera = far.shadow.camera;
active = far.shadowMap;
r.backend.get = () => ({ id: 1 });
r.getRenderObjectFunction = () => far.getShadowRenderObjectFunction(r, far.shadow);
function changed(reason) {
  assert.equal(pipe.cascades.before(r, scene, camera, g), null);
  assert.deepEqual(reasons.splice(0), ['views.cascade' + reason]);
}
changed('Cold');
camera.matrixWorldInverse.elements[12] += .03; changed('XY');
camera.matrixWorldInverse.elements[14] += .02; changed('Depth');
camera.matrixWorldInverse.makeRotationY(.05); changed('Basis');
camera.projectionMatrix.elements[0] *= .95; changed('Projection');
active.viewport.z--; changed('Settings');
assert.equal(pipe.evidence.changedViews, 6);
schedule.dispose();
assert.equal(step, null);

// Exercise the real ladder, including its undo records and the user's explicit order.
const { NativeDrawingPipeline } = await import('../src/scene/NativeDrawingPipeline.js');
const { optimizationPolicy } = await import('../src/scene/optimizationPolicy.js');
const { adapt, createAdaptive } = await import('../../engine/core/scene/adaptive.js');
for (const initial of ['auto', 'off']) {
  const p = new NativeDrawingPipeline(), v = p.secondary;
  p.policy = optimizationPolicy(initial);
  const renderer = { ...r, _nativeDrawing: p, drawingPipeline: p };
  let enabled = true, manual = 0;
  const a = createAdaptive({ point: { value: () => enabled }, target: 60, max: 1, held: () => false });
  const e = { ...engine, renderer, ready: true, _oPixelRatio: { check() {} }, view: { adaptive: a } };
  a.warned = true;
  v.attach(e);
  a.register({ name: 'test.other', down() { if (manual) return false; manual++; }, up() { manual--; } }, { at: 'lighting' });
  a.steps = ['test.other', 'native.views'];
  const order = a.steps;
  const overload = () => adapt(e, 2, 40, false);
  function see() {
    renderer._renderEpoch++;
    v.cascades({ ...frame, renderer }, csm);
  }
  overload();
  if (initial === 'off') {
    see(); overload();
    assert.equal(v.level, 0);
    p.policy = optimizationPolicy();
  }
  see(); overload();
  assert.equal(v.level, 1, 'fresh views can lower after ' + initial);
  v.lastLOD = renderer.info.frame;
  overload();
  assert.equal(a.held.get('native.views').n, 2);
  p.policy = optimizationPolicy('no-replay');
  p.policy = p.policy;
  assert.equal(v.level, 2);
  p.policy = optimizationPolicy('no-views');
  assert.equal(v.level, 0, 'switching off returns both holds immediately');
  assert.deepEqual([...a.held.keys()], ['test.other']);
  assert.equal(manual, 1);
  see(); overload();
  assert.equal(v.level, 0);
  p.policy = optimizationPolicy();
  overload();
  assert.equal(v.level, 0, 'old observations cannot drive a new hold');
  see(); overload();
  assert.equal(v.level, 1);
  assert.equal(a.steps, order);
  assert.deepEqual([...a.registered.keys()], ['native.views', 'test.other']);
  enabled = false;
  overload();
  assert.equal(manual, 0);
  assert.equal(v.level, 0);
  p.policy = optimizationPolicy('off');
  p.policy = optimizationPolicy();
  see(); overload();
  assert.equal(v.level, 0);
  assert.equal(a.on, false);
  // A game replacement with the same name owns its own holds, even
  // across policy changes and disposal of the original registration.
  enabled = true;
  a.steps = ['native.views'];
  const replacement = a.register({ name: 'native.views', down() { manual++; }, up() { manual--; } }, { at: 'lighting' });
  overload();
  p.policy = optimizationPolicy('off');
  p.policy = optimizationPolicy();
  v.dispose();
  assert.equal(manual, 1);
  replacement.remove();
  assert.equal(manual, 0);
  assert.equal(a.registered.has('native.views'), false);
}
m.dispose(); low.dispose(); mat.map.dispose(); mat.dispose(); geometry.dispose(); mirror.dispose();
sky.geometry.dispose(); sky.material.dispose();
for (const n of children) n.shadowMap.dispose();
console.log('secondary-views-check: ok');
