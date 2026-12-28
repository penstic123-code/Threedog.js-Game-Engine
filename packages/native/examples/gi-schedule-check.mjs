import '../src/register.js';
import assert from 'node:assert/strict';
const { Vector3, Scene, Mesh, Group, PerspectiveCamera } = await import('three/webgpu');
const { giLayoutMethods } = await import('../../engine/render/giLayout.js');
// The host may swap its empty startup scene for a loaded level before
// the first caster appears. Never watch the retired scene after that.
const waiting = { e: { scene: new Scene() }, list: [], autoLive: true };
const needsPool = () => giLayoutMethods._needsPool.call(waiting);
assert.equal(needsPool(), false);
const retired = waiting.e.scene;
waiting.e.scene = new Scene();
retired.add(Object.assign(new Mesh(), { castShadow: true }));
assert.equal(needsPool(), false, 'ignored retired scene caster');
waiting.e.scene.add(Object.assign(new Mesh(), { castShadow: true }));
assert.equal(needsPool(), true, 'found replacement scene caster');
assert.equal(waiting._casterWait, null);
let drops = 0;
const active = { ...waiting, pool: {}, _statics: giLayoutMethods._watchStatics.call(waiting),
  _drop() { this._statics.remove(); this.pool = null; drops++; } };
assert.equal(giLayoutMethods._needsPool.call(active), true);
assert.equal(drops, 0);
active.e.scene = new Scene();
assert.equal(giLayoutMethods._needsPool.call(active), false);
assert.equal(drops, 1);
active.autoLive = false;
assert.equal(giLayoutMethods._needsPool.call(active), false);
assert.equal(active._casterWait, null);
const { Pace, frameBudget, pickBatch } = await import('../../engine/render/giBake.js');
const { keepBricks } = await import('../../engine/render/giClassify.js');

const { createGi } = await import('../../engine/render/gi.js');
const camera = new PerspectiveCamera(60, 1, 0.1, 150), rig = new Group();
camera.position.set(1, 1, 1);
const gi = createGi({ camera, scene: new Scene(), renderer: {}, gfx: { quality: {} } });
const windowPool = { brickSize: 8, shift: 1, window: { size: new Vector3(4, 4, 4) } };
assert.deepEqual(gi._windowOrigin(windowPool).toArray(), [-2, -2, -2]);
rig.add(camera);
rig.position.x = 80;
assert.deepEqual(gi._windowOrigin(windowPool).toArray(), [8, -2, -2]);
assert.ok(gi._seenTest()({ origin: [80, 0, -7], s: 1 }));
rig.rotation.y = Math.PI / 2;
rig.position.x = -80;
assert.ok(gi._seenTest()({ origin: [-87, 0, -3], s: 1 }));
assert.deepEqual(gi._windowOrigin(windowPool).toArray(), [-12, -2, -3]);

// ready can be true while the loading task is still waiting for the first view.
const g = { e: { ready: true, time: { stepping: false } }, tierInfo: { budgetMs: 2 },
  autoLive: true, _autoReady: () => {}, _batches: 0, passLimit: Infinity, bricks: new Map() };
assert.equal(frameBudget(g), 40);
g._autoReady = null;
assert.equal(frameBudget(g), 2);
g.e.time.stepping = true;
assert.equal(frameBudget(g), Infinity);
g.e.time.stepping = false;

// Two simultaneous readbacks must not both draw after a single frame repays the debt.
const pace = new Pace();
pace.frame(2);
pace.spend(3);
let draws = 0;
async function capture() {
  while (pace.balance <= 0) await pace.waitForCredit();
  draws++;
  pace.spend(2, { outside: true });
}
const both = Promise.all([capture(), capture()]);
assert.equal(draws, 0);
pace.frame(2);
await Promise.resolve();
assert.equal(draws, 1);
pace.frame(2);
await both;
assert.equal(draws, 2);
const cancelled = pace.waitForCredit();
pace.release();
await cancelled;

const want = [
  { b: 'far', game: false, near: false, covered: 120, dist: 60 },
  { b: 'near', game: false, near: true, covered: 5, dist: 1 },
  { b: 'manual', game: true, covered: 1, dist: 80 },
];
assert.deepEqual([...keepBricks(want, 2)], ['manual', 'near']);
for (let i = 0; i < 10; i++) g.bricks.set(i, {
  origin: [i * 4, 0, 0], s: 1, slot: i, bakes: 0, pending: 1, served: 0,
});
const next = () => pickBatch(g, b => b.slot === 2, new Vector3()).bricks;
assert.deepEqual(next(), [g.bricks.get(2)]);
g.bricks.get(2).onGpu = true;
assert.equal(next().length, 8);
g.bricks.get(2).onGpu = false;
g.e.time.stepping = true;
assert.equal(next().length, 8);
console.log('GI scheduling, cancellation, capacity and first-view selection passed');
