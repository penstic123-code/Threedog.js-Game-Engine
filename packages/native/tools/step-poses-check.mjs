import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { StepPoses } = await import('../../engine/core/scene/stepPoses.js');
const { borrowGuidePass } = await import('../../engine/render/backend.js');
const { RenderWorld } = await import('../src/scene/renderWorld.js');
const { SceneWorld } = await import('../src/scene/world.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { ResidentScenes } = await import('../src/scene/resident.js');

const scene = new T.Scene(), parent = new T.Group(), geo = new T.BoxGeometry(), mat = new T.MeshStandardMaterial();
const child = new T.Mesh(geo, mat), crate = new T.Mesh(geo, new T.MeshBasicMaterial());
parent.add(child);
scene.add(parent, crate);
for (let i = 0; i < 128; ++i) scene.add(new T.Mesh(geo, mat));
let step;
const engine = { time: { stepBlend: 1, onMove(f) { step = f; } } };
const poses = engine._poses = new StepPoses(engine);
const pool = new ResidentScenes(), db = pool.get(scene), c = db.contract = new RenderWorld(scene);
c.engine = engine;
const world = new SceneWorld({ reusedWorlds: 0, worlds: 0, worldNodes: 0, worldFallback: 0 }, new Set(), db);
const g = new SceneGather(db);
function begin() {
  pool.beginFrame();
  c.beginFrame();
}
function sync() {
  assert(world.update(scene));
  g.collect(scene);
  assert.equal(c.fallback, null);
  assert.equal(g.contractRevision, c.revision);
}
function draw(blend, x) {
  begin();
  engine.time.stepBlend = blend;
  poses.draw();
  try {
    sync();
    assert.equal(child.matrixWorld.elements[12], x);
    assert.equal(db.stats.registrations, 0);
    assert.equal(db.stats.jsRasterNodes, 0);
    assert(c.stats.worldReads <= 3);
    const before = c.stats.worldReads;
    assert(world.canReuse(scene, true));
    assert.equal(c.stats.worldReads, before, 'a paired guide should not read the same poses twice');
  } finally { poses.undraw(); }
}
try {
  begin();
  sync();
  const first = c.revision;
  const owner = poses.add(parent);
  const body = poses.add(crate);
  const outside = poses.add(new T.Group());
  draw(1, 0);
  assert.equal(c.revision, first);
  parent.position.x = 2;
  crate.position.y = 4;
  step();
  draw(0.25, 0.5);
  assert.equal(crate.matrixWorld.elements[13], 1);
  assert.equal(parent.position.x, 2);
  assert.equal(parent.matrixAutoUpdate, true);
  assert.equal(c.revision, first + 1);
  assert.deepEqual(c.poses, new Set([parent, crate]));
  draw(0.25, 0.5);
  assert.equal(c.revision, first + 1, 'same blend does not invalidate shadow inputs');
  // Same fixed step, next display frame. Also try a second pass after undraw.
  draw(0.75, 1.5);
  assert.equal(world.canReuse(scene, true), false);
  assert.equal(world.canReuse(scene), false);
  const blended = c.revision;
  sync();
  assert.equal(child.matrixWorld.elements[12], 2);
  assert.equal(c.revision, blended + 1);
  sync();
  assert.equal(c.revision, blended + 1);
  assert(world.canReuse(scene));
  parent.position.x = 3;
  step();
  draw(1, 3);
  parent.position.x = 30;
  step();
  draw(0, 30);
  parent.position.x = 31;
  step();
  step();
  draw(0, 31);
  const rest = c.revision;
  draw(0.5, 31);
  assert.equal(c.revision, rest);
  assert.equal(db.stats.transforms, 0);
  const nested = poses.add(child);
  child.position.y = 0.25;
  assert(!world.canReuse(scene));
  draw(1, 31);
  assert.equal(child.matrixWorld.elements[13], 0.25);
  assert.deepEqual(c.poses, new Set([child]));
  nested.remove();
  parent.position.x = 32;
  step();
  poses.place(parent, new T.Vector3(33, 0, 0));
  c.edit(crate).setTransform({ scale: new T.Vector3(2, 1, 1) });
  draw(0.1, 33);
  assert.equal(c.revision, rest + 2);
  assert.deepEqual(c.poses, new Set([parent, crate]));
  step();
  parent.position.x = 34;
  step();
  draw(0.5, 33.5);
  owner.remove();
  body.remove();
  outside.remove();
  draw(1, 34);
  const removed = c.revision;
  draw(1, 34);
  assert.equal(c.revision, removed);
  assert.equal(c.stats.worldReads, 0);
  assert.equal(c.content, first);
  // No owner at the time of the first registration, then a re-registration
  // while held. Removing the source must still restore the authored pose.
  const replacement = poses.add(parent);
  parent.position.x = 35;
  step();
  engine.time.stepBlend = 0.5;
  c.invalidate('test');
  begin();
  poses.draw();
  sync();
  poses.undraw();
  assert.equal(child.matrixWorld.elements[12], 34.5);
  replacement.remove();
  draw(1, 35);
  const late = poses.add(parent);
  parent.position.x = 36;
  step();
  begin();
  engine.time.stepBlend = 0.5;
  poses.draw();
  late.remove();
  sync();
  assert.equal(child.matrixWorld.elements[12], 35.5);
  poses.undraw();
  draw(1, 36);
  // A custom render function may write a limb during the guide, even
  // when the function has been cleared by the time the main pass runs.
  const custom = poses.add(parent);
  engine.renderer = { getRenderObjectFunction: () => () => {} };
  begin();
  sync();
  delete engine.renderer;
  child.position.z = 1;
  assert.equal(world.canReuse(scene, true), false);
  sync();
  assert.equal(child.matrixWorld.elements[14], 1);
  assert(world.canReuse(scene, true));
  let handler = null;
  const renderer = engine.renderer = {
    getRenderObjectFunction: () => handler, setRenderObjectFunction: f => { handler = f; },
    getMRT: () => null, getRenderTarget: () => null,
  };
  const guide = new T.MeshBasicMaterial();
  begin();
  borrowGuidePass({ renderer }, { scene, isPassNode: true, getLayers: () => null }, guide, () => {}, () => {
    scene.overrideMaterial = guide;
    sync();
  });
  const checks = c.stats.worldReads;
  assert(world.canReuse(scene, true));
  assert.equal(c.stats.worldReads, checks, 'internal guide can reuse the same pose batch');
  delete engine.renderer;
  custom.remove();
  const solver = poses.add(crate, () => {});
  draw(1, 36);
  step();
  draw(1, 36);
  assert.equal(c.stats.worldReads, 0, 'unchanged solver leaf skipped');
  crate.position.x = 12;
  step();
  step();
  draw(0.5, 36);
  assert.equal(crate.matrixWorld.elements[12], 12);
  crate.position.x = 14;
  step();
  draw(0.5, 36);
  assert.equal(crate.matrixWorld.elements[12], 13);
  step();
  draw(0.5, 36);
  assert.equal(crate.matrixWorld.elements[12], 14);
  poses.place(crate, new T.Vector3(18, 0, 0));
  draw(1, 36);
  assert.equal(crate.matrixWorld.elements[12], 18);
  crate.position.set(14, 4, 0);
  step();
  draw(1, 36);
  assert.equal(crate.matrixWorld.elements[12], 14);
  c.edit(crate).setTransform({ position: new T.Vector3(25, 4, 0) });
  draw(1, 36);
  assert.equal(crate.matrixWorld.elements[12], 25);
  crate.position.x = 14;
  step();
  draw(1, 36);
  assert.equal(crate.matrixWorld.elements[12], 14);
  draw(1, 36);
  assert.equal(c.stats.worldReads, 0);
  const { rigidWorld } = await import('../../engine/modules/rigid/rigidWorld.js');
  const bodyState = [20, 4, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1];
  const noop = () => {};
  rigidWorld._claim.call({ engine, _saved: new Map(), stateFor: () => bodyState },
    { id: 1, mesh: crate, _pose: solver,
      body: { sleep: noop, setTranslation: noop, setRotation: noop, setLinvel: noop, setAngvel: noop } });
  draw(1, 36);
  assert.equal(crate.matrixWorld.elements[12], 20);
  solver.remove();
  engine._poses = { map: new Map([[crate, {}]]) };
  begin();
  assert.equal(c.fallback, 'interpolatedPose');
  engine._poses = poses;
  begin();
  sync();
  console.log('StepPoses resident CPU checks passed');
} finally {
  poses.undraw();
  c.dispose();
  pool.dispose();
}
