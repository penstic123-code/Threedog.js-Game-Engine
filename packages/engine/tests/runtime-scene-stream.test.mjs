import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene } from 'three/webgpu';
import { viewForward } from '../core/scene/cameras.js';
import { Rays } from '../core/scene/Rays.js';
import { Batching } from '../core/stream/Batching.js';
import { buildJob } from '../core/stream/buildJob.js';
import { freezeContent } from '../render/staticGeometry.js';

test('top-down controls track the screen-up direction of a parented camera', () => {
  const camera = new PerspectiveCamera(), pivot = new Group();
  pivot.add(camera);
  camera.rotation.x = -Math.PI / 2;
  pivot.rotation.y = Math.PI / 2;
  const { x, z } = viewForward(camera);
  assert.ok(Math.abs(x + 1) < 1e-6 && Math.abs(z) < 1e-6);
});

test('a nested cast in another engine cannot change the outer provider ray', () => {
  const scene = new Scene(), box = new Mesh(new BoxGeometry());
  scene.add(box);
  const rays = new Rays({ scene, time: { tick: 0 } }), other = new Rays({ scene: new Scene(), time: { tick: 0 } });
  rays.addStatic(box);
  let seen;
  rays.addProvider((o, d) => { seen = [o.toArray(), d.toArray()]; }, { static: true });
  rays.cast([0, 0, 2], [0, 0, -1], { filter() { other.cast([2, 0, 0], [-1, 0, 0]); return false; } });
  rays.dispose();
  assert.deepEqual(seen, [[0, 0, 2], [0, 0, -1]]);
});

test('ray providers can unregister or register while casting', () => {
  const rays = new Rays({ scene: new Scene(), time: { tick: 0 } }), seen = [];
  const once = rays.addProvider(() => {
    seen.push('first');
    once.remove(); skip.remove();
    rays.addProvider(() => { seen.push('new'); });
  });
  const skip = rays.addProvider(() => { seen.push('removed'); });
  rays.addProvider(() => { seen.push('last'); });
  const cast = () => rays.cast([0, 0, 2], [0, 0, -1], { targets: 'all' });
  cast();
  assert.deepEqual(seen, ['first', 'last']);
  cast();
  assert.deepEqual(seen, ['first', 'last', 'last', 'new']);
});

for (const late of [false, true]) test('failed async preparation returns its unattached result exactly once, late=' + late, async () => {
  const item = {}, error = Error('prepare failed'), released = [], failures = [];
  const engine = { phase: 'running', _runtime: {}, gfx: { prepareStep: () => Promise.reject(error) } };
  buildJob(engine, {
    now: true, build: () => item, done: () => assert.fail('attached a failed build'),
    dispose: (obj, gone) => released.push([obj, gone]), fail: err => failures.push(err),
  });
  if (late) engine.phase = 'disposed';
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, [[item, late]]);
  assert.deepEqual(failures, late ? [] : [error]);
});

function fixture() {
  return { scene: new Scene(), gfx: { occlusion: { watch() {} } } };
}

test('a frozen mesh hidden and shown between two verification visits rejoins its batch', () => {
  const engine = fixture(), batching = new Batching(engine);
  const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
  for (let i = 0; i < 600; i++) {
    const m = new Mesh(geometry, material);
    engine.scene.add(m);
    freezeContent(m);
  }
  const first = engine.scene.children[0];
  batching.update();
  assert.equal(first.userData.batched, true);
  first.visible = false;
  batching.update();
  assert.equal(first.userData.batched, undefined);
  first.visible = true;
  for (let i = 0; i < 4; i++) batching.update();
  assert.equal(first.userData.batched, true);
  batching.dispose();
  engine.scene.clear();
});

test('disabled batching does not retain refreshed roots after removal', () => {
  const engine = fixture(), batching = new Batching(engine, false), obj = new Group();
  engine.scene.add(obj);
  batching.refresh(obj);
  obj.removeFromParent();
  assert.equal(batching.incoming.size, 0);
});

test('invalid batch dimensions fail on configuration', () => {
  for (const opts of [{ minCount: -1 }, { minCount: 1.5 }, { cell: Infinity }, { cell: 0 }]) {
    assert.throws(() => new Batching(fixture(), opts), { code: 'batching-option' });
  }
});

test('batch hints only discuss Native merging on the Native renderer', () => {
  const engine = fixture(), batching = new Batching(engine);
  batching._hintKey = 'mesh';
  batching.plain.set('mesh', { n: 8, name: 'house' });
  for (const native of [false, true]) {
    engine.renderer = { backend: { isWebGPUBackend: true, isNativeBackend: native } };
    assert.equal(batching.stats.hint.includes('Native'), native);
    assert.match(batching.stats.hint, /userData.batch/);
  }
});
