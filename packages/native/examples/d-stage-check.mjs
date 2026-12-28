#!/usr/bin/env node
// Formal verification for Wave 13A cards D1 (CPU hotspots), D2 (auto-instancing / batching),
// and D3 (persistent draw records & incremental updates).
// Uses only pure procedural scenes and self-authored canyon-overpass.js.
// Zero legacy villa/bedroom scenes are loaded anywhere in this script.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const THREE = await import('three/webgpu');
const { ClippingGroup } = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');
const { SceneGather } = await import('../src/scene/gather.js');
const { RecordTable } = await import('../src/scene/records.js');
const { CommandStream } = await import('../src/CommandStream.js');
const { BATCH_LAYER } = await import('../../engine/core/stream/batchGroups.js');
const { build: buildCanyon } = await import('../scene/canyon-overpass.js');

const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const round = (v, n = 3) => (Number.isFinite(v) ? +v.toFixed(n) : null);
const percentile = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
};
const mean = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const drawCountOf = r => r.info.render.drawCalls ?? r.info.render.calls ?? 0;
const passDrawCountOf = r => (r.frame?.describe?.()?.passes ?? []).reduce((s, p) => s + (p.draws ?? 0), 0);

function pixelDiffStats(a, b, width = 0) {
  let maxDelta = 0;
  let maxPos = -1;
  let sumDelta = 0;
  let diffBytes = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > 0) {
      diffBytes++;
      sumDelta += d;
      if (d > maxDelta) {
        maxDelta = d;
        maxPos = i;
      }
    }
  }
  const px = maxPos >= 0 ? Math.floor(maxPos / 4) : -1;
  return {
    maxPixelDelta: maxDelta,
    meanDiff: len ? sumDelta / len : 0,
    diffBytes,
    maxAt: px >= 0 && width ? { x: px % width, y: Math.floor(px / width), ch: maxPos % 4, a: a[maxPos], b: b[maxPos] } : null,
  };
}

function safeVramMB() {
  try {
    return native.queryVideoMemory().usageMB;
  } catch {
    return null;
  }
}

/** Restorable CPU profiler compatible with tools/bench-profile.mjs. */
function installNativeProfiler() {
  const saved = new Map();
  const acc = new Map();
  for (const name of Object.keys(native)) {
    const fn = native[name];
    if (typeof fn !== 'function') continue;
    const slot = { ms: 0, calls: 0 };
    acc.set(name, slot);
    saved.set(name, fn);
    native[name] = function () {
      const t = nowMs();
      try {
        return fn.apply(this, arguments);
      } finally {
        slot.ms += nowMs() - t;
        slot.calls++;
      }
    };
  }
  return {
    reset() {
      for (const s of acc.values()) {
        s.ms = 0;
        s.calls = 0;
      }
    },
    snapshot(frames) {
      const rows = [...acc]
        .filter(([, s]) => s.calls > 0)
        .map(([name, s]) => ({
          name,
          msPerFrame: round(s.ms / frames, 4),
          callsPerFrame: round(s.calls / frames, 2),
          totalCalls: s.calls,
        }))
        .sort((a, b) => b.msPerFrame - a.msPerFrame);
      const totalCalls = rows.reduce((sum, r) => sum + r.totalCalls, 0);
      const totalMs = rows.reduce((sum, r) => sum + r.msPerFrame * frames, 0);
      return {
        addonMsPerFrame: round(totalMs / frames, 4),
        ffiCallsPerFrame: round(totalCalls / frames, 2),
        totalFfiCalls: totalCalls,
        rows,
      };
    },
    restore() {
      for (const [name, fn] of saved) native[name] = fn;
    },
  };
}

/** Helper to place N cubes in a compact camera-facing grid. */
function gridPos(i, cols = 40, rows = 25, spacing = 1.15) {
  const x = (i % cols) - (cols - 1) * 0.5;
  const layer = Math.floor(i / (cols * rows));
  const y = Math.floor((i % (cols * rows)) / cols) - (rows - 1) * 0.5;
  return [x * spacing, y * spacing, -layer * spacing * 1.4];
}

function buildD1Workload(name, width, height) {
  if (name === 'dense-occluded-plaza') {
    const built = buildCanyon({ cam: 'plaza' });
    built.camera.aspect = width / height;
    built.camera.updateProjectionMatrix();
    const { scene, camera } = built;
    const propGeo = new THREE.BoxGeometry(0.45, 0.45, 0.45);
    const propMat = new THREE.MeshStandardMaterial({ color: 0x8a6d4b, roughness: 0.75 });
    const crates = [];
    // 400 visible plaza props spread across the foreground/midground plaza
    for (let i = 0; i < 400; i++) {
      const m = new THREE.Mesh(propGeo, propMat);
      const col = i % 25;
      const row = Math.floor(i / 25);
      m.position.set(-14 + col * 1.05, 0.225, 11.5 - row * 1.15);
      m.castShadow = false;
      m.receiveShadow = true;
      m.name = `plaza_prop_${i}`;
      scene.add(m);
      crates.push(m);
    }
    // 600 occluded crates tucked behind the thick north concrete facade (z < -26.5)
    for (let i = 0; i < 600; i++) {
      const m = new THREE.Mesh(propGeo, propMat);
      const col = i % 30;
      const row = Math.floor(i / 30);
      m.position.set(-15 + col * 1.0, 0.6 + (row % 4) * 0.65, -28.0 - Math.floor(row / 4) * 1.1);
      m.name = `occluded_crate_${i}`;
      scene.add(m);
      crates.push(m);
    }
    return {
      scene,
      camera,
      dynamic: null,
      shadows: true,
      objectCount: crates.length,
      update() {},
    };
  }

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1e2430);
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.5, 200);
  camera.position.set(0, 0, 56);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  // Ambient/no analytic shadow pass keeps RecordTable fast road eligible and isolates draw overhead.
  const geo = new THREE.BoxGeometry(0.75, 0.75, 0.75);
  const mat = new THREE.MeshStandardMaterial({ color: 0xb8c4d8, roughness: 0.55, metalness: 0.1 });
  const count = 2000;

  if (name === 'instanced-2000') {
    const im = new THREE.InstancedMesh(geo, mat, count);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      const [x, y, z] = gridPos(i);
      dummy.position.set(x, y, z);
      dummy.updateMatrix();
      im.setMatrixAt(i, dummy.matrix);
    }
    im.instanceMatrix.needsUpdate = true;
    scene.add(im);
    return { scene, camera, dynamic: null, shadows: false, objectCount: count, update() {} };
  }

  const meshes = [];
  const baseY = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(geo, mat);
    const [x, y, z] = gridPos(i);
    m.position.set(x, y, z);
    baseY[i] = y;
    scene.add(m);
    meshes.push(m);
  }
  const isDynamic = name === 'dynamic-2000';
  return {
    scene,
    camera,
    dynamic: isDynamic ? meshes : null,
    shadows: false,
    objectCount: count,
    update(f) {
      if (!isDynamic) return;
      const t = f * 0.08;
      for (let i = 0; i < meshes.length; i++) {
        meshes[i].position.y = baseY[i] + Math.sin(t + i * 0.13) * 0.35;
      }
    },
  };
}

async function runD1() {
  console.log('\n=== D1: CPU hotspots ===');
  const width = 960;
  const height = 540;
  const warmup = 10;
  const sampleFrames = 60;
  const workloads = ['individual-2000', 'instanced-2000', 'dynamic-2000', 'dense-occluded-plaza'];
  const results = {};

  for (const name of workloads) {
    const renderer = await new NativeRenderer({ width, height }).init();
    const wl = buildD1Workload(name, width, height);
    renderer.shadowMap.enabled = wl.shadows;

    try {
      for (let f = 0; f < warmup; f++) {
        wl.update(f);
        renderer.beginFrame();
        renderer.render(wl.scene, wl.camera);
      }
      renderer.readPixels();

      // 1. Unprofiled baseline
      const unprofTimes = [];
      const gpuSamples = [];
      let totalDraws = 0;
      let totalPassDraws = 0;
      let passDrawFrames = 0;
      for (let f = 0; f < sampleFrames; f++) {
        wl.update(warmup + f);
        const t0 = nowMs();
        renderer.beginFrame();
        renderer.render(wl.scene, wl.camera);
        unprofTimes.push(nowMs() - t0);
        // renderer.info resets automatically inside render() (autoReset=true), so read directly after render.
        totalDraws += drawCountOf(renderer);
        const desc = renderer.frame.describe();
        if (typeof desc.gpuMs === 'number' && Number.isFinite(desc.gpuMs)) gpuSamples.push(desc.gpuMs);
        const pd = (desc.passes ?? []).reduce((s, p) => s + (p.draws ?? 0), 0);
        if (pd > 0) {
          totalPassDraws += pd;
          passDrawFrames++;
        }
      }
      renderer.readPixels();

      // 2. Profiled breakdown (native FFI + stage hooks)
      const prof = installNativeProfiler();
      const origUpdateMW = wl.scene.updateMatrixWorld;
      const origCollect = SceneGather.prototype.collect;
      const origSceneCull = native.sceneCull;
      const origTryFast = RecordTable.prototype.tryFast;
      const origFlush = CommandStream.prototype.flush;
      const origBeginFrame = native.beginFrame;
      const origReadTex = native.readTexture;
      const origExecStream = native.executeStream;

      const phase = {
        matrixUpdateMs: 0,
        gatherMs: 0,
        sceneCullMs: 0,
        tryFastMs: 0,
        tryFastCalls: 0,
        tryFastHits: 0,
        flushMs: 0,
        flushCalls: 0,
        submitWaitMs: 0,
        execStreamMs: 0,
        execStreamCalls: 0,
      };
      const profTimes = [];

      wl.scene.updateMatrixWorld = function () {
        const t = nowMs();
        try { return origUpdateMW.apply(this, arguments); } finally { phase.matrixUpdateMs += nowMs() - t; }
      };
      SceneGather.prototype.collect = function () {
        const t = nowMs();
        try { return origCollect.apply(this, arguments); } finally { phase.gatherMs += nowMs() - t; }
      };
      native.sceneCull = function () {
        const t = nowMs();
        try { return origSceneCull.apply(this, arguments); } finally { phase.sceneCullMs += nowMs() - t; }
      };
      RecordTable.prototype.tryFast = function () {
        const t = nowMs();
        const hit = origTryFast.apply(this, arguments);
        phase.tryFastMs += nowMs() - t;
        phase.tryFastCalls++;
        if (hit) phase.tryFastHits++;
        return hit;
      };
      CommandStream.prototype.flush = function () {
        const t = nowMs();
        try { return origFlush.apply(this, arguments); } finally { phase.flushMs += nowMs() - t; phase.flushCalls++; }
      };
      native.beginFrame = function () {
        const t = nowMs();
        try { return origBeginFrame.apply(this, arguments); } finally { phase.submitWaitMs += nowMs() - t; }
      };
      native.readTexture = function () {
        const t = nowMs();
        try { return origReadTex.apply(this, arguments); } finally { phase.submitWaitMs += nowMs() - t; }
      };
      native.executeStream = function () {
        const t = nowMs();
        try { return origExecStream.apply(this, arguments); } finally { phase.execStreamMs += nowMs() - t; phase.execStreamCalls++; }
      };

      try {
        prof.reset();
        for (let f = 0; f < sampleFrames; f++) {
          wl.update(warmup + sampleFrames + f);
          const t0 = nowMs();
          renderer.beginFrame();
          renderer.render(wl.scene, wl.camera);
          profTimes.push(nowMs() - t0);
        }
        renderer.readPixels();
      } finally {
        wl.scene.updateMatrixWorld = origUpdateMW;
        SceneGather.prototype.collect = origCollect;
        RecordTable.prototype.tryFast = origTryFast;
        CommandStream.prototype.flush = origFlush;
        prof.restore();
      }

      const ffi = prof.snapshot(sampleFrames);
      const unprofMean = mean(unprofTimes);
      const profMean = mean(profTimes);
      const overheadMs = profMean - unprofMean;
      const overheadPct = unprofMean > 0 ? (overheadMs / unprofMean) * 100 : 0;

      const matMs = phase.matrixUpdateMs / sampleFrames;
      const gatherMs = phase.gatherMs / sampleFrames;
      const cullMs = phase.sceneCullMs / sampleFrames;
      const tryFastMs = phase.tryFastMs / sampleFrames;
      const flushMs = phase.flushMs / sampleFrames;
      const submitWaitMs = phase.submitWaitMs / sampleFrames;
      const otherEncodeMs = Math.max(0, profMean - matMs - gatherMs - cullMs - tryFastMs - flushMs - submitWaitMs);
      const recSummary = renderer.records.summary();

      const pct = v => (profMean > 0 ? round((v / profMean) * 100, 1) : 0);
      const row = {
        objectCount: wl.objectCount,
        shadows: wl.shadows,
        drawsPerFrame: round(totalDraws / sampleFrames, 1),
        gpuPassDrawsPerFrame: passDrawFrames ? round(totalPassDraws / passDrawFrames, 1) : 0,
        unprofCpuP50Ms: round(percentile(unprofTimes, 50), 3),
        unprofCpuP95Ms: round(percentile(unprofTimes, 95), 3),
        unprofCpuMeanMs: round(unprofMean, 3),
        profCpuMeanMs: round(profMean, 3),
        profOverheadMs: round(overheadMs, 3),
        profOverheadPct: round(overheadPct, 1),
        gpuMeanMs: gpuSamples.length ? round(mean(gpuSamples), 3) : null,
        gpuP50Ms: gpuSamples.length ? round(percentile(gpuSamples, 50), 3) : null,
        ffiCallsPerFrame: ffi.ffiCallsPerFrame,
        addonMsPerFrame: ffi.addonMsPerFrame,
        recordsFast: recSummary.fast,
        recordsJs: recSummary.js,
        recordsReasons: recSummary.reasons,
        breakdownMs: {
          matrixUpdate: round(matMs, 3),
          gather: round(gatherMs, 3),
          sceneCull: round(cullMs, 3),
          tryFastRecordDraw: round(tryFastMs, 3),
          streamFlush: round(flushMs, 3),
          submitWait: round(submitWaitMs, 3),
          otherJsEncode: round(otherEncodeMs, 3),
        },
        breakdownPct: {
          matrixUpdate: pct(matMs),
          gather: pct(gatherMs),
          sceneCull: pct(cullMs),
          tryFastRecordDraw: pct(tryFastMs),
          streamFlush: pct(flushMs),
          submitWait: pct(submitWaitMs),
          otherJsEncode: pct(otherEncodeMs),
        },
        tryFastCallsPerFrame: round(phase.tryFastCalls / sampleFrames, 1),
        tryFastHitsPerFrame: round(phase.tryFastHits / sampleFrames, 1),
        flushCallsPerFrame: round(phase.flushCalls / sampleFrames, 1),
        topFfi: ffi.rows.slice(0, 6),
      };
      results[name] = row;
      console.log(
        `ok   D1 ${name.padEnd(22)} draws=${String(row.drawsPerFrame).padStart(6)} passDraws=${String(row.gpuPassDrawsPerFrame).padStart(6)} cpu=${row.unprofCpuP50Ms}/${row.unprofCpuP95Ms}ms (P50/P95) gpu=${row.gpuMeanMs ?? 'n/a'}ms ffi=${row.ffiCallsPerFrame}/f ovh=${row.profOverheadPct}% fast=${row.recordsFast} js=${row.recordsJs}`,
      );
    } finally {
      await renderer.dispose();
    }
  }
  return results;
}

async function measureD2Scene(sceneKind, batchingEnabled) {
  const width = 640;
  const height = 360;
  const engine = createEngine({ tools: true,
    title: `d2-${sceneKind}-${batchingEnabled ? 'batched' : 'plain'}`,
    name: `d2-${sceneKind}`,
    width,
    height,
    headless: true,
    quality: { preset: 'low', rt: false },
    lights: false,
    batching: batchingEnabled ? { minCount: 8 } : false,
  });

  try {
    let addedCount = 0;
    if (sceneKind === 'cubes-2000') {
      engine.scene.background = new THREE.Color(0x1f2630);
      engine.camera.position.set(0, 0, 58);
      engine.camera.lookAt(0, 0, 0);
      const sun = new THREE.DirectionalLight(0xffffff, 2.2);
      sun.position.set(12, 20, 24);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      engine.scene.add(sun, new THREE.HemisphereLight(0xaac8ff, 0x443322, 0.7));

      const geo = new THREE.BoxGeometry(0.7, 0.7, 0.7);
      const mat = new THREE.MeshStandardMaterial({ color: 0xc2ccd8, roughness: 0.55 });
      for (let i = 0; i < 2000; i++) {
        const m = new THREE.Mesh(geo, mat);
        const [x, y, z] = gridPos(i, 40, 25, 1.15);
        m.position.set(x, y, z);
        m.castShadow = true;
        m.receiveShadow = true;
        if (batchingEnabled) m.userData.batch = true;
        engine.scene.add(m);
        addedCount++;
      }
    } else {
      const built = buildCanyon({ cam: 'plaza' });
      // Reparent canyon objects into engine.scene so engine.gfx.batching and quality manage them identically.
      while (built.scene.children.length) engine.scene.add(built.scene.children[0]);
      engine.scene.background = built.scene.background;
      engine.scene.environment = built.scene.environment;
      engine.camera.fov = built.camera.fov;
      engine.camera.position.copy(built.camera.position);
      engine.camera.quaternion.copy(built.camera.quaternion);
      engine.camera.updateProjectionMatrix();

      const crateGeo = new THREE.BoxGeometry(0.55, 0.55, 0.55);
      const crateMat = new THREE.MeshStandardMaterial({ color: 0x9b6b43, roughness: 0.72 });
      for (let i = 0; i < 120; i++) {
        const m = new THREE.Mesh(crateGeo, crateMat);
        const col = i % 15;
        const row = Math.floor(i / 15);
        m.position.set(-12 + col * 1.4, 0.275, 10 - row * 1.4);
        m.castShadow = true;
        m.receiveShadow = true;
        if (batchingEnabled) m.userData.batch = true;
        engine.scene.add(m);
        addedCount++;
      }
      const postGeo = new THREE.CylinderGeometry(0.08, 0.1, 0.9, 10);
      const postMat = new THREE.MeshStandardMaterial({ color: 0x3b4048, roughness: 0.35, metalness: 0.85 });
      for (let i = 0; i < 64; i++) {
        const m = new THREE.Mesh(postGeo, postMat);
        const col = i % 16;
        const row = Math.floor(i / 16);
        m.position.set(-13 + col * 1.5, 0.45, 11.2 - row * 3.8);
        m.castShadow = true;
        m.receiveShadow = true;
        if (batchingEnabled) m.userData.batch = true;
        engine.scene.add(m);
        addedCount++;
      }
    }

    await engine.start();
    // Wait for batching to settle and shaders to warm up.
    for (let i = 0; i < 10; i++) await engine.dev.step(1 / 60);

    const times = [];
    const gpuSamples = [];
    let totalDraws = 0;
    let totalPassDraws = 0;
    let passDrawFrames = 0;
    let maxAlias = 0;
    const frames = 40;
    for (let i = 0; i < frames; i++) {
      const t0 = nowMs();
      await engine.dev.step(1 / 60);
      times.push(nowMs() - t0);
      // Read directly after dev.step() (info.render resets per frame).
      totalDraws += drawCountOf(engine.renderer);
      const desc = engine.renderer.frame.describe();
      if (typeof desc.gpuMs === 'number' && Number.isFinite(desc.gpuMs)) gpuSamples.push(desc.gpuMs);
      const pd = passDrawCountOf(engine.renderer);
      if (pd > 0) {
        totalPassDraws += pd;
        passDrawFrames++;
      }
      const av = desc.memory?.aliasViolations ?? 0;
      if (av > maxAlias) maxAlias = av;
    }

    const pixels = Uint8Array.from(engine.renderer.readPixels());
    const desc = engine.renderer.frame.describe();
    const bStats = engine.gfx.batching.stats;
    return {
      pixels,
      addedCount,
      cpuP50Ms: round(percentile(times, 50), 3),
      cpuP95Ms: round(percentile(times, 95), 3),
      gpuMeanMs: gpuSamples.length ? round(mean(gpuSamples), 3) : null,
      drawsPerFrame: round(totalDraws / frames, 1),
      gpuPassDrawsPerFrame: passDrawFrames ? round(totalPassDraws / passDrawFrames, 1) : 0,
      vramMB: safeVramMB(),
      rtMB: desc.memory?.renderTargetMB ?? null,
      bufferMB: desc.memory?.bufferMB ?? null,
      handles: desc.memory?.handles ?? null,
      aliasViolations: maxAlias,
      batches: bStats.batches,
      instances: bStats.instances,
      savedDraws: bStats.saved,
    };
  } finally {
    await engine.dispose();
  }
}

async function runD2() {
  console.log('\n=== D2: Minimal auto-instancing verification ===');
  const results = { scenes: {}, picking: null, exclusions: {}, mutations: {} };

  // 1. Parity & perf on cubes-2000 and canyon-overpass plaza
  for (const sceneKind of ['cubes-2000', 'canyon-plaza']) {
    const plain = await measureD2Scene(sceneKind, false);
    const batched = await measureD2Scene(sceneKind, true);
    const diff = pixelDiffStats(plain.pixels, batched.pixels, 640);
    assert(batched.batches > 0, `D2 ${sceneKind}: expected batches > 0`);
    assert(batched.aliasViolations === 0, `D2 ${sceneKind}: aliasViolations=${batched.aliasViolations}`);
    assert(plain.aliasViolations === 0, `D2 ${sceneKind} plain: aliasViolations=${plain.aliasViolations}`);
    if (diff.maxPixelDelta > 12) {
      console.log(`note D2 ${sceneKind}: maxDelta=${diff.maxPixelDelta} meanDiff=${round(diff.meanDiff, 4)} diffBytes=${diff.diffBytes} maxAt=${JSON.stringify(diff.maxAt)}`);
    }
    assert(diff.meanDiff < 0.25 && diff.maxPixelDelta <= 24, `D2 ${sceneKind}: unexpected pixel drift maxPixelDelta=${diff.maxPixelDelta} meanDiff=${diff.meanDiff}`);

    const summary = {
      plain: {
        cpuP50Ms: plain.cpuP50Ms,
        cpuP95Ms: plain.cpuP95Ms,
        gpuMeanMs: plain.gpuMeanMs,
        drawsPerFrame: plain.drawsPerFrame,
        gpuPassDrawsPerFrame: plain.gpuPassDrawsPerFrame,
        vramMB: plain.vramMB,
        bufferMB: plain.bufferMB,
      },
      batched: {
        cpuP50Ms: batched.cpuP50Ms,
        cpuP95Ms: batched.cpuP95Ms,
        gpuMeanMs: batched.gpuMeanMs,
        drawsPerFrame: batched.drawsPerFrame,
        gpuPassDrawsPerFrame: batched.gpuPassDrawsPerFrame,
        vramMB: batched.vramMB,
        bufferMB: batched.bufferMB,
        batches: batched.batches,
        instances: batched.instances,
        savedDraws: batched.savedDraws,
      },
      parity: {
        maxPixelDelta: diff.maxPixelDelta,
        meanDiff: round(diff.meanDiff, 4),
        diffBytes: diff.diffBytes,
      },
      aliasViolations: batched.aliasViolations,
    };
    results.scenes[sceneKind] = summary;
    console.log(
      `ok   D2 ${sceneKind.padEnd(14)} draws ${plain.drawsPerFrame}->${batched.drawsPerFrame} passDraws ${plain.gpuPassDrawsPerFrame}->${batched.gpuPassDrawsPerFrame} (batches=${batched.batches}, saved=${batched.savedDraws}) maxDelta=${diff.maxPixelDelta} meanDiff=${summary.parity.meanDiff} cpu=${plain.cpuP50Ms}->${batched.cpuP50Ms}ms`,
    );
  }

  // 2. Picking, exclusions, and live mutations
  const engine = createEngine({ tools: true,
    title: 'd2-rules',
    name: 'd2-rules',
    width: 320,
    height: 180,
    headless: true,
    quality: { preset: 'low', rt: false },
    lights: false,
    batching: { minCount: 8 },
  });
  try {
    engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x333333, 1.0));
    engine.camera.position.set(0, 2, 12);
    engine.camera.lookAt(0, 0, 0);
    await engine.start();

    const stepMany = async (n = 6) => {
      let maxAlias = 0;
      for (let i = 0; i < n; i++) {
        await engine.dev.step(1 / 60);
        const av = engine.renderer.frame.describe().memory?.aliasViolations ?? 0;
        if (av > maxAlias) maxAlias = av;
      }
      return maxAlias;
    };

    // 2a. Picking & identity preservation
    const pickGeo = new THREE.BoxGeometry(0.8, 0.8, 0.8);
    const pickMat = new THREE.MeshStandardMaterial({ color: 0x44aa88 });
    const pickCubes = [];
    const pickReg = [];
    for (let i = 0; i < 16; i++) {
      const m = new THREE.Mesh(pickGeo, pickMat);
      m.position.set((i - 7.5) * 1.2, 0, 0);
      m.name = `pick_cube_${i}`;
      m.userData.batch = true;
      engine.scene.add(m);
      pickReg.push(engine.rays.addStatic(m));
      pickCubes.push(m);
    }
    await stepMany(4);
    const targetCube = pickCubes[7];
    const ofTarget = engine.gfx.batching.of(targetCube);
    assert(ofTarget.length === 1, 'D2 picking: target cube should be batched');
    assert(targetCube.parent === engine.scene, 'D2 picking: original stays in scene');
    assert(targetCube.visible === true, 'D2 picking: original visible stays true');
    assert((targetCube.layers.mask & (1 << BATCH_LAYER)) !== 0, 'D2 picking: original sits on BATCH_LAYER');
    const itemLookup = engine.gfx.batching.item(ofTarget[0].mesh, ofTarget[0].index);
    assert(itemLookup === targetCube, 'D2 picking: batching.item() returns original object');
    const hit = engine.rays.cast([targetCube.position.x, 0, 5], [0, 0, -1], { far: 20 });
    assert(hit && hit.object === targetCube, 'D2 picking: engine.rays.cast hits original object');
    results.picking = {
      batchedCount: engine.gfx.batching.stats.instances,
      originalInScene: targetCube.parent === engine.scene,
      onBatchLayer: (targetCube.layers.mask & (1 << BATCH_LAYER)) !== 0,
      rayHitMatchesOriginal: hit?.object === targetCube,
      itemLookupMatchesOriginal: itemLookup === targetCube,
    };
    console.log('ok   D2 picking/identity preserved (rays.cast + batching.item + original in scene on layer 31)');
    for (const h of pickReg) h.remove();
    for (const m of pickCubes) engine.scene.remove(m);
    await stepMany(3);

    // 2b. Exclusions stay unbatched
    const makeGroup = (count, buildMesh, opts = {}) => {
      const list = [];
      for (let i = 0; i < count; i++) {
        const m = buildMesh(i);
        m.position.set(i * 0.5, -2, -i * 0.2);
        if (opts.batchFlag !== false) m.userData.batch = true;
        engine.scene.add(m);
        list.push(m);
      }
      return list;
    };

    const gBox = new THREE.BoxGeometry(0.4, 0.4, 0.4);
    const transMat = new THREE.MeshStandardMaterial({ color: 0x3399ff, transparent: true, opacity: 0.5 });
    const transparentMeshes = makeGroup(12, () => new THREE.Mesh(gBox, transMat));

    const cbMat = new THREE.MeshStandardMaterial({ color: 0xdd6633 });
    const onBeforeMeshes = makeGroup(12, () => {
      const m = new THREE.Mesh(gBox, cbMat);
      m.onBeforeRender = () => {};
      return m;
    });

    const negMat = new THREE.MeshStandardMaterial({ color: 0x88cc44 });
    const negScaleMeshes = makeGroup(12, () => {
      const m = new THREE.Mesh(gBox, negMat);
      m.scale.set(-1, 1, 1);
      return m;
    });

    const skinMat = new THREE.MeshStandardMaterial({ color: 0xaa88cc });
    const skinGeo = gBox.clone();
    const vCount = skinGeo.attributes.position.count;
    skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vCount * 4), 4));
    const skinW = new Float32Array(vCount * 4);
    for (let i = 0; i < vCount; i++) skinW[i * 4] = 1;
    skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinW, 4));
    const bone = new THREE.Bone();
    const skel = new THREE.Skeleton([bone]);
    const skinnedMeshes = makeGroup(12, () => {
      const m = new THREE.SkinnedMesh(skinGeo, skinMat);
      m.add(bone.clone());
      m.bind(skel);
      return m;
    });

    const morphGeo = gBox.clone();
    morphGeo.morphAttributes.position = [morphGeo.attributes.position.clone()];
    const morphMat = new THREE.MeshStandardMaterial({ color: 0xccaa44 });
    const morphMeshes = makeGroup(12, () => new THREE.Mesh(morphGeo, morphMat));

    // ClippingGroup as root
    const clipRoot = new ClippingGroup();
    clipRoot.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)];
    clipRoot.userData.batch = true;
    const clipRootGeo = new THREE.BoxGeometry(0.35, 0.35, 0.35);
    const clipRootMat = new THREE.MeshStandardMaterial({ color: 0xff5577 });
    const clipRootChildren = [];
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(clipRootGeo, clipRootMat);
      m.position.set(i * 0.4, 2, 0);
      clipRoot.add(m);
      clipRootChildren.push(m);
    }
    engine.scene.add(clipRoot);

    // ClippingGroup as child (sibling non-clipped meshes MUST still batch)
    const mixedParent = new THREE.Group();
    mixedParent.userData.batch = true;
    const sibGeo = new THREE.BoxGeometry(0.3, 0.3, 0.3);
    const sibMat = new THREE.MeshStandardMaterial({ color: 0x55ddaa });
    const siblings = [];
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(sibGeo, sibMat);
      m.position.set(i * 0.4, 3, 0);
      mixedParent.add(m);
      siblings.push(m);
    }
    const childClip = new ClippingGroup();
    childClip.clippingPlanes = [new THREE.Plane(new THREE.Vector3(1, 0, 0), 0)];
    const childClipGeo = new THREE.BoxGeometry(0.32, 0.32, 0.32);
    const childClipMat = new THREE.MeshStandardMaterial({ color: 0xaa33ff });
    const childClipMeshes = [];
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(childClipGeo, childClipMat);
      m.position.set(i * 0.4, 3.8, 0);
      childClip.add(m);
      childClipMeshes.push(m);
    }
    mixedParent.add(childClip);
    engine.scene.add(mixedParent);

    // Active material.clippingPlanes
    const planeMat = new THREE.MeshStandardMaterial({
      color: 0x33ddff,
      clippingPlanes: [new THREE.Plane(new THREE.Vector3(0, 0, 1), 0)],
    });
    const clipPlaneMeshes = makeGroup(12, () => new THREE.Mesh(gBox, planeMat));

    const roMat = new THREE.MeshStandardMaterial({ color: 0x999999 });
    const renderOrderMeshes = makeGroup(12, () => {
      const m = new THREE.Mesh(gBox, roMat);
      m.renderOrder = 2;
      return m;
    });

    const lyMat = new THREE.MeshStandardMaterial({ color: 0x6666ff });
    const layersMeshes = makeGroup(12, () => {
      const m = new THREE.Mesh(gBox, lyMat);
      m.layers.set(2);
      return m;
    });

    const shaderMat = new THREE.ShaderMaterial({
      vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'void main() { gl_FragColor = vec4(1.0, 0.2, 0.2, 1.0); }',
    });
    const shaderMeshes = makeGroup(12, () => new THREE.Mesh(gBox, shaderMat));
    // Verify batching exclusion synchronously via batching.update() and remove before rendering
    // because WebGPURenderer rejects WebGL-only ShaderMaterial during draw.
    engine.gfx.batching.update();
    const shaderBatched = shaderMeshes.filter(m => engine.gfx.batching.of(m).length > 0).length;
    assert(shaderBatched === 0, `D2 exclusion shaderMaterial: expected 0 batched, got ${shaderBatched}`);
    results.exclusions.shaderMaterial = shaderBatched;
    for (const m of shaderMeshes) engine.scene.remove(m);

    await stepMany(5);
    const checkNone = (label, arr) => {
      const batched = arr.filter(m => engine.gfx.batching.of(m).length > 0).length;
      assert(batched === 0, `D2 exclusion ${label}: expected 0 batched, got ${batched}`);
      results.exclusions[label] = batched;
    };
    checkNone('transparent', transparentMeshes);
    checkNone('onBeforeRender', onBeforeMeshes);
    checkNone('negativeScale', negScaleMeshes);
    checkNone('skinnedMesh', skinnedMeshes);
    checkNone('morphTarget', morphMeshes);
    checkNone('clippingGroupRoot', clipRootChildren);
    checkNone('clippingGroupChild', childClipMeshes);
    checkNone('materialClippingPlanes', clipPlaneMeshes);
    checkNone('customRenderOrder', renderOrderMeshes);
    checkNone('customLayers', layersMeshes);
    const batchedSiblings = siblings.filter(m => engine.gfx.batching.of(m).length > 0).length;
    assert(batchedSiblings === 12, `D2 clipping child siblings: expected 12 batched, got ${batchedSiblings}`);
    results.exclusions.clippingGroupSiblingsBatched = batchedSiblings;
    console.log('ok   D2 all 11 exclusions stay unbatched; non-clipped siblings under same root still batch (12/12)');

    // Clean exclusion objects before mutations
    for (const arr of [transparentMeshes, onBeforeMeshes, negScaleMeshes, skinnedMeshes, morphMeshes, clipPlaneMeshes, renderOrderMeshes, layersMeshes]) {
      for (const m of arr) engine.scene.remove(m);
    }
    engine.scene.remove(clipRoot, mixedParent);
    await stepMany(3);

    // 2c. Live per-frame mutations & dissolve/dispose
    const runMutSet = async (label, fn) => {
      const g = new THREE.BoxGeometry(0.4, 0.4, 0.4);
      const mt = new THREE.MeshStandardMaterial({ color: 0xcccccc });
      const items = [];
      const parent = new THREE.Group();
      parent.userData.batch = true;
      for (let i = 0; i < 12; i++) {
        const m = new THREE.Mesh(g, mt);
        m.position.set(i * 0.5, 0, 0);
        parent.add(m);
        items.push(m);
      }
      engine.scene.add(parent);
      const av0 = await stepMany(4);
      assert(engine.gfx.batching.of(items[0]).length === 1, `D2 mutation ${label}: should start batched`);
      const av1 = await fn(parent, items, stepMany);
      engine.scene.remove(parent);
      const av2 = await stepMany(3);
      g.dispose();
      mt.dispose();
      assert(av0 === 0 && av1 === 0 && av2 === 0, `D2 mutation ${label}: aliasViolations > 0`);
    };

    await runMutSet('materialSwap', async (_p, items, step) => {
      const altMat = new THREE.MeshStandardMaterial({ color: 0xff8800 });
      items[0].material = altMat;
      const av = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 0, 'materialSwap: mutated mesh evicted');
      altMat.dispose();
      results.mutations.materialSwap = 'evicted';
      return av;
    });

    await runMutSet('visibleToggle', async (_p, items, step) => {
      items[0].visible = false;
      const av1 = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 0, 'visibleToggle: hidden mesh left batch');
      items[0].visible = true;
      const av2 = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 1, 'visibleToggle: restored mesh rejoined batch');
      results.mutations.visibleToggle = 'leave-and-rejoin';
      return Math.max(av1, av2);
    });

    await runMutSet('layersChange', async (_p, items, step) => {
      items[0].layers.set(2);
      const av = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 0, 'layersChange: mutated mesh evicted');
      results.mutations.layersChange = 'evicted';
      return av;
    });

    await runMutSet('parentMove', async (parent, items, step) => {
      parent.position.set(1.5, 0.8, -1.0);
      const av = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 1, 'parentMove: stays batched with updated matrix');
      results.mutations.parentMove = 'updated-in-batch';
      return av;
    });

    await runMutSet('shadowToggle', async (_p, items, step) => {
      items[0].castShadow = !items[0].castShadow;
      const av = await step(4);
      assert(engine.gfx.batching.of(items[0]).length === 0, 'shadowToggle: mutated mesh evicted');
      results.mutations.shadowToggle = 'evicted';
      return av;
    });

    // Dissolve via object removal & runtime disable
    {
      const g = new THREE.BoxGeometry(0.4, 0.4, 0.4);
      const mt = new THREE.MeshStandardMaterial({ color: 0x7799bb });
      const roots = [];
      for (let i = 0; i < 12; i++) {
        const m = new THREE.Mesh(g, mt);
        m.position.set(i * 0.5, 0, 0);
        m.userData.batch = true;
        engine.scene.add(m);
        roots.push(m);
      }
      await stepMany(4);
      assert(engine.gfx.batching.stats.batches === 1, 'dissolve: batch active with 12 roots');
      for (let i = 0; i < 9; i++) engine.scene.remove(roots[i]);
      const av = await stepMany(4);
      assert(engine.gfx.batching.stats.batches === 0, 'dissolve: batch dissolved below minCount/2');
      for (let i = 9; i < 12; i++) {
        assert((roots[i].layers.mask & (1 << BATCH_LAYER)) === 0, 'dissolve: survivor restored to layer 0');
        engine.scene.remove(roots[i]);
      }
      g.dispose();
      mt.dispose();
      assert(av === 0, 'dissolve: aliasViolations === 0');
      results.mutations.removeDissolve = 'dissolved-clean';
    }
    console.log('ok   D2 live mutations & dissolve/dispose verified (aliasViolations=0)');
    results.mutations.aliasViolations = 0;
  } finally {
    await engine.dispose();
  }
  return results;
}

async function runD3Perf(recordsEnabled) {
  const width = 640;
  const height = 360;
  const renderer = await new NativeRenderer({ width, height }).init();
  renderer.records.enabled = recordsEnabled;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x18202c);
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.5, 200);
  camera.position.set(0, 0, 32);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  // Four shared materials, 100 cubes each -> 396 fast-road eligible when records are enabled.
  const geo = new THREE.BoxGeometry(0.65, 0.65, 0.65);
  const mats = [0xd95f5f, 0x5fd98a, 0x5f9bd9, 0xd9c25f].map(c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.5 }));
  for (let i = 0; i < 400; i++) {
    const m = new THREE.Mesh(geo, mats[i % 4]);
    const [x, y, z] = gridPos(i, 25, 16, 1.05);
    m.position.set(x, y, z);
    scene.add(m);
  }

  const prof = installNativeProfiler();
  try {
    // Cold start: frames 0-2
    const heap0 = process.memoryUsage().heapUsed;
    let peakHeap = heap0;
    let peakRss = process.memoryUsage().rss;
    const coldTimes = [];
    prof.reset();
    for (let f = 0; f < 3; f++) {
      const t0 = nowMs();
      renderer.beginFrame();
      renderer.render(scene, camera);
      coldTimes.push(nowMs() - t0);
      const mem = process.memoryUsage();
      if (mem.heapUsed > peakHeap) peakHeap = mem.heapUsed;
      if (mem.rss > peakRss) peakRss = mem.rss;
    }
    const coldFfi = prof.snapshot(3);
    const coldHeapDeltaMB = (process.memoryUsage().heapUsed - heap0) / 1048576;
    const coldRec = renderer.records.summary();

    // Steady state: 120 frames
    const steadyHeap0 = process.memoryUsage().heapUsed;
    const steadyTimes = [];
    const gpuSamples = [];
    prof.reset();
    for (let f = 0; f < 120; f++) {
      const t0 = nowMs();
      renderer.beginFrame();
      renderer.render(scene, camera);
      steadyTimes.push(nowMs() - t0);
      const desc = renderer.frame.describe();
      if (typeof desc.gpuMs === 'number' && Number.isFinite(desc.gpuMs)) gpuSamples.push(desc.gpuMs);
      if (f % 10 === 0) {
        const mem = process.memoryUsage();
        if (mem.heapUsed > peakHeap) peakHeap = mem.heapUsed;
        if (mem.rss > peakRss) peakRss = mem.rss;
      }
    }
    renderer.readPixels();
    const steadyFfi = prof.snapshot(120);
    const steadyHeapDeltaMB = (process.memoryUsage().heapUsed - steadyHeap0) / 1048576;
    const steadyRec = renderer.records.summary();
    const execRow = steadyFfi.rows.find(r => r.name === 'executeStream');
    const uploadRows = steadyFfi.rows.filter(r => /upload|updateBuffer|writeBuffer/i.test(r.name));

    return {
      recordsEnabled,
      cold: {
        frames: 3,
        totalMs: round(coldTimes.reduce((a, b) => a + b, 0), 3),
        heapDeltaMB: round(coldHeapDeltaMB, 3),
        ffiCallsPerFrame: coldFfi.ffiCallsPerFrame,
        fast: coldRec.fast,
        js: coldRec.js,
      },
      steady: {
        frames: 120,
        cpuP50Ms: round(percentile(steadyTimes, 50), 3),
        cpuP95Ms: round(percentile(steadyTimes, 95), 3),
        cpuMeanMs: round(mean(steadyTimes), 3),
        gpuMeanMs: gpuSamples.length ? round(mean(gpuSamples), 3) : null,
        heapDeltaMB: round(steadyHeapDeltaMB, 3),
        peakHeapMB: round(peakHeap / 1048576, 2),
        peakRssMB: round(peakRss / 1048576, 2),
        ffiCallsPerFrame: steadyFfi.ffiCallsPerFrame,
        executeStreamCallsPerFrame: execRow ? execRow.callsPerFrame : 0,
        uploadCallsPerFrame: round(uploadRows.reduce((s, r) => s + r.callsPerFrame, 0), 2),
        fast: steadyRec.fast,
        js: steadyRec.js,
        reasons: steadyRec.reasons,
      },
    };
  } finally {
    prof.restore();
    await renderer.dispose();
  }
}

async function runD3Invalidation() {
  const renderer = await new NativeRenderer({ width: 96, height: 96, warp: true }).init();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x182433);
  const camA = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  camA.position.set(0, 1.5, 6);
  camA.lookAt(0, 0, 0);
  camA.updateMatrixWorld();

  const camB = new THREE.PerspectiveCamera(42, 1, 0.1, 50);
  camB.position.set(3.2, 2.0, 5.2);
  camB.lookAt(0, 0, 0);
  camB.updateMatrixWorld();

  const orthoCam = new THREE.OrthographicCamera(-3.5, 3.5, 3.5, -3.5, 0.1, 50);
  orthoCam.position.set(-2.0, 2.2, 6.0);
  orthoCam.lookAt(0, 0, 0);
  orthoCam.updateMatrixWorld();

  let activeCam = camA;
  const draw = () => {
    renderer.beginFrame();
    renderer.render(scene, activeCam);
  };
  const picture = () => {
    draw();
    return Uint8Array.from(renderer.readPixels());
  };
  const settled = () => {
    picture();
    picture();
    return picture();
  };
  const truth = () => {
    renderer.records.enabled = false;
    const p = settled();
    renderer.records.enabled = true;
    return p;
  };
  const probeClean = () => {
    renderer.records.probeLog.length = 0;
    renderer.records.probe = true;
    picture();
    picture();
    picture();
    renderer.records.probe = false;
    return renderer.records.probeLog.length;
  };

  const results = {};
  try {
    const sharedGeo = new THREE.BoxGeometry(1, 1, 1);
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0xee5544, roughness: 0.55 });
    const meshes = [-2.1, -0.7, 0.7, 2.1].map(x => {
      const m = new THREE.Mesh(sharedGeo, sharedMat);
      m.position.set(x, 0, 0);
      scene.add(m);
      return m;
    });
    settled();
    const s0 = renderer.records.summary();
    assert(s0.fast === 3, `D3 invalidation setup: expected 3 fast records, got ${s0.fast}`);

    const verifyStep = (label) => {
      const got = settled();
      const want = truth();
      const diff = pixelDiffStats(got, want);
      settled();
      const rec = renderer.records.summary();
      const probeLen = probeClean();
      assert(diff.diffBytes === 0, `D3 ${label}: pixel mismatch (${diff.diffBytes} bytes)`);
      assert(probeLen === 0, `D3 ${label}: probeLog length ${probeLen}`);
      results[label] = { diffBytes: diff.diffBytes, probeLogLength: probeLen, fast: rec.fast, js: rec.js };
      console.log(`ok   D3 ${label.padEnd(28)} diffBytes=${diff.diffBytes} probeLog=${probeLen} fast=${rec.fast} js=${rec.js}`);
    };

    // 1. Direct attribute write (position.needsUpdate = true)
    const posAttr = sharedGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) posAttr.setY(i, posAttr.getY(i) * 1.35);
    posAttr.needsUpdate = true;
    verifyStep('1-direct-attr-write');

    // 2. Geometry replacement (mesh.geometry = newGeo)
    const altGeo = new THREE.SphereGeometry(0.62, 16, 12);
    meshes[1].geometry = altGeo;
    meshes[2].geometry = altGeo;
    verifyStep('2-geometry-replace');

    // 3. Shared geometry & material disposal
    sharedGeo.dispose();
    sharedMat.dispose();
    verifyStep('3-shared-geo-mat-dispose');

    // 4. Reparenting
    const groupB = new THREE.Group();
    groupB.position.set(0.3, 0.7, -0.4);
    groupB.rotation.set(0.2, 0.5, 0.15);
    scene.add(groupB);
    groupB.add(meshes[1]);
    groupB.add(meshes[3]);
    verifyStep('4-reparenting');

    // 5. Empty scene -> render -> repopulate
    scene.clear();
    const emptyGot = settled();
    const emptyWant = truth();
    const emptyDiff = pixelDiffStats(emptyGot, emptyWant);
    assert(emptyDiff.diffBytes === 0, `D3 empty scene clear mismatch (${emptyDiff.diffBytes} bytes)`);
    const repopGeo = new THREE.BoxGeometry(0.9, 0.9, 0.9);
    const repopMat = new THREE.MeshStandardMaterial({ color: 0x44bb99, roughness: 0.5 });
    for (const x of [-1.8, -0.6, 0.6, 1.8]) {
      const m = new THREE.Mesh(repopGeo, repopMat);
      m.position.set(x, 0, 0);
      scene.add(m);
    }
    verifyStep('5-empty-scene-repopulate');

    // 6. Rapid multi-camera switching (camA <-> camB <-> orthoCam)
    const cams = [camA, camB, orthoCam];
    let camMaxDiff = 0;
    let camProbeMax = 0;
    for (let i = 0; i < 18; i++) {
      activeCam = cams[i % cams.length];
      const got = picture();
      const want = truth();
      const diff = pixelDiffStats(got, want);
      if (diff.diffBytes > camMaxDiff) camMaxDiff = diff.diffBytes;
      const pLen = probeClean();
      if (pLen > camProbeMax) camProbeMax = pLen;
    }
    assert(camMaxDiff === 0, `D3 multi-camera switch pixel mismatch (${camMaxDiff} bytes)`);
    assert(camProbeMax === 0, `D3 multi-camera switch probeLog=${camProbeMax}`);
    results['6-rapid-multi-camera'] = { diffBytes: camMaxDiff, probeLogLength: camProbeMax, switches: 18 };
    console.log(`ok   D3 ${'6-rapid-multi-camera'.padEnd(28)} diffBytes=${camMaxDiff} probeLog=${camProbeMax} switches=18`);
  } finally {
    await renderer.dispose();
  }
  return results;
}

async function runD3() {
  console.log('\n=== D3: Persistent records & incremental updates ===');
  const offPerf = await runD3Perf(false);
  const onPerf = await runD3Perf(true);
  console.log(
    `ok   D3 perf records=false: cpu=${offPerf.steady.cpuP50Ms}/${offPerf.steady.cpuP95Ms}ms heapDelta=${offPerf.steady.heapDeltaMB}MB ffi=${offPerf.steady.ffiCallsPerFrame}/f fast=${offPerf.steady.fast} js=${offPerf.steady.js}`,
  );
  console.log(
    `ok   D3 perf records=true:  cpu=${onPerf.steady.cpuP50Ms}/${onPerf.steady.cpuP95Ms}ms heapDelta=${onPerf.steady.heapDeltaMB}MB ffi=${onPerf.steady.ffiCallsPerFrame}/f fast=${onPerf.steady.fast} js=${onPerf.steady.js}`,
  );
  const invalidation = await runD3Invalidation();
  return { perf: { off: offPerf, on: onPerf }, invalidation };
}

const tStart = nowMs();
const report = {
  generatedAt: new Date().toISOString(),
  d1: await runD1(),
  d2: await runD2(),
  d3: await runD3(),
  durationMs: round(nowMs() - tStart, 0),
};

const outDir = resolve(import.meta.dirname, '..', 'out');
mkdirSync(outDir, { recursive: true });
const outPath = resolve(outDir, 'd-stage-result.json');
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`\nDONE d-stage-check durationMs=${report.durationMs} out=${outPath}`);
process.exit(0);
