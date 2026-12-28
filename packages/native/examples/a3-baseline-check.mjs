#!/usr/bin/env node
// A3 fixed 4-scene performance & stability baseline (self-authored procedural scenes only; zero villa/bedroom).
// Benchmarks stationary hero views, 60-frame camera dollies, and camera cuts at 960x540 with fixed exposures.
// Collects per-frame CPU/GPU p50/p95 (frameDesc.gpuMs), draws, VRAM MB, exact camera.matrixWorld, actual path,
// and asserts aliasViolations === 0 and that all 4 compare-3col-*.png composites exist with size > 0.
import '../src/register.js';
import assert from 'node:assert/strict';
import { statSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build: buildCourtyard, CAMERAS: CAM_COURTYARD } = await import('../scene/courtyard-hall.js');
const { build: buildAtrium, CAMERAS: CAM_ATRIUM } = await import('../scene/sunlit-atrium.js');
const { build: buildNight, CAMERAS: CAM_NIGHT } = await import('../scene/night-gallery.js');
const { build: buildCanyon, CAMERAS: CAM_CANYON } = await import('../scene/canyon-overpass.js');

const W = 960;
const H = 540;
const WARMUP = 15;
const FRAMES = 60;
const DOLLY_FRAMES = 60;
const CUT_WARMUP = 10;
const CUT_FRAMES = 20;

const SCENES = [
  {
    id: 'courtyard-hall',
    key: 'courtyard',
    buildFn: buildCourtyard,
    cameras: CAM_COURTYARD,
    heroCam: 'hall',
    fixedExp: 0.18,
    useDaylight: true,
    comparePng: 'out/compare-3col-courtyard.png',
  },
  {
    id: 'sunlit-atrium',
    key: 'atrium',
    buildFn: buildAtrium,
    cameras: CAM_ATRIUM,
    heroCam: 'atrium',
    fixedExp: 0.16,
    useDaylight: true,
    comparePng: 'out/compare-3col-atrium.png',
  },
  {
    id: 'night-gallery',
    key: 'night',
    buildFn: buildNight,
    cameras: CAM_NIGHT,
    heroCam: 'corridor',
    fixedExp: 0.45,
    useDaylight: false,
    comparePng: 'out/compare-3col-night.png',
  },
  {
    id: 'canyon-overpass',
    key: 'canyon',
    buildFn: buildCanyon,
    cameras: CAM_CANYON,
    heroCam: 'underpass',
    fixedExp: 0.15,
    useDaylight: true,
    comparePng: 'out/compare-3col-canyon.png',
  },
];

function statSummary(samples) {
  if (!samples.length) return { n: 0, p50: null, p95: null, min: null, max: null };
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3);
  return {
    n: sorted.length,
    p50: pick(0.5),
    p95: pick(0.95),
    min: +sorted[0].toFixed(3),
    max: +sorted[sorted.length - 1].toFixed(3),
  };
}

function matrixArray(camera) {
  camera.updateMatrixWorld(true);
  return Array.from(camera.matrixWorld.elements, v => +v.toFixed(6));
}

function sumDraws(frameDesc) {
  const passes = frameDesc?.passes || frameDesc?.nodes || [];
  return passes.reduce((acc, p) => acc + (p.draws || 0), 0);
}

function setCameraSpec(camera, spec) {
  camera.fov = spec.fov;
  camera.position.set(...spec.pos);
  camera.lookAt(...spec.target);
  camera.aspect = W / H;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
}

async function stepAndMeasure(engine, frames) {
  const cpu = [];
  const gpu = [];
  let maxAliasViol = 0;
  let lastFrameDesc = null;
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    await engine.dev.step(1 / 60);
    cpu.push(performance.now() - t0);
    lastFrameDesc = engine.renderer.frame?.describe?.() ?? null;
    const g = lastFrameDesc?.gpuMs;
    if (Number.isFinite(g) && g > 0) gpu.push(g);
    const av = lastFrameDesc?.memory?.aliasViolations ?? 0;
    if (av > maxAliasViol) maxAliasViol = av;
  }
  const vram = native.queryVideoMemory?.();
  return {
    cpuMs: statSummary(cpu),
    gpuMs: statSummary(gpu),
    draws: sumDraws(lastFrameDesc),
    aliasViolations: maxAliasViol,
    vramMB: vram ? Math.round(vram.usageMB) : null,
  };
}

async function stepDollyAndMeasure(engine, camera, startSpec, endSpec, frames) {
  const cpu = [];
  const gpu = [];
  let maxAliasViol = 0;
  let lastFrameDesc = null;
  const p0 = new THREE.Vector3(...startSpec.pos);
  const p1 = new THREE.Vector3(...endSpec.pos);
  const t0v = new THREE.Vector3(...startSpec.target);
  const t1v = new THREE.Vector3(...endSpec.target);
  const pos = new THREE.Vector3();
  const tgt = new THREE.Vector3();

  // Position at start frame before measuring.
  setCameraSpec(camera, startSpec);
  const startMatrix = matrixArray(camera);

  for (let i = 0; i < frames; i++) {
    const alpha = frames > 1 ? i / (frames - 1) : 1;
    pos.lerpVectors(p0, p1, alpha);
    tgt.lerpVectors(t0v, t1v, alpha);
    camera.fov = startSpec.fov + (endSpec.fov - startSpec.fov) * alpha;
    camera.position.copy(pos);
    camera.lookAt(tgt);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const ts = performance.now();
    await engine.dev.step(1 / 60);
    cpu.push(performance.now() - ts);
    lastFrameDesc = engine.renderer.frame?.describe?.() ?? null;
    const g = lastFrameDesc?.gpuMs;
    if (Number.isFinite(g) && g > 0) gpu.push(g);
    const av = lastFrameDesc?.memory?.aliasViolations ?? 0;
    if (av > maxAliasViol) maxAliasViol = av;
  }

  const endMatrix = matrixArray(camera);
  const vram = native.queryVideoMemory?.();
  return {
    startMatrixWorld: startMatrix,
    endMatrixWorld: endMatrix,
    cpuMs: statSummary(cpu),
    gpuMs: statSummary(gpu),
    draws: sumDraws(lastFrameDesc),
    aliasViolations: maxAliasViol,
    vramMB: vram ? Math.round(vram.usageMB) : null,
  };
}

function getActualPath(engine, mode) {
  const q = engine.quality?.describe?.() ?? {};
  return {
    mode,
    preset: q.preset ?? 'low',
    rt: q.rt ?? false,
    upscaler: q.upscaler ?? 'off',
    ddgi: q.gi?.ddgi ? { active: true, memoryMB: q.gi.ddgi.memoryMB ?? null, clears: q.gi.ddgi.clears ?? null } : { active: false },
    giMethod: q.gi?.method ?? (mode === 'ddgi' ? 'ddgi' : 'raster'),
  };
}

async function runWithEngine(spec, mode, fn) {
  const isDDGI = mode === 'ddgi';
  const { scene, camera, beforeRender } = spec.buildFn({ cam: spec.heroCam });
  const daylight = spec.useDaylight ? staticDaylight(scene) : null;
  const ev100 = exposureToEv100(spec.fixedExp);
  const engine = createEngine({ tools: true,
    title: `a3-${spec.key}-${mode}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: { preset: 'low', rt: false, ddgi: isDDGI, upscaler: 'off', exposure: { ev100 }, log: false },
  });
  try {
    await engine.start();
    if (beforeRender) await beforeRender(engine.renderer);
    engine.scene = scene;
    engine.camera = camera;
    setCameraSpec(camera, spec.cameras[spec.heroCam]);
    await engine.quality.prepare(scene, camera);
    const adapter = engine.renderer.backend?.adapter ?? 'unknown';
    const driverInfo = engine.renderer.backend?.adapterInfo ?? native.adapterInfo?.() ?? null;
    const actualPath = getActualPath(engine, mode);
    return await fn({ engine, camera, adapter, driverInfo, actualPath });
  } finally {
    daylight?.map?.dispose();
    await engine.dispose();
  }
}

function fmt(v) {
  return v == null ? '-' : v.toFixed(2);
}

async function main() {
  mkdirSync(resolve('out'), { recursive: true });

  // Verify already-rendered 3-column composite PNGs exist and are non-empty.
  const composites = [];
  for (const spec of SCENES) {
    const abs = resolve(spec.comparePng);
    const st = statSync(abs);
    assert.ok(st.isFile() && st.size > 0, `Missing or empty composite PNG: ${abs}`);
    composites.push({ scene: spec.id, path: spec.comparePng, bytes: st.size });
    console.log(`COMPOSITE ok ${spec.comparePng} (${st.size} bytes)`);
  }

  const results = {
    resolution: { width: W, height: H },
    warmupFrames: WARMUP,
    measuredFrames: FRAMES,
    dollyFrames: DOLLY_FRAMES,
    cutWarmupFrames: CUT_WARMUP,
    cutMeasuredFrames: CUT_FRAMES,
    timestamp: new Date().toISOString(),
    adapter: null,
    driverInfo: null,
    composites,
    stationary: [],
    dolly: [],
    cuts: [],
  };

  let totalAliasViolations = 0;

  // 1. Stationary hero view (all 4 scenes x raster + ddgi).
  console.log('\n=== STATIONARY HERO VIEWS (960x540, warmup=15, frames=60) ===');
  for (const spec of SCENES) {
    for (const mode of ['raster', 'ddgi']) {
      const entry = await runWithEngine(spec, mode, async ({ engine, camera, adapter, driverInfo, actualPath }) => {
        if (!results.adapter) results.adapter = adapter;
        if (!results.driverInfo && driverInfo) results.driverInfo = driverInfo;
        for (let i = 0; i < WARMUP; i++) await engine.dev.step(1 / 60);
        const m = await stepAndMeasure(engine, FRAMES);
        const matrixWorld = matrixArray(camera);
        return {
          scene: spec.id,
          camera: spec.heroCam,
          exposure: spec.fixedExp,
          mode,
          actualPath,
          cameraMatrixWorld: matrixWorld,
          ...m,
        };
      });
      totalAliasViolations += entry.aliasViolations;
      assert.equal(entry.aliasViolations, 0, `${entry.scene}/${entry.mode} aliasViolations=${entry.aliasViolations}`);
      results.stationary.push(entry);
      console.log(
        `STAT ${entry.scene.padEnd(16)} ${entry.camera.padEnd(10)} ${entry.mode.padEnd(6)} exp=${entry.exposure} ` +
        `cpu=${fmt(entry.cpuMs.p50)}/${fmt(entry.cpuMs.p95)}ms gpu=${fmt(entry.gpuMs.p50)}/${fmt(entry.gpuMs.p95)}ms(n=${entry.gpuMs.n}) ` +
        `draws=${entry.draws} vram=${entry.vramMB ?? '-'}MB alias=${entry.aliasViolations}`
      );
    }
  }

  // 2. Smooth 60-frame dolly on canyon-overpass and courtyard-hall (raster + ddgi).
  console.log('\n=== DOLLY TRAJECTORIES (60 frames) ===');
  const dollySpecs = [
    {
      scene: SCENES.find(s => s.id === 'canyon-overpass'),
      label: 'underpass->plaza',
      start: { pos: [-1.5, 1.85, 14.5], target: [0.5, 2.25, -4.0], fov: 56 },
      end: { pos: [-12.0, 2.8, 12.5], target: [1.0, 2.4, -3.0], fov: 55 },
    },
    {
      scene: SCENES.find(s => s.id === 'courtyard-hall'),
      label: 'exterior->hall',
      start: { pos: [-8.5, 1.9, 3.6], target: [-1.2, 1.35, -1.2], fov: 56 },
      end: { pos: [3.25, 1.72, 2.95], target: [-1.85, 1.22, -0.85], fov: 56 },
    },
  ];
  for (const d of dollySpecs) {
    for (const mode of ['raster', 'ddgi']) {
      const entry = await runWithEngine(d.scene, mode, async ({ engine, camera, actualPath }) => {
        for (let i = 0; i < WARMUP; i++) await engine.dev.step(1 / 60);
        const m = await stepDollyAndMeasure(engine, camera, d.start, d.end, DOLLY_FRAMES);
        return {
          scene: d.scene.id,
          trajectory: d.label,
          exposure: d.scene.fixedExp,
          mode,
          actualPath,
          ...m,
        };
      });
      totalAliasViolations += entry.aliasViolations;
      assert.equal(entry.aliasViolations, 0, `dolly ${entry.scene}/${entry.mode} aliasViolations=${entry.aliasViolations}`);
      assert.ok(entry.cpuMs.n === DOLLY_FRAMES && Number.isFinite(entry.cpuMs.p50) && Number.isFinite(entry.cpuMs.p95), `Non-finite CPU dolly stats on ${entry.scene}/${entry.mode}`);
      if (entry.gpuMs.n > 0) {
        assert.ok(Number.isFinite(entry.gpuMs.p50) && Number.isFinite(entry.gpuMs.p95), `Non-finite GPU dolly stats on ${entry.scene}/${entry.mode}`);
      }
      results.dolly.push(entry);
      console.log(
        `DOLLY ${entry.scene.padEnd(16)} ${entry.trajectory.padEnd(18)} ${entry.mode.padEnd(6)} ` +
        `cpu=${fmt(entry.cpuMs.p50)}/${fmt(entry.cpuMs.p95)}ms gpu=${fmt(entry.gpuMs.p50)}/${fmt(entry.gpuMs.p95)}ms(n=${entry.gpuMs.n}) ` +
        `draws=${entry.draws} vram=${entry.vramMB ?? '-'}MB alias=${entry.aliasViolations}`
      );
    }
  }

  // 3. Camera cuts on courtyard-hall and sunlit-atrium (raster + ddgi).
  console.log('\n=== CAMERA CUTS ===');
  const cutSpecs = [
    { scene: SCENES.find(s => s.id === 'courtyard-hall'), sequence: ['hall', 'exterior', 'transition'] },
    { scene: SCENES.find(s => s.id === 'sunlit-atrium'), sequence: ['atrium', 'mezzanine', 'terrace'] },
  ];
  for (const c of cutSpecs) {
    for (const mode of ['raster', 'ddgi']) {
      const cutEntries = await runWithEngine(c.scene, mode, async ({ engine, camera, actualPath }) => {
        const list = [];
        for (const camKey of c.sequence) {
          setCameraSpec(camera, c.scene.cameras[camKey]);
          for (let i = 0; i < CUT_WARMUP; i++) await engine.dev.step(1 / 60);
          const m = await stepAndMeasure(engine, CUT_FRAMES);
          list.push({
            scene: c.scene.id,
            sequence: c.sequence.join('->'),
            camera: camKey,
            exposure: c.scene.fixedExp,
            mode,
            actualPath,
            cameraMatrixWorld: matrixArray(camera),
            ...m,
          });
        }
        return list;
      });
      for (const entry of cutEntries) {
        totalAliasViolations += entry.aliasViolations;
        assert.equal(entry.aliasViolations, 0, `cut ${entry.scene}/${entry.camera}/${entry.mode} aliasViolations=${entry.aliasViolations}`);
        results.cuts.push(entry);
        console.log(
          `CUT   ${entry.scene.padEnd(16)} ${entry.camera.padEnd(10)} ${entry.mode.padEnd(6)} ` +
          `cpu=${fmt(entry.cpuMs.p50)}/${fmt(entry.cpuMs.p95)}ms gpu=${fmt(entry.gpuMs.p50)}/${fmt(entry.gpuMs.p95)}ms(n=${entry.gpuMs.n}) ` +
          `draws=${entry.draws} vram=${entry.vramMB ?? '-'}MB alias=${entry.aliasViolations}`
        );
      }
    }
  }

  results.totalAliasViolations = totalAliasViolations;
  const outPath = resolve('out/a3-baseline-result.json');
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(`\nWROTE ${outPath}`);
  console.log(`A3_BASELINE_DONE aliasViolations=${totalAliasViolations} adapter="${results.adapter}"`);
  assert.equal(totalAliasViolations, 0);
}

await main();
process.exit(0);
