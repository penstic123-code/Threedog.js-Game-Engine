#!/usr/bin/env node
// Formal maintenance verification for cards C1 (indirect GI separation), C2 (shadow stability,
// closing F-015), and C3 (AO & reflections, closing F-012).
// Uses only self-authored scene courtyard-hall.js and controlled analytic fixtures.
// Zero legacy villa/bedroom scenes are loaded anywhere in this script.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { runFrames } = await import('../src/scripted.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { skyGround } = await import('../scene/skyGround.js');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');

const FIXED_EXP = 0.18;
const EV100 = exposureToEv100(FIXED_EXP);
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const round = (v, n = 5) => (Number.isFinite(v) ? +v.toFixed(n) : null);

async function stepFrames(engine, n = 1) {
  let maxAlias = 0;
  for (let i = 0; i < n; i++) {
    await runFrames(engine, 1);
    const av = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
    if (av > maxAlias) maxAlias = av;
  }
  return maxAlias;
}

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

function makeUniformEnv(r, g = r, b = r, size = 4) {
  const data = new Float32Array(size * (size / 2) * 4);
  for (let i = 0; i < size * (size / 2); i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 1;
  }
  const tex = new THREE.DataTexture(data, size, size / 2, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function projectBox(cam, worldPos, width, height, halfPx = 10) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * width);
  const cy = Math.round((0.5 - v.y * 0.5) * height);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

function boxStats(img, [x0, y0, w, h]) {
  const vals = [];
  let rS = 0;
  let gS = 0;
  let bS = 0;
  let nonFinite = 0;
  const xs = Math.max(0, x0);
  const xe = Math.min(img.width, x0 + w);
  const ys = Math.max(0, y0);
  const ye = Math.min(img.height, y0 + h);
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i];
      const g = img.data[i + 1];
      const b = img.data[i + 2];
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        nonFinite++;
        continue;
      }
      vals.push(lum(r, g, b));
      rS += r;
      gS += g;
      bS += b;
    }
  }
  vals.sort((a, b) => a - b);
  const n = vals.length;
  if (!n) return { median: 0, mean: 0, bOverR: null, max: 0, nonFinite, empty: true };
  const mR = rS / n;
  const mG = gS / n;
  const mB = bS / n;
  return {
    median: round(vals[n >> 1]),
    mean: round(lum(mR, mG, mB)),
    max: round(vals[n - 1]),
    bOverR: mR > 1e-6 ? round(mB / mR, 3) : null,
    nonFinite,
  };
}

function frameStats(img) {
  let sum = 0;
  let max = 0;
  let nonFinite = 0;
  let n = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      nonFinite++;
      continue;
    }
    const v = lum(r, g, b);
    sum += v;
    if (v > max) max = v;
    n++;
  }
  return { meanLum: round(n ? sum / n : 0, 6), maxLum: round(max, 6), nonFinite };
}

function boxDiff(a, b, [x0, y0, w, h]) {
  let absSum = 0;
  let maxDiff = 0;
  let n = 0;
  const xs = Math.max(0, x0);
  const xe = Math.min(a.width, x0 + w);
  const ys = Math.max(0, y0);
  const ye = Math.min(a.height, y0 + h);
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * a.width + x) * 4;
      const la = lum(a.data[i], a.data[i + 1], a.data[i + 2]);
      const lb = lum(b.data[i], b.data[i + 1], b.data[i + 2]);
      const d = Math.abs(la - lb);
      absSum += d;
      if (d > maxDiff) maxDiff = d;
      n++;
    }
  }
  return { meanAbsDiff: round(n ? absSum / n : 0, 6), maxAbsDiff: round(maxDiff, 6), pixels: n };
}

function setAoEnabled(engine, enabled) {
  const handles = engine.gfx.post.byRole('ao', 'ao');
  for (const h of handles) h.enabled = enabled;
  return handles.length;
}

function addThickBox(scene, x0, x1, y0, y1, z0, z1, mat, name = '') {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat);
  if (name) mesh.name = name;
  mesh.position.set((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
}

function addSealedRoom(scene, wallMat, { t = 0.4, w = 6, h = 3, d = 6 } = {}) {
  const hw = w * 0.5;
  const hd = d * 0.5;
  addThickBox(scene, -hw - t, hw + t, -t, 0, -hd - t, hd + t, wallMat, 'floor');
  addThickBox(scene, -hw - t, hw + t, h, h + t, -hd - t, hd + t, wallMat, 'roof');
  addThickBox(scene, -hw - t, -hw, 0, h, -hd - t, hd + t, wallMat, 'wall_w');
  addThickBox(scene, hw, hw + t, 0, h, -hd - t, hd + t, wallMat, 'wall_e');
  addThickBox(scene, -hw, hw, 0, h, -hd - t, -hd, wallMat, 'wall_n');
  addThickBox(scene, -hw, hw, 0, h, hd, hd + t, wallMat, 'wall_s');
}

function makeCourtyardBoxes(cam, width, height) {
  return {
    frame: [0, 0, width, height],
    leftWallNearWin: projectBox(cam, [-3.98, 1.8, 2.9], width, height, 10),
    dividerWallMid: projectBox(cam, [1.14, 1.85, -3.0], width, height, 14),
    alcoveWallRight: projectBox(cam, [1.49, 1.85, -3.0], width, height, 14),
    terracottaWall: projectBox(cam, [-1.5, 2.0, -4.45], width, height, 20),
    ceilingMid: projectBox(cam, [-1.2, 3.78, -0.8], width, height, 16),
    shadedOpenFloor: projectBox(cam, [0.4, 0.02, -2.5], width, height, 12),
    brassLampPole: projectBox(cam, [0.72, 0.9, -2.05], width, height, 2),
  };
}

function checkDdgi(engine) {
  const { giState, gi } = engine.quality.describe();
  assert.ok(giState.state === 'ddgi' && giState.updated, 'DDGI did not update: ' + JSON.stringify(giState));
  return gi.ddgi;
}

async function waitRasterGiBake(engine, maxFrames = 420) {
  const auto = () => engine.gfx.gi.poolInfo()?.auto ?? null;
  let f = 0;
  for (; f < maxFrames; f++) {
    await runFrames(engine, 1);
    const a = auto();
    if (f >= 12 && a && a.baked > 0 && a.pending === 0) break;
  }
  await stepFrames(engine, 10);
  const info = auto();
  assert.ok(info?.on && info.baked > 0 && info.pending === 0, 'raster-auto GI did not finish baking: ' + JSON.stringify(info));
  return info;
}

// ---------------------------------------------------------------------------
// C1: Indirect GI separation
// ---------------------------------------------------------------------------
async function runC1() {
  const W = 960;
  const H = 540;
  const matrix = [];
  const brassCache = {};
  let maxAlias = 0;

  for (const giMode of ['off', 'raster-auto', 'ddgi']) {
    for (const expMode of ['fixed', 'auto']) {
      const isDDGI = giMode === 'ddgi';
      const isAuto = giMode === 'raster-auto';
      const { scene, camera, beforeRender } = buildCourtyard({ cam: 'hall' });
      const daylight = staticDaylight(scene);
      const quality = {
        preset: 'low',
        rt: false,
        ddgi: isDDGI,
        upscaler: 'off',
        log: false,
        ...(expMode === 'fixed' ? { exposure: { ev100: EV100 } } : {}),
      };
      const engine = standaloneQuality({
        title: `c1-${giMode}-${expMode}`,
        width: W,
        height: H,
        headless: true,
        lights: false,
        brickGi: isAuto,
        autoExposure: expMode === 'auto',
        quality,
      });
      const t0 = performance.now();
      try {
        engine.gfx.gi.set({ auto: isAuto });
        await engine.start();
        if (beforeRender) await beforeRender(engine.renderer);
        engine.scene = scene;
        engine.camera = camera;
        camera.aspect = W / H;
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld(true);
        await engine.quality.prepare(scene, camera);

        let giInfo = { set: giMode };
        if (isAuto) {
          const info = await waitRasterGiBake(engine, 420);
          giInfo = { set: 'raster-auto', bricks: info?.bricks ?? 0, baked: info?.baked ?? 0, pending: info?.pending ?? 0 };
        } else if (isDDGI) {
          maxAlias = Math.max(maxAlias, await stepFrames(engine, 28));
          const ddgiDesc = checkDdgi(engine);
          giInfo = { set: 'ddgi', memoryMB: ddgiDesc?.memoryMB ?? 0 };
        } else {
          maxAlias = Math.max(maxAlias, await stepFrames(engine, 10));
        }

        if (expMode === 'auto') {
          engine.quality.resetExposure();
          maxAlias = Math.max(maxAlias, await stepFrames(engine, 20));
        }
        assert.equal(engine.quality.describe().exposure.mode, expMode, 'C1 exposure mode');
        const exposure = round(await engine.quality.readExposure(), 4);
        const lin = await readLin(engine);
        const boxes = makeCourtyardBoxes(camera, W, H);
        const stats = Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, boxStats(lin, b)]));
        const ms = Math.round(performance.now() - t0);
        const aliasViolations = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
        maxAlias = Math.max(maxAlias, aliasViolations);
        assert.equal(aliasViolations, 0, `C1 ${giMode}/${expMode} aliasViolations=${aliasViolations}`);

        const row = {
          giMode,
          expMode,
          exposure,
          ms,
          giInfo,
          leftWallNearWin: stats.leftWallNearWin.median,
          dividerWallMid: stats.dividerWallMid.median,
          alcoveWallRight: stats.alcoveWallRight.median,
          terracottaWall: stats.terracottaWall.median,
          terracottaBR: stats.terracottaWall.bOverR,
          ceilingMid: stats.ceilingMid.median,
          shadedOpenFloor: stats.shadedOpenFloor.median,
          brassLampPole: stats.brassLampPole,
        };
        matrix.push(row);
        if (expMode === 'fixed' && (giMode === 'raster-auto' || giMode === 'ddgi')) {
          brassCache[giMode] = stats.brassLampPole;
        }
        console.log(`C1_MATRIX ${JSON.stringify(row)}`);
      } finally {
        daylight?.map?.dispose();
        await engine.dispose();
      }
    }
  }

  // Isolated env / GI volume / lightmap / AO contribution deltas (analytic fixture, zero double counting).
  let isolation = null;
  {
    const w = 320;
    const h = 180;
    const engine = standaloneQuality({
      brickGi: true,
      title: 'c1-isolation',
      width: w,
      height: h,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    const env = makeUniformEnv(1.0);
    try {
      engine.gfx.gi.set({ auto: false });
      await engine.start();
      const scene = engine.scene;
      const cam = new THREE.PerspectiveCamera(50, w / h, 0.1, 50);
      cam.position.set(0, 4.5, 4.5);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      engine.camera = cam;

      const E = 2.0;
      const lightMap = new THREE.DataTexture(new Float32Array(4 * 4 * 4).fill(E), 4, 4, THREE.RGBAFormat, THREE.FloatType);
      lightMap.channel = 1;
      lightMap.needsUpdate = true;

      const makePlane = (x, mat) => {
        const g = new THREE.PlaneGeometry(2.2, 2.2).rotateX(-Math.PI / 2);
        g.setAttribute('uv1', g.attributes.uv.clone());
        const m = new THREE.Mesh(g, mat);
        m.position.x = x;
        m.receiveShadow = true;
        scene.add(m);
        return m;
      };
      makePlane(-1.5, new THREE.MeshLambertMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), lightMap }));
      makePlane(1.5, new THREE.MeshLambertMaterial({ color: new THREE.Color(0.5, 0.5, 0.5) }));
      // Occluder box right beside the plain floor patch to trigger GTAO contact darkening.
      const occ = new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.0, 0.8), new THREE.MeshLambertMaterial({ color: 0x808080 }));
      occ.position.set(1.5, 0.5, -0.8);
      scene.add(occ);

      const boxLM = projectBox(cam, [-1.5, 0, 0], w, h, 8);
      const boxPlain = projectBox(cam, [1.5, 0, -0.2], w, h, 8);
      const readPair = async () => {
        const img = await readLin(engine);
        return { lm: boxStats(img, boxLM).mean, plain: boxStats(img, boxPlain).mean };
      };

      await engine.quality.prepare(scene, cam);
      setAoEnabled(engine, false);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const base = await readPair();

      scene.environment = env;
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const envOnly = await readPair();

      setAoEnabled(engine, true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const envPlusAo = await readPair();

      setAoEnabled(engine, false);
      const vol = engine.gfx.gi.add({ kind: 'volume', name: 'c1-iso-vol', box: { min: [-3.5, -0.5, -2.0], max: [3.5, 2.5, 2.0] } });
      let ready = false;
      vol.whenReady.then(() => { ready = true; });
      for (let f = 0; f < 4000 && !ready; f++) await runFrames(engine, 1);
      assert.equal(ready, true, 'C1 isolation GI volume failed to bake');
      const envPlusGi = await readPair();

      setAoEnabled(engine, true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const envPlusGiPlusAo = await readPair();
      vol.remove();

      const lmDriftEnv = Math.abs(envOnly.lm - base.lm) / Math.max(1e-5, base.lm);
      const lmDriftGi = Math.abs(envPlusGi.lm - envOnly.lm) / Math.max(1e-5, envOnly.lm);
      const lmDriftAo = Math.abs(envPlusGiPlusAo.lm - envPlusGi.lm) / Math.max(1e-5, envPlusGi.lm);
      assert.ok(lmDriftEnv <= 0.01 && lmDriftGi <= 0.01 && lmDriftAo <= 0.01, `C1 lightmap owner drift too high: env=${lmDriftEnv}, gi=${lmDriftGi}, ao=${lmDriftAo}`);
      assert.ok(envOnly.plain > base.plain + 0.05, 'C1 env should light plain floor');
      assert.ok(envPlusAo.plain < envOnly.plain, 'C1 AO should reduce indirect plain floor luminance beside occluder');

      isolation = {
        base,
        envOnly,
        envPlusAo,
        envPlusGi,
        envPlusGiPlusAo,
        lmDriftPct: { env: round(lmDriftEnv * 100, 3), gi: round(lmDriftGi * 100, 3), ao: round(lmDriftAo * 100, 3) },
        aoDeltaPlain: round(envPlusAo.plain - envOnly.plain),
        giDeltaPlain: round(envPlusGi.plain - envOnly.plain),
        giAoDeltaPlain: round(envPlusGiPlusAo.plain - envPlusGi.plain),
      };
      console.log(`C1_ISOLATION ${JSON.stringify(isolation)}`);
    } finally {
      env.dispose();
      await engine.dispose();
    }
  }

  // Sealed dark room negative control under DDGI (< 0.005).
  let sealedDDGI = null;
  {
    const w = 320;
    const h = 180;
    const sky = makeUniformEnv(2.0);
    const engine = standaloneQuality({
      title: 'c1-sealed-ddgi',
      width: w,
      height: h,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    try {
      await engine.start();
      const scene = new THREE.Scene();
      scene.background = sky;
      scene.environment = sky;
      const wallMat = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, metalness: 0.0, shadowSide: THREE.FrontSide });
      addSealedRoom(scene, wallMat);
      const cam = new THREE.PerspectiveCamera(60, w / h, 0.05, 50);
      cam.position.set(0, 1.5, 1.5);
      cam.lookAt(0, 1.5, -2.0);
      cam.updateMatrixWorld(true);
      engine.scene = scene;
      engine.camera = cam;
      await engine.quality.prepare(scene, cam);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 24));
      checkDdgi(engine);
      const img = await readLin(engine);
      sealedDDGI = frameStats(img);
      assert.ok(sealedDDGI.meanLum < 0.005, `C1 sealed DDGI meanLum=${sealedDDGI.meanLum} >= 0.005`);
      console.log(`C1_SEALED_DDGI ${JSON.stringify(sealedDDGI)}`);
    } finally {
      sky.dispose();
      await engine.dispose();
    }
  }

  // Moving bright cube inside DDGI volume: verify shaded wall responds dynamically.
  let movingCubeGI = null;
  {
    const w = 320;
    const h = 180;
    const sky = makeUniformEnv(0.15, 0.25, 0.45);
    const engine = standaloneQuality({
      title: 'c1-moving-cube-gi',
      width: w,
      height: h,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    try {
      await engine.start();
      const scene = new THREE.Scene();
      scene.background = sky;
      scene.environment = sky;
      const matte = new THREE.MeshStandardMaterial({ color: 0xd0d0d0, roughness: 0.9, metalness: 0.0, shadowSide: THREE.FrontSide });
      addThickBox(scene, -4, 4, -0.2, 0, -4, 4, matte, 'floor');
      addThickBox(scene, -4, 4, 0, 3.2, -3.4, -3.0, matte, 'back_wall');
      const mover = new THREE.Mesh(
        new THREE.BoxGeometry(1.1, 1.1, 1.1),
        new THREE.MeshStandardMaterial({ color: 0xff5522, emissive: 0xff4411, emissiveIntensity: 8.0, roughness: 0.6 }),
      );
      mover.position.set(12.0, 0.9, 12.0);
      mover.castShadow = mover.receiveShadow = true;
      scene.add(mover);

      const cam = new THREE.PerspectiveCamera(55, w / h, 0.1, 60);
      cam.position.set(0, 1.4, 2.2);
      cam.lookAt(0, 1.0, -3.0);
      cam.updateMatrixWorld(true);
      engine.scene = scene;
      engine.camera = cam;
      await engine.quality.prepare(scene, cam);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 20));
      checkDdgi(engine);
      const patch = projectBox(cam, [-0.5, 1.0, -3.0], w, h, 14);
      const imgFar = await readLin(engine);
      const farStats = boxStats(imgFar, patch);

      // Move bright emissive cube close to the sampled wall patch (offset right so it is not directly in the patch box).
      mover.position.set(1.2, 0.85, -1.8);
      mover.updateMatrixWorld(true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 24));
      const imgNear = await readLin(engine);
      const nearStats = boxStats(imgNear, patch);
      const deltaLum = round(nearStats.mean - farStats.mean);
      assert.ok(deltaLum > 0.01, `C1 moving cube GI response too small: ${deltaLum}`);
      movingCubeGI = { far: farStats, near: nearStats, deltaLum };
      console.log(`C1_MOVING_CUBE ${JSON.stringify(movingCubeGI)}`);
    } finally {
      sky.dispose();
      await engine.dispose();
    }
  }

  return { matrix, isolation, sealedDDGI, movingCubeGI, aliasViolations: maxAlias, brassCache };
}

// ---------------------------------------------------------------------------
// C2: Shadow stability (closing F-015)
// ---------------------------------------------------------------------------
async function runC2() {
  let maxAlias = 0;

  // 1) courtyard-hall: still-frame edge diff, table-leg contact (AO off vs restored), sunMove 12 frames, camera pan.
  let hallShadows = null;
  {
    const W = 960;
    const H = 540;
    const { scene, camera, step, beforeRender } = buildCourtyard({ cam: 'hall', sunMove: true });
    const daylight = staticDaylight(scene);
    const engine = standaloneQuality({
      title: 'c2-courtyard-shadows',
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
    });
    try {
      engine.gfx.gi.set({ auto: false });
      await engine.start();
      if (beforeRender) await beforeRender(engine.renderer);
      engine.scene = scene;
      engine.camera = camera;
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      await engine.quality.prepare(scene, camera);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 10));

      // Still consecutive frames diff on the sunlit table/floor shadow edge.
      const edgeBox = projectBox(camera, [-0.55, 0.02, -0.35], W, H, 28);
      const stillA = await readLin(engine);
      const stillB = await readLin(engine);
      const stillC = await readLin(engine);
      const stillDiffAB = boxDiff(stillA, stillB, edgeBox);
      const stillDiffBC = boxDiff(stillB, stillC, edgeBox);
      assert.ok(stillDiffAB.meanAbsDiff < 0.002 && stillDiffBC.meanAbsDiff < 0.002, `C2 still shadow edge jitter: ${stillDiffAB.meanAbsDiff}, ${stillDiffBC.meanAbsDiff}`);

      // Table-leg contact region check: AO off (pure shadow) vs AO restored.
      const legPos = [-1.15 + 0.84, 0.03, -0.25 + 0.42];
      const legBox = projectBox(camera, legPos, W, H, 8);
      const aoCount = setAoEnabled(engine, false);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const legAoOff = boxStats(await readLin(engine), legBox);
      setAoEnabled(engine, true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const legAoOn = boxStats(await readLin(engine), legBox);
      assert.ok(aoCount > 0, 'C2 expected default AO handle');
      assert.ok(legAoOn.mean <= legAoOff.mean + 0.001, `C2 AO restored should not brighten leg contact: off=${legAoOff.mean} on=${legAoOn.mean}`);

      // Sun moving over 12 frames (verifying smooth sweep).
      const sunFloorBox = projectBox(camera, [-0.2, 0.02, -0.6], W, H, 24);
      const sunSeries = [];
      let prevImg = null;
      for (let f = 0; f < 12; f++) {
        step(f, 12);
        maxAlias = Math.max(maxAlias, await stepFrames(engine, 1));
        const img = await readLin(engine);
        const s = boxStats(img, sunFloorBox);
        const diff = prevImg ? boxDiff(prevImg, img, sunFloorBox).meanAbsDiff : 0;
        sunSeries.push({ frame: f, mean: s.mean, stepDiff: diff, nonFinite: s.nonFinite });
        assert.equal(s.nonFinite, 0, `C2 sunMove frame ${f} has non-finite pixels`);
        prevImg = img;
      }
      const totalSunShift = round(Math.abs(sunSeries[11].mean - sunSeries[0].mean));
      const maxSunStepDiff = round(Math.max(...sunSeries.map((r) => r.stepDiff)), 6);

      // Moving camera check: sweep across hall while maintaining valid shadows.
      const basePos = camera.position.clone();
      let camMovesValid = 0;
      for (let i = 0; i < 6; i++) {
        const t = i / 5;
        camera.position.set(basePos.x - t * 1.2, basePos.y, basePos.z - t * 0.6);
        camera.lookAt(-1.85, 1.22, -0.85);
        camera.updateMatrixWorld(true);
        maxAlias = Math.max(maxAlias, await stepFrames(engine, 2));
        const fs = frameStats(await readLin(engine));
        assert.equal(fs.nonFinite, 0, `C2 camMove step ${i} nonFinite=${fs.nonFinite}`);
        camMovesValid++;
      }

      hallShadows = {
        stillDiffAB,
        stillDiffBC,
        tableLegContact: { aoOff: legAoOff, aoRestored: legAoOn, aoDelta: round(legAoOn.mean - legAoOff.mean) },
        sunMove: { frames: sunSeries.length, startMean: sunSeries[0].mean, endMean: sunSeries[11].mean, totalSunShift, maxSunStepDiff, series: sunSeries },
        camMovesValid,
      };
      console.log(`C2_HALL_SHADOWS ${JSON.stringify({ stillDiffAB, stillDiffBC, tableLegContact: hallShadows.tableLegContact, totalSunShift, maxSunStepDiff, camMovesValid })}`);
    } finally {
      daylight?.map?.dispose();
      await engine.dispose();
    }
  }

  // 2) Dynamic casters: SkinnedMesh, InstancedMesh, alphaTest cutout, offscreen caster.
  let dynamicCasters = null;
  {
    const W = 320;
    const H = 180;
    const engine = standaloneQuality({
      title: 'c2-dynamic-casters',
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    try {
      engine.gfx.gi.set({ auto: false });
      await engine.start();
      const scene = engine.scene;
      const ground = new THREE.Mesh(
        new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, metalness: 0.0 }),
      );
      ground.receiveShadow = true;
      scene.add(ground);

      const sun = new THREE.DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 6, 10);
      sun.target.position.set(0, 0, 0);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, near: 1, far: 40 });
      sun.shadow.camera.updateProjectionMatrix();
      scene.add(sun, sun.target);

      const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 80);
      cam.position.set(0, 7.5, 4.0);
      cam.lookAt(0, 0, -2.0);
      cam.updateMatrixWorld(true);
      engine.camera = cam;

      // SkinnedMesh caster (2-bone strip).
      const skGeom = new THREE.PlaneGeometry(1.4, 2.2, 2, 6);
      const pos = skGeom.attributes.position;
      const si = [];
      const sw = [];
      for (let i = 0; i < pos.count; i++) {
        const w1 = Math.max(0, Math.min(1, (pos.getY(i) + 0.2) / 1.0));
        si.push(0, 1, 0, 0);
        sw.push(1 - w1, w1, 0, 0);
      }
      skGeom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
      skGeom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
      const b0 = new THREE.Bone();
      b0.position.set(0, -1.1, 0);
      const b1 = new THREE.Bone();
      b1.position.set(0, 1.1, 0);
      b0.add(b1);
      const skinned = new THREE.SkinnedMesh(skGeom, new THREE.MeshStandardMaterial({ color: 0x888888, side: THREE.DoubleSide }));
      skinned.add(b0);
      skinned.bind(new THREE.Skeleton([b0, b1]));
      skinned.position.set(-4.0, 1.1, 0.0);
      skinned.castShadow = true;
      scene.add(skinned);

      // InstancedMesh caster (2 pillars).
      const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.9, 2.6, 0.9), new THREE.MeshStandardMaterial({ color: 0x776655 }), 2);
      const mat4 = new THREE.Matrix4();
      inst.setMatrixAt(0, mat4.makeTranslation(-1.2, 1.3, 0.0));
      inst.setMatrixAt(1, mat4.makeTranslation(-1.2, 1.3, -2.5));
      inst.instanceMatrix.needsUpdate = true;
      inst.castShadow = true;
      scene.add(inst);

      // alphaTest: 0.5 cutout caster (top solid, bottom transparent).
      const cw = 8;
      const ch = 8;
      const texData = new Uint8Array(cw * ch * 4);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          const i = (y * cw + x) * 4;
          const solid = y >= 4 ? 255 : 0;
          texData[i] = 200;
          texData[i + 1] = 200;
          texData[i + 2] = 200;
          texData[i + 3] = solid;
        }
      }
      const cutTex = new THREE.DataTexture(texData, cw, ch, THREE.RGBAFormat);
      cutTex.needsUpdate = true;
      const cutout = new THREE.Mesh(
        new THREE.PlaneGeometry(1.6, 2.4),
        new THREE.MeshStandardMaterial({ map: cutTex, alphaTest: 0.5, side: THREE.DoubleSide }),
      );
      cutout.position.set(1.6, 1.2, 0.0);
      cutout.castShadow = true;
      scene.add(cutout);

      // Offscreen caster sitting behind camera z=+4.6 so camera never sees it directly, yet shadow lands at z~-1.
      const offscreen = new THREE.Mesh(new THREE.BoxGeometry(1.6, 4.0, 0.8), new THREE.MeshStandardMaterial({ color: 0x555555 }));
      offscreen.position.set(4.5, 2.0, 4.6);
      offscreen.castShadow = true;
      scene.add(offscreen);

      await engine.quality.prepare(scene, cam);
      setAoEnabled(engine, false);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));

      const litBox = projectBox(cam, [0.0, 0, -5.0], W, H, 10);
      const skinBox = projectBox(cam, [-4.0, 0, -1.8], W, H, 6);
      const instBox = projectBox(cam, [-1.2, 0, -1.8], W, H, 6);
      const cutSolidBox = projectBox(cam, [1.6, 0, -3.0], W, H, 5);
      const cutHoleBox = projectBox(cam, [1.6, 0, -0.8], W, H, 4);
      const offBox = projectBox(cam, [4.5, 0, 1.2], W, H, 6);

      const measure = async () => {
        const img = await readLin(engine);
        return {
          lit: boxStats(img, litBox).mean,
          skinnedShadow: boxStats(img, skinBox).mean,
          instancedShadow: boxStats(img, instBox).mean,
          cutoutSolidShadow: boxStats(img, cutSolidBox).mean,
          cutoutHoleLit: boxStats(img, cutHoleBox).mean,
          offscreenShadow: boxStats(img, offBox).mean,
        };
      };

      const m0 = await measure();
      // Bend the skinned bone and confirm castShadow stays active.
      b1.rotation.z = 0.45;
      skinned.updateMatrixWorld(true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 4));
      const m1 = await measure();

      const ratio = (v, lit) => round(v / Math.max(1e-5, lit), 3);
      assert.ok(ratio(m0.skinnedShadow, m0.lit) < 0.5, `C2 SkinnedMesh shadow missing: ${ratio(m0.skinnedShadow, m0.lit)}`);
      assert.ok(ratio(m0.instancedShadow, m0.lit) < 0.5, `C2 InstancedMesh shadow missing: ${ratio(m0.instancedShadow, m0.lit)}`);
      assert.ok(ratio(m0.cutoutSolidShadow, m0.lit) < 0.5, `C2 alphaTest solid shadow missing: ${ratio(m0.cutoutSolidShadow, m0.lit)}`);
      assert.ok(ratio(m0.cutoutHoleLit, m0.lit) > 0.85, `C2 alphaTest transparent half blocked light: ${ratio(m0.cutoutHoleLit, m0.lit)}`);
      assert.ok(ratio(m0.offscreenShadow, m0.lit) < 0.5, `C2 offscreen caster shadow missing: ${ratio(m0.offscreenShadow, m0.lit)}`);

      dynamicCasters = {
        base: m0,
        afterBoneBend: m1,
        ratios: {
          skinned: ratio(m0.skinnedShadow, m0.lit),
          instanced: ratio(m0.instancedShadow, m0.lit),
          cutoutSolid: ratio(m0.cutoutSolidShadow, m0.lit),
          cutoutHole: ratio(m0.cutoutHoleLit, m0.lit),
          offscreen: ratio(m0.offscreenShadow, m0.lit),
        },
      };
      console.log(`C2_DYNAMIC_CASTERS ${JSON.stringify(dynamicCasters)}`);
    } finally {
      await engine.dispose();
    }
  }

  // 3) Sealed thick-wall sun100 leak test (F-015): FrontSide vs default null contrast.
  async function runSealedSun100(shadowSideMode) {
    const W = 320;
    const H = 180;
    const engine = standaloneQuality({
      title: `c2-sealed-sun100-${shadowSideMode}`,
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    try {
      engine.gfx.gi.set({ auto: false });
      await engine.start();
      const scene = new THREE.Scene();
      const mat = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, metalness: 0.0 });
      if (shadowSideMode === 'front') mat.shadowSide = THREE.FrontSide;
      addSealedRoom(scene, mat);

      const sun = new THREE.DirectionalLight(0xffffff, 100.0);
      sun.position.set(8.0, 6.0, 4.0);
      sun.target.position.set(0, 1.5, 0);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 24 });
      sun.shadow.camera.updateProjectionMatrix();
      scene.add(sun, sun.target);

      const cam = new THREE.PerspectiveCamera(60, W / H, 0.05, 50);
      cam.position.set(0, 1.5, 1.5);
      cam.lookAt(0, 1.5, -2.0);
      cam.updateMatrixWorld(true);
      engine.scene = scene;
      engine.camera = cam;
      await engine.quality.prepare(scene, cam);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 8));
      const res = frameStats(await readLin(engine));
      console.log(`C2_SEALED_SUN100_${shadowSideMode.toUpperCase()} ${JSON.stringify(res)}`);
      return res;
    } finally {
      await engine.dispose();
    }
  }

  const sun100FrontSide = await runSealedSun100('front');
  const sun100DefaultNull = await runSealedSun100('default');
  assert.equal(sun100FrontSide.meanLum, 0, `C2 F-015 sun100 FrontSide meanLum=${sun100FrontSide.meanLum}`);
  assert.equal(sun100FrontSide.maxLum, 0, `C2 F-015 sun100 FrontSide maxLum=${sun100FrontSide.maxLum}`);

  return {
    hallShadows,
    dynamicCasters,
    sealedSun100: { frontSide: sun100FrontSide, defaultNull: sun100DefaultNull },
    aliasViolations: maxAlias,
  };
}

// ---------------------------------------------------------------------------
// C3: AO & Reflections (closing F-012)
// ---------------------------------------------------------------------------
async function runC3(brassCache) {
  let maxAlias = 0;

  // 1) Direct vs indirect AO isolation: confirm GTAO reduces indirect corner occlusion without darkening unoccluded direct light.
  let aoIsolation = null;
  {
    const W = 320;
    const H = 180;
    const engine = standaloneQuality({
      title: 'c3-ao-isolation',
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
    });
    const env = makeUniformEnv(1.0);
    try {
      engine.gfx.gi.set({ auto: false });
      await engine.start();
      const scene = engine.scene;
      const floor = new THREE.Mesh(
        new THREE.PlaneGeometry(12, 12).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 0.9, metalness: 0.0 }),
      );
      floor.receiveShadow = true;
      scene.add(floor);
      const wall = new THREE.Mesh(
        new THREE.BoxGeometry(2.0, 2.0, 0.4),
        new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 0.9, metalness: 0.0 }),
      );
      wall.position.set(0, 1.0, -1.2);
      wall.castShadow = wall.receiveShadow = true;
      scene.add(wall);

      const sun = new THREE.DirectionalLight(0xffffff, 2.5);
      sun.position.set(0.5, 8.0, 4.0);
      sun.castShadow = false;
      scene.add(sun);

      const cam = new THREE.PerspectiveCamera(45, W / H, 0.1, 40);
      cam.position.set(0, 3.2, 4.0);
      cam.lookAt(0, 0.2, -0.5);
      cam.updateMatrixWorld(true);
      engine.camera = cam;

      const openBox = projectBox(cam, [2.2, 0, 0.2], W, H, 10);
      const cornerBox = projectBox(cam, [0.0, 0, -0.82], W, H, 8);
      await engine.quality.prepare(scene, cam);

      // Direct-only (no env)
      scene.environment = null;
      sun.intensity = 2.5;
      setAoEnabled(engine, false);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const directAoOffImg = await readLin(engine);
      setAoEnabled(engine, true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const directAoOnImg = await readLin(engine);

      // Indirect-only (env only, sun off)
      sun.intensity = 0;
      scene.environment = env;
      setAoEnabled(engine, false);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const indAoOffImg = await readLin(engine);
      setAoEnabled(engine, true);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 6));
      const indAoOnImg = await readLin(engine);

      const directOpenOff = boxStats(directAoOffImg, openBox).mean;
      const directOpenOn = boxStats(directAoOnImg, openBox).mean;
      const directCornerOff = boxStats(directAoOffImg, cornerBox).mean;
      const directCornerOn = boxStats(directAoOnImg, cornerBox).mean;
      const indCornerOff = boxStats(indAoOffImg, cornerBox).mean;
      const indCornerOn = boxStats(indAoOnImg, cornerBox).mean;

      const directOpenDeltaPct = round(((directOpenOn - directOpenOff) / Math.max(1e-5, directOpenOff)) * 100, 3);
      const directCornerDeltaPct = round(((directCornerOn - directCornerOff) / Math.max(1e-5, directCornerOff)) * 100, 3);
      const indirectCornerDeltaPct = round(((indCornerOn - indCornerOff) / Math.max(1e-5, indCornerOff)) * 100, 3);
      assert.ok(Math.abs(directOpenDeltaPct) <= 0.5, `C3 direct unoccluded darkened by AO: ${directOpenDeltaPct}%`);
      assert.ok(Math.abs(directCornerDeltaPct) <= 0.5, `C3 direct corner darkened by AO: ${directCornerDeltaPct}%`);
      assert.ok(indirectCornerDeltaPct < -5.0, `C3 indirect corner AO reduction too small: ${indirectCornerDeltaPct}%`);

      aoIsolation = {
        directOpen: { aoOff: directOpenOff, aoOn: directOpenOn, deltaPct: directOpenDeltaPct },
        directCorner: { aoOff: directCornerOff, aoOn: directCornerOn, deltaPct: directCornerDeltaPct },
        indirectCorner: { aoOff: indCornerOff, aoOn: indCornerOn, deltaPct: indirectCornerDeltaPct },
      };
      console.log(`C3_AO_ISOLATION ${JSON.stringify(aoIsolation)}`);
    } finally {
      env.dispose();
      await engine.dispose();
    }
  }

  // 2) Indoor roughness sweep (0.08 / 0.45 / 0.92) dielectric vs metallic under pure raster-auto AND ddgi.
  const roughnessSweep = {};
  for (const giMode of ['raster-auto', 'ddgi']) {
    const isDDGI = giMode === 'ddgi';
    const W = 480;
    const H = 270;
    const sky = skyGround(0x2878ff, 0x3b2416, 1.5);
    const engine = standaloneQuality({
      brickGi: !isDDGI,
      title: `c3-rough-sweep-${giMode}`,
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: isDDGI, upscaler: 'off', exposure: { ev100: exposureToEv100(0.45) }, log: false },
    });
    try {
      engine.gfx.gi.set({ auto: !isDDGI });
      await engine.start();
      const scene = new THREE.Scene();
      scene.background = sky;
      scene.environment = sky;

      const wallMat = new THREE.MeshStandardMaterial({ color: 0xc86438, roughness: 0.9, metalness: 0.0, shadowSide: THREE.FrontSide });
      const floorMat = new THREE.MeshStandardMaterial({ color: 0x9c724c, roughness: 0.85, metalness: 0.0, shadowSide: THREE.FrontSide });
      // Warm-walled room open on -X to a bright blue sky.
      addThickBox(scene, -3.4, 3.4, -0.35, 0, -3.4, 3.4, floorMat, 'floor');
      addThickBox(scene, -3.4, 3.4, 3.2, 3.55, -3.4, 3.4, wallMat, 'roof');
      addThickBox(scene, 3.0, 3.4, 0, 3.2, -3.4, 3.4, wallMat, 'east');
      addThickBox(scene, -3.4, 3.4, 0, 3.2, -3.4, -3.0, wallMat, 'north');
      addThickBox(scene, -3.4, 3.4, 0, 3.2, 3.0, 3.4, wallMat, 'south');
      // Add warm bounce light through the -X opening without directly hitting the row of spheres.
      const sun = new THREE.DirectionalLight(0xffe8c0, 8.0);
      sun.position.set(-10, 4, 2);
      sun.target.position.set(-2, 0.5, 0);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 25 });
      sun.shadow.camera.updateProjectionMatrix();
      scene.add(sun, sun.target);

      const roughVals = [0.08, 0.45, 0.92];
      const spheres = [];
      for (let i = 0; i < roughVals.length; i++) {
        const r = roughVals[i];
        const x = (i - 1) * 1.15 + 0.6;
        const dMesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.32, 24, 16),
          new THREE.MeshStandardMaterial({ color: 0xd0b080, roughness: r, metalness: 0.0, shadowSide: THREE.FrontSide }),
        );
        dMesh.position.set(x, 1.55, -1.6);
        dMesh.castShadow = dMesh.receiveShadow = true;
        scene.add(dMesh);
        spheres.push({ kind: 'dielectric', roughness: r, pos: [x, 1.55, -1.6 + 0.32] });

        const mMesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.32, 24, 16),
          new THREE.MeshStandardMaterial({ color: 0xd8b162, roughness: r, metalness: 0.92, shadowSide: THREE.FrontSide }),
        );
        mMesh.position.set(x, 0.72, -1.6);
        mMesh.castShadow = mMesh.receiveShadow = true;
        scene.add(mMesh);
        spheres.push({ kind: 'metallic', roughness: r, pos: [x, 0.72, -1.6 + 0.32] });
      }

      const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 40);
      cam.position.set(0.6, 1.25, 2.1);
      cam.lookAt(0.6, 1.12, -1.6);
      cam.updateMatrixWorld(true);
      engine.scene = scene;
      engine.camera = cam;
      await engine.quality.prepare(scene, cam);
      if (isDDGI) {
        maxAlias = Math.max(maxAlias, await stepFrames(engine, 28));
        checkDdgi(engine);
      } else {
        await waitRasterGiBake(engine, 360);
      }

      const img = await readLin(engine);
      const rows = spheres.map((s) => {
        const st = boxStats(img, projectBox(cam, s.pos, W, H, 6));
        return { kind: s.kind, roughness: s.roughness, median: st.median, mean: st.mean, bOverR: st.bOverR };
      });
      for (const row of rows) {
        if (row.kind === 'metallic') {
          assert.ok(row.bOverR !== null && row.bOverR < 0.35, `C3 ${giMode} metallic r=${row.roughness} blue-sky leak B/R=${row.bOverR}`);
        }
      }
      roughnessSweep[giMode] = rows;
      console.log(`C3_ROUGH_SWEEP_${giMode.toUpperCase()} ${JSON.stringify(rows)}`);
    } finally {
      sky.dispose();
      await engine.dispose();
    }
  }

  // 2b) courtyard-hall indoor brassLampPole (reused from C1) vs outdoor ext_brass_orb in both raster-auto and ddgi.
  const courtyardBrass = {};
  for (const giMode of ['raster-auto', 'ddgi']) {
    const isDDGI = giMode === 'ddgi';
    const W = 960;
    const H = 540;
    const { scene, camera, beforeRender } = buildCourtyard({ cam: 'exterior' });
    const daylight = staticDaylight(scene);
    const engine = standaloneQuality({
      brickGi: !isDDGI,
      title: `c3-ext-brass-${giMode}`,
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: isDDGI, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
    });
    try {
      engine.gfx.gi.set({ auto: !isDDGI });
      await engine.start();
      if (beforeRender) await beforeRender(engine.renderer);
      engine.scene = scene;
      engine.camera = camera;
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      await engine.quality.prepare(scene, camera);
      if (isDDGI) {
        maxAlias = Math.max(maxAlias, await stepFrames(engine, 28));
        checkDdgi(engine);
      } else {
        await waitRasterGiBake(engine, 420);
      }
      const img = await readLin(engine);
      const extBrass = boxStats(img, projectBox(camera, [-7.65, 0.90, 1.75], W, H, 4));
      const inBrass = brassCache[giMode];
      assert.ok(inBrass && inBrass.bOverR < 0.25, `C3 ${giMode} indoor brassLampPole blue leak B/R=${inBrass?.bOverR}`);
      assert.ok(extBrass.bOverR !== null && extBrass.bOverR > inBrass.bOverR, `C3 ${giMode} outdoor ext_brass_orb (${extBrass.bOverR}) should stay cooler than indoor (${inBrass.bOverR})`);
      courtyardBrass[giMode] = { indoorBrassLampPole: inBrass, outdoorExtBrassOrb: extBrass };
      console.log(`C3_BRASS_${giMode.toUpperCase()} ${JSON.stringify(courtyardBrass[giMode])}`);
    } finally {
      daylight?.map?.dispose();
      await engine.dispose();
    }
  }

  // 3) Rapid camera pan on glossy metal with reflections() (postBuffers: true, maxDistance: 12) + clean attachment release.
  let ssrPan = null;
  {
    const W = 640;
    const H = 360;
    const { scene, camera, beforeRender } = buildCourtyard({ cam: 'hall' });
    const daylight = staticDaylight(scene);
    const engine = standaloneQuality({
      title: 'c3-ssr-pan',
      width: W,
      height: H,
      headless: true,
      lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, postBuffers: true, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
    });
    try {
      await engine.start();
      if (beforeRender) await beforeRender(engine.renderer);
      engine.scene = scene;
      engine.camera = camera;
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      await engine.quality.prepare(scene, camera);
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 16));

      checkDdgi(engine);
      const attachmentsBefore = [...(engine.quality.describe().postBuffers?.attachments ?? [])];
      const ssrFx = engine.gfx.post.add(reflections({ intensity: 0.85, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 }));
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 8));
      const attachmentsOn = [...(engine.quality.describe().postBuffers?.attachments ?? [])];
      assert.ok(engine.quality.scenePass.contextNode.value.indirectSpecular, 'SSR must contribute during lighting');

      // Rapid pan sweeping the bright courtyard opening and brass pole across/off-screen.
      const panSamples = [];
      const targets = [
        [-1.85, 1.22, -0.85],
        [-0.35, 1.20, -2.50],
        [1.10, 1.15, -3.20],
        [0.40, 1.05, -2.05],
        [-2.80, 1.35, 0.40],
        [0.65, 1.10, -2.10],
      ];
      for (let i = 0; i < targets.length; i++) {
        camera.position.set(3.25 - i * 0.18, 1.72, 2.95 - i * 0.12);
        camera.lookAt(...targets[i]);
        camera.updateMatrixWorld(true);
        maxAlias = Math.max(maxAlias, await stepFrames(engine, 2));
        const img = await readLin(engine);
        const fs = frameStats(img);
        const lamp = boxStats(img, projectBox(camera, [0.72, 0.9, -2.05], W, H, 3));
        assert.equal(fs.nonFinite, 0, `C3 SSR pan step ${i} nonFinite=${fs.nonFinite}`);
        panSamples.push({ step: i, frameMean: fs.meanLum, frameMax: fs.maxLum, nonFinite: fs.nonFinite, brassBR: lamp.bOverR });
      }

      ssrFx.remove();
      maxAlias = Math.max(maxAlias, await stepFrames(engine, 4));
      const attachmentsAfter = [...(engine.quality.describe().postBuffers?.attachments ?? [])];
      const aliasViolations = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
      maxAlias = Math.max(maxAlias, aliasViolations);
      assert.equal(aliasViolations, 0, `C3 SSR pan aliasViolations=${aliasViolations}`);
      assert.deepEqual(attachmentsOn, attachmentsBefore, 'SSR uses a guide pass and leaves the beauty attachments alone');
      assert.deepEqual(attachmentsAfter, attachmentsBefore, `C3 SSR remove did not release attachments: ${JSON.stringify(attachmentsAfter)} vs ${JSON.stringify(attachmentsBefore)}`);

      ssrPan = { attachmentsBefore, attachmentsOn, attachmentsAfter, panSamples, aliasViolations };
      console.log(`C3_SSR_PAN ${JSON.stringify({ attachmentsBefore, attachmentsOn, attachmentsAfter, aliasViolations, maxFrameMean: Math.max(...panSamples.map((s) => s.frameMean)) })}`);
    } finally {
      daylight?.map?.dispose();
      await engine.dispose();
    }
  }

  return { aoIsolation, roughnessSweep, courtyardBrass, ssrPan, aliasViolations: maxAlias };
}

async function main() {
  const t0 = performance.now();
  const c1 = await runC1();
  const c2 = await runC2();
  const c3 = await runC3(c1.brassCache);
  delete c1.brassCache;

  const result = {
    generatedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    c1,
    c2,
    c3,
    totalAliasViolations: Math.max(c1.aliasViolations, c2.aliasViolations, c3.aliasViolations),
  };

  mkdirSync(resolve('out'), { recursive: true });
  const outPath = resolve('out/c-stage-result.json');
  writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`WROTE ${outPath}`);
  assert.equal(result.totalAliasViolations, 0, 'C stage frame alias violations');
  console.log(`PASS c-stage-check durationMs=${result.durationMs} aliasViolations=${result.totalAliasViolations}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
