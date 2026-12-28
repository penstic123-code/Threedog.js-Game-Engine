// M5-3 spatial, physics, nav, rays, and §2.9 #06 Native rigid determinism verification
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const THREE = await import('three/webgpu');
const { CollisionGrid, gridSegBlocks } = await import('../../engine/modules/collision/grid.js');
const { TerrainTiles } = await import('../../engine/modules/nav/terrainTiles.js');
const { colliders } = await import('../../engine/modules/collision/Collision.js');
const { rigid } = await import('../../engine/modules/rigid/RigidBodies.js');
const { createEngine } = await import('../src/engine.js');

// ---- 1. CollisionGrid: empty grid huge-range query & long diagonal segment complete in < 5ms (0 cell loops) ----
{
  const g = new CollisionGrid();
  const t0 = performance.now();
  assert.equal(g.query(0, 0, 1e9).length, 0);
  assert.equal(gridSegBlocks(g, -1e6, -1e6, 1e6, 1e6, 0.5, 0, 0, 1.8), false);
  const dt = performance.now() - t0;
  assert.ok(dt < 50, `empty CollisionGrid huge query/segment must be O(1), took ${dt.toFixed(2)} ms`);

  // With a single collider on a long diagonal segment, gridSegBlocks detects hit & misses off-path
  g.add({ x: 500, z: 500, r: 2 }, false);
  const t1 = performance.now();
  assert.equal(gridSegBlocks(g, 0, 0, 1000, 1000, 0.5, 0, 0, 1.8), true, 'long diagonal segment must detect collider along path');
  assert.equal(gridSegBlocks(g, 0, 0, 1000, 0, 0.5, 0, 0, 1.8), false, 'long segment missing collider must return false');
  assert.ok(performance.now() - t1 < 50, 'long segment on sparse grid must stay fast');
  console.log('ok   CollisionGrid empty-grid O(1) query and Cells.along() segment check');
}

// ---- 2. TerrainTiles geometry() filters -Infinity / NaN heights cleanly ----
{
  const fakeNav = {
    W: 16,
    margin: 2,
    height: 1.8,
    statics: new Map(),
    reach: () => [8, 8, 12],
    e: {
      ground: {
        // Void region for x < 4 returns -Infinity; valid flat ground at y = 2 elsewhere
        height: (x, z) => (x < 4 ? -Infinity : (z > 12 ? Number.NaN : 2)),
        forEachCollider: (_cx, _cz, _r, cb) => { cb(-2, 0, 1); cb(8, 8, 1); },
      },
      colliders: null,
    },
  };
  const it = TerrainTiles.prototype.geometry.call(fakeNav, { tx: 0, tz: 0 });
  let step;
  do { step = it.next(); } while (!step.done);
  const { positions, indices, y0, y1 } = step.value;
  assert.ok(Number.isFinite(y0) && Number.isFinite(y1), `tile bounds must be finite, got [${y0}, ${y1}]`);
  for (let i = 0; i < positions.length; i++) {
    assert.ok(Number.isFinite(positions[i]), `positions[${i}] must be finite, got ${positions[i]}`);
  }
  assert.ok(indices.length > 0, 'valid ground cells must still produce triangles');
  // Pure void tile must not produce -Infinity bounds or triangles
  fakeNav.e.ground.height = () => -Infinity;
  const itVoid = TerrainTiles.prototype.geometry.call(fakeNav, { tx: 0, tz: 0 });
  let sv;
  do { sv = itVoid.next(); } while (!sv.done);
  assert.equal(sv.value.indices.length, 0, 'all-void tile must emit 0 triangles');
  assert.ok(Number.isFinite(sv.value.y0) && Number.isFinite(sv.value.y1), 'all-void tile bounds must stay finite');
  console.log('ok   nav/terrainTiles filters -Infinity/NaN heights without corrupting geometry or bounds');
}

// ---- 3. Rays static BVH path respects caster.layers mask ----
{
  const e = createEngine({ gameplay: true, headless: true, warp: true, width: 64, height: 64, draw: () => {}, tools: true });
  try {
    await e.start();
    const m0 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
    m0.position.set(0, 0, -5);
    m0.layers.set(0);
    const m1 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
    m1.position.set(0, 0, -3);
    m1.layers.set(2); // layer 2 only; default raycaster only tests layer 0
    e.scene.add(m0, m1);
    e.rays.addStatic(m0);
    e.rays.addStatic(m1);

    const hitDefault = e.rays.cast([0, 0, 0], [0, 0, -1], { targets: 'static' });
    assert.equal(hitDefault?.object, m0, 'static raycast must ignore layer-2 mesh when raycaster tests layer 0');

    e.rays.ray.layers.set(2);
    const hitLayer2 = e.rays.cast([0, 0, 0], [0, 0, -1], { targets: 'static' });
    assert.equal(hitLayer2?.object, m1, 'static raycast must hit layer-2 mesh when raycaster tests layer 2');
    console.log('ok   Rays static BVH path respects caster.layers mask');
  } finally {
    await e.dispose();
  }
}

// ---- 4. RigidBodies._fresh() preserves _layered and _solidColliders for tilted solids ----
{
  const e = createEngine({
    gameplay: true, headless: true, warp: true, width: 64, height: 64, draw: () => {},
    streaming: true, state: { files: false, restart: true }, tools: true,
  });
  e.use(colliders());
  e.use(rigid());
  try {
    await e.start();
    // Tilted solid box with a collision layer goes into rigid._solids -> _solidColliders & _layered
    e.colliders.add({ shape: 'box', position: [3, 1, 0], size: [2, 2, 2], rotation: [0.3, 0, 0], layer: 'gate' });
    assert.ok(e.rigid._solidColliders.size >= 1, 'tilted solid must register in _solidColliders before rebuild');
    assert.ok(e.rigid._layered.size >= 1, 'layered tilted solid must register in _layered before rebuild');
    assert.equal(e.rigid.layered, true);

    e.rigid._fresh();
    assert.ok(e.rigid._solidColliders.size >= 1, 'rigid._fresh() must preserve _solidColliders');
    assert.ok(e.rigid._layered.size >= 1, 'rigid._fresh() must preserve _layered');
    assert.equal(e.rigid.layered, true, 'rigid.layered must remain true after _fresh()');
    console.log('ok   RigidBodies._fresh() preserves _layered and _solidColliders across world rebuild');
  } finally {
    await e.dispose();
  }
}

// ---- 5. §2.9 #06 Native Rigid Determinism (fresh run vs replay, frameEvery 1/2/4, save/load resume, 1-step input mutation) ----
{
  const saveDir = mkdtempSync(join(tmpdir(), '3dog-m5-3-det-'));
  const snapshotBodies = (R, ids) => ids.map(id => {
    const entry = R._bodies.find(b => b.id === id);
    const t = entry.body.translation(), q = entry.body.rotation(), v = entry.body.linvel(), w = entry.body.angvel();
    return [t.x, t.y, t.z, q.x, q.y, q.z, q.w, v.x, v.y, v.z, w.x, w.y, w.z];
  });
  const maxDiff = (a, b) => {
    let m = 0;
    for (let i = 0; i < a.length; i++) {
      for (let k = 0; k < a[i].length; k++) m = Math.max(m, Math.abs(a[i][k] - b[i][k]));
    }
    return m;
  };
  const IDS = ['c0', 'c1', 'c2', 'hitter', 'ball'];

  async function runScenario({ frameEvery = 2, mutateAtStep = -1, saveAtStep = -1, loadSave = false }) {
    const e = createEngine({
      gameplay: true, headless: true, warp: true, width: 64, height: 64, draw: () => {},
      streaming: true, state: { files: true, restart: true }, tools: true, saveDir,
    });
    e.use(colliders());
    e.use(rigid());
    try {
      await e.start();
      const R = e.rigid;
      const mkBox = (id, x, y, z) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        m.position.set(x, y, z);
        e.scene.add(m);
        return R.add(m, { id, size: [1, 1, 1], mass: 2 });
      };
      mkBox('c0', 5, 0.5, -5);
      mkBox('c1', 5, 1.5, -5);
      mkBox('c2', 5, 2.5, -5);
      const hitter = mkBox('hitter', 1, 1.8, -5);
      const ballMesh = new THREE.Mesh(new THREE.SphereGeometry(0.4, 8, 6), new THREE.MeshBasicMaterial());
      ballMesh.position.set(0, 0.4, 4);
      e.scene.add(ballMesh);
      const ball = R.add(ballMesh, { id: 'ball', shape: 'ball', radius: 0.4, restitution: 0.5 });

      const trace = [];
      const totalSteps = 90; // 1.5s at 60 Hz
      let frames = 0;
      e.onFrame(() => { frames++; });
      e.onFixed(() => {
        const s = trace.length;
        if (s === 0) {
          R.impulse(hitter, [14, 1, 0.4]);
          R.impulse(ball, [2, 0, 1.5]);
        }
        if (s === mutateAtStep) {
          R.impulse(ball, [0, 0, -0.5]); // 1-step input mutation
        }
      });
      e.onFixed(() => { trace.push(snapshotBodies(R, IDS)); }, { phase: 'late' });

      // A call to step() always flushes its last frame. Advance a full interval
      // at once and capture each physics result through the late fixed hook.
      const advance = count => e.dev.step(count / 60, { render: false, describe: false, frameEvery });
      if (saveAtStep >= 0) {
        await advance(saveAtStep + 1);
        assert.equal(trace.length, saveAtStep + 1);
        assert.equal(await e.saves.save('det-mid'), true);
        if (loadSave) assert.equal(await e.saves.load('det-mid'), true);
        trace[saveAtStep] = snapshotBodies(R, IDS);
        await advance(totalSteps - saveAtStep - 1);
      } else {
        await advance(totalSteps);
        assert.equal(frames, Math.ceil(totalSteps / frameEvery), `frameEvery=${frameEvery} must change the frame cadence`);
      }
      assert.equal(trace.length, totalSteps);
      return trace;
    } finally {
      await e.dispose();
    }
  }

  try {
    const runA = await runScenario({ frameEvery: 2 });
    const runB = await runScenario({ frameEvery: 2 });
    const runF1 = await runScenario({ frameEvery: 1 });
    const runF4 = await runScenario({ frameEvery: 4 });
    const runSaveLoad = await runScenario({ frameEvery: 2, saveAtStep: 30, loadSave: true });
    const runMutated = await runScenario({ frameEvery: 2, mutateAtStep: 20 });

    const finalA = runA.at(-1);
    assert.ok(Math.abs(finalA[4][0]) > 0.5, 'ball must move during determinism scenario');
    assert.equal(maxDiff(finalA, runB.at(-1)), 0, 'fresh Native run B must be bit-identical to run A');
    assert.equal(maxDiff(finalA, runF1.at(-1)), 0, 'frameEvery=1 must be bit-identical to frameEvery=2');
    assert.equal(maxDiff(finalA, runF4.at(-1)), 0, 'frameEvery=4 must be bit-identical to frameEvery=2');

    // Save/load mid-flight restores exact pose & velocity at step 30 (Rapier quaternion renorm <= 1e-6)
    const dAtSave = maxDiff(runA[30], runSaveLoad[30]);
    assert.ok(dAtSave < 1e-6, `save/load resume pose/vel mismatch at step 30: ${dAtSave}`);

    // 1-step mutation at step 20 must match identically for steps 0..19 and diverge first at step 20
    let firstDiff = -1;
    for (let s = 0; s < runA.length; s++) {
      if (maxDiff(runA[s], runMutated[s]) > 0) { firstDiff = s; break; }
    }
    assert.equal(firstDiff, 20, `1-step input mutation at step 20 must localize first diff to step 20, got ${firstDiff}`);
    console.log(`ok   §2.9 #06 Native rigid determinism: fresh A===B===frameEvery(1,2,4) bit-exact (0), save/load diff=${dAtSave.toExponential(2)}, 1-step mutation localized at step ${firstDiff}`);
  } finally {
    rmSync(saveDir, { recursive: true, force: true });
  }
}

console.log('PASS m5-3-spatial-physics-check');
