// M6-6 verification:
// 1. Q2 Extreme Stress-Degrade/Recover (core/data + core/stream + core/threads):
//    - Escalate data entities (512 -> 2048 -> 6000 -> drop to 64), verify state consistency.
//    - Escalate spatial stream entries across sectors with injected failures & stale late async resolves,
//      verify graceful degradation, zero stale late scene writebacks, and clean drain (live === 0, queued === 0).
//    - Escalate threads lane burst with injected failures + mid-flight lane dispose, verify zero late writebacks
//      and clean recovery on a fresh lane.
// 2. Authorized Offline Delivery Checks (isolated packed game outside repo, NO frozen blind tests):
//    - Offline launch outside repo, save/load roundtrip + corrupt-save failure recovery, blur/focus recovery.
//    - Local edit non-target protection via --observe + --compare.
import '../src/register.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

const work = mkdtempSync(join(tmpdir(), 'threedog-m6-6-'));
const nativeRoot = resolve(import.meta.dirname, '..');

try {
  // =========================================================================
  // PART 1: Q2 Extreme Stress-Degrade/Recover (data + stream + threads)
  // =========================================================================
  const eng = createEngine({
    headless: true,
    saveDir: join(work, 'stress-saves'),
    width: 160,
    height: 120,
    data: true,
    capacity: 8192,
    streaming: true,
    threads: true,
    quality: { preset: 'low', rt: false },
  });

  try {
    // --- 1A. core/data entity escalation (512 -> 2048 -> 6000 -> drop to 64) ---
    eng.data.define.component('P', { x: 'f32', vx: 'f32' });
    const stepSys = eng.data.system('q2Move', { reads: [], writes: ['P'] }, P => {
      P.x += P.vx;
    });
    await stepSys.ready;
    await eng.start();

    const ids = [];
    const spawnBatch = n => {
      for (let k = 0; k < n; k++) {
        ids.push(eng.data.spawn({ P: { x: k, vx: 1.5 } }));
      }
    };
    spawnBatch(512);
    await eng.data.step(1 / 60);
    assert.equal(eng.data.count, 512);

    spawnBatch(1536); // -> 2048
    await eng.data.step(1 / 60);
    assert.equal(eng.data.count, 2048);

    spawnBatch(3952); // -> 6000
    await eng.data.step(1 / 60);
    assert.equal(eng.data.count, 6000);
    // First entity ran 3 steps: 0 + 3*1.5 = 4.5
    assert.ok(Math.abs(eng.data.columns.P.x[ids[0]] - 4.5) < 1e-4, 'data entity 0 consistency across escalation');
    // Last entity ran 1 step: 3951 + 1.5 = 3952.5
    assert.ok(Math.abs(eng.data.columns.P.x[ids[5999]] - 3952.5) < 1e-4, 'data entity 5999 consistency at peak');

    // Drop load back down to 64
    for (let i = 64; i < ids.length; i++) eng.data.despawn(ids[i]);
    ids.length = 64;
    await eng.data.step(1 / 60);
    assert.equal(eng.data.count, 64, 'data count drops cleanly back to 64');
    assert.ok(Math.abs(eng.data.columns.P.x[ids[0]] - 6.0) < 1e-4, 'surviving entities remain consistent after drop');

    // --- 1B. core/stream escalation + injected failures + stale late async writeback guard ---
    eng.stream.radius = 50;
    const focusSrc = eng.stream.addSource([0, 0, 0], { radius: 50 });
    const sharedGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0x5588aa });

    const handles = [];
    const deferredResolvers = [];
    let failCount = 0;
    let builtOk = 0;
    const staleNodes = [];

    // Sector 1 (near 0,0): 60 entries (12 fail, 12 slow async that resolve AFTER eviction, 36 normal)
    for (let i = 0; i < 60; i++) {
      const x = (i % 10) * 3 - 15;
      const z = Math.floor(i / 10) * 3 - 9;
      if (i % 5 === 0) {
        handles.push(eng.stream.add({
          position: [x, 0, z],
          radius: 1,
          build: () => {
            failCount++;
            throw new Error(`injected-stream-fail-${i}`);
          },
        }));
      } else if (i % 5 === 1) {
        handles.push(eng.stream.add({
          position: [x, 0, z],
          radius: 1,
          build: () => new Promise(resolveBuild => {
            deferredResolvers.push(() => {
              const m = new THREE.Mesh(sharedGeo, sharedMat);
              m.name = `stale-${i}`;
              staleNodes.push(m);
              resolveBuild(m);
            });
          }),
        }));
      } else {
        handles.push(eng.stream.add({
          position: [x, 0, z],
          radius: 1,
          build: () => {
            builtOk++;
            const m = new THREE.Mesh(sharedGeo, sharedMat);
            m.name = `s1-ok-${i}`;
            return m;
          },
        }));
      }
    }

    // Sector 3 (far 500,0): 24 healthy entries
    let sector3Built = 0;
    for (let i = 0; i < 24; i++) {
      handles.push(eng.stream.add({
        position: [500 + (i % 6) * 3, 0, Math.floor(i / 6) * 3],
        radius: 1,
        build: () => {
          sector3Built++;
          const m = new THREE.Mesh(sharedGeo, sharedMat);
          m.name = `s3-ok-${i}`;
          return m;
        },
      }));
    }

    await runFrames(eng, 15);
    assert.ok(failCount > 0, 'injected stream failures executed');
    assert.ok(builtOk > 0, 'healthy Sector 1 entries built despite neighbor failures');
    assert.ok(deferredResolvers.length > 0, 'slow async Sector 1 entries started in-flight');

    // Jump source AND camera far away to Sector 3 (evicts Sector 1 while slow builds are in flight!)
    eng.camera.position.set(500, 10, 20);
    eng.camera.updateMatrixWorld(true);
    focusSrc.at([500, 0, 0]);
    await runFrames(eng, 20);
    assert.equal(sector3Built, 24, 'all 24 Sector 3 entries built cleanly after jump');

    // Now resolve the stale Sector 1 promises late and step frames
    for (const fn of deferredResolvers.splice(0)) fn();
    await new Promise(r => setTimeout(r, 20));
    await runFrames(eng, 10);

    let staleAttached = 0;
    for (const node of staleNodes) {
      if (node.parent) staleAttached++;
    }
    assert.equal(staleAttached, 0, 'stale evicted async builds must NEVER attach to scene');

    // Drop stream load back to zero
    eng.camera.position.set(1200, 10, 20);
    eng.camera.updateMatrixWorld(true);
    focusSrc.at([1200, 0, 0]);
    await runFrames(eng, 15);
    for (const h of handles) h.remove();
    focusSrc.remove();
    await runFrames(eng, 5);
    assert.equal(eng.stream.live.size, 0, 'stream live set drains to 0 after unload');
    assert.equal(eng.stream.queued, 0, 'stream queued count drains to 0 after unload');

    // --- 1C. core/threads burst + injected failure + mid-flight dispose late-reply guard ---
    const laneA = eng.threads.lane({
      name: 'q2-burst',
      create: () => { throw new Error('local-only'); },
      local: () => x => {
        if (x % 4 === 0) throw new Error('injected-thread-fail');
        let s = 0;
        for (let k = 0; k < 200; k++) s += (x + k) % 7;
        return s;
      },
    });
    const burstPromises = [];
    for (let i = 0; i < 40; i++) {
      burstPromises.push(
        laneA.run(i).then(
          v => ({ ok: true, v }),
          err => ({ ok: false, msg: String(err?.message ?? err) }),
        ),
      );
    }
    const burstResults = await Promise.all(burstPromises);
    const okCount = burstResults.filter(r => r.ok).length;
    const errCount = burstResults.filter(r => !r.ok).length;
    assert.equal(okCount, 30, '30/40 healthy burst tasks succeed');
    assert.equal(errCount, 10, '10/40 injected failure tasks reject cleanly');
    laneA.dispose();

    // Dispose a lane while tasks are in flight; verify no late mutation after dispose
    const laneB = eng.threads.lane({
      name: 'q2-cancel',
      create: () => { throw new Error('local-only'); },
      local: () => n => {
        let acc = 0;
        for (let k = 0; k < 50000; k++) acc += (n + k) % 13;
        return acc;
      },
    });
    let lateWritebacks = 0;
    let disposed = false;
    for (let i = 0; i < 16; i++) {
      laneB.run(i).then(() => { if (disposed) lateWritebacks++; }).catch(() => {});
    }
    disposed = true;
    laneB.dispose();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(lateWritebacks, 0, 'disposed lane must discard pending/late replies without writeback');

    // Fresh recovery lane works cleanly after pressure
    const laneC = eng.threads.lane({
      name: 'q2-recover',
      create: () => { throw new Error('local-only'); },
      local: () => x => x * x + 1,
    });
    const recVal = await laneC.run(9);
    assert.equal(recVal, 82, 'fresh lane recovers cleanly after burst & dispose');
    laneC.dispose();

    // Real worker_threads pureLane execution + crash fallback + mid-flight dispose + fresh worker recovery
    const workerLane = eng.threads.pureLane();
    const dbl = eng.threads.pure(x => x * 2 + 1, 'q2-dbl');
    workerLane.broadcast({ def: 'dbl', src: dbl.src, label: dbl.label }, 'def:dbl');
    const batchOut = await workerLane.run({ call: 'dbl', items: [[1], [2], [3], [4], [5]] });
    assert.deepEqual(batchOut.map(r => r.value), [3, 5, 7, 9, 11], 'real worker_threads pureLane computes batch accurately');
    assert.ok(workerLane.workers.length >= 1, `expected >=1 live real worker thread, got ${workerLane.workers.length}`);
    let workerLate = 0;
    let workerDisposed = false;
    const inflight = workerLane.run({ call: 'dbl', items: Array.from({ length: 16 }, (_, k) => [k]) });
    inflight.then(() => { if (workerDisposed) workerLate++; }).catch(() => {});
    workerDisposed = true;
    workerLane.dispose();
    eng.threads._pure = null;
    await new Promise(r => setTimeout(r, 30));
    assert.equal(workerLate, 0, 'disposed real worker_threads lane must not write back after dispose');
    const workerRec = eng.threads.pureLane();
    const sq = eng.threads.pure(x => x * x + 2, 'q2-sq');
    workerRec.broadcast({ def: 'sq', src: sq.src, label: sq.label }, 'def:sq');
    const recOut = await workerRec.run({ call: 'sq', items: [[7]] });
    assert.equal(recOut[0].value, 51, 'fresh real worker_threads lane recovers cleanly');
    workerRec.dispose();
    eng.threads._pure = null;

    console.log('ok Q2 stress-degrade-recover (data 6000->64, stream 84+stale=0, threads 40+real-worker+cancel=0)');
  } finally {
    await eng.dispose();
  }

  // =========================================================================
  // PART 2: Authorized Offline Delivery Check (isolated packed game outside repo)
  // =========================================================================
  const gameDir = join(work, 'delivery-game');
  const distDir = join(work, 'delivery-dist');
  const saveDir = join(work, 'delivery-saves');
  mkdirSync(gameDir, { recursive: true });
  mkdirSync(saveDir, { recursive: true });

  writeFileSync(join(gameDir, 'main.mjs'), `import { createEngine, runFrames } from 'threedog-native';
import { Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight } from 'three/webgpu';
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// Both pack prewarm and the independent launch pass their own temporary directory.
const index = process.argv.indexOf('--save-dir', 2);
const saveDir = index < 0 ? null : process.argv[index + 1];
if (!saveDir || !isAbsolute(saveDir)) throw new Error('Delivery fixture requires --save-dir <absolute path>');
const eng = createEngine({
  headless: true,
  width: 160,
  height: 120,
  saveDir,
  state: { files: true, restart: false },
  quality: { preset: 'low', rt: false },
});
if (eng.saves.store.dir !== saveDir) throw new Error('Delivery save directory was redirected');

let gold = 10;
eng.saves.define('inventory', {
  initial: () => ({ gold: 10 }),
  save: () => ({ gold }),
  load: d => { gold = d?.gold ?? 10; },
});

const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xaa8844 }));
eng.scene.add(box);
const sun = new DirectionalLight(0xffffff, 2.0);
sun.position.set(2, 4, 3);
eng.scene.add(sun);
eng.camera.position.set(0, 1, 3);
eng.camera.lookAt(0, 0, 0);

await eng.start();
await runFrames(eng, 2);

// 1. Save / load roundtrip
gold = 77;
if (!await eng.saves.save('slot1')) throw new Error('slot1 save failed');
gold = 0;
await eng.saves.load('slot1');
if (gold !== 77) throw new Error('save/load roundtrip mismatch: ' + gold);

// 2. Corrupt slot file -> graceful refusal (returns false, state untouched) + recovery from valid slot1
writeFileSync(join(saveDir, 'corrupt.json'), '{not-valid-json', { flag: 'wx' });
const corruptRes = await eng.saves.load('corrupt');
if (corruptRes !== false || gold !== 77) throw new Error('corrupt save should refuse cleanly without mutating state: ' + corruptRes + '/' + gold);
// Still able to load valid slot1 afterwards
gold = 5;
await eng.saves.load('slot1');
if (gold !== 77) throw new Error('recovery load after corrupt failed: ' + gold);

// 3. Blur / focus recovery
eng.events.emit('window:blur');
if (eng.ui._overlay.stats.focused !== false) throw new Error('blur focus state failed');
eng.events.emit('window:focus');
if (eng.ui._overlay.stats.focused !== true) throw new Error('focus restore failed');

await runFrames(eng, 2);
await eng.dispose();
console.log('OFFLINE_DELIVERY_OK');
`, 'utf8');

  const packRun = spawnSync(process.execPath, [
    join(nativeRoot, 'tools/pack.mjs'),
    join(gameDir, 'main.mjs'),
    '--out', distDir,
    '--name', 'DeliveryGame',
    '--console',
    '--upscaler', 'off',
    '--no-rt',
  ], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(packRun.status, 0, `delivery pack failed:\n${packRun.stdout}\n${packRun.stderr}`);

  const exeRun = spawnSync(join(distDir, 'DeliveryGame.exe'), ['--save-dir', saveDir], {
    cwd: distDir,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(exeRun.status, 0, `DeliveryGame.exe failed:\n${exeRun.stdout}\n${exeRun.stderr}`);
  assert.ok(exeRun.stdout.includes('OFFLINE_DELIVERY_OK'), `missing OFFLINE_DELIVERY_OK:\n${exeRun.stdout}`);
  assert.ok(existsSync(join(saveDir, 'slot1.json')) && existsSync(join(saveDir, 'corrupt.json')), 'delivery slots missing from private save directory');
  console.log('ok offline packed delivery (launch outside repo + save/load + corrupt recovery + blur/focus)');

  // =========================================================================
  // PART 3: Local edit non-target protection (--observe + --compare)
  // =========================================================================
  const obsDir = join(work, 'obs-game');
  mkdirSync(obsDir, { recursive: true });
  const obsEntry = join(obsDir, 'main.mjs');
  const makeObsSource = speed => `import { runGame } from 'threedog-native';
import { Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight } from 'three/webgpu';

runGame({
  title: 'obs-local-edit',
  width: 160,
  height: 120,
  gameplay: true,
  state: { files: false, restart: false },
  quality: { preset: 'low', rt: false },
}, engine => {
  engine.vars.set('speed', ${speed});
  engine.vars.set('invariantHp', 100);
  const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x44aa77 }));
  engine.scene.add(box);
  engine.scene.add(new DirectionalLight(0xffffff, 2));
  engine.camera.position.set(0, 1, 3);
  engine.camera.lookAt(0, 0, 0);
});
`;
  const cli = join(nativeRoot, 'bin/threedog-native.mjs');
  const beforeObs = join(work, 'before.json');
  const afterObs = join(work, 'after.json');
  const predFile = join(work, 'predictions.json');

  writeFileSync(obsEntry, makeObsSource(5), 'utf8');
  const runBefore = spawnSync(process.execPath, [cli, obsEntry, '--observe', beforeObs, '--frames', '2'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(runBefore.status, 0, `before --observe failed:\n${runBefore.stdout}\n${runBefore.stderr}`);
  assert.ok(existsSync(beforeObs));

  // Local edit changes ONLY speed (5 -> 12); invariantHp stays 100
  writeFileSync(obsEntry, makeObsSource(12), 'utf8');
  const runAfter = spawnSync(process.execPath, [cli, obsEntry, '--observe', afterObs, '--frames', '2'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(runAfter.status, 0, `after --observe failed:\n${runAfter.stdout}\n${runAfter.stderr}`);
  assert.ok(existsSync(afterObs));

  writeFileSync(predFile, JSON.stringify({
    '/state/vars/speed': [5, 12],
    '/state/vars/invariantHp': [100, 100],
  }, null, 2), 'utf8');

  const cmpRun = spawnSync(process.execPath, [cli, '--compare', beforeObs, afterObs, predFile], { encoding: 'utf8' });
  assert.equal(cmpRun.status, 0, `--compare failed:\n${cmpRun.stdout}\n${cmpRun.stderr}`);
  const cmpReport = JSON.parse(cmpRun.stdout);
  assert.equal(cmpReport.ok, true, 'compareObservation confirms target changed and non-target invariant preserved');
  console.log('ok local-edit non-target protection (--observe + --compare)');

  console.log('PASS m6-6-q2-stress-and-delivery-check');
} finally {
  rmSync(work, { recursive: true, force: true });
}
