#!/usr/bin/env node
// F1 verification suite: Render Graph, Transient Memory Aliasing (F-011 / ADR-003), and GPU Culling.
// Uses only self-authored scenes (courtyard-hall, sunlit-atrium, night-gallery, canyon-overpass)
// and procedural InstancedMesh scenes. No legacy scenes. Strictly serial GPU execution.
//
// Usage: node examples/f1-graph-cull-check.mjs [--out out/f1-graph-cull-result.json]
await import('../src/register.js');
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { cameraFrustum } = await import('../../engine/core/base/math.js');
const { gpuCull } = await import('../../engine/render/gpuCull.js');
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const nativeRoot = resolve(__dirname, '..');

function computeMeanLum(rgba) {
  let sum = 0;
  const pixels = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    sum += (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
  }
  return pixels > 0 ? sum / pixels : 0;
}

function summarizePasses(frameDesc) {
  return (frameDesc.passes || []).map(p => ({
    name: p.name,
    kind: p.kind,
    parent: p.parent ?? null,
    gpuMs: p.gpuMs ?? null,
    selfMs: p.selfMs ?? null,
    draws: p.draws ?? 0,
    dispatches: p.dispatches ?? 0,
    dynRes: p.dynRes ?? 0,
    reads: p.reads ?? [],
    writes: p.writes ?? [],
  }));
}

function summarizeSyncAndMem(frameDesc) {
  const m = frameDesc.memory || {};
  const g = frameDesc.graph || {};
  return {
    frame: frameDesc.frame ?? null,
    segments: frameDesc.segments ?? null,
    flushes: frameDesc.flushes ?? null,
    flushAndWait: frameDesc.flushAndWait ?? null,
    barriers: frameDesc.barriers ?? g.barrierBatches ?? null,
    gpuMs: frameDesc.gpuMs ?? null,
    otherMs: frameDesc.otherMs ?? null,
    graph: {
      barrierBatches: g.barrierBatches ?? null,
      barriers: g.barriers ?? null,
      nodes: g.nodes ?? null,
      culled: frameDesc.culled ?? [],
    },
    memory: {
      aliasMode: m.aliasMode ?? 'unknown',
      transients: m.transients ?? 0,
      heaps: m.heaps ?? 0,
      transientMB: m.transientMB ?? 0,
      peakMB: m.peakMB ?? 0,
      savedMB: m.savedMB ?? 0,
      aliasRebuilds: m.aliasRebuilds ?? 0,
      aliasViolations: m.aliasViolations ?? 0,
      aliasPreBlocked: m.aliasPreBlocked ?? 0,
      renderTargetMB: m.renderTargetMB ?? 0,
      textureMB: m.textureMB ?? 0,
      bufferMB: m.bufferMB ?? 0,
      handles: m.handles ?? 0,
    },
  };
}

// Compute expected visible count using the exact same sphere + shadow-light union math as gpuCull.js.
function cpuVisibleCount(mesh, camera, shadowLights = [], shadowMapEnabled = true) {
  const geometry = mesh.geometry;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const bs = geometry.boundingSphere;
  const frustum = new THREE.Frustum();
  cameraFrustum(camera, frustum);

  const on = mesh.castShadow && shadowMapEnabled;
  const activeLights = [];
  const lightPos = new THREE.Vector3();
  const dirVec = new THREE.Vector3();
  for (const light of shadowLights) {
    if (!on || !light.castShadow || !light.visible) continue;
    light.updateWorldMatrix(true, false);
    lightPos.setFromMatrixPosition(light.matrixWorld);
    if (light.isDirectionalLight) {
      light.target.updateWorldMatrix(true, false);
      dirVec.setFromMatrixPosition(light.target.matrixWorld).sub(lightPos).normalize();
      activeLights.push({ kind: 'dir', dir: dirVec.clone(), len: light.shadow.camera.far });
    } else {
      const far = light.shadow.camera.far;
      const range = light.distance || (light.isSpotLight ? far / Math.cos(Math.min(light.angle, 1.5)) : far);
      activeLights.push({ kind: 'radial', pos: lightPos.clone(), range });
    }
  }

  const m = new THREE.Matrix4();
  const c = new THREE.Vector3();
  let kept = 0;

  // Use original matrix source if gpuCull has already swapped mesh.instanceMatrix.
  const srcArray = mesh.cullSourceMatrix ? mesh.cullSourceMatrix.array : mesh.instanceMatrix.array;
  for (let i = 0; i < mesh.count; i++) {
    m.fromArray(srcArray, i * 16);
    c.copy(bs.center).applyMatrix4(m);
    // Transform length of basis columns directly (matches GPU shader scale extraction).
    const e = m.elements;
    const sx = Math.hypot(e[0], e[1], e[2]);
    const sy = Math.hypot(e[4], e[5], e[6]);
    const sz = Math.hypot(e[8], e[9], e[10]);
    const r = bs.radius * Math.max(sx, sy, sz);

    let vis = true;
    for (let p = 0; p < 6; p++) {
      const pl = frustum.planes[p];
      if (pl.normal.dot(c) + pl.constant + r < 0) { vis = false; break; }
    }
    if (!vis) {
      for (const l of activeLights) {
        if (l.kind === 'dir') {
          let swept = true;
          for (let p = 0; p < 6; p++) {
            const pl = frustum.planes[p];
            const reach = pl.normal.dot(c) + pl.constant + r + Math.max(0, pl.normal.dot(l.dir)) * l.len;
            if (reach < 0) { swept = false; break; }
          }
          if (swept) { vis = true; break; }
        } else {
          if (c.distanceTo(l.pos) - r <= l.range) { vis = true; break; }
        }
      }
    }
    if (vis) kept++;
  }
  return kept;
}

function comparePixels(a, b) {
  let maxDiff = 0;
  let sumAbs = 0;
  let diffPixels = 0;
  const nPixels = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    const m = Math.max(dr, dg, db);
    if (m > 0) diffPixels++;
    if (m > maxDiff) maxDiff = m;
    sumAbs += dr + dg + db;
  }
  return {
    pixels: nPixels,
    diffPixels,
    diffPct: Number(((diffPixels / Math.max(1, nPixels)) * 100).toFixed(4)),
    maxDiff,
    meanAbsDiff: Number((sumAbs / Math.max(1, nPixels * 3)).toFixed(4)),
  };
}

// Child mode for isolated THREEDOG_NATIVE_ALIAS=off kill-switch test.
if (process.argv.includes('--child-alias-off')) {
  const { build, SIZE } = await import(pathToFileURL(resolve(nativeRoot, 'scene/courtyard-hall.js')));
  const built = build();
  const engine = createEngine({ tools: true,
    headless: true,
    lights: false,
    ...SIZE,
    quality: { preset: 'auto', rt: false, upscaler: 'auto' },
  });
  await engine.start();
  try {
    engine.scene = built.scene;
    engine.camera = built.camera;
    await (await import('../src/scripted.js')).runFrames(engine,1);
    for (let f = 0; f < 40; f++) {
      await engine.dev.step(1 / 60);
    }
    const rgba = engine.renderer.readPixels();
    const meanLum = computeMeanLum(rgba);
    const frameDesc = engine.renderer.frame.describe();
    const summary = summarizeSyncAndMem(frameDesc);
    const result = {
      env: process.env.THREEDOG_NATIVE_ALIAS ?? null,
      frames: 40,
      adapter: engine.quality.caps.adapter,
      meanLum: Number(meanLum.toFixed(4)),
      ...summary,
      passCount: (frameDesc.passes || []).length,
    };
    console.log('CHILD_ALIAS_OFF_JSON:' + JSON.stringify(result));
    const ok = summary.memory.aliasMode === 'off'
      && summary.memory.transients === 0
      && summary.memory.aliasViolations === 0
      && meanLum > 0.01;
    if (!ok) {
      console.error('FAIL child alias-off check:', JSON.stringify(result));
      await engine.dispose();
      process.exit(1);
    }
    await engine.dispose();
    process.exit(0);
  } catch (e) {
    console.error('FAIL child alias-off error:', e);
    await engine.dispose?.();
    process.exit(1);
  }
}

// ---- Main runner ----
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const outPath = resolve(nativeRoot, outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : 'out/f1-graph-cull-result.json');

let failed = false;
const assertions = [];
const check = (ok, msg) => {
  assertions.push({ ok: !!ok, msg });
  if (!ok) {
    failed = true;
    console.error(`FAIL ${msg}`);
  } else {
    console.log(`ok   ${msg}`);
  }
};

const report = {
  timestamp: new Date().toISOString(),
  adapter: null,
  renderGraph: {
    scenes: {},
    killSwitch: null,
  },
  gpuCull: {},
  assertions,
  ok: false,
};

// =========================================================================
// PART 1: Render Graph & Transient Memory Aliasing across 4 self-authored scenes
// =========================================================================
console.log('\n=== PART 1: Render Graph & Transient Memory Aliasing ===');

const sceneConfigs = [
  { name: 'courtyard-hall', frames: 240, maxFrames: 900, postBakeFrames: 60, autoGI: true, checkpoints: [40, 80, 100, 120, 140, 160, 180, 200, 220, 240, 280, 320, 360, 400, 440, 480, 520, 560, 600, 640, 680, 720, 760, 800, 840, 900] },
  { name: 'sunlit-atrium', frames: 60, maxFrames: 60, postBakeFrames: 0, autoGI: false, checkpoints: [30, 60] },
  { name: 'night-gallery', frames: 60, maxFrames: 60, postBakeFrames: 0, autoGI: false, checkpoints: [30, 60] },
  { name: 'canyon-overpass', frames: 60, maxFrames: 60, postBakeFrames: 0, autoGI: false, checkpoints: [30, 60] },
];

let prevRebuildsTotal = 0;
for (const cfg of sceneConfigs) {
  console.log(`\n--- Scene: ${cfg.name} (min ${cfg.frames}f, autoGI=${cfg.autoGI}) ---`);
  const { build, SIZE } = await import(pathToFileURL(resolve(nativeRoot, `scene/${cfg.name}.js`)));
  const built = build();
  const engine = createEngine({ tools: true,
    headless: true,
    lights: false,
    ...SIZE,
    quality: { preset: 'auto', rt: false, upscaler: 'auto' },
  });
  if (cfg.autoGI) engine.gfx.gi.set({ auto: true });
  await engine.start();
  if (!report.adapter) report.adapter = engine.quality.caps.adapter;

  try {
    engine.scene = built.scene;
    engine.camera = built.camera;
    await (await import('../src/scripted.js')).runFrames(engine,1);

    const cpSet = new Set(cfg.checkpoints);
    const timeline = [];
    let bakeDoneFrame = null;
    let rebuildsAtBakeDone = null;
    let rebuildsAfterBakeSettle = null;
    let totalFramesRun = 0;

    for (let f = 1; f <= cfg.maxFrames; f++) {
      await engine.dev.step(1 / 60);
      built.step?.(f - 1, cfg.frames, engine.renderer);
      totalFramesRun = f;

      const pool = cfg.autoGI ? engine.describe().render?.gi?.pool : null;
      const isBaked = !!(pool?.auto?.baked > 0 && pool.auto.baked === pool.auto.bricks && pool.cover?.ready && !pool.unsettled && !pool.cover?.queued);
      if (cfg.autoGI && bakeDoneFrame === null && isBaked) {
        bakeDoneFrame = f;
        const fdNow = engine.renderer.frame.describe();
        rebuildsAtBakeDone = fdNow.memory?.aliasRebuilds ?? 0;
        console.log(`  [bake done] f=${f} baked=${pool.auto.baked}/${pool.auto.bricks} rebuilds=${rebuildsAtBakeDone}`);
      }
      if (cfg.autoGI && bakeDoneFrame !== null && f === bakeDoneFrame + 20) {
        const fdSettle = engine.renderer.frame.describe();
        rebuildsAfterBakeSettle = fdSettle.memory?.aliasRebuilds ?? 0;
      }

      const stopHere = (!cfg.autoGI && f >= cfg.frames)
        || (cfg.autoGI && f >= cfg.frames && bakeDoneFrame !== null && f >= bakeDoneFrame + cfg.postBakeFrames);

      if (cpSet.has(f) || stopHere) {
        const fd = engine.renderer.frame.describe();
        const m = fd.memory || {};
        timeline.push({
          frame: f,
          baked: pool?.auto ? `${pool.auto.baked}/${pool.auto.bricks}` : null,
          unsettled: pool?.unsettled ?? null,
          mode: m.aliasMode,
          transients: m.transients,
          heaps: m.heaps,
          transientMB: m.transientMB,
          peakMB: m.peakMB,
          savedMB: m.savedMB,
          rebuilds: m.aliasRebuilds,
          violations: m.aliasViolations,
          preBlocked: m.aliasPreBlocked,
          segments: fd.segments,
          flushes: fd.flushes,
          gpuMs: fd.gpuMs,
        });
        console.log(`  f=${f}: mode=${m.aliasMode} trans=${m.transients} rebuilds=${m.aliasRebuilds} viol=${m.aliasViolations} preBlocked=${m.aliasPreBlocked} savedMB=${m.savedMB} peakMB=${m.peakMB} transientMB=${m.transientMB}${pool?.auto ? ` baked=${pool.auto.baked}/${pool.auto.bricks} unsettled=${pool.unsettled}` : ''}`);
      }
      if (stopHere) break;
    }

    const rgba = engine.renderer.readPixels();
    const meanLum = computeMeanLum(rgba);
    const fdFinal = engine.renderer.frame.describe();
    const finalSummary = summarizeSyncAndMem(fdFinal);
    const passes = summarizePasses(fdFinal);
    const qDesc = engine.quality.describe();
    const rebuildsDelta = finalSummary.memory.aliasRebuilds - prevRebuildsTotal;
    prevRebuildsTotal = finalSummary.memory.aliasRebuilds;

    report.renderGraph.scenes[cfg.name] = {
      frames: totalFramesRun,
      autoGI: cfg.autoGI,
      size: SIZE,
      quality: {
        preset: qDesc.preset,
        upscaler: qDesc.levers?.upscaleMode,
        gi: qDesc.path?.giState?.state,
        path: qDesc.path,
      },
      meanLum: Number(meanLum.toFixed(4)),
      bakeDoneFrame,
      rebuildsAtBakeDone,
      rebuildsAfterBakeSettle,
      rebuildsDelta,
      timeline,
      ...finalSummary,
      passes,
    };

    const fm = finalSummary.memory;
    check(fm.aliasMode === 'alias', `${cfg.name}: aliasMode === 'alias' (got ${fm.aliasMode})`);
    check(fm.transients >= 1, `${cfg.name}: transients >= 1 (got ${fm.transients})`);
    check(fm.aliasViolations === 0, `${cfg.name}: aliasViolations === 0 (got ${fm.aliasViolations})`);
    check(fm.savedMB > 0, `${cfg.name}: savedMB > 0 (got ${fm.savedMB} MB; transient ${fm.transientMB} / peak ${fm.peakMB})`);
    check(meanLum > 0.01, `${cfg.name}: non-blank output (meanLum=${meanLum.toFixed(4)})`);

    if (cfg.autoGI) {
      check(bakeDoneFrame !== null && bakeDoneFrame <= cfg.maxFrames, `${cfg.name}: auto GI bake completed (done at f=${bakeDoneFrame}, ran ${totalFramesRun}f)`);
      const finalRebuilds = fm.aliasRebuilds;
      const stablePostBake = rebuildsAfterBakeSettle !== null && finalRebuilds === rebuildsAfterBakeSettle;
      check(stablePostBake, `${cfg.name}: aliasRebuilds stabilized post-bake (atBake=${rebuildsAtBakeDone}, bake+20=${rebuildsAfterBakeSettle}, final=${finalRebuilds} at f=${totalFramesRun})`);
    }
  } finally {
    await engine.dispose();
  }
}

// =========================================================================
// PART 2: GPU Culling (packages/engine/render/gpuCull.js)
// =========================================================================
console.log('\n=== PART 2: GPU Culling Verification ===');

// 2.1 Forward depth vs Reversed depth + 2.2 Shadow casters (DirectionalLight, PointLight, SpotLight)
{
  const depthResults = {};
  for (const reversedDepthBuffer of [false, true]) {
    const tag = reversedDepthBuffer ? 'reversed' : 'forward';
    const renderer = await new NativeRenderer({ width: 160, height: 120, reversedDepthBuffer }).init();
    try {
      const SH = 20, COUNT = SH * SH;
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicNodeMaterial({ color: 0xffffff }), COUNT);
      mesh.castShadow = true;
      const m = new THREE.Matrix4();
      for (let i = 0; i < COUNT; i++) {
        m.makeTranslation((i % SH) - SH / 2, 0, 2 + Math.floor(i / SH));
        mesh.setMatrixAt(i, m);
      }

      const camera = new THREE.OrthographicCamera(-25, 25, 25, -25, 0.1, 1000);
      camera.position.set(0, 0, 0.5);
      camera.updateProjectionMatrix();

      // Run one empty render so the renderer propagates its depth convention onto the camera (if applicable).
      const warmupScene = new THREE.Scene();
      warmupScene.background = new THREE.Color(0x000000);
      renderer.beginFrame();
      renderer.render(warmupScene, camera);

      const sun = new THREE.DirectionalLight(0xffffff, 1); sun.castShadow = true;
      const lamp = new THREE.PointLight(0xffffff, 1, 3.2); lamp.castShadow = false; lamp.position.set(0, 0, 10);
      const spot = new THREE.SpotLight(0xffffff, 1, 0, Math.PI / 3); spot.castShadow = false; spot.position.set(0, 0, 10); spot.target.position.set(0, 0, 0);
      spot.shadow.camera.far = 3;

      const cull = gpuCull(mesh, camera, { shadowLights: [sun, lamp, spot] });
      const cases = [];

      const runCase = async (label, setup) => {
        setup();
        cull.update(renderer);
        const gpu = await cull.readVisibleCount(renderer);
        const cpu = cpuVisibleCount(mesh, camera, [sun, lamp, spot], renderer.shadowMap.enabled);
        cases.push({ label, gpu, cpu, match: gpu === cpu });
        check(gpu === cpu, `gpuCull[${tag}] ${label}: gpu=${gpu} === cpu=${cpu}`);
      };

      await runCase('shadowMapOff', () => {
        sun.position.set(0, 3, 10); sun.target.position.set(0, 0, 0);
        sun.castShadow = true; lamp.castShadow = false; spot.castShadow = false;
        renderer.shadowMap.enabled = false;
      });
      await runCase('dirBehind_castsIntoView', () => {
        renderer.shadowMap.enabled = true;
        sun.position.set(0, 3, 10); sun.shadow.camera.far = 500;
        sun.castShadow = true; lamp.castShadow = false; spot.castShadow = false;
      });
      await runCase('dirAhead_awayFromView', () => {
        sun.position.set(0, 3, -10); sun.shadow.camera.far = 500;
        sun.castShadow = true; lamp.castShadow = false; spot.castShadow = false;
      });
      await runCase('dirShortFar10', () => {
        sun.position.set(0, 0, 10); sun.shadow.camera.far = 10;
        sun.castShadow = true; lamp.castShadow = false; spot.castShadow = false;
      });
      await runCase('pointRange3_2', () => {
        sun.castShadow = false; lamp.castShadow = true; spot.castShadow = false;
      });
      await runCase('spotFar3_divCos', () => {
        sun.castShadow = false; lamp.castShadow = false; spot.castShadow = true;
      });

      // Also test perspective camera partial frustum match under this depth convention.
      const pCount = 200;
      const pMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshBasicNodeMaterial({ color: 0x44cc88 }), pCount);
      for (let i = 0; i < pCount; i++) {
        const x = ((i % 20) - 9.5) * 1.6;
        const z = -Math.floor(i / 20) * 2.5 + 8.0; // spans behind camera, near plane, inside, and far
        m.makeTranslation(x, 0, z);
        pMesh.setMatrixAt(i, m);
      }
      const pCam = new THREE.PerspectiveCamera(55, 160 / 120, 0.5, 40);
      pCam.position.set(0, 1.5, 0);
      pCam.lookAt(0, 0, -10);
      pCam.updateMatrixWorld();
      const pScene = new THREE.Scene();
      pScene.background = new THREE.Color(0x101820);
      pScene.add(pMesh);
      renderer.beginFrame();
      renderer.render(pScene, pCam);
      const pCull = gpuCull(pMesh, pCam, { shadowLights: [] });
      pCull.update(renderer);
      const pGpu = await pCull.readVisibleCount(renderer);
      const pCpu = cpuVisibleCount(pMesh, pCam, [], false);
      cases.push({ label: 'perspectivePartial', gpu: pGpu, cpu: pCpu, match: pGpu === pCpu });
      check(pGpu === pCpu && pGpu > 0 && pGpu < pCount, `gpuCull[${tag}] perspectivePartial: gpu=${pGpu} === cpu=${pCpu} (of ${pCount})`);

      depthResults[tag] = {
        reversedDepthBuffer,
        cameraReversedDepth: !!pCam.reversedDepth,
        cases,
      };
      pCull.dispose();
      cull.dispose();
    } finally {
      await renderer.dispose();
    }
  }
  report.gpuCull.depthAndShadows = depthResults;
}

// 2.3 Transparent InstancedMesh + 2.4 Empty visible set + 2.5 60-frame sweep reuse
{
  const W = 160, H = 120;
  const renderer = await new NativeRenderer({ width: W, height: H, reversedDepthBuffer: true }).init();
  try {
    // 2.3 Transparent InstancedMesh
    {
      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x102030);
      const COUNT = 80;
      const mat = new THREE.MeshBasicNodeMaterial({ color: 0xffaa44, transparent: true, opacity: 0.45, depthWrite: false });
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), mat, COUNT);
      const m = new THREE.Matrix4();
      for (let i = 0; i < COUNT; i++) {
        const x = ((i % 10) - 4.5) * 3.0;
        const z = -6 - Math.floor(i / 10) * 3.0 + (i % 2 === 0 ? 0 : 28); // mix in-front & behind
        m.makeTranslation(x, 0, z);
        mesh.setMatrixAt(i, m);
      }
      sc.add(mesh);
      const cam = new THREE.PerspectiveCamera(55, W / H, 0.2, 100);
      cam.position.set(0, 1.5, 4);
      cam.lookAt(0, 0, -10);
      cam.updateMatrixWorld();

      // Render background-only control
      const bgSc = new THREE.Scene();
      bgSc.background = new THREE.Color(0x102030);
      renderer.beginFrame(); renderer.render(bgSc, cam);
      const bgPx = new Uint8Array(renderer.readPixels());

      const cull = gpuCull(mesh, cam, { shadowLights: [] });
      for (let f = 0; f < 3; f++) {
        renderer.beginFrame();
        cull.update(renderer);
        renderer.render(sc, cam);
      }
      const px = new Uint8Array(renderer.readPixels());
      const gpuVis = await cull.readVisibleCount(renderer);
      const cpuVis = cpuVisibleCount(mesh, cam, [], false);
      const diffBg = comparePixels(px, bgPx);
      const allFinite = px.every(v => Number.isFinite(v));
      report.gpuCull.transparent = { total: COUNT, gpu: gpuVis, cpu: cpuVis, diffPixelsVsBg: diffBg.diffPixels, allFinite };
      check(gpuVis === cpuVis && gpuVis > 0 && gpuVis < COUNT, `gpuCull[transparent]: gpu=${gpuVis} === cpu=${cpuVis} (of ${COUNT})`);
      check(allFinite && diffBg.diffPixels > 100, `gpuCull[transparent]: rendered finite & visible (${diffBg.diffPixels} px vs bg)`);
      cull.dispose();
    }

    // 2.4 Empty visible set (0 instances inside frustum)
    {
      const bgColor = 0x1a2b3c;
      const bgSc = new THREE.Scene();
      bgSc.background = new THREE.Color(bgColor);
      const cam = new THREE.PerspectiveCamera(55, W / H, 0.2, 80);
      cam.position.set(0, 0, 0);
      cam.lookAt(0, 0, -10);
      cam.updateMatrixWorld();

      renderer.beginFrame(); renderer.render(bgSc, cam);
      const bgPx = new Uint8Array(renderer.readPixels());

      const sc = new THREE.Scene();
      sc.background = new THREE.Color(bgColor);
      const COUNT = 128;
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicNodeMaterial({ color: 0xff2222 }), COUNT);
      const m = new THREE.Matrix4();
      for (let i = 0; i < COUNT; i++) {
        // Place every instance strictly behind the camera (z > 15).
        m.makeTranslation(((i % 16) - 8) * 2, Math.floor(i / 16) - 4, 20 + (i % 8) * 2);
        mesh.setMatrixAt(i, m);
      }
      sc.add(mesh);

      const cull = gpuCull(mesh, cam, { shadowLights: [] });
      for (let f = 0; f < 3; f++) {
        renderer.beginFrame();
        cull.update(renderer);
        renderer.render(sc, cam);
      }
      const px = new Uint8Array(renderer.readPixels());
      const gpuVis = await cull.readVisibleCount(renderer);
      const cpuVis = cpuVisibleCount(mesh, cam, [], false);
      const cmp = comparePixels(px, bgPx);
      report.gpuCull.emptySet = { total: COUNT, gpu: gpuVis, cpu: cpuVis, ...cmp };
      check(gpuVis === 0 && cpuVis === 0, `gpuCull[emptySet]: gpu=${gpuVis} === cpu=${cpuVis} === 0`);
      check(cmp.diffPixels === 0, `gpuCull[emptySet]: zero stray non-background pixels (diffPixels=${cmp.diffPixels})`);
      cull.dispose();
    }

    // 2.5 Cross-frame resource reuse (60-frame camera sweep)
    {
      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x0f1722);
      const COUNT = 400;
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshBasicNodeMaterial({ color: 0x66aaff }), COUNT);
      const m = new THREE.Matrix4();
      for (let i = 0; i < COUNT; i++) {
        const a = (i / COUNT) * Math.PI * 2;
        const r = 10 + (i % 10) * 1.5;
        m.makeTranslation(Math.cos(a) * r, ((i % 5) - 2) * 1.8, Math.sin(a) * r);
        mesh.setMatrixAt(i, m);
      }
      sc.add(mesh);
      const cam = new THREE.PerspectiveCamera(60, W / H, 0.2, 80);
      const cull = gpuCull(mesh, cam, { shadowLights: [] });

      let handlesStart = null;
      let handlesEnd = null;
      let mismatches = 0;
      let maxViolations = 0;
      const samples = [];
      for (let f = 0; f < 60; f++) {
        const angle = (f / 60) * Math.PI * 2;
        cam.position.set(0, 2, 0);
        cam.lookAt(Math.cos(angle) * 20, 0, Math.sin(angle) * 20);
        cam.updateMatrixWorld();

        renderer.beginFrame();
        cull.update(renderer);
        renderer.render(sc, cam);

        if (f === 0 || f === 19 || f === 39 || f === 59) {
          const gpuVis = await cull.readVisibleCount(renderer);
          const cpuVis = cpuVisibleCount(mesh, cam, [], false);
          if (gpuVis !== cpuVis) mismatches++;
          samples.push({ frame: f, gpu: gpuVis, cpu: cpuVis });
        }
        const fd = renderer.frame.describe();
        const viol = fd.memory?.aliasViolations ?? 0;
        if (viol > maxViolations) maxViolations = viol;
        if (f === 9) handlesStart = fd.memory?.handles ?? 0;
        if (f === 59) handlesEnd = fd.memory?.handles ?? 0;
      }
      report.gpuCull.sweep60 = { frames: 60, mismatches, maxViolations, handlesStart, handlesEnd, samples };
      check(mismatches === 0, `gpuCull[sweep60]: 0 visible-count mismatches across sampled frames (${JSON.stringify(samples)})`);
      check(maxViolations === 0, `gpuCull[sweep60]: aliasViolations === 0 (max=${maxViolations})`);
      check(handlesEnd <= handlesStart + 2, `gpuCull[sweep60]: handle count stable (${handlesStart} -> ${handlesEnd})`);
      cull.dispose();
    }
  } finally {
    await renderer.dispose();
  }
}

// 2.6 Culling OFF vs ON benchmark (4,000 instances, ~80% outside frustum)
{
  const W = 640, H = 360;
  const COUNT = 4000;
  const WARM = 10, MEAS = 40;
  const geo = new THREE.SphereGeometry(0.45, 20, 14);
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0x55aaee });
  const matrices = new Float32Array(COUNT * 16);
  const tmpM = new THREE.Matrix4();
  // Deterministic 200x20 grid centered at origin; camera sits near center looking down -Z with narrow FOV so ~80% lie outside.
  for (let i = 0; i < COUNT; i++) {
    const col = i % 200;
    const row = Math.floor(i / 200);
    const x = (col - 99.5) * 1.6;
    const y = ((i * 37) % 11 - 5) * 1.2;
    const z = (row - 10) * 3.0;
    tmpM.makeTranslation(x, y, z);
    tmpM.toArray(matrices, i * 16);
  }

  const runMode = async (useCull) => {
    const renderer = await new NativeRenderer({ width: W, height: H, reversedDepthBuffer: true }).init();
    try {
      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x0c1420);
      const mesh = new THREE.InstancedMesh(geo.clone(), mat.clone(), COUNT);
      mesh.frustumCulled = false; // compare all 4,000 submitted instances vs GPU-culled indirect draw
      mesh.instanceMatrix.array.set(matrices);
      mesh.instanceMatrix.needsUpdate = true;
      sc.add(mesh);

      const cam = new THREE.PerspectiveCamera(45, W / H, 0.2, 120);
      cam.position.set(0, 3.0, 2.0);
      cam.lookAt(0, 0, -40);
      cam.updateMatrixWorld();

      const cull = useCull ? gpuCull(mesh, cam, { shadowLights: [] }) : null;
      let submitMsSum = 0;
      let cpuUsageStart = null;
      let wallStart = 0;
      const gpuMsSamples = [];
      let peakMemMB = 0;
      let lastMem = null;

      for (let f = 0; f < WARM + MEAS; f++) {
        if (f === WARM) {
          wallStart = performance.now();
          cpuUsageStart = process.cpuUsage();
        }
        const tSub0 = performance.now();
        renderer.beginFrame();
        cull?.update(renderer);
        renderer.render(sc, cam);
        const tSub1 = performance.now();
        if (f >= WARM) {
          submitMsSum += (tSub1 - tSub0);
          const fd = renderer.frame.describe();
          if (fd.gpuMs != null) gpuMsSamples.push(fd.gpuMs);
          lastMem = fd.memory || null;
          const totalMB = (lastMem?.bufferMB ?? 0) + (lastMem?.renderTargetMB ?? 0) + (lastMem?.textureMB ?? 0);
          if (totalMB > peakMemMB) peakMemMB = totalMB;
        }
      }

      const rgba = new Uint8Array(renderer.readPixels());
      const wallMsPerFrame = (performance.now() - wallStart) / MEAS;
      const cpuDelta = process.cpuUsage(cpuUsageStart);
      const cpuMsPerFrame = (cpuDelta.user + cpuDelta.system) / 1000 / MEAS;
      const gpuMsAvg = gpuMsSamples.length > 0 ? gpuMsSamples.reduce((a, b) => a + b, 0) / gpuMsSamples.length : null;
      const visible = cull ? await cull.readVisibleCount(renderer) : COUNT;
      const cpuVis = cpuVisibleCount(mesh, cam, [], false);

      cull?.dispose();
      mesh.geometry.dispose();
      mesh.material.dispose();

      return {
        useCull,
        totalInstances: COUNT,
        visible,
        cpuVisible: cpuVis,
        outsidePct: Number((((COUNT - cpuVis) / COUNT) * 100).toFixed(1)),
        submitCpuMs: Number((submitMsSum / MEAS).toFixed(3)),
        cpuProcessMs: Number(cpuMsPerFrame.toFixed(3)),
        wallFrameMs: Number(wallMsPerFrame.toFixed(3)),
        gpuFrameMs: gpuMsAvg !== null ? Number(gpuMsAvg.toFixed(3)) : null,
        peakMemMB: Number(peakMemMB.toFixed(2)),
        bufferMB: lastMem?.bufferMB ?? null,
        renderTargetMB: lastMem?.renderTargetMB ?? null,
        aliasViolations: lastMem?.aliasViolations ?? 0,
        rgba,
      };
    } finally {
      await renderer.dispose();
    }
  };

  const off = await runMode(false);
  const on = await runMode(true);
  const parity = comparePixels(off.rgba, on.rgba);
  delete off.rgba;
  delete on.rgba;

  report.gpuCull.offVsOn = { off, on, parity };
  check(on.visible === on.cpuVisible, `gpuCull[4000]: visible=${on.visible} === cpu=${on.cpuVisible} (${on.outsidePct}% outside)`);
  check(on.aliasViolations === 0, `gpuCull[4000]: aliasViolations === 0`);
  check(parity.meanAbsDiff <= 1.0 && parity.diffPct <= 0.5, `gpuCull[4000]: pixel parity off vs on (diffPct=${parity.diffPct}%, maxDiff=${parity.maxDiff}, meanAbsDiff=${parity.meanAbsDiff})`);
  console.log(`  4000 inst (${on.outsidePct}% outside): OFF submit=${off.submitCpuMs}ms gpu=${off.gpuFrameMs}ms mem=${off.peakMemMB}MB | ON submit=${on.submitCpuMs}ms gpu=${on.gpuFrameMs}ms mem=${on.peakMemMB}MB | visible=${on.visible}/${COUNT}`);
}

// =========================================================================
// PART 3: Kill-switch THREEDOG_NATIVE_ALIAS=off (isolated child process, serial)
// =========================================================================
console.log('\n=== PART 3: THREEDOG_NATIVE_ALIAS=off Kill-Switch ===');
const child = spawnSync(process.execPath, [__filename, '--child-alias-off'], {
  cwd: nativeRoot,
  env: { ...process.env, THREEDOG_NATIVE_ALIAS: 'off' },
  encoding: 'utf8',
});
const childOut = (child.stdout || '') + (child.stderr || '');
const mChild = /^CHILD_ALIAS_OFF_JSON:(.+)$/m.exec(childOut);
if (child.status !== 0 || !mChild) {
  console.error(childOut);
  check(false, `THREEDOG_NATIVE_ALIAS=off child exit ${child.status}`);
} else {
  const childRes = JSON.parse(mChild[1]);
  report.renderGraph.killSwitch = childRes;
  check(childRes.memory.aliasMode === 'off', `killSwitch: aliasMode === 'off' (got ${childRes.memory.aliasMode})`);
  check(childRes.memory.transients === 0, `killSwitch: transients === 0 (got ${childRes.memory.transients})`);
  check(childRes.memory.aliasViolations === 0, `killSwitch: aliasViolations === 0 (got ${childRes.memory.aliasViolations})`);
  check(childRes.meanLum > 0.01, `killSwitch: non-blank output (meanLum=${childRes.meanLum})`);
}

// Save JSON summary
report.ok = !failed;
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`\nWrote ${outPath}`);

if (failed) {
  console.error(`FAIL f1-graph-cull-check (${assertions.filter(a => !a.ok).length} failed)`);
  process.exit(1);
}
console.log(`ok   f1-graph-cull-check (${assertions.length} assertions passed)`);
process.exit(0);
