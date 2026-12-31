import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { marginFollower, shadowBoundsIndex } = await import('../../engine/render/shadowBounds.js');
const { RenderWorld } = await import('../src/scene/renderWorld.js');
const { SceneWorld } = await import('../src/scene/world.js');
const { ResidentScenes } = await import('../src/scene/resident.js');
const { NativeDrawingPipeline } = await import('../src/scene/NativeDrawingPipeline.js');

const scene = new T.Scene(), group = new T.Group(), light = new T.DirectionalLight();
const camera = new T.PerspectiveCamera(60, 1, .1, 1000);
light.position.set(0, 10, 0);
const geo = new T.BoxGeometry(), m = new T.MeshStandardMaterial();
function box(y, shadow) {
  const mesh = new T.Mesh(geo, m);
  mesh.position.set(0, y, -20);
  mesh.castShadow = shadow;
  group.add(mesh);
  return mesh;
}
const low = box(0, true), added = box(6, false);
let armed = false, reads = 0;
for (let i = 0; i < 4300; i++) {
  const mesh = box(0, false);
  for (const key of ['visible', 'children']) {
    const value = mesh[key];
    Object.defineProperty(mesh, key, { get() { if (armed) reads++; return value; }, configurable: true });
  }
}
const high = box(10, true);
scene.add(group);
const pool = new ResidentScenes(), db = pool.get(scene);
const c = db.contract = new RenderWorld(scene);
const world = new SceneWorld({ reusedWorlds: 0, worlds: 0, worldNodes: 0, worldFallback: 0 }, new Set(), db);
const pipeline = Object.create(NativeDrawingPipeline.prototype);
pipeline.resident = pool;
pipeline._policy = { resident: true };
const e = { scene, camera, renderer: { drawingPipeline: pipeline } };
c.engine = e;
function sync() {
  pool.beginFrame();
  c.beginFrame();
  assert(world.update(scene));
}
try {
  sync();
  const plain = marginFollower({ scene, camera }, light, true);
  const resident = marginFollower(e, light, true);
  function compare(n) {
    for (let i = 0; i < n; ++i) {
      const want = plain();
      armed = true;
      const got = resident();
      armed = false;
      assert.equal(got, want);
      assert.equal(resident.reach(8, 20), plain.reach(8, 20));
      assert.equal(resident.compactEnd(1000, 0), plain.compactEnd(1000, 0));
    }
  }
  compare(1);
  reads = 0;
  c.edit(high).setTransform({ position: new T.Vector3(0, 20, -50) });
  sync();
  compare(15);
  assert.equal(reads, 0, 'a resident margin sweep should skip non-casting leaves');
  c.edit(group).setVisible(false);
  sync();
  compare(13);
  c.edit(group).setVisible(true);
  sync();
  compare(13);
  added.castShadow = true;
  added.position.y = 50;
  c.edit(added).touch();
  c.edit(low).remove();
  sync();
  compare(2);
  reads = 0;
  compare(15);
  assert.equal(reads, 0, 'resume skipping after re-registration');
  c.block('customTransform');
  compare(15);
  assert(reads > 0, 'unsupported input uses the writable walk');
  assert.equal(typeof pipeline[shadowBoundsIndex], 'function');
  console.log('resident shadow margin slices match writable traversal');
} finally {
  c.dispose();
  pool.dispose();
}
