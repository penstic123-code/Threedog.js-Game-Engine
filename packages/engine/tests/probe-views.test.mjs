import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { BATCH, captureSteps, makeCaptureTarget } from '../render/probeCapture.js';
import { driveLevels } from '../core/assets/assetLod.js';
import { Pace } from '../render/giBake.js';
import { bakeProbeVisibility, makeVisibilityTargets, warmVisibility } from '../render/probeVisibility.js';
import { visIndexOf } from '../render/probeVisIndex.js';
import { freezeContent, thawContent } from '../render/staticGeometry.js';

const stub = overrides => new Proxy({ backend: { isWebGPUBackend: true }, shadowMap: {}, ...overrides },
  { get: (o, key) => o[key] ?? (() => {}) });
const query = scene => visIndexOf(scene).query([-2, -2, -2, 2, 2, 2], () => false);

for (const move of [false, true]) test('GI probe steps only revisit a moved row and recheck credit, move=' + move, async () => {
  const scene = new T.Scene(), targets = makeVisibilityTargets({ x: 5, y: 5, z: 5 });
  const pace = new Pace(), views = new Set();
  let passes = 0, cameras = 0, pauses = 0;
  pace.frame(2);
  const renderer = stub({
    render(s, c) {
      if (!c.isArrayCamera) return;
      assert.ok(pace.balance > 0);
      passes++;
      for (const cam of c.cameras) if (cam.layers.mask) {
        views.add(cam.matrixWorld.elements.join());
        cameras++;
      }
    },
    async readRenderTargetPixelsAsync(target, x, y, w, h) {
      const data = new Float32Array(w * h * 4);
      if (move) data[0] = 0.125;
      return data;
    },
  });
  const grid = { counts: [5, 5, 5], allow: { lo: [0, 0, 0], hi: [4, 4, 4] }, spacing: 1, origin: [0, 0, 0],
    position(x, y, z, offsets, p) { p.set(x + offsets[(x + z * 5 + y * 25) * 4], y, z); } };
  try {
    const { split } = await bakeProbeVisibility(renderer, scene, grid, {
      targets, offsets: new Float32Array(500), free: new Float32Array(1500), seeThrough: () => false,
      cpu() { pace.spend(1); },
      pause() {
        if (pace.balance > 0) return null;
        pauses++;
        const wait = pace.waitForCredit();
        queueMicrotask(() => pace.frame(2));
        return wait;
      },
    });
    assert.ok(pauses > 0);
    assert.equal(split.probes, 125 + Number(move));
    assert.equal(passes, Math.ceil(125 / BATCH) + Number(move));
    assert.equal(cameras, 6 * split.probes);
    assert.equal(views.size, cameras);
  } finally { targets.depth.dispose(); targets.offset.dispose(); }
});

for (const frozen of [false, true]) test('GI respects camera predicates, frozen=' + frozen, () => {
  const scene = new T.Scene(), root = new T.Group(), g = new T.BoxGeometry();
  const plain = new T.Mesh(g), disabled = new T.Mesh(g), custom = new T.Mesh(g);
  let callbacks = 0;
  disabled.frustumCulled = false;
  custom.intersectsFrustum = () => { callbacks++; return true; };
  root.position.x = 100;
  root.add(plain, disabled, custom);
  scene.add(root);
  if (frozen) freezeContent(root);
  scene.updateMatrixWorld(true);
  try {
    const found = query(scene);
    assert.ok(found?.includes(disabled));
    assert.ok(found.includes(custom));
    assert.ok(!found.includes(plain));
    assert.equal(callbacks, 0);
  } finally { thawContent(root); }
});

test('only an automatic LOD needs the camera traversal, including after startup', () => {
  const s = new T.Scene(), lod = new T.LOD(), a = new T.Mesh(new T.BoxGeometry()), b = a.clone();
  lod.addLevel(a, 0).addLevel(b, 10);
  s.updateMatrixWorld(true);
  assert.deepEqual(query(s), []);
  s.add(lod);
  const cam = new T.PerspectiveCamera();
  cam.position.z = 20;
  cam.updateMatrixWorld();
  s.updateMatrixWorld(true);
  lod.update(cam);
  assert.equal(query(s), null);
  lod.autoUpdate = false;
  assert.deepEqual(query(s), [b]);
  lod.autoUpdate = true;
  lod.removeFromParent();
  assert.deepEqual(query(s), []);
});

test('the engine-owned view selection needs no probe traversal until the update is replaced', () => {
  const scene = new T.Scene(), lod = new T.LOD(), a = new T.Mesh(new T.BoxGeometry()), b = a.clone();
  lod.addLevel(a, 0).addLevel(b, 1);
  scene.add(lod);
  scene.updateMatrixWorld(true);
  b.visible = false;
  driveLevels(lod, { scene, camera: new T.PerspectiveCamera() });
  assert.deepEqual(query(scene), [a]);
  let calls = 0;
  lod.update = () => { calls++; };
  assert.equal(query(scene), null);
  assert.equal(calls, 0);
});

for (const kind of ['distance', 'colour']) test('failed probe ' + kind + ' leaves the main LOD transition untouched', () => {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), lod = new T.LOD();
  const a = new T.Mesh(new T.BoxGeometry()), b = a.clone(), c = a.clone();
  a.material = new T.MeshPhysicalMaterial({ transmission: 1 });
  lod.transition = true;
  lod.addLevel(a, 0).addLevel(b, 5).addLevel(c, 10, 0.2);
  camera.position.z = 9;
  camera.updateMatrixWorld();
  scene.add(lod);
  scene.updateMatrixWorld(true);
  lod.update(camera);
  const state = () => [lod.getCurrentLevel(), lod.getTransitionProgress(), a.visible, b.visible, c.visible];
  assert.deepEqual(state(), [1, 0.5, false, true, true]);
  const renderer = stub({ initialized: false, contextNode: {}, render(s, probe) {
    lod.update(probe);
    assert.deepEqual(state(), [0, 0, true, false, false]);
    if (kind === 'distance') assert.equal(a.material.visible, false);
    throw Error('stop after projection');
  } });
  if (kind === 'distance') {
    assert.throws(() => warmVisibility(renderer, scene, camera.position, m => !!m.transmission), /stop after projection/);
    assert.equal(a.material.visible, true);
  } else {
    const target = makeCaptureTarget([1, 1, 1]);
    try {
      const steps = captureSteps({ scene, camera, renderer }, { target, resolution: 4, counts: [1, 1, 1], position(x, y, z, out) { out.set(x, y, z); } });
      assert.throws(() => steps.next(), /stop after projection/);
    } finally { target.dispose(); }
  }
  assert.deepEqual(state(), [1, 0.5, false, true, true]);
});

for (const custom of [true, false]) test('a game taking over the choice retains its selection, custom=' + custom, () => {
  const scene = new T.Scene(), lod = new T.LOD(), a = new T.Mesh(new T.BoxGeometry()), b = a.clone();
  lod.addLevel(a, 0).addLevel(b, 4);
  b.visible = false;
  const select = () => { a.visible = false; b.visible = true; };
  if (custom) lod.update = select;
  scene.add(lod);
  const renderer = stub({ render(s, c) {
    if (custom) lod.update(c);
    else { lod.autoUpdate = false; select(); }
    throw Error('stop');
  } });
  assert.throws(() => warmVisibility(renderer, scene, new T.Vector3(), () => false), /stop/);
  assert.deepEqual([a.visible, b.visible], [false, true]);
});
