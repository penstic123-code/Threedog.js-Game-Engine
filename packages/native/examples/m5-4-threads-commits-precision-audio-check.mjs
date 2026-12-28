// M5-4: Threads/pure dispose & cancellation, §2.9 #07 Commits stress, §2.9 #08 6-distance precision curve, and F-048 awaited closeAudio()
import '../src/register.js';
import assert from 'node:assert/strict';
const THREE = await import('three/webgpu');
const { Commits } = await import('../../engine/core/threads/Commits.js');
const { Threads } = await import('../../engine/core/threads/Threads.js');
const { compilePure } = await import('../../engine/core/threads/threadPure.js');
const { colliders } = await import('../../engine/modules/collision/Collision.js');
const { rigid } = await import('../../engine/modules/rigid/RigidBodies.js');
const { createEngine } = await import('../src/engine.js');

// ---- 1. Threads lane dispose safety & compilePure template-literal closure detection ----
{
  const threads = new Threads(0, 4);
  let localBuilt = 0;
  let handled = 0;
  const lane = threads.lane({
    name: 'cancel-check',
    create: () => { throw new Error('unused'); },
    local: () => { localBuilt++; return msg => { handled++; return msg; }; },
  });
  const pending = lane.run({ v: 1 });
  lane.dispose();
  lane.dispose(); // idempotent repeated dispose
  await new Promise(r => setTimeout(r, 20));
  assert.equal(localBuilt, 0, 'disposed lane must never instantiate local handler for pending task');
  assert.equal(handled, 0, 'disposed lane must never execute queued task after dispose');
  assert.equal(lane.open, 0);
  // Pending promise stays pending forever after dispose (per lifecycle rule)
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(settled, false, 'disposed lane pending task must not settle');
  threads.dispose();

  // compilePure catches closure variable inside template literal ${...} (including around apostrophes!)
  assert.throws(() => compilePure(x => `val=${secretOuter + x}`, 'tpl-test'), e => e.code === 'pure-function');
  assert.throws(() => compilePure(x => `don't ${secretOuter} can't ${x}`, 'tpl-apostrophe'), e => e.code === 'pure-function');
  assert.equal(compilePure(x => `don't ${x + 1} can't`, 'tpl-ok').call(5), "don't 6 can't");
  console.log('ok   Threads dispose prevents post-dispose execution & compilePure catches template-literal closures');
}

// ---- 2. §2.9 #07 Commits: out-of-order, same-tick due, late fallback, cancel, epoch swap, rollback recovery ----
{
  const host = { time: { tick: 0 } };
  const c = new Commits(host);
  const applied = [];
  const fallbacks = [];

  // Out-of-order resolution on same due tick (lag = 5): req 0, 1, 2 resolved in order 2 -> 0 -> 1
  const t0 = c.request({ lag: 5, apply: v => applied.push(v), fallback: () => { fallbacks.push('f0'); return 'f0'; } });
  const t1 = c.request({ lag: 5, apply: v => applied.push(v), fallback: () => { fallbacks.push('f1'); return 'f1'; } });
  const t2 = c.request({ lag: 5, apply: v => applied.push(v), fallback: () => { fallbacks.push('f2'); return 'f2'; } });
  t2.resolve('r2');
  t0.resolve('r0');
  t1.resolve('r1');

  // Late task (never resolved before due tick) + canceled task
  const tLate = c.request({ lag: 5, apply: v => applied.push(v), fallback: () => { fallbacks.push('late-fb'); return 'late-fb'; } });
  const tCancel = c.request({ lag: 5, apply: v => applied.push(v), fallback: () => { fallbacks.push('cancel-fb'); return 'cancel-fb'; } });
  tCancel.remove();
  tCancel.resolve('should-ignore-canceled');

  for (let tick = 1; tick <= 5; tick++) {
    host.time.tick = tick;
    c.tick(tick);
  }
  tLate.resolve('too-late-ignore');
  host.time.tick = 6;
  c.tick(6);

  assert.deepEqual(applied, ['r0', 'r1', 'r2', 'late-fb'], 'Commits must apply in seq order matching sync baseline with single fallback for late task');
  assert.deepEqual(fallbacks, ['late-fb']);
  assert.equal(c.stats.applied, 4);
  assert.equal(c.stats.late, 1);
  assert.equal(c.pending, 0);

  // Epoch invalidate (scene swap) drops old-epoch requests; rollback undo restores them
  const applied2 = [];
  const rOld = c.request({ lag: 2, apply: v => applied2.push(v), fallback: () => 'old-fb' });
  rOld.resolve('old-ok');
  const undo = c.invalidate();
  // Rollback restores old epoch
  undo();
  host.time.tick = 10;
  c.tick(10);
  assert.deepEqual(applied2, ['old-ok'], 'rollback undo() must allow old-epoch commit to apply');

  // Permanent scene swap drops old-epoch request permanently
  const applied3 = [];
  const rSwap = c.request({ lag: 2, apply: v => applied3.push(v), fallback: () => 'swap-fb' });
  rSwap.resolve('stale-from-old-scene');
  c.invalidate();
  host.time.tick = 20;
  c.tick(20);
  assert.deepEqual(applied3, [], 'committed epoch swap must drop stale requests');

  // Micro-benchmark P95 over 200 ticks with 50 commits/tick (10,000 commits)
  const samples = [];
  for (let k = 0; k < 200; k++) {
    const start = performance.now();
    for (let j = 0; j < 50; j++) {
      const tk = c.request({ lag: 1, apply: () => {}, fallback: () => 0 });
      tk.resolve(j);
    }
    host.time.tick++;
    c.tick(host.time.tick);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95)];
  assert.equal(c.pending, 0);
  console.log(`ok   §2.9 #07 Commits parity verified (out-of-order, late, cancel, swap, rollback; 50 commits/tick P95=${p95.toFixed(3)} ms, original flow retained)`);
}

// ---- 3. §2.9 #08 Large-world 6-distance coordinate precision curve (0, 1, 10, 50, 100, 1000 km) ----
{
  const DISTANCES_KM = [0, 1, 10, 50, 100, 1000];
  const e = createEngine({
    gameplay: true, streaming: true, headless: true, warp: true, width: 64, height: 64, draw: () => {},
  });
  e.use(colliders());
  e.use(rigid());
  await e.start();
  const curve = [];
  try {
    const cam = new THREE.PerspectiveCamera(60, 1280 / 720, 0.1, 1000);
    const baseObj = new THREE.Vector3(0, 1, -10);
    const baseCam = new THREE.Vector3(0, 2, 0);
    const projectPx = (camPos, objPos) => {
      cam.position.copy(camPos);
      cam.lookAt(objPos.x, objPos.y, objPos.z);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();
      // Emulate GPU Float32 MVP transform of world-space coordinates (Matrix4 stores Float32Array in Three.js)
      const p32 = new Float32Array([objPos.x, objPos.y, objPos.z, 1]);
      const mvp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
      const cx = mvp[0] * p32[0] + mvp[4] * p32[1] + mvp[8] * p32[2] + mvp[12] * p32[3];
      const cy = mvp[1] * p32[0] + mvp[5] * p32[1] + mvp[9] * p32[2] + mvp[13] * p32[3];
      const cw = mvp[3] * p32[0] + mvp[7] * p32[1] + mvp[11] * p32[2] + mvp[15] * p32[3];
      return [(cx / cw) * 640, (cy / cw) * 360];
    };
    const refPx = projectPx(baseCam, baseObj);

    for (const km of DISTANCES_KM) {
      const off = km * 1000;
      const curPx = projectPx(new THREE.Vector3(baseCam.x + off, baseCam.y, baseCam.z), new THREE.Vector3(baseObj.x + off, baseObj.y, baseObj.z));
      const staticScreenDriftPx = Math.hypot(curPx[0] - refPx[0], curPx[1] - refPx[1]);

      // Linear trajectory: 10 m/s over 60 steps in f32 vs exact f64
      const f32 = new Float32Array([off]);
      for (let i = 0; i < 60; i++) f32[0] = f32[0] + 10 / 60;
      const linearErrM = Math.abs((f32[0] - off) - 10);

      // Rapier f32 body translation roundtrip error at distance
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
      m.position.set(off + 0.123456, 1, 0);
      e.scene.add(m);
      const b = e.rigid.add(m, { shape: 'box', size: [1, 1, 1], mass: 1, fixed: true });
      const tr = b.body.translation();
      const physicsPosErrM = Math.abs((tr.x - off) - 0.123456);
      b.remove();
      m.removeFromParent();

      // JSON Float64 save/load roundtrip error
      const parsed = JSON.parse(JSON.stringify({ x: off + 0.123456 }));
      const saveRoundtripErrM = Math.abs((parsed.x - off) - 0.123456);

      curve.push({
        distanceKm: km,
        staticScreenDriftPx: Number(staticScreenDriftPx.toFixed(4)),
        linearTrajectoryErrM: Number(linearErrM.toExponential(3)),
        physicsPosErrM: Number(physicsPosErrM.toExponential(3)),
        saveRoundtripErrM: Number(saveRoundtripErrM.toExponential(3)),
      });
    }
    assert.equal(curve[0].staticScreenDriftPx, 0);
    assert.equal(curve[0].saveRoundtripErrM, 0);
    console.log('ok   §2.9 #08 coordinate precision curve (no floating origin introduced):', JSON.stringify(curve));
  } finally {
    await e.dispose();
  }
}

// ---- 4. F-048: await engine.dispose() awaits host.closeAudio() completely (no sleep needed) ----
{
  let closeCalls = 0;
  let closeFinished = false;
  const fakeCtx = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} }),
    close() {
      closeCalls++;
      return new Promise(resolve => setTimeout(() => {
        fakeCtx.state = 'closed';
        closeFinished = true;
        resolve();
      }, 60));
    },
  };
  const e = createEngine({
    headless: true, warp: true, width: 64, height: 64, draw: () => {},
    audioContext: () => fakeCtx,
  });
  await e.start();
  // Trigger audioContext creation through host directly
  const ctx = e.host.audioContext();
  assert.equal(ctx, fakeCtx);
  assert.equal(closeFinished, false);
  await e.dispose();
  assert.equal(closeFinished, true, 'F-048: engine.dispose() must await host.closeAudio() before resolving');
  assert.equal(fakeCtx.state, 'closed');
  assert.equal(closeCalls, 1);
  // Repeated dispose must be idempotent and not call close() again
  await e.dispose();
  assert.equal(closeCalls, 1, 'repeated dispose must not call audioCtx.close() twice');
  console.log('ok   F-048: engine.dispose() awaits host.closeAudio() cleanly and is idempotent');
}

console.log('PASS m5-4-threads-commits-precision-audio-check');
