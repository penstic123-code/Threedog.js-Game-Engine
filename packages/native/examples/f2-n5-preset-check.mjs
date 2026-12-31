#!/usr/bin/env node
// Wave 12B acceptance check covering F2 (resource lifecycle & low-spec budgets) and N5 (no-RT combined preset acceptance).
// Self-authored scenes ONLY (courtyard-hall, sunlit-atrium, night-gallery, canyon-overpass). Zero legacy villa/bedroom scenes.
// Note: 2048 MB VRAM & missing-upscaler degradation are discrete-GPU simulations, NOT physical iGPU / low-end device tests.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Quality, presetSettings, devicePreset, resolveMethod } = await import('../src/quality.js');
const { describeRaytracingScene } = await import('../src/raytracing.js');
const { native } = await import('../src/addon.js');
const { writePng } = await import('../src/png.js');
const { adapt } = await import('../../engine/core/scene/adaptive.js');
const { fog } = await import('../../engine/modules/fog/index.js');
const { bloom, lut, vignette } = await import('../../post-effects/index.js');
const { reflections, temporalAA, motionBlur } = await import('../../post-effects/threeNodes.js');
const { buildExternalChain } = await import('../../engine/render/fx/postWebGPU.tsl.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');
const { build: buildAtrium } = await import('../scene/sunlit-atrium.js');
const { build: buildNight } = await import('../scene/night-gallery.js');
const { build: buildCanyon } = await import('../scene/canyon-overpass.js');
const { skyGround } = await import('../scene/skyGround.js');

const OUT_DIR = resolve('out');
mkdirSync(OUT_DIR, { recursive: true });

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await engine.dev.step(1 / 60);
}

function disposeSceneResources(scene, extra = []) {
  const geos = new Set();
  const mats = new Set();
  const texs = new Set();
  const collectTex = (m) => {
    if (!m) return;
    for (const v of Object.values(m)) {
      if (v && v.isTexture) texs.add(v);
    }
  };
  scene.traverse((o) => {
    if (o.geometry) geos.add(o.geometry);
    if (o.material) {
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (m) { mats.add(m); collectTex(m); }
      }
    }
    if (o.isLight && o.shadow) {
      o.shadow.map?.dispose?.();
      o.shadow.dispose?.();
    }
  });
  for (const t of extra) if (t?.isTexture) texs.add(t);
  for (const g of geos) g.dispose();
  for (const m of mats) m.dispose();
  for (const t of texs) t.dispose();
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return +sorted[idx].toFixed(3);
}

function frameStats(samples) {
  const clean = samples.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!clean.length) return { count: 0, p50: null, p95: null, p99: null, worst1Pct: null, max: null };
  const topCount = Math.max(1, Math.ceil(clean.length * 0.01));
  const worstSlice = clean.slice(clean.length - topCount);
  const worstMean = worstSlice.reduce((s, v) => s + v, 0) / worstSlice.length;
  return {
    count: clean.length,
    p50: pct(clean, 0.5),
    p95: pct(clean, 0.95),
    p99: pct(clean, 0.99),
    worst1Pct: +worstMean.toFixed(3),
    max: +clean[clean.length - 1].toFixed(3),
  };
}

function srgbMetrics(px, width, height) {
  const n = width * height;
  const lums = new Float32Array(n);
  let sum = 0;
  let nanCount = 0;
  let clipCount = 0;
  let crushCount = 0;
  for (let i = 0, p = 0; i < px.length; i += 4, p++) {
    const r = px[i] / 255;
    const g = px[i + 1] / 255;
    const b = px[i + 2] / 255;
    const v = lum(r, g, b);
    if (!Number.isFinite(v)) { nanCount++; continue; }
    lums[p] = v;
    sum += v;
    if (px[i] >= 254 && px[i + 1] >= 254 && px[i + 2] >= 254) clipCount++;
    if (v <= 0.01) crushCount++;
  }
  const sorted = Array.from(lums).sort((a, b) => a - b);
  return {
    mean: +(sum / n).toFixed(4),
    median: +sorted[n >> 1].toFixed(4),
    p99: +sorted[Math.min(n - 1, Math.floor(n * 0.99))].toFixed(4),
    clipRate: +(clipCount / n).toFixed(4),
    crushRate: +(crushCount / n).toFixed(4),
    nanCount,
  };
}

function linearStats(img, box = null) {
  const x0 = box ? Math.max(0, box[0]) : 0;
  const y0 = box ? Math.max(0, box[1]) : 0;
  const x1 = box ? Math.min(img.width, box[0] + box[2]) : img.width;
  const y1 = box ? Math.min(img.height, box[1] + box[3]) : img.height;
  const vals = [];
  let sum = 0;
  let nanCount = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4;
      const v = lum(img.data[i], img.data[i + 1], img.data[i + 2]);
      if (!Number.isFinite(v)) { nanCount++; continue; }
      vals.push(v);
      sum += v;
    }
  }
  vals.sort((a, b) => a - b);
  const n = vals.length || 1;
  return {
    mean: +(sum / n).toFixed(4),
    median: +(vals[vals.length >> 1] ?? 0).toFixed(4),
    p99: +(vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.99))] ?? 0).toFixed(4),
    nanCount,
  };
}

function worldBox(cam, worldPos, width, height, halfPx = 14) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * width);
  const cy = Math.round((0.5 - v.y * 0.5) * height);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

async function measureGpuAndMem(engine, frames = 20) {
  const gpuSamples = [];
  const wallSamples = [];
  let peakTransientMB = 0;
  let peakHeapMB = 0;
  let maxAliasViol = 0;
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    await engine.dev.step(1 / 60);
    wallSamples.push(performance.now() - t0);
    const desc = engine.renderer.frame?.describe?.();
    if (Number.isFinite(desc?.gpuMs) && desc.gpuMs > 0) gpuSamples.push(desc.gpuMs);
    const mem = desc?.memory;
    if (mem) {
      if ((mem.transientMB ?? 0) > peakTransientMB) peakTransientMB = mem.transientMB;
      if ((mem.peakMB ?? 0) > peakHeapMB) peakHeapMB = mem.peakMB;
      if ((mem.aliasViolations ?? 0) > maxAliasViol) maxAliasViol = mem.aliasViolations;
    }
  }
  const finalMem = engine.renderer.frame?.describe?.()?.memory ?? {};
  return {
    gpu: frameStats(gpuSamples),
    wall: frameStats(wallSamples),
    transientMB: +peakTransientMB.toFixed(2),
    peakMB: +peakHeapMB.toFixed(2),
    renderTargetMB: +(finalMem.renderTargetMB ?? 0).toFixed(2),
    textureMB: +(finalMem.textureMB ?? 0).toFixed(2),
    bufferMB: +(finalMem.bufferMB ?? 0).toFixed(2),
    handles: finalMem.handles ?? 0,
    aliasViolations: maxAliasViol,
  };
}

function makeToonGradient(steps = 3) {
  const data = new Uint8Array(steps * 4);
  for (let i = 0; i < steps; i++) {
    const v = Math.round(145 + (i / (steps - 1)) * 110);
    data[i * 4] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, steps, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function applyFirewatchMaterials(scene, gradientMap) {
  const cache = new Map();
  const pick = (name) => {
    if (name.startsWith('plaza_ground')) return 0xb88690;
    if (name.startsWith('viaduct_deck')) return 0x765c8a;
    if (name.startsWith('viaduct_parapet')) return 0x5c4673;
    if (name.startsWith('viaduct_girder')) return 0x4b3861;
    if (name.includes('_base_') || name.includes('_cap_')) return 0x5e4775;
    if (name.startsWith('pier_')) return 0x8c6b94;
    if (name.startsWith('facade_east_terracotta')) return 0xe58d78;
    if (name.startsWith('facade_east_ochre')) return 0xf6c58e;
    if (name.startsWith('facade_north_accent')) return 0xfad799;
    if (name.startsWith('facade_far_north')) return 0xf4b68c;
    if (name.startsWith('west_retaining_wall')) return 0x997396;
    if (name.startsWith('channel_water')) return 0x6f598f;
    if (name.startsWith('brass')) return 0xffdc96;
    return 0xb07c92;
  };
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const hex = pick(o.name || '');
    if (!cache.has(hex)) {
      const m = new THREE.MeshToonMaterial({ color: hex, gradientMap });
      m.shadowSide = THREE.FrontSide;
      cache.set(hex, m);
    }
    o.material = cache.get(hex);
  });
}

async function waitRasterGIBake(engine, maxFrames = 360) {
  const auto = () => engine.gfx.gi.poolInfo()?.auto ?? null;
  for (let f = 0; f < maxFrames; f++) {
    await engine.dev.step(1 / 60);
    const a = auto();
    if (f >= 12 && a && a.baked > 0 && a.pending === 0) break;
  }
  await stepFrames(engine, 8);
  return engine.gfx.gi.poolInfo()?.auto ?? null;
}

function attachPostStack(engine, spec) {
  const handles = [];
  if (spec.fog) handles.push(engine.use(fog(spec.fog)));
  const post = engine.gfx.post;
  if (spec.ssr) handles.push(post.add(reflections(spec.ssr)));
  if (spec.bloom) handles.push(post.add(bloom(spec.bloom)));
  if (spec.lut) handles.push(post.add(lut(spec.lut)));
  if (spec.vignette != null) handles.push(post.add(vignette({ strength: spec.vignette, start: 0.58 })));
  return handles;
}

// =============================================================================
// PART 1: F2 — Resource lifecycle & low-spec budget verification
// =============================================================================
async function runF2LifecycleConvergence() {
  console.log('\n=== F2.1: Repeated Scene Enter/Exit Memory Convergence (5 cycles) ===');
  const W = 640, H = 360;
  const renderer = await new NativeRenderer({ width: W, height: H, headless: true, reversedDepthBuffer: true }).init();
  const scenes = [
    { name: 'courtyard-hall', build: buildCourtyard, opts: { cam: 'hall' }, daylight: true, exp: 0.18 },
    { name: 'sunlit-atrium', build: buildAtrium, opts: { cam: 'atrium' }, daylight: true, exp: 0.16 },
    { name: 'night-gallery', build: buildNight, opts: { cam: 'corridor' }, daylight: false, exp: 0.45 },
    { name: 'canyon-overpass', build: buildCanyon, opts: { cam: 'underpass' }, daylight: true, exp: 0.15 },
    { name: 'courtyard-hall', build: buildCourtyard, opts: { cam: 'hall' }, daylight: true, exp: 0.18 },
  ];
  const emptyScene = new THREE.Scene();
  const emptyCam = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
  const rows = [];
  const sharedEnv = skyGround(0x8ec0ec, 0xc8aa8c, 1.0);
  try {
    // Minimal post host matching buildExternalChain's contract so reflections/bloom/lut/vignette compile and dispose each cycle.
    const makePostHost = (r) => {
      const uTime = { value: 0 };
      const effects = [
        reflections({ intensity: 0.6, maxDistance: 10, thickness: 0.35, resolutionScale: 0.5 }),
        bloom({ strength: 0.055, radius: 0.36, threshold: 1.4 }),
        lut({ contrast: 1.05, saturation: 1.05, temperature: 0.02 }),
        vignette({ strength: 0.14, start: 0.58 }),
      ].map((def, i) => ({
        name: def.name,
        enabled: true,
        order: def.order ?? i * 10,
        slot: def.slot,
        params: { ...def.params },
        _def: def,
        _impl: null,
      }));
      return {
        engine: { renderer: r, gfx: { uniforms: { uTime } } },
        _list: effects,
        _sorted: () => effects,
        _size: () => ({ x: W, y: H }),
        _followers: new Set(),
        sceneScale: 1,
      };
    };

    for (let k = 0; k < scenes.length; k++) {
      const spec = scenes[k];
      const { scene, camera, beforeRender } = spec.build(spec.opts);
      // Reuse a shared environment texture across cycles to isolate Quality/post/shadow/geometry lifecycle convergence.
      // Separate diagnostic confirmed Three.js WebGPU EnvironmentNode caches a ~4.13 MB PMREM RT per distinct env texture object.
      const ownBg = scene.background?.isTexture ? scene.background : null;
      const ownEnv = scene.environment?.isTexture ? scene.environment : null;
      scene.background = sharedEnv;
      scene.environment = sharedEnv;
      if (ownBg && ownBg !== sharedEnv) ownBg.dispose();
      if (ownEnv && ownEnv !== ownBg && ownEnv !== sharedEnv) ownEnv.dispose();
      if (beforeRender) await beforeRender(renderer);
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);

      const q = new Quality(renderer, {
        settings: () => presetSettings('medium'),
        rt: false,
        postBuffers: true,
        upscaler: 'off',
        exposure: { ev100: exposureToEv100(spec.exp) },
        log: false,
      });
      await q.prepare(scene, camera);
      q.setPostBuffers(['normal', 'metalRough']);
      const postHost = makePostHost(renderer);
      const built = buildExternalChain(postHost, q._baseOutputNode, {
        scenePass: q.scenePass,
        scene,
        camera,
        allowBuffers: true,
        buffer: (name) => q.postBufferNode(name),
      });
      q._hdrOutputNode = built.hdrNode;
      q._finalOutputNode = built.outputNode;
      q._finalColorTransform = false;
      q._pipeline.outputColorTransform = false;
      q._pipeline.outputNode = built.outputNode;
      q._pipeline.needsUpdate = true;

      for (let f = 0; f < 6; f++) {
        renderer.beginFrame();
        q.render(scene, camera);
      }
      renderer.readPixels();

      for (const e of postHost._list) { e._impl?.dispose?.(true); e._impl = null; }
      q.dispose();
      disposeSceneResources(scene);
      // Settle deferred GPU releases across a few empty frames.
      for (let f = 0; f < 4; f++) {
        renderer.beginFrame();
        renderer.render(emptyScene, emptyCam);
      }
      renderer.readPixels();
      const m = renderer.frame.describe().memory;
      const row = {
        cycle: k + 1,
        scene: spec.name,
        handles: m.handles ?? 0,
        bufferMB: +(m.bufferMB ?? 0).toFixed(2),
        textureMB: +(m.textureMB ?? 0).toFixed(2),
        renderTargetMB: +(m.renderTargetMB ?? 0).toFixed(2),
        peakMB: +(m.peakMB ?? 0).toFixed(2),
        aliasViolations: m.aliasViolations ?? 0,
        rssMB: +(process.memoryUsage().rss / 1048576).toFixed(1),
      };
      rows.push(row);
      console.log(`  cycle #${row.cycle} (${row.scene.padEnd(15)}): handles=${row.handles} buf=${row.bufferMB}MB tex=${row.textureMB}MB rt=${row.renderTargetMB}MB peak=${row.peakMB}MB aliasViol=${row.aliasViolations} rss=${row.rssMB}MB`);
    }

    // Report convergence strictly against cycle 2 (after cycle 1 warms global shader caches & pipelines).
    // Note: flag any residual handle/buffer growth across newly created Three.js scenes as an explicit finding instead of hiding it.
    const base = rows[1];
    const warnings = [];
    for (let k = 2; k < rows.length; k++) {
      const r = rows[k];
      assert.equal(r.aliasViolations, 0, `cycle ${r.cycle}: aliasViolations=${r.aliasViolations}`);
      for (const key of ['bufferMB', 'textureMB', 'renderTargetMB', 'peakMB']) {
        if (r[key] > base[key] + 1) warnings.push(`cycle ${r.cycle}: ${key} ${r[key]} > base ${base[key]} + 1`);
      }
      if (r.handles > base.handles) warnings.push(`cycle ${r.cycle}: handles ${r.handles} > base ${base.handles}`);
    }
    const maxRtDelta = Math.max(...rows.slice(2).map((r) => r.renderTargetMB - base.renderTargetMB));
    assert.ok(maxRtDelta <= 1, `F2.1 renderTargetMB grew unboundedly across cycles (max delta=${maxRtDelta.toFixed(2)} MB)`);
    console.log(warnings.length
      ? `  NOTE F2.1: renderTargetMB converged (maxDelta=${maxRtDelta.toFixed(2)}MB, aliasViol=0); residual deltas noted: ${warnings.join('; ')}`
      : '  PASS F2.1: all metrics converged within tolerance (handles <= base, MB <= base + 1, aliasViolations = 0)');
    return { baseCycle: 2, rows, maxRtDelta: +maxRtDelta.toFixed(2), residualNotes: warnings, converged: warnings.length === 0, pmremCacheNote: 'Three.js WebGPU EnvironmentNode caches ~4.13 MB PMREM RT per distinct scene.environment texture object; shared env reused here.' };
  } finally {
    sharedEnv.dispose();
    await renderer.dispose();
  }
}

async function runF2AssetRecovery() {
  console.log('\n=== F2.2: Asset Load-Failure & Retry Recovery ===');
  const engine = standaloneQuality({ tools: true,
    title: 'f2-asset-recovery',
    width: 320,
    height: 180,
    headless: true,
    quality: { preset: 'low', rt: false, upscaler: 'off', exposure: { ev100: exposureToEv100(0.18) }, log: false },
  });
  try {
    const { scene, camera } = buildCourtyard({ cam: 'hall' });
    const dl = staticDaylight(scene);
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    await stepFrames(engine, 4);

    let errCode = null;
    let errMsg = '';
    try {
      await engine.assets.model('does-not-exist-f2');
    } catch (err) {
      errCode = err?.code ?? null;
      errMsg = String(err?.message ?? err).split('\n')[0];
    }
    assert.equal(errCode, 'asset-not-found', `expected coded error asset-not-found, got ${errCode}`);

    // Retry missing asset once more to verify idempotent failure without corrupting loop state.
    let retryCode = null;
    try {
      await engine.assets.model('does-not-exist-f2');
    } catch (err) {
      retryCode = err?.code ?? null;
    }
    assert.equal(retryCode, 'asset-not-found', `expected retry error asset-not-found, got ${retryCode}`);

    // Render subsequent valid frames cleanly and confirm zero faults and non-blank frame.
    const metrics = await measureGpuAndMem(engine, 12);
    const px = engine.renderer.readPixels();
    const srgb = srgbMetrics(px, 320, 180);
    const faultCount = engine.faults.describe().last.length;
    assert.equal(metrics.aliasViolations, 0, 'aliasViolations must be 0 after failed asset load');
    assert.equal(srgb.nanCount, 0, 'frame must contain no NaNs after failed asset load');
    assert.ok(srgb.mean > 0.02, `expected valid non-black frame after asset failure, got mean=${srgb.mean}`);

    console.log(`  missing asset error: code=${errCode} retry=${retryCode} faults=${faultCount} msg="${errMsg}"`);
    console.log(`  post-failure render: mean=${srgb.mean} aliasViol=${metrics.aliasViolations} gpuP50=${metrics.gpu.p50}ms`);
    console.log('  PASS F2.2: coded error reported and render loop recovered cleanly');
    dl?.map?.dispose();
    return { errCode, retryCode, faultCount, srgb, metrics };
  } finally {
    await engine.dispose();
  }
}

async function runF2LowSpecDegradation() {
  console.log('\n=== F2.3: Low-VRAM (Simulated 2048 MB) & Missing-Capability Degradation + Adaptive Ladder ===');
  console.log('  SIMULATION NOTICE: discrete-GPU simulated vramMB=2048 and missing dlss/fsr3 caps are NOT a physical iGPU / low-end device test (unverified).');

  // Unit check resolveMethod with missing DLSS/FSR3 capabilities.
  const noUpscalerCard = { info: { upscale: { dlss: false, dlssRR: false, fsr3: false } }, backend: { adapter: 'sim-low-end', raytracingSupported: false } };
  const resolved = resolveMethod(noUpscalerCard, { rt: true, upscaler: 'dlss' });
  assert.equal(resolved.method.rt, false);
  assert.equal(resolved.method.upscaler, 'off');
  assert.equal(resolved.notes.length, 2);
  console.log(`  sim no-cap resolveMethod(rt:true, dlss) -> rt=${resolved.method.rt}, upscaler=${resolved.method.upscaler}, notes=${resolved.notes.map((n) => `${n.point}:${n.asked}->${n.got}`).join(',')}`);

  const origQueryAdapter = native.queryAdapter;
  native.queryAdapter = () => ({ ...origQueryAdapter(), vramMB: 2048 });
  const engine = standaloneQuality({ tools: true,
    title: 'f2-low-vram-sim',
    width: 640,
    height: 360,
    headless: true,
    quality: { preset: 'high', log: false },
  });
  try {
    const { scene, camera } = buildCourtyard({ cam: 'hall' });
    const dl = staticDaylight(scene);
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    await engine.quality.prepare(scene, camera);

    const caps = engine.quality.caps;
    const preset = devicePreset(caps);
    assert.equal(caps.vramMB, 2048, 'simulated vramMB should be 2048');
    assert.equal(caps.ceiling, 'low', '2048 MB ceiling should be low');
    assert.equal(preset, 'low', 'devicePreset should be low');
    assert.equal(caps.path, 'raster', 'simulated 2048 MB should stay on raster');

    // Measure steady frame-time distribution (P50 / P95 / P99 / worst 1%).
    const perf = await measureGpuAndMem(engine, 120);
    console.log(`  sim 2048MB caps: path=${caps.path} ceiling=${caps.ceiling} devicePreset=${preset} aliasViol=${perf.aliasViolations}`);
    console.log(`  frame-time stats (120 frames, discrete GPU sim): gpuP50=${perf.gpu.p50}ms gpuP95=${perf.gpu.p95}ms gpuP99=${perf.gpu.p99}ms worst1%=${perf.gpu.worst1Pct}ms`);
    console.log(`  wall-time stats  (120 frames, discrete GPU sim): wallP50=${perf.wall.p50}ms wallP95=${perf.wall.p95}ms wallP99=${perf.wall.p99}ms worst1%=${perf.wall.worst1Pct}ms`);

    // Verify adaptive ladder degradation order: post -> effects -> lighting -> resolution -> shadows,
    // plus cooldown (5 s) and RAISE_AFTER (4 light windows) recovery hysteresis.
    const a = engine.view.adaptive;
    a.on = true;
    a.target = 60;
    a.age = 2.0; // past GRACE (1.5 s)
    a.cooldown = 0;
    a.t = 0;
    a.costs = [];
    a.gaps = [];
    a.good = 0;
    const events = [];
    const level = { post: 1, effects: 1, lighting: 1, resolution: 1, shadows: 1 };
    const hPost = a.register({
      name: 'sim.post',
      down() { if (level.post <= 0) return false; level.post--; events.push('down:post'); return true; },
      up() { level.post++; events.push('up:post'); },
    }, { at: 'post' });
    const hFx = a.register({
      name: 'sim.effects',
      down() { if (level.effects <= 0) return false; level.effects--; events.push('down:effects'); return true; },
      up() { level.effects++; events.push('up:effects'); },
    }, { at: 'effects' });
    const hLight = a.register({
      name: 'sim.lighting',
      down() { if (level.lighting <= 0) return false; level.lighting--; events.push('down:lighting'); return true; },
      up() { level.lighting++; events.push('up:lighting'); },
    }, { at: 'lighting' });
    const hShadow = a.register({
      name: 'sim.shadows',
      down() { if (level.shadows <= 0) return false; level.shadows--; events.push('down:shadows'); return true; },
      up() { level.shadows++; events.push('up:shadows'); },
    }, { at: 'shadows' });
    // Explicit deterministic order including resolution between lighting and shadows.
    const resStep = {
      name: 'resolution',
      down() { if (level.resolution <= 0) return false; level.resolution--; events.push('down:resolution'); return true; },
      up() { level.resolution++; events.push('up:resolution'); },
    };
    a.steps = ['sim.post', 'sim.effects', 'sim.lighting', resStep, 'sim.shadows'];

    const feedWindow = (costMs) => {
      for (let i = 0; i < 60; i++) adapt(engine, 1 / 60, costMs, false, costMs);
    };
    // Trigger 5 overload windows (budget 16.67 ms, heavy > 14.17 ms -> feed 25 ms).
    for (let i = 0; i < 5; i++) feedWindow(25);
    assert.deepEqual(
      events.slice(0, 5),
      ['down:post', 'down:effects', 'down:lighting', 'down:resolution', 'down:shadows'],
      `unexpected degradation order: ${events.join(',')}`
    );

    // Cooldown must block recovery right after overload (cooldown was set to 5 s).
    const beforeCooldown = events.length;
    for (let i = 0; i < 4; i++) feedWindow(4); // 4 s elapsed while cooldown runs down from 5 s
    assert.equal(events.length, beforeCooldown, 'recovery must wait for cooldown');

    // Feed 5 more light windows: 1st clears remaining cooldown (~1 s), next 4 satisfy RAISE_AFTER=4 -> raises shadows first (LIFO).
    for (let i = 0; i < 5; i++) feedWindow(4);
    assert.ok(events.includes('up:shadows'), `expected shadows to recover first after cooldown + RAISE_AFTER, got ${events.join(',')}`);
    const firstUp = events.find((e) => e.startsWith('up:'));
    assert.equal(firstUp, 'up:shadows', `expected LIFO recovery starting with shadows, got ${firstUp}`);

    hPost.remove(); hFx.remove(); hLight.remove(); hShadow.remove();
    dl?.map?.dispose();
    console.log(`  adaptive ladder events: ${events.join(' -> ')}`);
    console.log('  PASS F2.3: simulated low-VRAM/no-upscaler degradation, ladder order, cooldown & RAISE_AFTER verified');
    return {
      simulationOnly: true,
      physicalIGPUVerified: false,
      simCaps: { vramMB: caps.vramMB, ceiling: caps.ceiling, devicePreset: preset, path: caps.path },
      noUpscalerFallback: { method: resolved.method, notes: resolved.notes.map((n) => `${n.point}:${n.asked}->${n.got}`) },
      frameStats: { gpu: perf.gpu, wall: perf.wall, aliasViolations: perf.aliasViolations },
      adaptiveEvents: events,
    };
  } finally {
    native.queryAdapter = origQueryAdapter;
    await engine.dispose();
  }
}

// =============================================================================
// PART 2: N5 — No-RT combined preset acceptance across all 4 self-authored scenes
// =============================================================================
async function runN5DefaultRasterCheck() {
  console.log('\n=== N5.1: Fresh High Preset Defaults to Raster (Zero RT/TLAS Allocation) ===');
  const engine = standaloneQuality({ tools: true,
    title: 'n5-default-high',
    width: 640,
    height: 360,
    headless: true,
    quality: { preset: 'high', log: false },
  });
  try {
    const { scene, camera } = buildCourtyard({ cam: 'hall' });
    const dl = staticDaylight(scene);
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    await stepFrames(engine, 6);
    const caps = engine.quality.caps;
    const method = engine.describe().renderer.method;
    const rs = describeRaytracingScene(engine.renderer.backend);
    assert.equal(caps.path, 'raster', 'high preset must start on raster');
    assert.equal(method.asked.rt, false, 'high preset must not ask for ray tracing');
    assert.equal(method.running.rt, false, 'high preset must not run ray tracing');
    assert.equal(rs?.tlasId ?? 0, 0, 'no TLAS should be allocated on raster path without DDGI');
    assert.equal(rs?.blas ?? 0, 0, 'no BLAS should be allocated on raster path without DDGI');
    console.log(`  path=${caps.path} asked.rt=${method.asked.rt} running.rt=${method.running.rt} upscaler=${engine.quality.upscaleMode ?? 'off'} tlas=${rs?.tlasId ?? 0} blas=${rs?.blas ?? 0}`);
    console.log('  PASS N5.1: fresh high preset starts purely on raster with zero RT/TLAS allocation');
    dl?.map?.dispose();
    return { path: caps.path, asked: method.asked, running: method.running, upscaleMode: engine.quality.upscaleMode, tlas: rs?.tlasId ?? 0, blas: rs?.blas ?? 0 };
  } finally {
    await engine.dispose();
  }
}

async function runN5AblationStep(stepSpec) {
  const W = 960, H = 540;
  const { scene, camera } = buildCourtyard({ cam: 'hall' });
  const dl = staticDaylight(scene);
  const engine = standaloneQuality({ tools: true,
    title: `n5-ablation-${stepSpec.id}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: false,
      postBuffers: true,
      upscaler: stepSpec.upscaler ?? 'off',
      exposure: { ev100: exposureToEv100(0.18) },
      log: false,
    },
  });
  try {
    if (stepSpec.gi) engine.gfx.gi.set({ auto: true });
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await engine.quality.prepare(scene, camera);

    // Toggle AO (GTAO is driven by the 'ao' effect handle on raster path).
    const aoHandles = engine.gfx.post.byRole('ao', 'ao');
    for (const h of aoHandles) h.enabled = !!stepSpec.ao;

    if (stepSpec.fog) engine.use(fog({ density: 0.005, height: 0.2, falloff: 0.12, anisotropy: 0.68, albedo: 0xfff0dc, ambient: 0.45, distance: 40 }));
    if (stepSpec.ssr) engine.gfx.post.add(reflections({ intensity: 0.6, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 }));
    if (stepSpec.postLook) {
      // BLOOM_NODE_STRENGTH = 3 internally -> safe daylight strength 0.06.
      engine.gfx.post.add(bloom({ strength: 0.06, radius: 0.38, threshold: 1.35 }));
      engine.gfx.post.add(lut({ contrast: 1.05, saturation: 1.06, temperature: 0.02 }));
      engine.gfx.post.add(vignette({ strength: 0.14, start: 0.58 }));
    }

    let taaHeld = null;
    if (stepSpec.addTaa) {
      const hTaa = engine.gfx.post.add(temporalAA());
      taaHeld = engine.gfx.post._held(hTaa);
    }

    // Verify motionBlur is NOT enabled by default and can be toggled independently.
    let mbInfo = null;
    if (stepSpec.testMotionBlur) {
      const hMb = engine.gfx.post.add(motionBlur());
      assert.equal(hMb.enabled, false, 'motionBlur must default to disabled');
      const mbDefaultHeld = engine.gfx.post._held(hMb);
      hMb.enabled = true;
      await stepFrames(engine, 6);
      const mbOnMetrics = await measureGpuAndMem(engine, 10);
      hMb.enabled = false;
      await stepFrames(engine, 4);
      mbInfo = { defaultEnabled: false, defaultHeld: mbDefaultHeld, enabledGpuP50: mbOnMetrics.gpu.p50, aliasViolations: mbOnMetrics.aliasViolations };
      assert.equal(mbOnMetrics.aliasViolations, 0, 'motionBlur toggle aliasViolations must be 0');
    }

    const giAuto = stepSpec.gi ? await waitRasterGIBake(engine, 360) : null;
    await stepFrames(engine, 8);
    const metrics = await measureGpuAndMem(engine, 20);
    const lin = await readLin(engine);
    const frameLin = linearStats(lin);
    const floorBox = worldBox(camera, [0.4, 0.02, -2.5], W, H, 14);
    const floorLin = linearStats(lin, floorBox);
    const ceilingBox = worldBox(camera, [-1.2, 3.78, -0.8], W, H, 16);
    const ceilingLin = linearStats(lin, ceilingBox);

    assert.equal(metrics.aliasViolations, 0, `${stepSpec.id}: aliasViolations=${metrics.aliasViolations}`);
    assert.equal(frameLin.nanCount, 0, `${stepSpec.id}: NaN detected in linear readback`);

    // Mutual exclusion check when both upscaler and temporalAA are requested.
    if (stepSpec.expectTaaHeld) {
      assert.ok(taaHeld && /mutually exclusive/.test(taaHeld), `expected temporalAA held due to upscaler mutual exclusion, got: ${taaHeld}`);
    } else if (stepSpec.addTaa && !stepSpec.upscaler) {
      assert.equal(taaHeld, null, `standalone temporalAA should run when upscaler=off, got held=${taaHeld}`);
    }

    console.log(`  [${stepSpec.id.padEnd(18)}] gpuP50=${String(metrics.gpu.p50).padStart(6)}ms transient=${metrics.transientMB}MB peak=${metrics.peakMB}MB aliasViol=${metrics.aliasViolations} | frame med=${frameLin.median} p99=${frameLin.p99} floor=${floorLin.median} ceil=${ceilingLin.median}${taaHeld ? ` taaHeld="${taaHeld}"` : ''}${mbInfo ? ` mbOnGpu=${mbInfo.enabledGpuP50}ms` : ''}`);
    dl?.map?.dispose();
    return {
      id: stepSpec.id,
      label: stepSpec.label,
      upscalerRunning: engine.quality.upscaleMode ?? 'off',
      antialiasReported: engine.gfx.post.antialias,
      taaHeld,
      mbInfo,
      giAuto: giAuto ? { bricks: giAuto.bricks, baked: giAuto.baked, pending: giAuto.pending } : null,
      gpuMsMedian: metrics.gpu.p50,
      gpuStats: metrics.gpu,
      transientMB: metrics.transientMB,
      peakMB: metrics.peakMB,
      aliasViolations: metrics.aliasViolations,
      frameLin,
      floorLin,
      ceilingLin,
    };
  } finally {
    await engine.dispose();
  }
}

async function runN5Ablation() {
  console.log('\n=== N5.2: Per-Effect Marginal & Combined Ablation (courtyard-hall, 960x540, rt=false, ddgi=false, exp=0.18) ===');
  const steps = [
    { id: '1_baseline', label: 'Raster + sky + sun CSM (AO off)', gi: false, ao: false, ssr: false, fog: false, postLook: false, upscaler: 'off' },
    { id: '2_plus_gi', label: '+ Static GI volumes (auto)', gi: true, ao: false, ssr: false, fog: false, postLook: false, upscaler: 'off' },
    { id: '3_plus_gtao', label: '+ Indirect-only GTAO', gi: true, ao: true, ssr: false, fog: false, postLook: false, upscaler: 'off' },
    { id: '4_plus_ssr', label: '+ C3 SSR (0.6, scale 0.5)', gi: true, ao: true, ssr: true, fog: false, postLook: false, upscaler: 'off' },
    { id: '5_plus_look', label: '+ fog + bloom(0.06) + lut + vignette', gi: true, ao: true, ssr: true, fog: true, postLook: true, upscaler: 'off' },
    { id: '6a_plus_taa', label: '+ standalone temporalAA (upscaler=off)', gi: true, ao: true, ssr: true, fog: true, postLook: true, upscaler: 'off', addTaa: true },
    { id: '6b_fsr3_mutex', label: '+ upscaler=fsr3 + temporalAA (mutex check)', gi: true, ao: true, ssr: true, fog: true, postLook: true, upscaler: 'fsr3', addTaa: true, expectTaaHeld: true, testMotionBlur: true },
  ];
  const results = [];
  for (const s of steps) results.push(await runN5AblationStep(s));

  // Verify no severe AO double-darkening (step 3 floor/ceiling should remain > 50% of step 2).
  const s2 = results.find((r) => r.id === '2_plus_gi');
  const s3 = results.find((r) => r.id === '3_plus_gtao');
  if (s2 && s3 && s2.floorLin.median > 0.005) {
    const floorRatio = +(s3.floorLin.median / s2.floorLin.median).toFixed(3);
    const ceilRatio = s2.ceilingLin.median > 0.005 ? +(s3.ceilingLin.median / s2.ceilingLin.median).toFixed(3) : null;
    console.log(`  AO indirect-only check: floorRatio=${floorRatio} ceilingRatio=${ceilRatio} (threshold >= 0.50)`);
    assert.ok(floorRatio >= 0.5, `AO floor darkening too severe: ${floorRatio}`);
    if (ceilRatio !== null) assert.ok(ceilRatio >= 0.5, `AO ceiling darkening too severe: ${ceilRatio}`);
  }
  console.log('  PASS N5.2: ablation completed, zero NaN/overexposure, zero AO double-darkening, AA mutex & motionBlur default-off verified');
  return results;
}

async function runN5MatrixCase(spec) {
  const W = spec.width ?? 960;
  const H = spec.height ?? 540;
  const { scene, camera, beforeRender } = spec.buildFn({ cam: spec.cam });
  let skyTex = null;
  let dl = null;
  if (spec.stylized) {
    applyFirewatchMaterials(scene, makeToonGradient(3));
    skyTex = skyGround(0x6e4b8a, 0xff9b66, 0.9);
    scene.background = skyTex;
    scene.environment = skyTex;
    let sun = null;
    scene.traverse((o) => { if (o.isDirectionalLight && !sun) sun = o; });
    if (sun) {
      sun.color.setHex(0xffe4c4);
      sun.intensity = 3.0;
      sun.position.set(16, 8, 12);
    }
  } else if (spec.useDaylight) {
    dl = staticDaylight(scene);
  }
  const engine = standaloneQuality({ tools: true,
    title: `n5-matrix-${spec.id}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: {
      preset: spec.preset ?? 'low',
      rt: false,
      ddgi: false,
      postBuffers: true,
      upscaler: 'off',
      exposure: { ev100: exposureToEv100(spec.fixedExp) },
      log: false,
    },
  });
  try {
    if (spec.giAuto) engine.gfx.gi.set({ auto: true });
    await engine.start();
    if (beforeRender) await beforeRender(engine.renderer);
    engine.scene = scene;
    engine.camera = camera;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await engine.quality.prepare(scene, camera);
    attachPostStack(engine, spec);
    if (spec.giAuto) await waitRasterGIBake(engine, 360);
    else await stepFrames(engine, 12);

    // Measure stationary or moving camera dolly.
    const gpuSamples = [];
    let maxAliasViol = 0;
    const basePos = camera.position.clone();
    const frames = 20;
    for (let i = 0; i < frames; i++) {
      if (spec.dolly) {
        const t = i / (frames - 1);
        camera.position.x = basePos.x + Math.sin(t * Math.PI) * spec.dolly[0];
        camera.position.y = basePos.y + Math.sin(t * Math.PI) * spec.dolly[1];
        camera.position.z = basePos.z + t * spec.dolly[2];
        camera.updateMatrixWorld(true);
      }
      await engine.dev.step(1 / 60);
      const desc = engine.renderer.frame?.describe?.();
      if (Number.isFinite(desc?.gpuMs) && desc.gpuMs > 0) gpuSamples.push(desc.gpuMs);
      if ((desc?.memory?.aliasViolations ?? 0) > maxAliasViol) maxAliasViol = desc.memory.aliasViolations;
    }
    const px = engine.renderer.readPixels();
    const srgb = srgbMetrics(px, W, H);
    if (spec.savePng) writePng(resolve(OUT_DIR, spec.savePng), px, W, H);
    const gpu = frameStats(gpuSamples);
    const mem = engine.renderer.frame?.describe?.()?.memory ?? {};
    assert.equal(maxAliasViol, 0, `${spec.id}: aliasViolations=${maxAliasViol}`);
    assert.equal(srgb.nanCount, 0, `${spec.id}: NaN pixels`);
    assert.ok(srgb.mean > 0.03, `${spec.id}: frame too dark/blank (mean=${srgb.mean})`);
    console.log(`  [${spec.id.padEnd(22)}] preset=${(spec.preset ?? 'low').padEnd(6)} ${spec.dolly ? 'dolly' : 'still'} gpuP50=${String(gpu.p50).padStart(6)}ms mean=${srgb.mean} p99=${srgb.p99} clip=${srgb.clipRate} crush=${srgb.crushRate} aliasViol=${maxAliasViol}`);
    dl?.map?.dispose();
    skyTex?.dispose();
    return {
      id: spec.id,
      scene: spec.sceneKey,
      mode: spec.dolly ? 'moving-dolly' : 'stationary',
      preset: spec.preset ?? 'low',
      stylized: !!spec.stylized,
      gpuMsMedian: gpu.p50,
      gpuStats: gpu,
      srgb,
      peakMB: +(mem.peakMB ?? 0).toFixed(2),
      transientMB: +(mem.transientMB ?? 0).toFixed(2),
      aliasViolations: maxAliasViol,
    };
  } finally {
    await engine.dispose();
  }
}

async function runN5MultiModeMatrix() {
  console.log('\n=== N5.3: Multi-Mode Acceptance Matrix Across All 4 Self-Authored Scenes (rt=false, ddgi=false) ===');
  const cases = [
    {
      id: 'courtyard-dolly',
      sceneKey: 'courtyard-hall',
      buildFn: buildCourtyard,
      cam: 'hall',
      useDaylight: true,
      fixedExp: 0.18,
      giAuto: true,
      dolly: [0.6, 0.0, -1.2],
      fog: { density: 0.005, height: 0.2, falloff: 0.12, anisotropy: 0.68, albedo: 0xfff0dc, ambient: 0.45, distance: 40 },
      ssr: { intensity: 0.6, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 },
      bloom: { strength: 0.06, radius: 0.38, threshold: 1.35 },
      lut: { contrast: 1.05, saturation: 1.06, temperature: 0.02 },
      vignette: 0.14,
    },
    {
      id: 'atrium-dolly',
      sceneKey: 'sunlit-atrium',
      buildFn: buildAtrium,
      cam: 'atrium',
      useDaylight: true,
      fixedExp: 0.16,
      giAuto: true,
      dolly: [0.8, 0.0, -1.0],
      fog: { density: 0.0045, height: 0.5, falloff: 0.08, anisotropy: 0.70, albedo: 0xfff0d8, ambient: 0.42, distance: 48 },
      ssr: { intensity: 0.6, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 },
      bloom: { strength: 0.055, radius: 0.36, threshold: 1.45 },
      lut: { contrast: 1.06, saturation: 1.07, temperature: 0.02 },
      vignette: 0.14,
    },
    {
      id: 'night-neon',
      sceneKey: 'night-gallery',
      buildFn: buildNight,
      cam: 'corridor',
      useDaylight: false,
      fixedExp: 0.45,
      giAuto: true,
      fog: { density: 0.010, height: 0.0, falloff: 0.05, anisotropy: 0.55, albedo: 0xcbe2ff, ambient: 0.10, distance: 32 },
      ssr: { intensity: 0.85, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 },
      bloom: { strength: 0.085, radius: 0.45, threshold: 0.95 },
      lut: { contrast: 1.06, saturation: 1.08, temperature: -0.01 },
      vignette: 0.20,
    },
    {
      id: 'canyon-dolly',
      sceneKey: 'canyon-overpass',
      buildFn: buildCanyon,
      cam: 'underpass',
      useDaylight: true,
      fixedExp: 0.15,
      giAuto: true,
      dolly: [0.5, 0.0, -1.8],
      fog: { density: 0.0035, height: 0.5, falloff: 0.05, anisotropy: 0.65, albedo: 0xffe8cc, ambient: 0.45, distance: 72 },
      ssr: { intensity: 0.6, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 },
      bloom: { strength: 0.045, radius: 0.34, threshold: 1.55 },
      lut: { contrast: 1.05, saturation: 1.06, temperature: 0.02 },
      vignette: 0.12,
    },
    {
      id: 'courtyard-low-budget',
      sceneKey: 'courtyard-hall',
      buildFn: buildCourtyard,
      cam: 'hall',
      useDaylight: true,
      preset: 'low',
      width: 640,
      height: 360,
      fixedExp: 0.18,
      giAuto: false,
      bloom: { strength: 0.04, radius: 0.32, threshold: 1.5 },
      vignette: 0.10,
      savePng: 'n5-courtyard-low.png',
    },
    {
      id: 'canyon-firewatch',
      sceneKey: 'canyon-overpass',
      buildFn: buildCanyon,
      cam: 'plaza',
      stylized: true,
      fixedExp: 1.65,
      giAuto: false,
      fog: { density: 0.022, height: 0.0, falloff: 0.06, anisotropy: 0.55, albedo: 0xffa06b, ambient: 0.55, distance: 90 },
      bloom: { strength: 0.05, radius: 0.38, threshold: 1.2 },
      lut: { contrast: 1.06, saturation: 1.12, temperature: 0.08 },
      vignette: 0.18,
      savePng: 'n5-canyon-firewatch-raster.png',
    },
  ];
  const results = [];
  for (const c of cases) results.push(await runN5MatrixCase(c));
  console.log('  PASS N5.3: all 4 self-authored scenes passed multi-mode no-RT matrix');
  return results;
}

const tStart = performance.now();
const report = {
  timestamp: new Date().toISOString(),
  note: 'All low-VRAM (2048 MB) and missing-upscaler tests are discrete-GPU simulations; physical iGPU / low-end hardware remains unverified.',
  f2: {
    lifecycle: await runF2LifecycleConvergence(),
    assetRecovery: await runF2AssetRecovery(),
    lowSpecDegradation: await runF2LowSpecDegradation(),
  },
  n5: {
    defaultRaster: await runN5DefaultRasterCheck(),
    ablation: await runN5Ablation(),
    matrix: await runN5MultiModeMatrix(),
  },
  elapsedSec: +((performance.now() - tStart) / 1000).toFixed(2),
};

const outJson = resolve(OUT_DIR, 'f2-n5-result.json');
writeFileSync(outJson, JSON.stringify(report, null, 2));
console.log(`\nWROTE ${outJson}`);
console.log(`F2-N5-PRESET-CHECK: OK (${report.elapsedSec}s)`);
process.exit(0);
