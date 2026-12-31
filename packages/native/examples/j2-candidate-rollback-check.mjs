#!/usr/bin/env node
// J2 candidate release verification & 3-pass rollback drill.
// Uses ONLY self-authored scenes (courtyard-hall.js, canyon-overpass.js).
// Runs strictly serially across isolated child processes so THREEDOG_NATIVE_ALIAS=off
// and save/config cold-starts match a real upgrade -> rollback workflow:
//   Pass 1 (Baseline / Conservative, THREEDOG_NATIVE_ALIAS=off):
//     rt: false, ddgi: false, postBuffers: false; renders courtyard-hall; writes user config + save slot.
//   Pass 2 (Candidate, aliaser ON):
//     rt: false, postBuffers: true, batching: true, C3 SSR + fog/bloom/lut/vignette + motionBlur() default-off;
//     loads Pass 1 config & save slot; runs both ddgi: false (raster finished look) and ddgi: true (RayQuery DDGI)
//     on courtyard-hall and canyon-overpass; saves updated backward-compatible state back to saveDir.
//   Pass 3 (Rollback Restored, THREEDOG_NATIVE_ALIAS=off):
//     rt: false, ddgi: false, postBuffers: false; loads Pass 2 config & save slot cleanly;
//     renders courtyard-hall; checks zero crash, zero corruption, zero silent raytracing, and Pass 1 pixel parity.
// English-only comments.
await import('../src/register.js');
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { runFrames } = await import('../src/scripted.js');
const { describeRaytracingScene } = await import('../src/raytracing.js');
const { fog } = await import('../../engine/modules/fog/index.js');
const { bloom, lut, vignette } = await import('../../post-effects/index.js');
const { reflections, motionBlur } = await import('../../post-effects/threeNodes.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const nativeRoot = resolve(__dirname, '..');
const outDir = resolve(nativeRoot, 'out');
const outJsonPath = resolve(outDir, 'j2-candidate-rollback-result.json');

const W = 640;
const H = 360;
const EV100 = exposureToEv100(0.16);
const SAVE_SLOT = 'rollback_drill';
const CONFIG_KEY = 'j2.userConfig';

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await runFrames(engine, 1);
}

async function waitSettled(engine) {
  for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) {
    await runFrames(engine, 1);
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
  const meanLum = sum / Math.max(1, pxCount);
  return {
    meanLum: Number(meanLum.toFixed(4)),
    nonFinite,
    blank: meanLum <= 0.01,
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

function readRuntimeSnapshot(engine) {
  const fd = engine.renderer.frame.describe();
  const m = fd.memory ?? {};
  const rs = describeRaytracingScene(engine.renderer.backend);
  const qd = engine.quality?.describe?.() ?? {};
  const bm = engine._backend?.method ?? {};
  const adapter = engine.renderer.backend?.info?.adapter ?? engine.renderer.info?.adapter ?? null;
  return {
    adapter,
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
    path: qd.caps?.path ?? null,
    giState: qd.giState?.state ?? null,
    postBuffersOn: !!engine.quality?.postBuffersOn,
    ddgiOn: !!engine.quality?.ddgiOn,
    askedRt: !!bm.asked?.rt,
    runningRt: !!bm.running?.rt,
    askedUpscaler: bm.asked?.upscaler ?? null,
    runningUpscaler: bm.running?.upscaler ?? null,
    gpuMs: typeof fd.gpuMs === 'number' && Number.isFinite(fd.gpuMs) ? Number(fd.gpuMs.toFixed(3)) : null,
  };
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
        if (m) {
          mats.add(m);
          collectTex(m);
        }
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

async function loadSelfAuthoredScene(engine, sceneKey, camName, { withStaticDaylight = false } = {}) {
  const sceneFile = sceneKey === 'courtyard-hall'
    ? 'scene/courtyard-hall.js'
    : 'scene/canyon-overpass.js';
  const { build } = await import(pathToFileURL(resolve(nativeRoot, sceneFile)));
  const built = build({ cam: camName });
  const { scene: builtScene, camera } = built;

  // Reparent into engine.scene so engine.gfx.batching and engine.use(fog(...)) operate identically.
  engine.scene.background = builtScene.background;
  engine.scene.environment = builtScene.environment;
  if (builtScene.userData?.sunAngularSize !== undefined) {
    engine.scene.userData.sunAngularSize = builtScene.userData.sunAngularSize;
  }
  while (builtScene.children.length) {
    engine.scene.add(builtScene.children[0]);
  }

  // Add deterministic batching crates to exercise batching: true in candidate mode.
  const crateGeo = new THREE.BoxGeometry(0.45, 0.45, 0.45);
  const crateMat = new THREE.MeshStandardMaterial({ color: 0x7c8f9c, roughness: 0.65, metalness: 0.1 });
  const basePos = sceneKey === 'courtyard-hall' ? [-1.5, 0.225, 1.5] : [4.5, 0.225, 1.5];
  for (let i = 0; i < 10; i++) {
    const crate = new THREE.Mesh(crateGeo, crateMat);
    crate.name = `j2_batch_crate_${i}`;
    crate.position.set(
      basePos[0] + (i % 5) * 0.7,
      basePos[1],
      basePos[2] + Math.floor(i / 5) * 0.75,
    );
    crate.castShadow = true;
    crate.receiveShadow = true;
    crate.userData.batch = true;
    engine.scene.add(crate);
  }

  let daylight = null;
  if (withStaticDaylight) {
    daylight = staticDaylight(engine.scene);
  }

  engine.camera = camera;
  camera.aspect = W / H;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  await engine.quality.prepare(engine.scene, engine.camera);
  return {
    camera,
    cleanup: () => {
      try { daylight?.dispose?.(); } catch { /* ignore cleanup error */ }
      disposeSceneResources(engine.scene, [engine.scene.environment, engine.scene.background]);
    },
  };
}

async function runPass1Baseline(saveDir, frameOutPath) {
  const engine = standaloneQuality({
    title: 'j2-pass1-baseline',
    name: 'j2-pass1-baseline',
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    batching: true,
    state: { files: true, restart: false },
    saveDir,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: false,
      postBuffers: false,
      upscaler: 'off',
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  let sceneHandle = null;
  try {
    await waitSettled(engine);
    sceneHandle = await loadSelfAuthoredScene(engine, 'courtyard-hall', 'hall', { withStaticDaylight: false });
    await stepFrames(engine, 12);

    const rgba = new Uint8Array(engine.renderer.readPixels());
    writeFileSync(frameOutPath, rgba);
    const px = pixelSummary(rgba);
    const snap = readRuntimeSnapshot(engine);

    // Persist baseline user config into isolated saveDir/_storage.json.
    const userConfig = {
      schemaVersion: 1,
      writtenBy: 'pass1-baseline',
      preferredPreset: 'low',
      rayTracingRequested: false,
      upscalerRequested: 'off',
      volume: 0.72,
    };
    engine.host.storage().setItem(CONFIG_KEY, JSON.stringify(userConfig));

    // Persist versioned game save into isolated saveDir.
    let savedState = {
      stage: 'courtyard-hall',
      coins: 42,
      flags: ['intro_done'],
      visitedBy: ['pass1-baseline'],
    };
    engine.saves.define('progress', {
      version: 1,
      save: () => savedState,
      load: (d) => { savedState = d; },
    });
    const saveOk = await engine.saves.save(SAVE_SLOT);
    const faultCount = engine.faults.describe().count;
    await engine.dispose();

    return {
      pass: 'pass1-baseline',
      scene: 'courtyard-hall',
      configWritten: userConfig,
      saveWritten: savedState,
      saveOk,
      px,
      snap,
      faultCount,
      disposed: engine.phase === 'disposed',
    };
  } catch (err) {
    if (engine.phase !== 'disposed') await engine.dispose();
    throw err;
  } finally {
    sceneHandle?.cleanup();
  }
}

async function runCandidateCase({ saveDir, sceneKey, camName, ddgi, loadFromDisk, saveBackToDisk }) {
  const engine = standaloneQuality({
    title: `j2-pass2-${sceneKey}-${ddgi ? 'ddgi' : 'raster'}`,
    name: `j2-pass2-${sceneKey}-${ddgi ? 'ddgi' : 'raster'}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    batching: true,
    state: { files: true, restart: false },
    saveDir,
    quality: {
      preset: 'low',
      rt: false,
      ddgi,
      postBuffers: true,
      upscaler: 'off',
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  let sceneHandle = null;
  try {
    await waitSettled(engine);

    let loadedConfig = null;
    let loadedState = null;
    let loadOk = null;
    let saveOk = null;
    let savedState = null;

    if (loadFromDisk) {
      const rawCfg = engine.host.storage().getItem(CONFIG_KEY);
      loadedConfig = rawCfg ? JSON.parse(rawCfg) : null;
      engine.saves.define('progress', {
        version: 1,
        save: () => savedState ?? loadedState,
        load: (d) => { loadedState = d; },
      });
      loadOk = await engine.saves.load(SAVE_SLOT);
    }

    sceneHandle = await loadSelfAuthoredScene(engine, sceneKey, camName, { withStaticDaylight: ddgi });

    // Confirm motionBlur() defaults to disabled and does not request velocity buffer on its own.
    const hMotionBlur = engine.gfx.post.add(motionBlur());
    const motionBlurDefaultEnabled = hMotionBlur.enabled;
    const buffersWithMotionBlurOnly = engine.quality.describe().postBuffers?.active
      ?? [...(engine.quality._postBuffers ?? [])];

    // Attach finished look stack: fog + C3 SSR + bloom + lut + vignette.
    engine.use(fog({
      density: 0.0032,
      height: 0.5,
      falloff: 0.05,
      anisotropy: 0.65,
      albedo: 0xffe8cc,
      ambient: 0.45,
      distance: 72,
    }));
    const hRefl = engine.gfx.post.add(reflections({
      intensity: 0.8,
      maxDistance: 10,
      thickness: 0.3,
      resolutionScale: 0.5,
    }));
    engine.gfx.post.add(bloom({ strength: 0.045, radius: 0.34, threshold: 1.55 }));
    engine.gfx.post.add(lut({ contrast: 1.04, saturation: 1.05, temperature: 0.02 }));
    engine.gfx.post.add(vignette({ strength: 0.12, start: 0.58 }));

    await stepFrames(engine, ddgi ? 28 : 14);

    const rgba = new Uint8Array(engine.renderer.readPixels());
    const px = pixelSummary(rgba);
    const snap = readRuntimeSnapshot(engine);
    const batchStats = engine.gfx.batching?.stats ?? { batches: 0, instances: 0, saved: 0 };
    const ssrLinked = !!engine.quality.scenePass.contextNode?.value.indirectSpecular;
    const buffersWithSsr = engine.quality.describe().postBuffers?.active
      ?? [...(engine.quality._postBuffers ?? [])];

    if (saveBackToDisk && loadedState) {
      // Keep schema version 1 so rollback Pass 3 reads the save cleanly without migration errors.
      savedState = {
        ...loadedState,
        coins: (loadedState.coins ?? 0) + 15,
        flags: [...new Set([...(loadedState.flags ?? []), 'candidate_played'])],
        visitedBy: [...new Set([...(loadedState.visitedBy ?? []), 'pass2-candidate'])],
        candidateMeta: {
          ssrEnabled: hRefl.enabled,
          ddgiTested: true,
        },
      };
      saveOk = await engine.saves.save(SAVE_SLOT);
      const nextConfig = {
        ...(loadedConfig ?? {}),
        writtenBy: 'pass2-candidate',
        lastCandidateRun: { ddgi: true, postBuffers: true, motionBlurDefaultEnabled },
      };
      engine.host.storage().setItem(CONFIG_KEY, JSON.stringify(nextConfig));
    }

    const faultCount = engine.faults.describe().count;
    await engine.dispose();

    return {
      scene: sceneKey,
      cam: camName,
      ddgi,
      loadOk,
      saveOk,
      loadedConfig,
      loadedState,
      savedState,
      motionBlurDefaultEnabled,
      buffersWithMotionBlurOnly,
      buffersWithSsr, ssrLinked,
      batchStats: {
        batches: batchStats.batches,
        instances: batchStats.instances,
        saved: batchStats.saved,
      },
      px,
      snap,
      faultCount,
      disposed: engine.phase === 'disposed',
    };
  } catch (err) {
    if (engine.phase !== 'disposed') await engine.dispose();
    throw err;
  } finally {
    sceneHandle?.cleanup();
  }
}

async function runPass2Candidate(saveDir) {
  const cases = [];
  // Case 1: courtyard-hall raster finished look (loads Pass 1 state)
  cases.push(await runCandidateCase({
    saveDir,
    sceneKey: 'courtyard-hall',
    camName: 'hall',
    ddgi: false,
    loadFromDisk: true,
    saveBackToDisk: false,
  }));
  // Case 2: courtyard-hall RayQuery DDGI finished look (loads Pass 1 state, saves updated state for Pass 3)
  cases.push(await runCandidateCase({
    saveDir,
    sceneKey: 'courtyard-hall',
    camName: 'hall',
    ddgi: true,
    loadFromDisk: true,
    saveBackToDisk: true,
  }));
  // Case 3: canyon-overpass raster finished look
  cases.push(await runCandidateCase({
    saveDir,
    sceneKey: 'canyon-overpass',
    camName: 'plaza',
    ddgi: false,
    loadFromDisk: false,
    saveBackToDisk: false,
  }));
  // Case 4: canyon-overpass RayQuery DDGI finished look
  cases.push(await runCandidateCase({
    saveDir,
    sceneKey: 'canyon-overpass',
    camName: 'plaza',
    ddgi: true,
    loadFromDisk: false,
    saveBackToDisk: false,
  }));
  return { pass: 'pass2-candidate', cases };
}

async function runPass3Rollback(saveDir, frameOutPath) {
  const engine = standaloneQuality({
    title: 'j2-pass3-rollback',
    name: 'j2-pass3-rollback',
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    batching: true,
    state: { files: true, restart: false },
    saveDir,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: false,
      postBuffers: false,
      upscaler: 'off',
      exposure: { ev100: EV100 },
      log: false,
    },
  });
  await engine.start();
  let sceneHandle = null;
  try {
    await waitSettled(engine);

    const rawCfg = engine.host.storage().getItem(CONFIG_KEY);
    const loadedConfig = rawCfg ? JSON.parse(rawCfg) : null;
    let loadedState = null;
    engine.saves.define('progress', {
      version: 1,
      save: () => loadedState,
      load: (d) => { loadedState = d; },
    });
    const loadOk = await engine.saves.load(SAVE_SLOT);

    sceneHandle = await loadSelfAuthoredScene(engine, 'courtyard-hall', 'hall', { withStaticDaylight: false });
    await stepFrames(engine, 12);

    const rgba = new Uint8Array(engine.renderer.readPixels());
    writeFileSync(frameOutPath, rgba);
    const px = pixelSummary(rgba);
    const snap = readRuntimeSnapshot(engine);
    const faultCount = engine.faults.describe().count;
    await engine.dispose();

    return {
      pass: 'pass3-rollback',
      scene: 'courtyard-hall',
      loadedConfig,
      loadedState,
      loadOk,
      px,
      snap,
      faultCount,
      disposed: engine.phase === 'disposed',
    };
  } catch (err) {
    if (engine.phase !== 'disposed') await engine.dispose();
    throw err;
  } finally {
    sceneHandle?.cleanup();
  }
}

// Child process dispatch for strict process + env isolation.
const childMode = getArg('--child');
if (childMode) {
  const saveDir = getArg('--save-dir');
  const frameOut = getArg('--frame-out');
  if (childMode === 'pass1') {
    const res = await runPass1Baseline(saveDir, frameOut);
    console.log('J2_CHILD_JSON:' + JSON.stringify(res));
    process.exit(0);
  }
  if (childMode === 'pass2') {
    const res = await runPass2Candidate(saveDir);
    console.log('J2_CHILD_JSON:' + JSON.stringify(res));
    process.exit(0);
  }
  if (childMode === 'pass3') {
    const res = await runPass3Rollback(saveDir, frameOut);
    console.log('J2_CHILD_JSON:' + JSON.stringify(res));
    process.exit(0);
  }
  throw new Error(`Unknown --child mode: ${childMode}`);
}

function runChild(mode, { saveDir, frameOut, aliasOff }) {
  const env = { ...process.env };
  if (aliasOff) env.THREEDOG_NATIVE_ALIAS = 'off';
  else delete env.THREEDOG_NATIVE_ALIAS;

  const args = [__filename, '--child', mode, '--save-dir', saveDir];
  if (frameOut) args.push('--frame-out', frameOut);

  const proc = spawnSync(process.execPath, args, {
    cwd: nativeRoot,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.status !== 0) {
    console.error(proc.stdout);
    console.error(proc.stderr);
    throw new Error(`Child ${mode} exited with status ${proc.status}`);
  }
  const line = proc.stdout.split(/\r?\n/).find((l) => l.startsWith('J2_CHILD_JSON:'));
  if (!line) {
    console.error(proc.stdout);
    console.error(proc.stderr);
    throw new Error(`Child ${mode} did not emit J2_CHILD_JSON`);
  }
  return JSON.parse(line.slice('J2_CHILD_JSON:'.length));
}

const tempRoot = mkdtempSync(join(tmpdir(), 'threedog-j2-rollback-'));
const saveDir = join(tempRoot, 'save');
const pass1FramePath = join(tempRoot, 'pass1-courtyard.rgba');
const pass3FramePath = join(tempRoot, 'pass3-courtyard.rgba');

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

try {
  mkdirSync(saveDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  console.log(`[j2] Isolated saveDir: ${saveDir}`);

  // Pass 1: Baseline conservative mode (child with THREEDOG_NATIVE_ALIAS=off)
  const pass1 = runChild('pass1', { saveDir, frameOut: pass1FramePath, aliasOff: true });
  check(pass1.saveOk === true, 'pass1 saved rollback_drill slot');
  check(pass1.px.nonFinite === 0 && !pass1.px.blank, `pass1 frame valid (meanLum=${pass1.px.meanLum})`);
  check(pass1.snap.aliasMode === 'off', `pass1 aliasMode === 'off' (${pass1.snap.aliasMode})`);
  check(pass1.snap.aliasViolations === 0, `pass1 aliasViolations === 0 (${pass1.snap.aliasViolations})`);
  check(pass1.faultCount === 0, `pass1 faultCount === 0 (${pass1.faultCount})`);
  check(pass1.snap.tlas === 0 && pass1.snap.blas === 0, `pass1 no raytracing structures (tlas=${pass1.snap.tlas}, blas=${pass1.snap.blas})`);
  check(pass1.snap.askedRt === false && pass1.snap.runningRt === false, 'pass1 rt asked/running both false');
  check(pass1.snap.postBuffersOn === false && pass1.snap.ddgiOn === false, 'pass1 postBuffers/ddgi both off');
  check(pass1.disposed === true, 'pass1 engine disposed cleanly');
  check(existsSync(join(saveDir, '_storage.json')), 'pass1 wrote isolated _storage.json');

  // Pass 2: Candidate mode (child with aliaser ON, tests raster + DDGI across courtyard-hall & canyon-overpass)
  const pass2 = runChild('pass2', { saveDir, frameOut: null, aliasOff: false });
  check(pass2.cases.length === 4, 'pass2 executed all 4 candidate cases');
  for (const c of pass2.cases) {
    const tag = `pass2[${c.scene}/${c.ddgi ? 'ddgi' : 'raster'}]`;
    check(c.px.nonFinite === 0 && !c.px.blank, `${tag} frame valid (meanLum=${c.px.meanLum})`);
    check(c.snap.aliasMode === 'alias', `${tag} aliasMode === 'alias' (${c.snap.aliasMode})`);
    check(c.snap.aliasViolations === 0, `${tag} aliasViolations === 0 (${c.snap.aliasViolations})`);
    check(c.faultCount === 0, `${tag} faultCount === 0 (${c.faultCount})`);
    check(c.snap.askedRt === false && c.snap.runningRt === false && c.snap.path === 'raster', `${tag} stays on raster path without silent rt`);
    check(c.snap.postBuffersOn === true, `${tag} postBuffersOn === true`);
    check(c.motionBlurDefaultEnabled === false, `${tag} motionBlur() defaults off`);
    check(!c.buffersWithMotionBlurOnly.includes('velocity'), `${tag} disabled motionBlur() does not allocate velocity buffer`);
    check(c.ssrLinked && !c.buffersWithSsr.includes('metalRough'), `${tag} SSR contributes to lighting without a beauty metalRough attachment`);
    if (!c.ddgi) {
      check(c.snap.tlas === 0 && c.snap.blas === 0, `${tag} raster has zero RT structures (tlas=${c.snap.tlas}, blas=${c.snap.blas})`);
      check(c.snap.ddgiOn === false && c.snap.giState === 'none', `${tag} giState === 'none'`);
    } else {
      check(c.snap.ddgiOn === true && c.snap.giState === 'ddgi', `${tag} giState === 'ddgi'`);
    }
    check(c.disposed === true, `${tag} engine disposed cleanly`);
  }
  const pass2Loaded = pass2.cases[0];
  const pass2Saved = pass2.cases[1];
  check(pass2Loaded.loadOk === true && pass2Loaded.loadedState?.coins === 42, 'pass2 loaded pass1 save intact (coins=42)');
  check(pass2Loaded.loadedConfig?.writtenBy === 'pass1-baseline' && pass2Loaded.loadedConfig?.volume === 0.72, 'pass2 loaded pass1 user config intact');
  check(pass2Saved.saveOk === true && pass2Saved.savedState?.coins === 57, 'pass2 saved updated backward-compatible state (coins=57)');

  // Pass 3: Rollback restored conservative mode (child with THREEDOG_NATIVE_ALIAS=off)
  const pass3 = runChild('pass3', { saveDir, frameOut: pass3FramePath, aliasOff: true });
  check(pass3.loadOk === true, 'pass3 loaded pass2 save cleanly');
  check(pass3.loadedState?.coins === 57, `pass3 preserved pass2 coins=57 (${pass3.loadedState?.coins})`);
  check(
    Array.isArray(pass3.loadedState?.visitedBy)
      && pass3.loadedState.visitedBy.includes('pass1-baseline')
      && pass3.loadedState.visitedBy.includes('pass2-candidate'),
    'pass3 preserved full visitedBy history across upgrade/rollback',
  );
  check(pass3.loadedConfig?.volume === 0.72 && pass3.loadedConfig?.writtenBy === 'pass2-candidate', 'pass3 loaded pass2 user config intact');
  check(pass3.px.nonFinite === 0 && !pass3.px.blank, `pass3 frame valid (meanLum=${pass3.px.meanLum})`);
  check(pass3.snap.aliasMode === 'off', `pass3 aliasMode === 'off' (${pass3.snap.aliasMode})`);
  check(pass3.snap.aliasViolations === 0, `pass3 aliasViolations === 0 (${pass3.snap.aliasViolations})`);
  check(pass3.faultCount === 0, `pass3 faultCount === 0 (${pass3.faultCount})`);
  check(pass3.snap.tlas === 0 && pass3.snap.blas === 0, `pass3 no silent raytracing structures (tlas=${pass3.snap.tlas}, blas=${pass3.snap.blas})`);
  check(pass3.snap.askedRt === false && pass3.snap.runningRt === false, 'pass3 rt asked/running both false');
  check(pass3.snap.postBuffersOn === false && pass3.snap.ddgiOn === false, 'pass3 postBuffers/ddgi both off');
  check(pass3.disposed === true, 'pass3 engine disposed cleanly');

  const pass1Rgba = readFileSync(pass1FramePath);
  const pass3Rgba = readFileSync(pass3FramePath);
  const rollbackParity = comparePixels(pass1Rgba, pass3Rgba);
  check(
    rollbackParity.meanAbsDiff <= 1.0,
    `pass3 vs pass1 pixel parity (meanAbsDiff=${rollbackParity.meanAbsDiff}, maxDiff=${rollbackParity.maxDiff}, diffPct=${rollbackParity.diffPct}%)`,
  );

  const report = {
    timestamp: new Date().toISOString(),
    resolution: { width: W, height: H },
    adapter: pass1.snap.adapter ?? pass3.snap.adapter ?? null,
    tempSaveDirCleaned: true,
    pass1,
    pass2,
    pass3,
    rollbackParity,
    assertions: {
      total: assertions.length,
      passed: assertions.length - failed,
      failed,
    },
    ok: failed === 0,
  };
  writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
  console.log(`[j2] wrote ${outJsonPath}`);
  console.log(`[j2] assertions: ${assertions.length - failed}/${assertions.length} passed`);
  if (failed > 0) process.exitCode = 1;
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
