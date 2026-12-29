import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { Engine } from '../core/engine/Engine.js';
import { Batching } from '../core/stream/Batching.js';
import { Dev } from '../core/inspect/dev.js';
import { Budget } from '../core/inspect/Budget.js';
import { inspectSeen } from '../core/inspect/InspectSeen.js';
import { inspectScene } from '../core/inspect/InspectScene.js';
import { inspectHdr } from '../core/inspect/InspectHdr.js';
import { describeApi } from '../core/inspect/Describe.js';
import { explain } from '../core/inspect/Inspect.js';
import { catalog } from '../core/inspect/catalog.js';
import { checkSave } from '../core/inspect/checks.js';
import { UrlState } from '../core/inspect/UrlState.js';
import { installPictureWriters } from '../core/inspect/pictureWriters.js';

function sceneFixture() {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(90, 1, 0.1, 10);
  const renderer = { shadowMap: { enabled: false }, domElement: { width: 2, height: 2 }, getPixelRatio: () => 1 };
  return { scene, camera, renderer, view: { focus: new T.Vector3() }, gfx: { occlusion: { watch() {} } }, _modules: new Map() };
}

function repeated() {
  const e = sceneFixture(), b = e.gfx.batching = new Batching(e, { minCount: 2 });
  const shape = new T.PlaneGeometry(2, 2), mat = new T.MeshStandardMaterial();
  const pair = [0, 2].map(x => {
    const m = new T.Mesh(shape, mat);
    m.userData.batch = true;
    m.position.set(x, 0, -4);
    e.scene.add(m);
    return m;
  });
  b.update();
  assert.equal(b.of(pair[0]).length, 1);
  return { e, b, pair };
}

test('a batched source is seen through its actual draw, including camera masks and cover', () => {
  const { e, b, pair: [first] } = repeated();
  const [instance] = b.of(first);
  const seen = () => inspectSeen(e, first);
  assert.equal(seen().drawn, true);
  assert.equal(seen().visible, 1);
  instance.mesh.layers.set(1);
  assert.equal(seen().drawn, false);
  assert.equal(seen().visible, 0);
  instance.mesh.layers.set(0);
  const wall = new T.Mesh(new T.PlaneGeometry(3, 3));
  wall.position.z = -2;
  e.scene.add(wall);
  assert.equal(seen().visible, 0);
  b.dispose();
});

test('budget counts one batch instead of the batch and both reserved-layer originals', () => {
  const { e, b } = repeated();
  assert.deepEqual(new Budget(e).byTag(), [{ tag: 'batch', drawCalls: 1, triangles: 4 }]);
  b.dispose();
});

test('off-axis camera samples use the clip plane depth and ignore fully transparent targets', () => {
  const e = sceneFixture(), m = new T.Mesh(new T.PlaneGeometry(1, 1));
  m.position.set(7, 0, -9);
  e.scene.add(m);
  const seen = () => inspectSeen(e, m);
  assert.equal(seen().visible, 1);
  m.position.set(0, 0, -3);
  m.material.transparent = true;
  m.material.opacity = 0;
  assert.equal(seen().drawn, false);
  assert.equal(seen().visible, 0);
});

test('HDR capture of a parented camera uses its world pose without changing its parent', async () => {
  const e = sceneFixture(), pivot = new T.Group();
  pivot.add(e.camera);
  pivot.position.set(4, 2, 5);
  pivot.rotation.y = Math.PI / 2;
  e.camera.position.z = 2;
  e.gfx.gi = { windowSync: () => ({ synced: true }) };
  e.renderer.readRenderTargetPixelsAsync = () => new Float32Array(16);
  let pose;
  e.gfx.renderOnce = (_, camera) => { pose = camera.matrixWorld.clone(); };
  await inspectHdr(e);
  assert.equal(e.camera.parent, pivot);
  pivot.updateMatrixWorld();
  assert.ok(pose.equals(e.camera.matrixWorld));
});

test('inspect.scene and describe agree on an externally parented camera before rendering', () => {
  const e = sceneFixture(), pivot = new T.Group();
  pivot.add(e.camera);
  pivot.position.set(5, 7, 8);
  const p = inspectScene(e).camera.position;
  assert.deepEqual(p, { x: 5, y: 7, z: 8 });
  const { x, y, z } = describeApi(e).describe('camera').camera;
  assert.deepEqual({ x, y, z }, p);
});

test('a top-down nearby bearing uses the same screen-up direction as movement', () => {
  const e = sceneFixture(), pivot = new T.Group();
  pivot.add(e.camera);
  pivot.rotation.y = Math.PI / 2;
  e.camera.rotation.x = -Math.PI / 2;
  e.camera.rotation.z = Math.PI;
  const { describe } = describeApi(e);
  describe.add('near', (_, ctx) => ctx.near({ x: 1, z: 0 }, {}));
  assert.equal(describe('nearby').nearby[0].rel, 'front');
});

test('debug undo failure leaves the original material and visibility intact', () => {
  const e = sceneFixture(), errors = [], m = new T.Mesh(), original = m.material;
  e.host = { reportSoft: err => errors.push(err) };
  e._hookErrors = new Set(['undo of debug override Mesh']);
  e.mod = { define: () => ({ point: {} }) };
  const d = new Dev(e);
  d.override('viewer', m, { visible: false, material: 'wire', apply: () => () => { throw Error('undo'); } }).remove();
  assert.equal(errors.length, 1);
  assert.equal(m.visible, true);
  assert.equal(m.material, original);
  assert.equal(d._made.size, 0);
});

test('a failed debug override immediately retires its unused stand-in', () => {
  const e = sceneFixture(), m = new T.Mesh(), original = m.material;
  e.mod = { define: () => ({ point: {} }) };
  const d = new Dev(e);
  assert.throws(() => d.override('viewer', m, { material: 'wire', apply() { throw Error('bad patch'); } }), /bad patch/);
  assert.equal(m.material, original);
  assert.equal(d._made.size, 0);
});

test('a replaced scene color loses its diagnostic accessor and cannot report new writes', () => {
  const e = sceneFixture();
  e.mod = { has: () => false };
  installPictureWriters(e);
  const old = e.scene.background = new T.Color();
  e.scene.background = new T.Color(0);
  assert.ok(Object.getOwnPropertyDescriptor(e.scene.background, 'r').get);
  assert.equal(Object.getOwnPropertyDescriptor(old, 'r').get, undefined);
  e._picture.dispose();
});

test('an explicit watch on a shared color survives a background replacement', () => {
  const e = sceneFixture();
  e.mod = { has: () => false };
  installPictureWriters(e);
  const old = e.scene.background = new T.Color();
  const watch = e._picture.watchNamed('old', old);
  e.scene.background = null;
  assert.ok(Object.getOwnPropertyDescriptor(old, 'r').get);
  watch.remove();
  assert.equal(Object.getOwnPropertyDescriptor(old, 'r').get, undefined);
  e._picture.dispose();
});

test('catalog resolves provided names and built-in services the same way as module installation', () => {
  const e = Object.assign(Object.create(Engine.prototype), {
    _modules: new Map([['sky', { name: 'sky', provides: ['ambient'] }],
      ['app', { name: 'app', optional: { ambient: 'lighting', '@input': 'keyboard', rare: 'extra' } }]]),
    _modState: new Map(), _modBlocked: new Map(), _modTracked: new Map(), _services: { input: true },
    gfx: {}, dev: { moduleOrder: [] }, _contractGaps: () => [],
  });
  const row = catalog(e, 'app');
  assert.deepEqual(row.optional.map(x => x.installed), [true, true, false]);
  assert.deepEqual(row.problems, ['optional rare missing: extra']);
  assert.match(explain(e, { capability: '@input' }).text, /usable now/);
});

test('explain only invokes declared hooks, even with prototype names', () => {
  const e = sceneFixture();
  e._modules.set('game', { explain: {} });
  assert.throws(() => explain(e, { constructor: 'foo' }), { code: 'unknown-name' });
});

test('checkSave applies the precise snapshot it compares and isolates it from load writes', async () => {
  let reads = 0, loaded;
  const report = await checkSave({ saves: {
    collect: () => ({ key: { value: ++reads } }),
    apply: s => { loaded = s.key.value; s.key.value = 42; return true; },
  } });
  assert.equal(loaded, 1);
  assert.equal(reads, 2);
  assert.deepEqual(report.diffs, [{ path: 'key.value', a: 1, b: 2 }]);
});

test('scenario positions are validated before fresh can erase saves', () => {
  const url = new UrlState({});
  for (const pos of ['3,', ',4', '3,4,5', '2e100,0', { x: 1, z: NaN }])
    assert.throws(() => url._expand({ fresh: true, pos }));
  assert.deepEqual(url._expand({ pos: ' 4, -1 ' }).pos, { x: 4, z: -1 });
});

test('a WebGPU game quality field cannot bypass the directional shadow box as Native RT does', () => {
  const e = sceneFixture();
  const light = new T.DirectionalLight(), caster = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
  const receiver = new T.Mesh(new T.PlaneGeometry(20, 20), new T.MeshStandardMaterial());
  light.position.set(0, 0, 3);
  Object.assign(light.shadow.camera, { left: -1, right: 1 });
  light.shadow.camera.updateProjectionMatrix();
  light.castShadow = caster.castShadow = receiver.receiveShadow = true;
  caster.position.set(3, 0, -5);
  receiver.position.z = -7;
  e.scene.add(light, light.target, caster, receiver);
  e.renderer.shadowMap.enabled = true;
  e.quality = { levers: { rtShadow: true } };
  e.renderer.backend = { isWebGPUBackend: true };
  const read = () => inspectSeen(e, caster);
  assert.equal(read().why.shadow?.code, 'seen-shadow-out-of-range');
  e.renderer.backend.isNativeBackend = true;
  assert.equal(read().shadow, 1);
  e.quality.levers.rtShadow = false;
  assert.equal(read().shadow, 0);
});

test('a stale describe registration cannot remove a new use of the same callback', () => {
  const e = sceneFixture(), { describe } = describeApi(e);
  const read = () => 2, old = describe.add('custom', read);
  old.remove();
  describe.add('custom', read);
  old.remove();
  assert.ok(describe._extras.has('custom'));
  assert.equal(describe('custom').custom, 2);
});

test('batch diagnostics do not obscure a fixable issue in a short listing', () => {
  const { e, b } = repeated();
  const broken = new T.Mesh();
  broken.name = 'broken';
  e.scene.add(broken);
  const { items, counts } = inspectScene(e, { hidden: true, limit: 1 });
  assert.equal(counts.byReason.batched, 2);
  assert.equal(items[0].name, 'broken');
  b.dispose();
});
