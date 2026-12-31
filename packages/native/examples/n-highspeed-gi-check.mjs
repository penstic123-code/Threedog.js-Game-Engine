// Formal verification suite for N1 (high-speed GI repro & localization),
// N3 (raster edge cases & ADR-002 fallback decision), and N4 (3-cascade RayQuery DDGI
// on the exact same 480 m route + F-014 courtyard-hall indoor-outdoor exposure telemetry).
//
// IMPORTANT: The 480 m colonnaded avenue below is an explicit SYNTHETIC FIXTURE,
// NOT a claim to have reproduced any external missing scene. Zero legacy scenes used.
// Runs strictly serially on D3D12.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const FIXED_EXP = 0.18;
const FIXED_EV100 = exposureToEv100(FIXED_EXP);
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return +sorted[idx].toFixed(3);
}

function summarizeMs(values) {
  const clean = values.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!clean.length) return { count: 0, p50: null, p95: null, max: null, mean: null };
  const sum = clean.reduce((a, b) => a + b, 0);
  return {
    count: clean.length,
    p50: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    max: +clean[clean.length - 1].toFixed(3),
    mean: +(sum / clean.length).toFixed(3),
  };
}

function makeSkyEnv(zenithHex = 0x5c8ad6, horizonHex = 0xdce6f2, groundHex = 0x6e5d4a, intensity = 1.0) {
  const w = 64, h = 32;
  const data = new Float32Array(w * h * 4);
  const zc = new THREE.Color(zenithHex), hc = new THREE.Color(horizonHex), gc = new THREE.Color(groundHex);
  const c = new THREE.Color();
  for (let y = 0; y < h; y++) {
    const v = 1 - (y + 0.5) / h; // 1 = top, 0 = bottom
    const elev = v * 2 - 1;
    if (elev >= 0) c.lerpColors(hc, zc, Math.pow(elev, 0.65));
    else c.lerpColors(hc, gc, Math.pow(-elev, 0.5));
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = c.r * intensity;
      data[i + 1] = c.g * intensity;
      data[i + 2] = c.b * intensity;
      data[i + 3] = 1;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// Deterministic 480 m synthetic colonnaded avenue:
// - Leg 1: straight 240 m along +X (x in [-8, 248], z in [-5, 5])
// - 90-degree corner at (240, 0, 0)
// - Leg 2: straight 240 m along +Z (x in [235, 245], z in [-8, 248])
// Thick solid roof overhangs and spaced side piers guarantee covered probes along the entire route.
function buildColonnadedAvenue() {
  const scene = new THREE.Scene();
  const sky = makeSkyEnv(0x5b89d4, 0xdfe7f0, 0x73634f, 1.1);
  scene.background = sky;
  scene.environment = sky;

  const groundMat = new THREE.MeshStandardMaterial({ color: 0xa49b8e, roughness: 0.92, metalness: 0.0, shadowSide: THREE.FrontSide });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0xc2bcb0, roughness: 0.88, metalness: 0.0, shadowSide: THREE.FrontSide });
  const pierMat = new THREE.MeshStandardMaterial({ color: 0xb66a4a, roughness: 0.82, metalness: 0.0, shadowSide: THREE.FrontSide });

  const addBox = (sx, sy, sz, x, y, z, mat) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
    return m;
  };

  // Continuous paved slabs covering both legs plus corner apron
  addBox(272, 0.4, 24, 128, -0.2, 0, groundMat);
  addBox(24, 0.4, 272, 240, -0.2, 128, groundMat);

  // Thick solid colonnade roofs (y = 4.2..4.8 m) so auto-GI cover maps always see solid overhead cover
  addBox(264, 0.6, 12.0, 124, 4.5, 0, roofMat);
  addBox(12.0, 0.6, 264, 240, 4.5, 124, roofMat);

  // Side piers spaced every 8 m along Leg 1 (merged per side for low draw-call count)
  const pierGeo = new THREE.BoxGeometry(0.9, 4.2, 0.9);
  const leg1Count = 32; // x = -4..244
  const leg2Count = 31; // z = 8..248
  const leg1Piers = new THREE.InstancedMesh(pierGeo, pierMat, leg1Count * 2);
  leg1Piers.castShadow = true;
  leg1Piers.receiveShadow = true;
  const dummy = new THREE.Object3D();
  let idx = 0;
  for (let i = 0; i < leg1Count; i++) {
    const x = -4 + i * 8;
    for (const z of [-5.2, 5.2]) {
      // Keep the turn throat clear where Leg 2 opens toward +Z
      if (x >= 235 && x <= 245 && z > 0) {
        dummy.position.set(x, -100, z);
        dummy.scale.set(0.001, 0.001, 0.001);
      } else {
        dummy.position.set(x, 2.1, z);
        dummy.scale.set(1, 1, 1);
      }
      dummy.updateMatrix();
      leg1Piers.setMatrixAt(idx++, dummy.matrix);
    }
  }
  leg1Piers.instanceMatrix.needsUpdate = true;
  scene.add(leg1Piers);

  // Side piers spaced every 8 m along Leg 2
  const leg2Piers = new THREE.InstancedMesh(pierGeo, pierMat, leg2Count * 2);
  leg2Piers.castShadow = true;
  leg2Piers.receiveShadow = true;
  idx = 0;
  for (let i = 0; i < leg2Count; i++) {
    const z = 8 + i * 8;
    for (const x of [234.8, 245.2]) {
      dummy.position.set(x, 2.1, z);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      leg2Piers.setMatrixAt(idx++, dummy.matrix);
    }
  }
  leg2Piers.instanceMatrix.needsUpdate = true;
  scene.add(leg2Piers);

  // Low outer lintels along the sides to give horizontal bounce targets inside the avenue
  addBox(242, 0.9, 0.5, 117, 0.45, -5.6, pierMat);
  addBox(240, 0.9, 0.5, 114, 0.45, 5.6, pierMat);
  addBox(0.5, 0.9, 242, 234.4, 0.45, 129, pierMat);
  addBox(0.5, 0.9, 242, 245.6, 0.45, 129, pierMat);

  // Angled warm daylight sun casting colonnade stripes across the road
  const sun = new THREE.DirectionalLight(0xfff1dc, 3.6);
  sun.position.set(120, 48, 36);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -45;
  sun.shadow.camera.right = 45;
  sun.shadow.camera.top = 45;
  sun.shadow.camera.bottom = -45;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 260;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.04;
  sun.target.position.set(120, 0, 0);
  scene.add(sun, sun.target);

  return {
    scene,
    sun,
    sky,
    dispose() {
      sky.dispose();
      groundMat.dispose();
      roofMat.dispose();
      pierMat.dispose();
      pierGeo.dispose();
    },
  };
}

// Deterministic 180-frame, 480 m route shared identically across GI_OFF, N1_RASTER_AUTO, and N4_DDGI.
function buildTrajectory() {
  const frames = [];
  // 1. stationary (20f): at x=0, z=0 looking +X
  for (let i = 0; i < 20; i++) {
    frames.push({ frame: frames.length, phase: 'stationary', pos: [0, 1.8, 0], look: [16, 1.6, 0], speedMpf: 0, distM: 0 });
  }
  // 2. constant_speed (40f): x = 0 -> 160 m (4.0 m/frame)
  for (let i = 0; i < 40; i++) {
    const x = ((i + 1) / 40) * 160;
    frames.push({ frame: frames.length, phase: 'constant_speed', pos: [x, 1.8, 0], look: [x + 16, 1.6, 0], speedMpf: 4.0, distM: +x.toFixed(2) });
  }
  // 3. accel (40f): x = 160 -> 240 m (accelerating smoothly into corner)
  let prevX = 160;
  for (let i = 0; i < 40; i++) {
    const t = (i + 1) / 40;
    const x = 160 + 80 * (0.4 * t + 0.6 * t * t);
    frames.push({ frame: frames.length, phase: 'accel', pos: [x, 1.8, 0], look: [x + 16, 1.6, 0], speedMpf: +(x - prevX).toFixed(3), distM: +x.toFixed(2) });
    prevX = x;
  }
  // 4. turn_90 (20f): rotate heading from +X to +Z at (240, 1.8, 0)
  for (let i = 0; i < 20; i++) {
    const yaw = ((i + 1) / 20) * (Math.PI / 2);
    frames.push({ frame: frames.length, phase: 'turn_90', pos: [240, 1.8, 0], look: [240 + Math.cos(yaw) * 16, 1.6, Math.sin(yaw) * 16], speedMpf: 0, distM: 240 });
  }
  // 5. stop (30f): stationary at corner looking +Z (measures stop recovery)
  for (let i = 0; i < 30; i++) {
    frames.push({ frame: frames.length, phase: 'stop', pos: [240, 1.8, 0], look: [240, 1.6, 16], speedMpf: 0, distM: 240 });
  }
  // 6. return_leg (30f): z = 0 -> 240 m (8.0 m/frame, completing 480 m total)
  for (let i = 0; i < 30; i++) {
    const z = ((i + 1) / 30) * 240;
    frames.push({ frame: frames.length, phase: 'return_leg', pos: [240, 1.8, z], look: [240, 1.6, z + 16], speedMpf: 8.0, distM: +(240 + z).toFixed(2) });
  }
  return frames;
}

function applyPose(cam, sun, pose) {
  cam.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
  cam.lookAt(pose.look[0], pose.look[1], pose.look[2]);
  cam.updateMatrixWorld(true);
  if (sun) {
    sun.position.set(pose.pos[0] + 18, 48, pose.pos[2] + 24);
    sun.target.position.set(pose.pos[0], 0, pose.pos[2]);
    sun.target.updateMatrixWorld(true);
  }
}

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await engine.dev.step(1 / 60);
}

function checkImageFinite(img) {
  let nonFinite = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    if (!Number.isFinite(img.data[i]) || !Number.isFinite(img.data[i + 1]) || !Number.isFinite(img.data[i + 2])) {
      nonFinite++;
    }
  }
  return nonFinite;
}

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

// ---------- Phase 1: GI_OFF baseline ----------
async function runGiOff(route) {
  const fixture = buildColonnadedAvenue();
  const w = 640, h = 360;
  const engine = standaloneQuality({ tools: true,
    title: 'n-gi-off', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: FIXED_EV100 }, log: false },
  });
  try {
    const tBoot = performance.now();
    await engine.start();
    engine.scene = fixture.scene;
    engine.camera.aspect = w / h;
    engine.camera.updateProjectionMatrix();
    applyPose(engine.camera, fixture.sun, route[0]);
    await engine.quality.prepare(fixture.scene, engine.camera);
    await stepFrames(engine, 4);
    const bootMs = Math.round(performance.now() - tBoot);

    const wallMs = [];
    const gpuMs = [];
    let maxAlias = 0;
    const tRoute = performance.now();
    for (const pose of route) {
      applyPose(engine.camera, fixture.sun, pose);
      const tf = performance.now();
      await engine.dev.step(1 / 60);
      wallMs.push(+(performance.now() - tf).toFixed(3));
      const fd = engine.renderer.frame?.describe?.();
      if (Number.isFinite(fd?.gpuMs) && fd.gpuMs > 0) gpuMs.push(fd.gpuMs);
      maxAlias = Math.max(maxAlias, fd?.memory?.aliasViolations ?? 0);
    }
    const routeWallMs = Math.round(performance.now() - tRoute);
    const endPos = engine.camera.position.toArray().map(v => +v.toFixed(2));
    assert.equal(maxAlias, 0, 'GI_OFF aliasViolations must be 0');
    assert.equal(engine.quality.describe().gi.set, 'none', 'GI_OFF must have no engineGI');
    assert.equal(Math.round(endPos[0]), 240);
    assert.equal(Math.round(endPos[2]), 240);
    const out = {
      mode: 'GI_OFF',
      bootMs,
      routeFrames: route.length,
      routeWallMs,
      wallFrameMs: summarizeMs(wallMs),
      gpuFrameMs: summarizeMs(gpuMs),
      endCameraPos: endPos,
      aliasViolations: maxAlias,
      giSet: engine.quality.describe().gi.set,
    };
    console.log('GI_OFF', JSON.stringify(out));
    return out;
  } finally {
    fixture.dispose();
    await engine.dispose();
  }
}

// ---------- Phase 2: N1_RASTER_AUTO (pure raster CubeMap readback) ----------
async function runN1RasterAuto(route) {
  const fixture = buildColonnadedAvenue();
  const w = 640, h = 360;
  const engine = standaloneQuality({ tools: true,
    brickGi: true, title: 'n1-raster-auto', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: FIXED_EV100 }, log: false },
  });
  try {
    const tBoot = performance.now();
    await engine.start();
    engine.scene = fixture.scene;
    engine.camera.aspect = w / h;
    engine.camera.updateProjectionMatrix();
    applyPose(engine.camera, fixture.sun, route[0]);
    engine.gfx.gi.set({ auto: true });
    await engine.quality.prepare(fixture.scene, engine.camera);
    const bootMs = Math.round(performance.now() - tBoot);

    const samples = [];
    const wallMs = [];
    const gpuMs = [];
    let maxAlias = 0;
    let firstUsableFrame = null;
    let firstUsableMs = null;
    let peakPending = 0;
    let peakBricks = 0;
    let peakCandidates = 0;
    let peakCoveredProbes = 0;
    let peakResidentProbes = 0;
    let peakCapturedProbes = 0;
    let peakDropped = 0;
    let curZeroRun = 0, maxZeroRun = 0;
    let curUnderRun = 0, maxUnderRun = 0;
    let totalUnderFrames = 0;
    let stopRecoveryFrames = null;
    let stopStartFrame = null;

    const tRoute = performance.now();
    for (const pose of route) {
      applyPose(engine.camera, fixture.sun, pose);
      const tf = performance.now();
      await engine.dev.step(1 / 60);
      const dt = +(performance.now() - tf).toFixed(3);
      wallMs.push(dt);
      const elapsed = Math.round(performance.now() - tRoute);

      const p = engine.gfx.gi.poolInfo();
      const a = p?.auto ?? { bricks: 0, baked: 0, pending: 0, candidates: 0, coveredProbes: 0, dropped: 0 };
      const bricks = a.bricks ?? 0;
      const baked = a.baked ?? 0;
      const pending = a.pending ?? 0;
      const candidates = a.candidates ?? 0;
      const coveredProbes = a.coveredProbes ?? 0;
      const residentProbes = p?.probes?.resident ?? 0;
      const capturedProbes = p?.probes?.captured ?? 0;
      const dropped = a.dropped ?? 0;
      const coverage = bricks > 0 ? +(baked / bricks).toFixed(3) : 0;

      if (firstUsableFrame === null && baked > 0) {
        firstUsableFrame = pose.frame;
        firstUsableMs = elapsed;
      }
      peakPending = Math.max(peakPending, pending);
      peakBricks = Math.max(peakBricks, bricks);
      peakCandidates = Math.max(peakCandidates, candidates);
      peakCoveredProbes = Math.max(peakCoveredProbes, coveredProbes);
      peakResidentProbes = Math.max(peakResidentProbes, residentProbes);
      peakCapturedProbes = Math.max(peakCapturedProbes, capturedProbes);
      peakDropped = Math.max(peakDropped, dropped);

      if (baked === 0) { curZeroRun++; maxZeroRun = Math.max(maxZeroRun, curZeroRun); }
      else curZeroRun = 0;

      const underBaked = bricks === 0 || baked < bricks;
      if (underBaked) { curUnderRun++; maxUnderRun = Math.max(maxUnderRun, curUnderRun); totalUnderFrames++; }
      else curUnderRun = 0;

      if (pose.phase === 'stop') {
        if (stopStartFrame === null) stopStartFrame = pose.frame;
        if (stopRecoveryFrames === null && bricks > 0 && baked === bricks && pending === 0) {
          stopRecoveryFrames = pose.frame - stopStartFrame + 1;
        }
      }

      const fd = engine.renderer.frame?.describe?.();
      if (Number.isFinite(fd?.gpuMs) && fd.gpuMs > 0) gpuMs.push(fd.gpuMs);
      maxAlias = Math.max(maxAlias, fd?.memory?.aliasViolations ?? 0);

      samples.push({
        f: pose.frame,
        phase: pose.phase,
        distM: pose.distM,
        bricks,
        baked,
        pending,
        candidates,
        coveredProbes,
        residentProbes,
        capturedProbes,
        coverage,
        unsettled: p?.unsettled ?? 0,
        dropped,
        memoryMB: p?.memoryMB ?? 0,
        cpuBudgetedMs: p?.cpu?.budgetedMs ?? 0,
        wallMs: dt,
      });
    }
    const routeWallMs = Math.round(performance.now() - tRoute);

    // Aggregate per-phase near-field coverage curve
    const phaseStats = {};
    for (const s of samples) {
      phaseStats[s.phase] ??= { frames: 0, sumCov: 0, minCov: 1, maxPending: 0, endBaked: 0, endBricks: 0, endPending: 0, endCaptured: 0 };
      const st = phaseStats[s.phase];
      st.frames++;
      st.sumCov += s.coverage;
      st.minCov = Math.min(st.minCov, s.coverage);
      st.maxPending = Math.max(st.maxPending, s.pending);
      st.endBaked = s.baked;
      st.endBricks = s.bricks;
      st.endPending = s.pending;
      st.endCaptured = s.capturedProbes;
    }
    for (const st of Object.values(phaseStats)) {
      st.avgCov = +(st.sumCov / st.frames).toFixed(3);
      delete st.sumCov;
    }

    // Diagnostic pass: frozen resident set / paused move at the end of the route
    const lastPose = route[route.length - 1];
    applyPose(engine.camera, fixture.sun, lastPose);
    const tFrozen = performance.now();
    let frozenFrames = 0;
    let frozenConverged = false;
    let frozenStart = null;
    let frozenEnd = null;
    for (let i = 0; i < 180; i++) {
      await engine.dev.step(1 / 60);
      frozenFrames++;
      const p = engine.gfx.gi.poolInfo();
      const a = p?.auto ?? { bricks: 0, baked: 0, pending: 0, candidates: 0 };
      if (!frozenStart) frozenStart = { bricks: a.bricks, baked: a.baked, pending: a.pending, captured: p?.probes?.captured ?? 0 };
      frozenEnd = { bricks: a.bricks, baked: a.baked, pending: a.pending, captured: p?.probes?.captured ?? 0, memoryMB: p?.memoryMB ?? 0 };
      if (a.bricks > 0 && a.baked === a.bricks && a.pending === 0) {
        frozenConverged = true;
        break;
      }
    }
    const frozenMs = Math.round(performance.now() - tFrozen);
    assert.equal(maxAlias, 0, 'N1_RASTER_AUTO aliasViolations must be 0');

    const finalPool = engine.gfx.gi.poolInfo();
    const out = {
      mode: 'N1_RASTER_AUTO',
      fixture: 'synthetic-480m-colonnaded-avenue',
      bootMs,
      routeFrames: route.length,
      routeWallMs,
      wallFrameMs: summarizeMs(wallMs),
      gpuFrameMs: summarizeMs(gpuMs),
      firstUsableFrame,
      firstUsableMs,
      peakPending,
      peakBricks,
      peakCandidates,
      peakCoveredProbes,
      peakResidentProbes,
      peakCapturedProbes,
      peakDropped,
      maxConsecutiveZeroBakedFrames: maxZeroRun,
      maxConsecutiveUnderBakedFrames: maxUnderRun,
      totalUnderBakedFrames: totalUnderFrames,
      stopRecoveryFrames,
      stopRecoveredWithin30f: stopRecoveryFrames !== null,
      memoryMB: finalPool?.memoryMB ?? 0,
      tierBudgetMs: finalPool?.cpu?.budgetMs ?? null,
      coverLastMs: finalPool?.cover?.lastMs ?? null,
      coverPasses: finalPool?.cover?.passes ?? null,
      phaseStats,
      frozenDiagnostic: {
        pausedAtDistM: lastPose.distM,
        maxFrames: 180,
        framesRun: frozenFrames,
        wallMs: frozenMs,
        converged: frozenConverged,
        start: frozenStart,
        end: frozenEnd,
      },
      // Keep compact decimated timeline (every 10th frame + last) for report plots
      timeline: samples.filter((_, i) => i % 10 === 0 || i === samples.length - 1),
      aliasViolations: maxAlias,
    };
    console.log('N1_RASTER_AUTO', JSON.stringify({
      firstUsableFrame, firstUsableMs, peakPending, peakBricks, peakCandidates,
      maxZeroRun, maxUnderRun, totalUnderFrames, stopRecoveryFrames,
      routeWallMs, memoryMB: out.memoryMB, frozenDiagnostic: out.frozenDiagnostic, aliasViolations: maxAlias,
    }));
    return out;
  } finally {
    fixture.dispose();
    await engine.dispose();
  }
}

// ---------- Phase 3: N3_EDGE_CASES (pure raster + DDGI) ----------
function buildEdgeCaseRoom() {
  const scene = new THREE.Scene();
  const sky = makeSkyEnv(0x6390d8, 0xe0e8f2, 0x6f5e4b, 1.0);
  scene.background = sky;
  scene.environment = sky;
  const wallMat = new THREE.MeshStandardMaterial({ color: 0xc2b8aa, roughness: 0.88, metalness: 0.0, shadowSide: THREE.FrontSide });
  const doorMat = new THREE.MeshStandardMaterial({ color: 0x7b4c2d, roughness: 0.72, metalness: 0.0, shadowSide: THREE.FrontSide });
  const add = (sx, sy, sz, x, y, z, mat = wallMat) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  add(40, 0.3, 40, 0, -0.15, 0);        // ground
  add(8, 0.4, 8, 0, 3.2, 0);            // thick roof
  add(0.4, 3.0, 8, -3.8, 1.5, 0);       // west wall
  add(0.4, 3.0, 8, 3.8, 1.5, 0);        // east wall
  add(8, 3.0, 0.4, 0, 1.5, -3.8);       // north wall
  // Split south wall with doorway x in [-1.0, 1.0]
  add(3.0, 3.0, 0.4, -2.5, 1.5, 3.8);
  add(3.0, 3.0, 0.4, 2.5, 1.5, 3.8);
  const door = add(2.0, 2.6, 0.25, 0, 1.3, 3.8, doorMat);

  // Far pad at x = 120 for teleport test
  add(12, 0.3, 12, 120, -0.15, 0);
  add(6, 0.4, 6, 120, 3.2, 0);

  const sun = new THREE.DirectionalLight(0xfff0d6, 4.0);
  sun.position.set(14, 18, 12);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.bias = -0.0005;
  scene.add(sun);

  return {
    scene,
    door,
    sun,
    sky,
    dispose() { sky.dispose(); wallMat.dispose(); doorMat.dispose(); },
  };
}

async function runN3EdgeCasesForMode(label, ddgi) {
  const room = buildEdgeCaseRoom();
  const w = 320, h = 180;
  const engine = standaloneQuality({ tools: true,
    brickGi: !ddgi, title: `n3-${label}`, width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi, upscaler: 'off', exposure: { ev100: FIXED_EV100 }, log: false },
  });
  try {
    await engine.start();
    engine.scene = room.scene;
    engine.camera.aspect = w / h;
    engine.camera.updateProjectionMatrix();
    engine.camera.position.set(0, 1.6, 1.4);
    // Face the south doorway so both the door and sunlit ground are in the sample.
    engine.camera.lookAt(0, 0.4, 4.6);
    engine.camera.updateMatrixWorld(true);
    if (!ddgi) engine.gfx.gi.set({ auto: true });
    await engine.quality.prepare(room.scene, engine.camera);
    await stepFrames(engine, 12);

    const checks = {};
    let maxAlias = 0;
    const sampleState = async (name) => {
      const lin = await readLin(engine);
      const nonFinite = checkImageFinite(lin);
      let sum = 0;
      for (let i = 0; i < lin.data.length; i += 4) sum += lum(lin.data[i], lin.data[i + 1], lin.data[i + 2]);
      const meanLum = +(sum / (lin.width * lin.height)).toFixed(5);
      const fd = engine.renderer.frame?.describe?.();
      const av = fd?.memory?.aliasViolations ?? 0;
      maxAlias = Math.max(maxAlias, av);
      assert.equal(nonFinite, 0, `${label}/${name}: detected ${nonFinite} non-finite pixels`);
      assert.equal(av, 0, `${label}/${name}: aliasViolations=${av}`);
      return { meanLum, nonFinite, aliasViolations: av };
    };

    // 1. Door opening toggle
    const closedStats = await sampleState('doorClosed');
    room.door.position.x = 2.4; // slide door open
    room.door.updateMatrixWorld(true);
    await stepFrames(engine, 10);
    const openStats = await sampleState('doorOpen');
    assert.notEqual(openStats.meanLum, closedStats.meanLum, label + ': sliding the door did not affect the frame');
    checks.doorToggle = { closed: closedStats, open: openStats };

    // 2. Sudden day -> night directional light jump
    const dayStats = await sampleState('day');
    room.sun.intensity = 0.05;
    room.sun.color.setHex(0x6b88c9);
    await stepFrames(engine, 10);
    const nightStats = await sampleState('night');
    checks.dayNightJump = { day: dayStats, night: nightStats, droppedLum: nightStats.meanLum < dayStats.meanLum };
    assert.ok(checks.dayNightJump.droppedLum, label + ': day/night luminance did not drop: ' + JSON.stringify(checks.dayNightJump));

    // 3. 120 m teleport
    const oBefore = ddgi ? engine.quality.describe().gi.ddgi.origins : engine.gfx.gi.poolInfo()?.window?.origin ?? null;
    engine.camera.position.set(120, 1.6, 8);
    engine.camera.lookAt(120, 1.4, 0);
    engine.camera.updateMatrixWorld(true);
    await stepFrames(engine, 10);
    const tpStats = await sampleState('teleport120m');
    const oAfter = ddgi ? engine.quality.describe().gi.ddgi.origins : engine.gfx.gi.poolInfo()?.window?.origin ?? null;
    checks.teleport120m = { originBefore: oBefore, originAfter: oAfter, originMoved: JSON.stringify(oBefore) !== JSON.stringify(oAfter), ...tpStats };
    assert.equal(checks.teleport120m.originMoved, true, `${label}: origin must follow 120 m teleport`);

    // 4. Low-tier budget check
    const qDesc = engine.quality.describe();
    const pInfo = !ddgi ? engine.gfx.gi.poolInfo() : null;
    const ddgiInfo = ddgi ? qDesc.gi.ddgi : null;
    checks.lowTierBudget = ddgi
      ? { preset: 'low', memoryMB: ddgiInfo.memoryMB, clears: ddgiInfo.clears, aliasViolations: maxAlias }
      : { preset: 'low', memoryMB: pInfo?.memoryMB ?? 0, cpuBudgetMs: pInfo?.cpu?.budgetMs ?? null, tierSpacing: pInfo?.spacing ?? null, aliasViolations: maxAlias };

    console.log(`N3_${label.toUpperCase()}`, JSON.stringify(checks));
    return checks;
  } finally {
    room.dispose();
    await engine.dispose();
  }
}

// ---------- Phase 4: N4_DDGI on the exact same 480 m route ----------
async function runN4Ddgi(route) {
  const fixture = buildColonnadedAvenue();
  const w = 640, h = 360;
  const engine = standaloneQuality({ tools: true,
    title: 'n4-ddgi-480m', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: FIXED_EV100 }, log: false },
  });
  try {
    const tBoot = performance.now();
    await engine.start();
    engine.scene = fixture.scene;
    engine.camera.aspect = w / h;
    engine.camera.updateProjectionMatrix();
    applyPose(engine.camera, fixture.sun, route[0]);
    await engine.quality.prepare(fixture.scene, engine.camera);
    assert.equal(engine.quality.describe().gi.set, 'ddgi', 'N4_DDGI must activate DDGI');
    assert.equal(engine.renderer.raytracing.shadows, false, 'N4_DDGI must keep ray shadows off');
    assert.equal(engine.renderer.raytracing.reflections, false, 'N4_DDGI must keep ray reflections off');
    assert.equal(engine.renderer.raytracing.probes, true, 'N4_DDGI must keep probes=true');

    // Frame 1 cold burst
    await stepFrames(engine, 1);
    const coldF1Ms = Math.round(performance.now() - tBoot);
    const ddgiBefore = engine.quality.describe().gi.ddgi;

    const wallMs = [];
    const gpuMs = [];
    const ddgiPassMs = [];
    let maxAlias = 0;
    const tRoute = performance.now();
    for (const pose of route) {
      applyPose(engine.camera, fixture.sun, pose);
      const tf = performance.now();
      await engine.dev.step(1 / 60);
      wallMs.push(+(performance.now() - tf).toFixed(3));
      const fd = engine.renderer.frame?.describe?.();
      if (Number.isFinite(fd?.gpuMs) && fd.gpuMs > 0) gpuMs.push(fd.gpuMs);
      const passes = (fd?.passes || fd?.nodes || []).filter(p => p.name?.startsWith('ddgi.') && Number.isFinite(p.gpuMs));
      if (passes.length) ddgiPassMs.push(passes.reduce((a, b) => a + b.gpuMs, 0));
      maxAlias = Math.max(maxAlias, fd?.memory?.aliasViolations ?? 0);
    }
    const routeWallMs = Math.round(performance.now() - tRoute);
    const ddgiAfter = engine.quality.describe().gi.ddgi;
    assert.equal(maxAlias, 0, 'N4_DDGI aliasViolations must be 0');
    assert.notDeepEqual(ddgiBefore.origins, ddgiAfter.origins, 'DDGI cascade origins must scroll along 480 m route');

    const out = {
      mode: 'N4_DDGI',
      fixture: 'synthetic-480m-colonnaded-avenue',
      coldF1Ms,
      routeFrames: route.length,
      routeWallMs,
      wallFrameMs: summarizeMs(wallMs),
      gpuFrameMs: summarizeMs(gpuMs),
      ddgiGpuPassMs: summarizeMs(ddgiPassMs),
      cpuReadbacks: null,   // not instrumented
      memoryMB: ddgiAfter.memoryMB,
      clears: ddgiAfter.clears,
      originsBefore: ddgiBefore.origins,
      originsAfter: ddgiAfter.origins,
      ddgiDescribe: ddgiAfter,
      aliasViolations: maxAlias,
    };
    console.log('N4_DDGI', JSON.stringify({
      coldF1Ms, routeWallMs, wallP50: out.wallFrameMs.p50, wallP95: out.wallFrameMs.p95,
      gpuP50: out.gpuFrameMs.p50, gpuP95: out.gpuFrameMs.p95,
      ddgiP50: out.ddgiGpuPassMs.p50, ddgiP95: out.ddgiGpuPassMs.p95,
      memoryMB: out.memoryMB, clears: out.clears, originsBefore: out.originsBefore, originsAfter: out.originsAfter, aliasViolations: maxAlias,
    }));
    return out;
  } finally {
    fixture.dispose();
    await engine.dispose();
  }
}

// ---------- Phase 5: F-014 courtyard-hall indoor-outdoor exposure comparison ----------
function exposureStats(lin, rgbaBytes) {
  const lums = [];
  let hiClip = 0, darkClip = 0;
  const total = lin.width * lin.height;
  for (let i = 0; i < lin.data.length; i += 4) {
    const l = lum(lin.data[i], lin.data[i + 1], lin.data[i + 2]);
    lums.push(l);
    if (l > 1.0) hiClip++;
    if (l < 0.005) darkClip++;
  }
  lums.sort((a, b) => a - b);
  let clip254 = 0;
  for (let i = 0; i < rgbaBytes.length; i += 4) {
    if (Math.max(rgbaBytes[i], rgbaBytes[i + 1], rgbaBytes[i + 2]) >= 254) clip254++;
  }
  return {
    medianLum: +lums[lums.length >> 1].toFixed(4),
    p10Lum: +lums[Math.floor(lums.length * 0.1)].toFixed(4),
    p90Lum: +lums[Math.floor(lums.length * 0.9)].toFixed(4),
    hiClipPct: +((hiClip / total) * 100).toFixed(2),
    darkClipPct: +((darkClip / total) * 100).toFixed(2),
    displayClip254Pct: +((clip254 / total) * 100).toFixed(2),
  };
}

async function runF014StaticViews() {
  const cw = 960, ch = 540;
  const results = {};
  for (const camKey of ['hall', 'exterior', 'transition']) {
    results[camKey] = {};
    for (const mode of ['fixed', 'auto']) {
      const { scene, camera, beforeRender } = buildCourtyard({ cam: camKey });
      const daylight = staticDaylight(scene);
      const qOpts = {
        preset: 'low', rt: false, ddgi: true, upscaler: 'off', log: false,
        ...(mode === 'fixed' ? { exposure: { ev100: FIXED_EV100 } } : {}),
      };
      const engine = standaloneQuality({ tools: true, autoExposure: mode === 'auto', title: `f014-${camKey}-${mode}`, width: cw, height: ch, headless: true, lights: false, quality: qOpts });
      try {
        await engine.start();
        if (beforeRender) await beforeRender(engine.renderer);
        engine.scene = scene;
        engine.camera = camera;
        await engine.quality.prepare(scene, camera);
        camera.aspect = cw / ch;
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld(true);
        // Let DDGI converge and auto-exposure settle over 60 frames
        await stepFrames(engine, 60);
        const actual = engine.quality.describe().exposure.mode;
        assert.equal(actual, mode, camKey + ': exposure mode');
        const expVal = await engine.quality.readExposure();
        assert.ok(Number.isFinite(expVal) && expVal > 0, 'no valid exposure reading');
        const bytes = engine.renderer.readPixels();
        const lin = await readLin(engine);
        const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations ?? 0;
        assert.equal(aliasViol, 0);
        const stats = exposureStats(lin, bytes);
        results[camKey][mode] = {
          mode: actual,
          exposure: expVal !== null ? +expVal.toFixed(4) : null,
          ...stats,
          aliasViolations: aliasViol,
        };
        console.log(`F014 ${camKey}/${mode}`, JSON.stringify(results[camKey][mode]));
      } finally {
        daylight?.map?.dispose();
        await engine.dispose();
      }
    }
  }
  return results;
}

const route = buildTrajectory();
const giOff = await runGiOff(route);
const n1RasterAuto = await runN1RasterAuto(route);
const n3Raster = await runN3EdgeCasesForMode('raster', false);
const n3Ddgi = await runN3EdgeCasesForMode('ddgi', true);
const n4Ddgi = await runN4Ddgi(route);
const f014StaticViews = await runF014StaticViews();

const report = {
  generatedAt: new Date().toISOString(),
  fixture: {
    name: 'synthetic-480m-colonnaded-avenue',
    disclaimer: 'Explicit synthetic fixture with thick solid roof overhangs and piers along a 480 m straight + 90-degree turn + return leg. Does not claim to reproduce any external missing scene.',
    frames: route.length,
    totalDistanceM: 480,
    phases: ['stationary(20f)', 'constant_speed(40f)', 'accel(40f)', 'turn_90(20f)', 'stop(30f)', 'return_leg(30f)'],
  },
  giOff,
  n1RasterAuto,
  n3EdgeCases: {
    raster: n3Raster,
    ddgi: n3Ddgi,
    adr002Decision: 'Per approved ADR-002, zero-RayQuery hosts (nuclear/old GPU/browser) stay on static Lightmap or sparse static probes + sky/SSR/GTAO rather than piling dynamic high-speed scheduling onto CubeMap GPU->CPU readbacks.',
  },
  n4Ddgi,
  f014StaticViews,
};

mkdirSync(resolve('out'), { recursive: true });
const outPath = resolve('out/n-highspeed-gi-result.json');
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`WROTE ${outPath}`);
console.log('N1-N3-N4 HIGHSPEED GI CHECK FINISHED');
process.exit(0);
