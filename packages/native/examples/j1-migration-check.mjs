#!/usr/bin/env node
// J1 verification suite: integration migration & legacy path exit checks.
// Covers:
//   1. Legacy game compatibility (plain createEngine with quality: 'high', no rt/ddgi/postBuffers opts)
//   2. Explicit overrides & delegation (DDGI + C3 SSR + standalone TAA; FSR3 vs TAA _held mutual exclusion; explicit rt: true -> rays -> raster switch & dispose)
//   3. Deterministic 30-frame camera + moving prop parity on canyon-overpass across:
//      (a) default raster (rt: false, ddgi: false, batching: true)
//      (b) ddgi (rt: false, ddgi: true, batching: true)
//      (c) batching: false (verifies batching: true vs false parity)
//      (d) child process with THREEDOG_NATIVE_ALIAS=off (verifies aliasMode === 'off' parity)
// Uses ONLY self-authored scenes (courtyard-hall.js, canyon-overpass.js) and pure procedural geometry.
// Strictly serial GPU execution. English-only comments.
await import('../src/register.js');
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { describeRaytracingScene } = await import('../src/raytracing.js');
const { reflections, temporalAA } = await import('../../post-effects/threeNodes.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const nativeRoot = resolve(__dirname, '..');
const outDir = resolve(nativeRoot, 'out');
const outJsonPath = resolve(outDir, 'j1-migration-result.json');
const aliasFramePath = resolve(outDir, 'j1-alias-off.rgba');

const W = 640;
const H = 360;
const EV100 = exposureToEv100(0.22);
const PARITY_FRAMES = 30;

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await engine.dev.step(1 / 60);
}

async function waitSettled(engine) {
  for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) {
    await engine.dev.step(1 / 60);
  }
  await stepFrames(engine, 2);
}

function pixelSummary(rgba) {
  let sum = 0;
  let nonFinite = 0;
  const pxCount = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      nonFinite++;
      continue;
    }
    sum += lum(r, g, b) / 255;
  }
  return {
    meanLum: Number((sum / Math.max(1, pxCount)).toFixed(4)),
    nonFinite,
    blank: (sum / Math.max(1, pxCount)) <= 0.01,
  };
}

function comparePixels(a, b) {
  let maxDiff = 0;
  let sumAbs = 0;
  let diffPixels = 0;
  const pxCount = Math.min(a.length, b.length) / 4;
  for (let i = 0; i < pxCount * 4; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    const m = Math.max(dr, dg, db);
    if (m > 0) diffPixels++;
    if (m > maxDiff) maxDiff = m;
    sumAbs += dr + dg + db;
  }
  return {
    diffPixels,
    diffPct: Number(((diffPixels / Math.max(1, pxCount)) * 100).toFixed(4)),
    maxDiff,
    meanAbsDiff: Number((sumAbs / Math.max(1, pxCount * 3)).toFixed(4)),
  };
}

function readMemSnapshot(engine) {
  const fd = engine.renderer.frame.describe();
  const m = fd.memory ?? {};
  const rs = describeRaytracingScene(engine.renderer.backend);
  return {
    aliasMode: m.aliasMode ?? 'unknown',
    aliasViolations: m.aliasViolations ?? 0,
    handles: m.handles ?? 0,
    bufferMB: m.bufferMB ?? 0,
    textureMB: m.textureMB ?? 0,
    renderTargetMB: m.renderTargetMB ?? 0,
    dlssViewports: m.dlssViewports ?? 0,
    fsr3Contexts: m.fsr3Contexts ?? 0,
    blas: rs?.blas ?? 0,
    tlas: rs?.tlasId ? 1 : 0,
    gpuMs: typeof fd.gpuMs === 'number' && Number.isFinite(fd.gpuMs) ? Number(fd.gpuMs.toFixed(3)) : null,
  };
}

async function setupCanyonParityScene(engine) {
  const { build } = await import(pathToFileURL(resolve(nativeRoot, 'scene/canyon-overpass.js')));
  const built = build({ cam: 'underpass' });
  const { scene: builtScene, camera } = built;

  // Reparent scene objects into engine.scene so engine.gfx.batching tracks them identically.
  engine.scene.background = builtScene.background;
  engine.scene.environment = builtScene.environment;
  if (builtScene.userData?.sunAngularSize !== undefined) {
    engine.scene.userData.sunAngularSize = builtScene.userData.sunAngularSize;
  }
  while (builtScene.children.length) {
    engine.scene.add(builtScene.children[0]);
  }

  // Add deterministic moving prop and identical static props for batching parity.
  const mover = new THREE.Mesh(
    new THREE.BoxGeometry(0.9, 0.9, 0.9),
    new THREE.MeshStandardMaterial({ color: 0xd95338, roughness: 0.45, metalness: 0.1 }),
  );
  mover.name = 'j1_mover';
  mover.position.set(-0.6, 0.45, 5.0);
  mover.castShadow = true;
  mover.receiveShadow = true;
  engine.scene.add(mover);

  const crateGeo = new THREE.BoxGeometry(0.6, 0.6, 0.6);
  const crateMat = new THREE.MeshStandardMaterial({ color: 0x6f8798, roughness: 0.7, metalness: 0.15 });
  for (let i = 0; i < 12; i++) {
    const crate = new THREE.Mesh(crateGeo, crateMat);
    crate.name = `j1_crate_${i}`;
    crate.position.set(4.5 + (i % 4) * 1.1, 0.3, 1.5 + Math.floor(i / 4) * 1.4);
    crate.castShadow = true;
    crate.receiveShadow = true;
    crate.userData.batch = true;
    engine.scene.add(crate);
  }

  engine.camera = camera;
  camera.aspect = W / H;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  await engine.quality.prepare(engine.scene, engine.camera);
  return { scene: engine.scene, camera, mover };
}

function applyDeterministicTrajectory(camera, mover, frame) {
  const t = frame / Math.max(1, PARITY_FRAMES - 1);
  // Scripted smooth camera push & pan along the viaduct underpass.
  const cx = -1.5 + Math.sin(t * Math.PI) * 1.6;
  const cy = 1.85 + Math.sin(t * Math.PI * 2) * 0.18;
  const cz = 14.5 - t * 4.2;
  camera.position.set(cx, cy, cz);
  camera.lookAt(0.5 + t * 0.4, 2.0, -4.0);
  camera.updateMatrixWorld(true);

  // Scripted prop translation & yaw.
  mover.position.set(-0.6 + Math.sin(t * Math.PI * 2) * 1.4, 0.45, 5.0 - t * 3.0);
  mover.rotation.y = t * Math.PI;
  mover.updateMatrixWorld(true);
}

async function runParityMode({ label, rt = false, ddgi = false, batching = true }) {
  const engine = standaloneQuality({ tools: true,
    title: `j1-parity-${label}`,
    name: `j1-parity-${label}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    batching,
    quality: {
      preset: 'low',
      rt,
      ddgi,
      upscaler: 'off',
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  try {
    await waitSettled(engine);
    const { camera, mover } = await setupCanyonParityScene(engine);

    // Warm-up frames before recorded trajectory so batching & pipelines settle consistently.
    applyDeterministicTrajectory(camera, mover, 0);
    await stepFrames(engine, 4);

    let handlesStart = null;
    let handlesEnd = null;
    let maxAliasViolations = 0;

    for (let f = 0; f < PARITY_FRAMES; f++) {
      applyDeterministicTrajectory(camera, mover, f);
      await stepFrames(engine, 1);
      const snap = readMemSnapshot(engine);
      if (snap.aliasViolations > maxAliasViolations) maxAliasViolations = snap.aliasViolations;
      if (f === 5) handlesStart = snap.handles;
      if (f === PARITY_FRAMES - 1) handlesEnd = snap.handles;
    }

    const rgba = new Uint8Array(engine.renderer.readPixels());
    const px = pixelSummary(rgba);
    const finalMem = readMemSnapshot(engine);
    const qDesc = engine.quality.describe();
    const batchStats = engine.gfx.batching?.stats ?? { batches: 0, instances: 0, saved: 0 };

    // Release Quality inside the live renderer so we can verify upscaler/RT handles drop cleanly before engine.dispose().
    engine.quality.dispose();
    const postDisposeMem = readMemSnapshot(engine);

    const faultCount = engine.faults.describe().count;
    await engine.dispose();

    return {
      label,
      rgba,
      stats: {
        label,
        frames: PARITY_FRAMES,
        path: qDesc.caps.path,
        giState: qDesc.giState.state,
        ddgiOn: !!engine.quality?.ddgiOn,
        batchingEnabled: batching,
        batchStats: {
          batches: batchStats.batches,
          instances: batchStats.instances,
          saved: batchStats.saved,
        },
        meanLum: px.meanLum,
        nonFinite: px.nonFinite,
        blank: px.blank,
        aliasMode: finalMem.aliasMode,
        aliasViolations: maxAliasViolations,
        handlesStart,
        handlesEnd,
        handlesPostQualityDispose: postDisposeMem.handles,
        dlssViewportsAfterDispose: postDisposeMem.dlssViewports,
        fsr3ContextsAfterDispose: postDisposeMem.fsr3Contexts,
        gpuMs: finalMem.gpuMs,
        faultCount,
        disposed: engine.phase === 'disposed',
      },
    };
  } catch (err) {
    if (engine.phase !== 'disposed') await engine.dispose();
    throw err;
  }
}

// Isolated child process entry for THREEDOG_NATIVE_ALIAS=off parity check.
if (process.argv.includes('--child-alias-off')) {
  const res = await runParityMode({ label: 'alias-off', rt: false, ddgi: false, batching: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(aliasFramePath, res.rgba);
  console.log('CHILD_J1_ALIAS_OFF_JSON:' + JSON.stringify(res.stats));
  const ok = res.stats.aliasMode === 'off'
    && res.stats.aliasViolations === 0
    && res.stats.nonFinite === 0
    && !res.stats.blank
    && res.stats.faultCount === 0
    && res.stats.disposed;
  process.exit(ok ? 0 : 1);
}

let failed = 0;
const assertions = [];
const check = (ok, msg) => {
  assertions.push({ ok: !!ok, msg });
  if (!ok) {
    failed++;
    console.error(`FAIL ${msg}`);
  } else {
    console.log(`ok   ${msg}`);
  }
};

const report = {
  timestamp: new Date().toISOString(),
  adapter: null,
  legacyCompat: null,
  overrides: {
    ddgiSsrTaa: null,
    fsr3TaaMutualExclusion: null,
    explicitRayTracing: null,
  },
  parity: {
    modes: {},
    comparisons: {},
  },
  assertions,
  ok: false,
};

// =========================================================================
// 1. Legacy game compatibility (plain createEngine, quality: 'high', no new opts)
// =========================================================================
console.log('\n=== PART 1: Legacy Game Compatibility ===');
{
  const engine = standaloneQuality({ tools: true,
    title: 'j1-legacy',
    width: W,
    height: H,
    headless: true,
    quality: 'high',
  });
  await engine.start();
  try {
    await waitSettled(engine);
    // Pure procedural geometry so the legacy default scene renders a meaningful non-blank picture.
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(18, 18).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0x7b838c, roughness: 0.85 }),
    );
    floor.receiveShadow = true;
    const cube = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ color: 0xb86644, roughness: 0.5 }),
    );
    cube.position.set(0, 1, 0);
    cube.castShadow = true;
    cube.receiveShadow = true;
    const sun = new THREE.DirectionalLight(0xfff4df, 3.0);
    sun.position.set(5, 9, 6);
    sun.castShadow = true;
    engine.scene.add(floor, cube, sun);
    engine.camera.position.set(5.5, 4.0, 7.5);
    engine.camera.lookAt(0, 1, 0);
    engine.camera.updateMatrixWorld(true);
    await stepFrames(engine, 6);

    const method = engine.describe().renderer.method;
    const qDesc = engine.quality.describe();
    const rgba = engine.renderer.readPixels();
    const px = pixelSummary(rgba);
    const mem = readMemSnapshot(engine);
    const faults = engine.faults.describe().count;
    report.adapter = qDesc.caps.adapter;

    const legacy = {
      adapter: qDesc.caps.adapter,
      path: qDesc.caps.path,
      askedRt: method.asked.rt,
      runningRt: method.running.rt,
      postBuffersOn: !!engine.quality.postBuffersOn,
      ddgiOn: !!engine.quality.ddgiOn,
      tlas: mem.tlas,
      blas: mem.blas,
      meanLum: px.meanLum,
      nonFinite: px.nonFinite,
      blank: px.blank,
      aliasViolations: mem.aliasViolations,
      faultCount: faults,
      disposed: false,
    };

    check(qDesc.caps.path === 'raster', `legacy: boots on raster path (${qDesc.caps.path})`);
    check(method.asked.rt === false, `legacy: asked.rt === false (${method.asked.rt})`);
    check(method.running.rt === false, `legacy: running.rt === false (${method.running.rt})`);
    check(mem.tlas === 0 && mem.blas === 0, `legacy: zero RT accel structures (tlas=${mem.tlas}, blas=${mem.blas})`);
    check(!px.blank && px.nonFinite === 0, `legacy: non-blank finite frame (meanLum=${px.meanLum}, nonFinite=${px.nonFinite})`);
    check(mem.aliasViolations === 0, `legacy: aliasViolations === 0 (${mem.aliasViolations})`);
    check(faults === 0, `legacy: zero faults (${faults})`);

    await engine.dispose();
    legacy.disposed = engine.phase === 'disposed';
    check(legacy.disposed, 'legacy: disposed cleanly');
    report.legacyCompat = legacy;
  } finally {
    if (engine.phase !== 'disposed') await engine.dispose();
  }
}

// =========================================================================
// 2. Explicit overrides & delegation
// =========================================================================
console.log('\n=== PART 2: Explicit Overrides & Delegation ===');

// 2a. DDGI + C3 SSR + standalone temporalAA (upscaler: 'off', postBuffers: true)
{
  const { build } = await import(pathToFileURL(resolve(nativeRoot, 'scene/courtyard-hall.js')));
  const built = build({ cam: 'hall' });
  const engine = standaloneQuality({ tools: true,
    title: 'j1-ddgi-ssr-taa',
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: true,
      postBuffers: true,
      upscaler: 'off',
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  try {
    await waitSettled(engine);
    engine.scene = built.scene;
    engine.camera = built.camera;
    await engine.quality.prepare(built.scene, built.camera);
    built.camera.aspect = W / H;
    built.camera.updateProjectionMatrix();
    built.camera.updateMatrixWorld(true);
    await stepFrames(engine, 4);

    const hasRayHw = !!engine.quality.caps.rayHardware;
    const baseAttachments = engine.quality.describe().postBuffers.attachments;
    const ssr = engine.gfx.post.add(reflections({ intensity: 0.6, resolutionScale: 0.5 }));
    const taa = engine.gfx.post.add(temporalAA());
    await stepFrames(engine, 6);

    const activeDesc = engine.quality.describe();
    const rgba = engine.renderer.readPixels();
    const px = pixelSummary(rgba);
    const activeMem = readMemSnapshot(engine);
    const aaActive = engine.gfx.post.antialias;
    const taaEnabled = taa.enabled;
    const ssrEnabled = ssr.enabled;
    const activeAttachments = activeDesc.postBuffers.attachments;

    ssr.remove();
    taa.remove();
    await stepFrames(engine, 4);

    const afterDesc = engine.quality.describe();
    const afterMem = readMemSnapshot(engine);
    const aaAfter = engine.gfx.post.antialias;

    const ddgiActive = activeDesc.giState.state === 'ddgi' && !!engine.quality.ddgiOn;
    const info = {
      hasRayHw,
      path: activeDesc.caps.path,
      giState: activeDesc.giState.state,
      ddgiActive,
      baseAttachments,
      activeAttachments,
      afterAttachments: afterDesc.postBuffers.attachments,
      aaActive,
      aaAfter,
      taaEnabled,
      ssrEnabled,
      meanLum: px.meanLum,
      nonFinite: px.nonFinite,
      aliasViolations: afterMem.aliasViolations,
      faultCount: engine.faults.describe().count,
    };
    report.overrides.ddgiSsrTaa = info;

    check(activeDesc.caps.path === 'raster', `ddgi+ssr+taa: runs on raster path (${activeDesc.caps.path})`);
    if (hasRayHw) check(ddgiActive, `ddgi+ssr+taa: DDGI active (giState=${activeDesc.giState.state})`);
    check(ssrEnabled && taaEnabled, `ddgi+ssr+taa: SSR (${ssrEnabled}) and standalone TAA (${taaEnabled}) both enabled`);
    check(aaActive === 'taa', `ddgi+ssr+taa: antialias === 'taa' (${aaActive})`);
    check(activeAttachments.length > baseAttachments.length, `ddgi+ssr+taa: extra MRT attachments mounted (${JSON.stringify(activeAttachments)})`);
    check(JSON.stringify(afterDesc.postBuffers.attachments) === JSON.stringify(baseAttachments), `ddgi+ssr+taa: removal restores attachments (${JSON.stringify(afterDesc.postBuffers.attachments)})`);
    check(aaAfter === 'off', `ddgi+ssr+taa: removal restores antialias === 'off' (${aaAfter})`);
    check(!px.blank && px.nonFinite === 0, `ddgi+ssr+taa: non-blank finite frame (meanLum=${px.meanLum})`);
    check(activeMem.aliasViolations === 0 && afterMem.aliasViolations === 0, `ddgi+ssr+taa: aliasViolations === 0 (${activeMem.aliasViolations}/${afterMem.aliasViolations})`);
    await engine.dispose();
  } finally {
    if (engine.phase !== 'disposed') await engine.dispose();
  }
}

// 2b. FSR3 vs standalone temporalAA mutual exclusion (_held)
{
  const { build } = await import(pathToFileURL(resolve(nativeRoot, 'scene/courtyard-hall.js')));
  const built = build({ cam: 'hall' });
  const engine = standaloneQuality({ tools: true,
    title: 'j1-fsr3-taa-held',
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: {
      preset: 'low',
      rt: false,
      upscaler: 'fsr3',
      postBuffers: true,
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  try {
    await waitSettled(engine);
    if (!engine.renderer.info.upscale.fsr3) {
      console.log('skip fsr3+taa: FSR3 unavailable on this adapter');
      report.overrides.fsr3TaaMutualExclusion = { skipped: true, reason: 'no FSR3 on adapter' };
    } else {
      engine.scene = built.scene;
      engine.camera = built.camera;
      await engine.quality.prepare(built.scene, built.camera);
      built.camera.aspect = W / H;
      built.camera.updateProjectionMatrix();
      built.camera.updateMatrixWorld(true);
      await stepFrames(engine, 4);

      const taa = engine.gfx.post.add(temporalAA());
      await stepFrames(engine, 4);

      const heldReason = engine.gfx.post._held(taa);
      const mem = readMemSnapshot(engine);
      const rgba = engine.renderer.readPixels();
      const px = pixelSummary(rgba);
      const info = {
        skipped: false,
        upscaleMode: engine.quality.upscaleMode,
        taaEnabled: taa.enabled,
        heldReason,
        antialias: engine.gfx.post.antialias,
        meanLum: px.meanLum,
        nonFinite: px.nonFinite,
        aliasViolations: mem.aliasViolations,
      };
      report.overrides.fsr3TaaMutualExclusion = info;

      check(engine.quality.upscaleMode === 'fsr3', `fsr3+taa: FSR3 active (${engine.quality.upscaleMode})`);
      check(taa.enabled === false, `fsr3+taa: standalone temporalAA held disabled (${taa.enabled})`);
      check(typeof heldReason === 'string' && /mutually exclusive/i.test(heldReason), `fsr3+taa: _held explains mutual exclusion (${heldReason})`);
      check(engine.gfx.post.antialias === 'taa', `fsr3+taa: antialias === 'taa' via upscaler (${engine.gfx.post.antialias})`);
      check(!px.blank && px.nonFinite === 0, `fsr3+taa: non-blank finite frame (meanLum=${px.meanLum})`);
      check(mem.aliasViolations === 0, `fsr3+taa: aliasViolations === 0 (${mem.aliasViolations})`);

      taa.remove();
      await stepFrames(engine, 2);
    }
    await engine.dispose();
  } finally {
    if (engine.phase !== 'disposed') await engine.dispose();
  }
}

// 2c. Explicit rt: true -> rays path -> switch render.rayTracing = false -> clean dispose
{
  const { build } = await import(pathToFileURL(resolve(nativeRoot, 'scene/courtyard-hall.js')));
  const built = build({ cam: 'hall' });
  const engine = standaloneQuality({ tools: true,
    title: 'j1-explicit-rt',
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: {
      preset: 'high',
      rt: true,
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  try {
    await waitSettled(engine);
    const canRay = !!engine.renderer.backend.raytracingSupported && !!engine.quality.caps.dlssRR;
    if (!canRay) {
      console.log('skip explicit-rt: RayQuery or DLSS-RR unavailable on this adapter');
      report.overrides.explicitRayTracing = { skipped: true, reason: 'no RayQuery+DLSS-RR on adapter' };
    } else {
      engine.scene = built.scene;
      engine.camera = built.camera;
      await engine.quality.prepare(built.scene, built.camera);
      built.camera.aspect = W / H;
      built.camera.updateProjectionMatrix();
      built.camera.updateMatrixWorld(true);
      await stepFrames(engine, 6);

      const rtPath = engine.quality.caps.path;
      const rtUpscaler = engine.quality.upscaleMode;
      const rtPx = pixelSummary(engine.renderer.readPixels());
      const rtMem = readMemSnapshot(engine);

      // Switch back to raster via shared point and verify clean transition.
      engine.mod.get('render.rayTracing').take({ owner: 'j1-check', layer: 'settings', set: false });
      await waitSettled(engine);
      await stepFrames(engine, 6);

      const rasterPath = engine.quality.caps.path;
      const rasterPx = pixelSummary(engine.renderer.readPixels());
      const rasterMem = readMemSnapshot(engine);

      // Turn off upscaler as well, then dispose Quality and confirm RT/upscaler resources released.
      engine.mod.get('render.upscaler').take({ owner: 'j1-check', layer: 'settings', set: 'off' });
      await waitSettled(engine);
      await stepFrames(engine, 4);
      engine.quality.dispose();
      const postDisposeMem = readMemSnapshot(engine);
      const faults = engine.faults.describe().count;

      const info = {
        skipped: false,
        rtPath,
        rtUpscaler,
        rtMeanLum: rtPx.meanLum,
        rtNonFinite: rtPx.nonFinite,
        rtAliasViolations: rtMem.aliasViolations,
        rasterPath,
        rasterMeanLum: rasterPx.meanLum,
        rasterNonFinite: rasterPx.nonFinite,
        rasterAliasViolations: rasterMem.aliasViolations,
        dlssViewportsAfterDispose: postDisposeMem.dlssViewports,
        fsr3ContextsAfterDispose: postDisposeMem.fsr3Contexts,
        faultCount: faults,
      };
      report.overrides.explicitRayTracing = info;

      check(rtPath === 'rays', `explicit-rt: caps.path === 'rays' (${rtPath})`);
      check(!rtPx.blank && rtPx.nonFinite === 0, `explicit-rt: rays frame non-blank finite (meanLum=${rtPx.meanLum})`);
      check(rasterPath === 'raster', `explicit-rt: switching render.rayTracing=false restores raster (${rasterPath})`);
      check(!rasterPx.blank && rasterPx.nonFinite === 0, `explicit-rt: raster frame non-blank finite (meanLum=${rasterPx.meanLum})`);
      check(rtMem.aliasViolations === 0 && rasterMem.aliasViolations === 0, `explicit-rt: aliasViolations === 0 (${rtMem.aliasViolations}/${rasterMem.aliasViolations})`);
      check(postDisposeMem.dlssViewports === 0 && postDisposeMem.fsr3Contexts === 0, `explicit-rt: upscaler state released after dispose (dlssVp=${postDisposeMem.dlssViewports}, fsrCtx=${postDisposeMem.fsr3Contexts})`);
      check(faults === 0, `explicit-rt: zero faults (${faults})`);
    }
    await engine.dispose();
  } finally {
    if (engine.phase !== 'disposed') await engine.dispose();
  }
}

// =========================================================================
// 3. Deterministic 30-frame camera + prop parity on canyon-overpass
// =========================================================================
console.log('\n=== PART 3: 30-Frame Camera & Input Parity (canyon-overpass) ===');
const rasterBase = await runParityMode({ label: 'raster-default', rt: false, ddgi: false, batching: true });
report.parity.modes['raster-default'] = rasterBase.stats;

const ddgiMode = await runParityMode({ label: 'ddgi', rt: false, ddgi: true, batching: true });
report.parity.modes.ddgi = ddgiMode.stats;

const batchOffMode = await runParityMode({ label: 'batching-off', rt: false, ddgi: false, batching: false });
report.parity.modes['batching-off'] = batchOffMode.stats;

// Child process with THREEDOG_NATIVE_ALIAS=off kill-switch
const child = spawnSync(process.execPath, [__filename, '--child-alias-off'], {
  cwd: nativeRoot,
  env: { ...process.env, THREEDOG_NATIVE_ALIAS: 'off' },
  encoding: 'utf8',
});
const childOut = (child.stdout || '') + (child.stderr || '');
const matchChild = /^CHILD_J1_ALIAS_OFF_JSON:(.+)$/m.exec(childOut);
let aliasOffStats = null;
let aliasOffRgba = null;
if (child.status !== 0 || !matchChild) {
  console.error(childOut);
  check(false, `parity[alias-off]: child exited cleanly (${child.status})`);
} else {
  aliasOffStats = JSON.parse(matchChild[1]);
  aliasOffRgba = new Uint8Array(readFileSync(aliasFramePath));
  try { unlinkSync(aliasFramePath); } catch {}
  report.parity.modes['alias-off'] = aliasOffStats;
}

for (const st of Object.values(report.parity.modes)) {
  check(!st.blank && st.nonFinite === 0, `parity[${st.label}]: non-blank finite frame (meanLum=${st.meanLum}, nonFinite=${st.nonFinite})`);
  check(st.aliasViolations === 0, `parity[${st.label}]: aliasViolations === 0 (${st.aliasViolations})`);
  check(st.handlesEnd <= st.handlesStart + 2, `parity[${st.label}]: steady handles (${st.handlesStart} -> ${st.handlesEnd})`);
  check(st.dlssViewportsAfterDispose === 0 && st.fsr3ContextsAfterDispose === 0, `parity[${st.label}]: clean dispose upscalers (dlssVp=${st.dlssViewportsAfterDispose}, fsrCtx=${st.fsr3ContextsAfterDispose})`);
  check(st.faultCount === 0 && st.disposed, `parity[${st.label}]: zero faults & disposed`);
}
check(rasterBase.stats.batchStats.batches > 0, `parity[raster-default]: batching active (batches=${rasterBase.stats.batchStats.batches}, saved=${rasterBase.stats.batchStats.saved})`);
check(batchOffMode.stats.batchStats.batches === 0, `parity[batching-off]: batching disabled (batches=${batchOffMode.stats.batchStats.batches})`);
if (aliasOffStats) {
  check(aliasOffStats.aliasMode === 'off', `parity[alias-off]: aliasMode === 'off' (${aliasOffStats.aliasMode})`);
}

const batchCmp = comparePixels(rasterBase.rgba, batchOffMode.rgba);
const ddgiCmp = comparePixels(rasterBase.rgba, ddgiMode.rgba);
report.parity.comparisons.batchingTrueVsFalse = batchCmp;
report.parity.comparisons.rasterVsDdgi = ddgiCmp;

check(batchCmp.meanAbsDiff <= 1.0, `parity[batching true vs false]: meanAbsDiff=${batchCmp.meanAbsDiff} <= 1.0 (maxDiff=${batchCmp.maxDiff}, diffPct=${batchCmp.diffPct}%)`);

if (aliasOffRgba) {
  const aliasCmp = comparePixels(rasterBase.rgba, aliasOffRgba);
  report.parity.comparisons.aliasOnVsOff = aliasCmp;
  check(aliasCmp.meanAbsDiff <= 1.0, `parity[alias on vs off]: meanAbsDiff=${aliasCmp.meanAbsDiff} <= 1.0 (maxDiff=${aliasCmp.maxDiff}, diffPct=${aliasCmp.diffPct}%)`);
}

report.ok = failed === 0;
mkdirSync(outDir, { recursive: true });
writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
console.log(`\nWrote ${outJsonPath}`);

if (failed > 0) {
  console.error(`FAIL j1-migration-check (${failed} failed of ${assertions.length})`);
  process.exit(1);
}
console.log(`ok   j1-migration-check (${assertions.length} assertions passed)`);
process.exit(0);
