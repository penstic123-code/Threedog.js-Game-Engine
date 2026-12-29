// M6-3 performance budget re-measurement vs M0 baseline (pure perf mode: zero DEBUG/GBV/DRED/ALIAS overrides):
// 1. Starter headless hot verify (--frames 1 --shot) & 120-frame bench (--frames 120 --bench), pure raster vs DDGI (3 samples each)
// 2. Starter windowed cold start (--frames 2 process start through exit, 3 samples)
// 3. 6,425 scatter submission (unbatched vs auto-batched) CPU/GPU P95 & memory
// 4. PSO v3 root-signature-keyed cache persistence (miss on run 1 -> hits on run 2, 0 D3D12 errors)
import '../src/register.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

const nativeRoot = resolve(import.meta.dirname, '..');
const nativeBin = join(nativeRoot, 'bin/threedog-native.mjs');

const cleanEnv = { ...process.env };
delete cleanEnv.THREEDOG_NATIVE_DEBUG;
delete cleanEnv.THREEDOG_NATIVE_GBV;
delete cleanEnv.THREEDOG_NATIVE_DRED;
delete cleanEnv.THREEDOG_NATIVE_ALIAS;
cleanEnv.THREEDOG_NATIVE_GUIDE = '0';

const pct = (arr, p) => {
  const s = [...arr].filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? +s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)].toFixed(3) : null;
};

const runCli = (args, cwd, env = cleanEnv) => {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [nativeBin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
    shell: false,
  });
  const wallMs = Math.round(performance.now() - t0);
  if (r.status !== 0) throw new Error(`CLI failed (${args.join(' ')}):\n${r.stderr}\n${r.stdout}`);
  return { wallMs, stdout: r.stdout, stderr: r.stderr };
};

const root = mkdtempSync(join(tmpdir(), '3dog-m6-3-'));
const report = {
  date: new Date().toISOString(),
  mode: 'pure-perf (no DEBUG/GBV/DRED)',
  starter: { headlessHotVerify: {}, headlessBench120: {}, windowedColdStart: [] },
  scatter6425: {},
  psoCacheV3: {},
};

try {
  const gameDir = join(root, 'starter');
  runCli(['--init', gameDir], root);
  const entry = join(gameDir, 'main.mjs');

  // ---- 1. Headless hot verify (--frames 1 --shot) pure raster vs DDGI (3 samples each) ----
  for (const mode of [
    { key: 'pureRaster', extra: ['--no-ddgi'] },
    { key: 'withDdgi', extra: [] },
  ]) {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const shot = join(root, `first-${mode.key}-${i}.png`);
      const r = runCli([entry, '--headless', '--quality', 'low', '--no-rt', '--no-upscale', ...mode.extra, '--frames', '1', '--shot', shot], gameDir);
      assert.equal(existsSync(shot), true);
      samples.push(r.wallMs);
    }
    report.starter.headlessHotVerify[mode.key] = { samplesMs: samples, medianMs: pct(samples, 0.5) };
    console.log(`starter headless hot verify [${mode.key}]: samples=${JSON.stringify(samples)} ms, median=${pct(samples, 0.5)} ms`);
  }

  // ---- 2. Headless 120-frame bench (--frames 120 --bench) pure raster vs DDGI (3 samples each) ----
  for (const mode of [
    { key: 'pureRaster', extra: ['--no-ddgi'] },
    { key: 'withDdgi', extra: [] },
  ]) {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const shot = join(root, `bench-${mode.key}-${i}.png`);
      const r = runCli([entry, '--headless', '--quality', 'low', '--no-rt', '--no-upscale', ...mode.extra, '--frames', '120', '--shot', shot, '--bench'], gameDir);
      const benchJsonPath = `${shot}.bench.json`;
      const benchData = JSON.parse(readFileSync(benchJsonPath, 'utf8'));
      const { frameMedianMs, frameP95Ms, frameP99Ms, gpuP95Ms, path } = benchData;
      assert.ok([frameMedianMs, frameP95Ms, frameP99Ms, gpuP95Ms].every(v => Number.isFinite(v) && v >= 0), benchJsonPath);
      assert.ok(frameMedianMs <= frameP95Ms && frameP95Ms <= frameP99Ms, benchJsonPath);
      const ddgi = mode.key === 'withDdgi';
      assert.equal(path.giState.state, ddgi ? 'ddgi' : 'none');
      assert.equal(path.giState.enabled, ddgi);
      if (ddgi) assert.equal(path.giState.updated, true);
      const line = `frameP50=${frameMedianMs}ms frameP95=${frameP95Ms}ms frameP99=${frameP99Ms}ms gpuP95=${gpuP95Ms}ms`;
      samples.push({ wallMs: r.wallMs, line, bench: benchData });
    }
    report.starter.headlessBench120[mode.key] = samples;
    console.log(`starter 120f bench [${mode.key}]: walls=${JSON.stringify(samples.map(s => s.wallMs))} ms`);
  }

  // ---- 3. Windowed cold start (--frames 2 windowed, 3 samples) ----
  for (let i = 0; i < 3; i++) {
    const r = runCli([entry, '--quality', 'low', '--no-rt', '--no-upscale', '--no-ddgi', '--frames', '2'], gameDir);
    report.starter.windowedColdStart.push(r.wallMs);
  }
  console.log(`starter windowed cold start (2f): samples=${JSON.stringify(report.starter.windowedColdStart)} ms, median=${pct(report.starter.windowedColdStart, 0.5)} ms`);

  const windowMs = pct(report.starter.windowedColdStart, 0.5);
  const shotMs = report.starter.headlessHotVerify.pureRaster.medianMs;
  report.starter.budgets = {
    twoFrameProcess: { medianMs: windowMs, limitExclusiveMs: 2000, met: windowMs < 2000 },
    headlessShotProcess: { medianMs: shotMs, limitExclusiveMs: 1500, met: shotMs < 1500 },
  };
  console.log('Starter process budgets:', JSON.stringify(report.starter.budgets));

  // ---- 4. 6,425 scatter submission (unbatched vs auto-batched) ----
  for (const batched of [false, true]) {
    const key = batched ? 'autoBatched' : 'unbatched';
    const e = createEngine({
      width: 1280, height: 720, headless: true, lights: false, frameGen: false,
      batching: batched ? {} : false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false },
    });
    try {
      const geo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
      const mat = new THREE.MeshStandardMaterial({ color: 0x5c8a66, roughness: 0.7 });
      e.scene.add(new THREE.HemisphereLight(0xdff2ff, 0x554433, 1.4));
      const rootGrp = new THREE.Group();
      rootGrp.userData.batch = batched;
      const COUNT = 6425;
      const cols = 85;
      for (let i = 0; i < COUNT; i++) {
        const m = new THREE.Mesh(geo, mat);
        m.position.set((i % cols) * 1.1 - 46, 0.2, Math.floor(i / cols) * 1.1 - 40);
        m.updateMatrix();
        rootGrp.add(m);
      }
      e.scene.add(rootGrp);
      e.camera.position.set(0, 26, 48);
      e.camera.lookAt(0, 0, 0);
      await e.start();
      await runFrames(e, 12);
      const wall = [], gpu = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        await runFrames(e, 1);
        wall.push(performance.now() - t0);
        const frame = e.renderer.frame.describe();
        if (!batched) assert.equal(frame.scene.mergedDraws, 0, 'unbatched scatter merged draws');
        gpu.push(frame.gpuMs);
      }
      const f = e.renderer.frame.describe();
      report.scatter6425[key] = {
        count: COUNT,
        wallMedianMs: pct(wall, 0.5),
        wallP95Ms: pct(wall, 0.95),
        wallP99Ms: pct(wall, 0.99),
        gpuMedianMs: pct(gpu, 0.5),
        gpuP95Ms: pct(gpu, 0.95),
        gpuP99Ms: pct(gpu, 0.99),
        batches: e.gfx.batching.stats.batches,
        instances: e.gfx.batching.stats.instances,
        savedCalls: e.gfx.batching.stats.saved,
        mergedDraws: f.scene.mergedDraws,
        memMB: +(f.memory?.trackedMB ?? f.memory?.totalMB ?? 0).toFixed?.(2) || f.memory,
      };
      assert.ok(gpu.every(v => Number.isFinite(v) && v >= 0), 'missing scatter GPU samples');
      if (batched) {
        assert.equal(report.scatter6425[key].instances, COUNT);
        assert.ok(report.scatter6425[key].savedCalls > 0);
      } else assert.equal(report.scatter6425[key].savedCalls, 0);
      console.log(`scatter 6425 [${key}]:`, JSON.stringify(report.scatter6425[key]));
      geo.dispose();
      mat.dispose();
    } finally {
      await e.dispose();
    }
  }

  // ---- 5. PSO v3 root-signature-keyed cache persistence (clear -> run 1 builds & flushes -> run 2 hits, real assertions!) ----
  const psoDir = join(root, 'pso-cache');
  const psoProbe = join(root, 'pso-probe.mjs');
  writeFileSync(psoProbe, `import { createEngine, runFrames, THREE } from 'threedog-native/core';
import { native } from ${JSON.stringify(join(nativeRoot, 'src/addon.js').replaceAll('\\', '/'))};
const e = createEngine({ width: 320, height: 180, headless: true, lights: false, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial({ color: 0x5588aa })));
e.scene.add(new THREE.DirectionalLight(0xffffff, 2));
e.camera.position.set(0, 1.5, 4); e.camera.lookAt(0,0,0);
await e.start();
await runFrames(e, 3);
native.flushPsoCache();
const stats = native.cacheStats();
await e.dispose();
console.log('PSO_STATS=' + JSON.stringify(stats));
`, 'utf8');

  const psoEnv = { ...cleanEnv, THREEDOG_NATIVE_PSO_DIR: psoDir };
  const parsePsoStats = out => {
    const line = out.split(/\r?\n/).find(l => l.startsWith('PSO_STATS='));
    assert.ok(line, `missing PSO_STATS line in:\n${out}`);
    return JSON.parse(line.slice('PSO_STATS='.length));
  };
  const psoRun1 = runCli([psoProbe], gameDir, psoEnv);
  const stats1 = parsePsoStats(psoRun1.stdout);
  const pipelibFiles = existsSync(psoDir) ? readdirSync(psoDir).filter(f => f.endsWith('.pipelib')) : [];
  assert.ok(pipelibFiles.length >= 1, `cold PSO run must write .pipelib file in ${psoDir}`);
  assert.ok(stats1.psoMisses > 0 && stats1.psoWrites >= 1, `cold PSO run must compile & write library, got ${JSON.stringify(stats1)}`);

  const psoRun2 = runCli([psoProbe], gameDir, psoEnv);
  const stats2 = parsePsoStats(psoRun2.stdout);
  assert.ok(stats2.psoHits > 0, `warm PSO run must hit cached PSOs, got ${JSON.stringify(stats2)}`);
  assert.equal(stats2.psoFallbacks, 0, `warm PSO run must have 0 fallbacks, got ${JSON.stringify(stats2)}`);
  report.psoCacheV3 = {
    run1WallMs: psoRun1.wallMs,
    run2WallMs: psoRun2.wallMs,
    run1Stats: stats1,
    run2Stats: stats2,
    pipelibFiles,
  };
  console.log(`psoCacheV3 verified: run1=${psoRun1.wallMs} ms (misses=${stats1.psoMisses}, writes=${stats1.psoWrites}) -> run2=${psoRun2.wallMs} ms (hits=${stats2.psoHits}, misses=${stats2.psoMisses})`);

  writeFileSync(root + '.json', JSON.stringify(report, null, 2) + '\n');
  console.log('Completed M6-3 measurements (see starter.budgets):', root + '.json');
} finally {
  rmSync(root, { recursive: true, force: true });
}
