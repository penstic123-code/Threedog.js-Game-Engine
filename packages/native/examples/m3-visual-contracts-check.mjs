// M3-5 verification: B2 exposure & default-lighting priority table, fixed-1.0 vs auto A/B across 4 lighting scenarios
// (pure raster & DDGI), author control over shadow settings & layers, 3-style G3 comparison ({ bands, shadow }), and N4 DDGI 4 guardrails.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import '../src/register.js';
import { checkExposure } from './exposure-trip-report.mjs';
import { computeRegionStats } from '../src/control/regionStats.js';
import { createControlRegistry } from '../src/control/index.js';

const { registerEngineMethods } = await import('../src/control/engineMethods.js');
const { createEngine, runFrames, THREE: T } = await import('threedog-native/core');
const { defaultRays } = await import('../src/quality/options.js');
const { fixedExposure, FIXED_UNITY_EV100 } = await import('../src/quality/exposurePost.js');
const { ev100ToExposure } = await import('../../engine/render/units.js');

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// 1. Default safety & B2 exposure priority table + conflict reporting.
assert.equal(defaultRays(), false, 'defaultRays() must stay false');
assert.ok(Math.abs(ev100ToExposure(FIXED_UNITY_EV100) - 1.0) < 1e-6, 'FIXED_UNITY_EV100 must map to 1.0x multiplier, never EV100=1');
assert.notEqual(Math.round(FIXED_UNITY_EV100), 1, '1.0x exposure multiplier must not be confused with EV100 = 1');

async function testExposurePriorityAndAuthorControl() {
  // Explicit conflict: autoExposure:true + quality.exposure.ev100 -> fixed wins, conflict reported with source & fix.
  const e = createEngine({
    headless: true, width: 128, height: 96, autoExposure: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: fixedExposure(1.0), log: false },
  });
  try {
    // Low-level createEngine adds no implicit lights when lights:false.
    let lightCount = 0;
    e.scene.traverse(o => { if (o.isLight) lightCount++; });
    assert.equal(lightCount, 0, 'createEngine({ lights: false }) must add no lights');

    // Author light with explicit Three defaults (bias = 0, normalBias = 0, radius = 1) set BEFORE start()!
    // Must NEVER be overwritten by engine shadowBias even though values match Three defaults.
    const sun = new T.DirectionalLight(0xffffff, 2.5);
    sun.position.set(5, 8, 4);
    sun.castShadow = true;
    sun.shadow.bias = 0;
    sun.shadow.normalBias = 0;
    sun.shadow.radius = 1;
    e.scene.add(sun);

    // Real batching entry (>= 8 eligible copies on default layer 0 in cell 0,0) -> verify batches >= 1 ->
    // toggle layer 4 while batched -> leave batch -> verify layer 0 restored, layer 4 preserved, BATCH_LAYER(31) cleared!
    const geo = new T.BoxGeometry(0.5, 0.5, 0.5);
    const mat = new T.MeshStandardMaterial({ color: 0xcc8844, roughness: 0.6 });
    const meshes = [];
    for (let i = 0; i < 10; i++) {
      const m = new T.Mesh(geo, mat);
      m.position.set(0.5 + i * 0.8, 0, 0.5);
      m.userData.batch = true;
      e.scene.add(m);
      meshes.push(m);
    }

    await e.start();
    await runFrames(e, 2);

    const il = e.inspectLighting();
    assert.equal(il.exposure.mode, 'fixed');
    assert.ok(Math.abs(il.exposure.value - 1.0) < 1e-5);
    assert.equal(il.exposurePriority.controller, 'quality.exposure.ev100');
    assert.equal(il.attribution.exposure.controller, il.exposurePriority.controller);
    assert.match(il.attribution.exposure.held, /ev100/);
    assert.equal(il.exposurePriority.conflicts.length, 1);
    assert.match(il.exposurePriority.conflicts[0].fix, /Omit quality\.exposure\.ev100/);

    // Verify pre-start Three default values on external author light were NEVER overwritten!
    assert.equal(sun.shadow.bias, 0, 'pre-start explicit Three default shadow.bias=0 on external light must not be overwritten');
    assert.equal(sun.shadow.normalBias, 0, 'pre-start explicit Three default shadow.normalBias=0 on external light must not be overwritten');
    assert.equal(sun.shadow.radius, 1, 'pre-start explicit Three default shadow.radius=1 on external light must not be overwritten');
    // Also verify custom non-default write and write-back to 0/1.
    sun.shadow.bias = -0.0005;
    sun.shadow.radius = 2.5;
    await runFrames(e, 1);
    assert.equal(sun.shadow.bias, -0.0005);
    assert.equal(sun.shadow.radius, 2.5);
    sun.shadow.bias = 0;
    sun.shadow.radius = 1;
    await runFrames(e, 1);
    assert.equal(sun.shadow.bias, 0);
    assert.equal(sun.shadow.radius, 1);

    // Verify REAL batching occurred (batches >= 1), then mutate layers while batched!
    const bStats = e.gfx.batching.stats;
    assert.ok(bStats.batches >= 1 && bStats.instances >= 10, `expected real batching, got ${JSON.stringify(bStats)}`);
    const targetMesh = meshes[0];
    assert.equal(targetMesh.userData.batched, true);
    targetMesh.layers.enable(4);
    await runFrames(e, 1); // batching sees layer change and unbatches targetMesh cleanly!
    assert.equal(targetMesh.userData.batched, undefined, 'layer change must exit batch cleanly');
    assert.equal(targetMesh.layers.isEnabled(0), true, 'original authored layer 0 must be restored on batch exit');
    assert.equal(targetMesh.layers.isEnabled(4), true, 'newly enabled user layer 4 must be preserved on batch exit');
    assert.equal(targetMesh.layers.isEnabled(31), false, 'internal BATCH_LAYER(31) must be cleared on batch exit');
    targetMesh.layers.disable(4);
    assert.equal(targetMesh.layers.isEnabled(0), true, 'disabling layer 4 must leave layer 0 visible');
    for (const m of meshes) e.scene.remove(m);
    geo.dispose();
    mat.dispose();
    console.log('ok   B2 exposure priority/conflict + real-batch author layers & pre-start default shadow control');
  } finally {
    await e.dispose();
  }
}

// 2. 3-Style G3 comparison (Lit Realistic vs Banded { bands, shadow } vs Unlit) on the same geometry.
async function testThreeStylesAndBandsShadow() {
  const measureStyle = async (kind, extra = {}) => {
    const isUnlit = kind === 'unlit';
    const e = createEngine({
      headless: true, width: 128, height: 96, lights: false,
      renderProfile: isUnlit ? 'unlit-flat' : { toneMapping: 'neutral', exposure: 'fixed', lighting: 'none', ao: false },
      quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: fixedExposure(1.0), log: false },
    });
    try {
      e.scene.background = new T.Color(0x000000);
      e.camera.position.set(0, 0, 4.2);
      e.camera.lookAt(0, 0, 0);
      if (!isUnlit) {
        const sun = new T.DirectionalLight(0xffffff, extra.sunIntensity ?? 2.8);
        sun.position.set(4, 3, 2);
        sun.castShadow = true;
        sun.shadow.bias = -0.001;
        e.scene.add(sun, new T.AmbientLight(0x8899bb, 0.5));
        if (extra.pointLight) {
          const pl = new T.PointLight(0x22ff22, 12, 10);
          pl.position.set(0, 0, 2.2);
          e.scene.add(pl);
        }
      }
      const sphereMat = isUnlit
        ? new T.MeshBasicMaterial({ color: 0xcccccc })
        : new T.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, metalness: 0.0 });
      const sphere = new T.Mesh(new T.SphereGeometry(1.1, 32, 24), sphereMat);
      sphere.receiveShadow = true;
      sphere.castShadow = true;
      // Blocker casts a crisp shadow onto the center-left of the sphere while leaving the right side brightly lit.
      const blocker = new T.Mesh(new T.BoxGeometry(0.6, 1.0, 0.2), new T.MeshStandardMaterial({ color: 0x222222 }));
      blocker.position.set(0.6, 0.65, 1.6);
      blocker.castShadow = true;
      e.scene.add(sphere);
      if (!isUnlit) e.scene.add(blocker);

      if (kind === 'banded') {
        const { sunIntensity: _si, pointLight: _pl, ...styleSpec } = extra;
        e.gfx.terms.overrideDiffuseResponse({ bands: 3, shadow: 0x4466aa, ...styleSpec }, { mesh: sphere });
      }
      await e.start();
      await runFrames(e, 2);
      const px = e.renderer.readPixels();
      // Sample across the horizontal equator of the sphere (left shadow side -> center -> bright right side).
      const row = 48;
      const samples = [];
      for (const x of [48, 56, 64, 72, 80]) {
        const i = (row * 128 + x) * 4;
        samples.push([px[i], px[i + 1], px[i + 2]]);
      }
      return samples;
    } finally {
      await e.dispose();
    }
  };

  const realistic = await measureStyle('realistic');
  const bandedWithInd = await measureStyle('banded', { indirect: true });
  const bandedNoInd = await measureStyle('banded', { indirect: false });
  const bandedZeroSun = await measureStyle('banded', { indirect: false, localLights: false, sunIntensity: 0 });
  const unlit = await measureStyle('unlit');

  // Unlit: uniform authored color across sphere equator (no light gradient).
  assert.ok(Math.abs(unlit[0][0] - unlit[4][0]) <= 2, `unlit must stay flat: ${JSON.stringify(unlit)}`);
  // Realistic: bright right > dim left.
  assert.ok(lum(...realistic[4]) > lum(...realistic[0]) + 20, `realistic must show lighting gradient: ${JSON.stringify(realistic)}`);
  // Banded { bands: 3, shadow }: MUST preserve direct lighting gradient/bands (bright right > dim left), NOT flatten to uniform albedo!
  assert.ok(lum(...bandedWithInd[4]) > lum(...bandedWithInd[0]) + 15, `{ bands, shadow } must preserve direct light bands: ${JSON.stringify(bandedWithInd)}`);
  // At least one cast-shadowed equator pixel carries the cool blue shadow tint (B/R ratio higher than realistic).
  const maxBRatio = arr => Math.max(...arr.map(px => px[2] / Math.max(1, px[0])));
  const bRatioBanded = maxBRatio(bandedWithInd);
  const bRatioReal = maxBRatio(realistic);
  assert.ok(bRatioBanded > bRatioReal + 0.05, `shadow tint must tint cast shadow cooler (${bRatioBanded.toFixed(2)} > ${bRatioReal.toFixed(2)})`);
  // Explicit indirect switch changes output brightness predictably.
  assert.ok(lum(...bandedWithInd[4]) > lum(...bandedNoInd[4]), `indirect:true must add indirect light over indirect:false`);
  // Explicit localLights:false with sun.intensity=0 must respect zero sun radiance (not stay fully lit).
  assert.ok(lum(...bandedZeroSun[4]) < 10, `localLights:false with sun.intensity=0 must produce dark lit side, got ${JSON.stringify(bandedZeroSun[4])}`);
  console.log('ok   3-style G3 comparison & { bands, shadow, indirect, localLights }', { realistic: [realistic[0], realistic[4]], banded: [bandedWithInd[0], bandedWithInd[4]], zeroSun: bandedZeroSun[4], unlit: [unlit[0], unlit[4]] });
}

async function checkRasterStatus(e, use, source) {
  const ctx = { root: process.cwd() };
  const reg = createControlRegistry(e, ctx);
  try {
    registerEngineMethods(reg, e, ctx);
    const { value: s } = await reg.invoke('engine.status', { detail: true });
    assert.equal(s.method.running.rt, false);
    assert.equal(s.raytracing, false);
    assert.equal(s.rayUse, use);
    assert.equal(s.quality.path.giState.ddgiSource, source);
    assert.equal(e.inspectLighting().path.rayUse, use);
    assert.equal(e.describe('capabilities').capabilities.active.rayUse, use);
    assert.equal((await reg.invoke('engine.status')).value.quality, undefined);
  } finally { reg.dispose(); }
}

// 3. N4 DDGI 4 Guardrails: state separation, 0-lit-mesh 0-alloc/0-BLAS, sky texture change clear, camera swap + teleport clear, WARP fallback.
async function testDdgiGuardrails() {
  // Guardrail 2: 0 lit meshes (Basic-only) under default auto DDGI -> 0 alloc, 0 BLAS.
  {
    const e = createEngine({
      headless: true, tools: true, width: 128, height: 96, lights: false,
      quality: { preset: 'low', upscaler: 'off', log: false },
    });
    try {
      const box = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: 0x4488cc }));
      e.scene.add(box);
      await e.start();
      await runFrames(e, 2);
      const qd = e.quality.describe();
      assert.equal(qd.gi.set, 'none', '0-lit-mesh scene must not mount DDGI');
      assert.equal(qd.giState.mounted, false);
      assert.equal(qd.giState.updated, false);
      assert.equal(qd.giState.contributing, false);
      assert.equal(qd.rayDiagnostics?.meshCount ?? 0, 0, '0-lit-mesh scene must build 0 BLAS');
      assert.equal(qd.path.rtSource, 'default');
      if (process.env.THREEDOG_NATIVE_DDGI === undefined) {
        const basic = box.material, lit = new T.MeshStandardMaterial();
        const pass = e.quality.scenePass, firstGuide = e.quality._aoPrePass;
        const bent = () => !!pass.contextNode.value.aoBentNormalWorld;
        await checkRasterStatus(e, 'none', 'profile-auto');
        assert.equal(bent(), false);
        box.material = lit;
        await runFrames(e, 2);
        await checkRasterStatus(e, 'ddgi-probes', 'profile-auto');
        assert.equal(e.quality.scenePass, pass);
        assert.equal(bent(), true, 'a late receiver needs the same bent normal as a startup receiver');
        assert.equal([...e.renderer._objects._renderObjects].some(ro => ro.camera === firstGuide.camera), false, 'retired AO guide is no longer drawn');
        box.material = basic;
        await runFrames(e, 2);
        await checkRasterStatus(e, 'none', 'profile-auto');
        assert.equal(bent(), false, 'removing the last receiver also releases its bent normal');
        assert.equal(e.quality.describe().rayDiagnostics?.meshCount ?? 0, 0, 'idle probes must not report previous ray geometry as current');
        lit.dispose();
      }
      console.log('ok   DDGI guardrail 2: 0-lit-mesh -> 0 alloc, 0 BLAS');
    } finally {
      await e.dispose();
    }
  }

  // Guardrails 1, 3, 4: state separation, in-place sky texture mutation clear, camera swap & teleport clear.
  {
    const e = createEngine({
      headless: true, tools: true, width: 128, height: 96, lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: fixedExposure(1.0), log: false },
    });
    try {
      const skyData = new Float32Array(16).fill(0.4);
      const sky = new T.DataTexture(skyData, 2, 2, T.RGBAFormat, T.FloatType);
      sky.mapping = T.EquirectangularReflectionMapping;
      sky.colorSpace = T.LinearSRGBColorSpace;
      sky.needsUpdate = true;
      e.scene.environment = sky;
      e.scene.background = sky;
      const lamp = new T.PointLight(0xffeed8, 0, 5);
      lamp.position.z = 2;
      e.scene.add(lamp);
      e.scene.add(new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.8 })));
      e.camera.position.set(0, 0, 4);
      await e.start();
      await runFrames(e, 3);

      const qd = e.quality.describe();
      assert.equal(qd.giState.hardware, true);
      await checkRasterStatus(e, 'ddgi-probes', 'quality.ddgi');
      assert.equal(qd.giState.requested, 'ddgi');
      assert.equal(qd.giState.mounted, true);
      assert.equal(qd.giState.updated, true);
      assert.equal(qd.giState.contributing, 'unknown', 'DDGI without pixel proof must report contributing: "unknown"');

      // Same geometry, no object-count change. Report the actual BLAS policy, not a cached estimate.
      const { syncRayMaterial } = await import('threedog-native/raytracing');
      const { isRayMesh } = await import('../src/raySceneRules.js');
      const card = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial({ alphaTest: 0.5, opacity: 0 }));
      e.scene.add(card);
      const counts = async () => {
        await runFrames(e, 1);
        const d = e.quality.describe().rayDiagnostics;
        return [d.alphaTestCount, d.opaqueCutoutCount, d.alphaTestTriangles, d.opaqueCutoutTriangles];
      };
      assert.deepEqual(await counts(), [0, 1, 0, 2]);
      syncRayMaterial(card.material, { raytrace: 'alpha' });
      assert.deepEqual(await counts(), [1, 0, 2, 0]);
      card.material.visible = false;
      assert.deepEqual(await counts(), [0, 0, 0, 0], 'hidden material cannot occlude probes');
      card.material.visible = true;
      assert.deepEqual(await counts(), [1, 0, 2, 0]);
      card.geometry.setDrawRange(0, 0);
      assert.deepEqual(await counts(), [0, 0, 0, 0], 'no visible triangles');
      card.geometry.setDrawRange(0, Infinity);
      assert.deepEqual(await counts(), [1, 0, 2, 0]);
      card.userData.raytrace = 'opaque';
      assert.deepEqual(await counts(), [0, 1, 0, 2]);
      card.scale.setScalar(0.02);
      delete card.userData.raytrace;
      assert.deepEqual(await counts(), [0, 0, 0, 0], 'shared alpha does not admit tiny geometry');
      card.userData.raytrace = true;
      assert.deepEqual(await counts(), [1, 0, 2, 0], 'mesh admits the geometry with its shared alpha policy');
      card.userData.raytrace = 'alpha';
      assert.deepEqual(await counts(), [1, 0, 2, 0], 'explicit alpha includes small cutouts');
      const scatter = new T.InstancedMesh(card.geometry, card.material, 4096);
      for (const raytrace of [true, 'alpha']) {
        syncRayMaterial(card.material, { raytrace });
        scatter.count = 4095;
        assert.equal(isRayMesh(scatter), true);
        scatter.userData.raytrace = false;
        assert.equal(isRayMesh(scatter), false, 'mesh exclusion still wins');
        delete scatter.userData.raytrace;
        scatter.count = 4096;
        assert.equal(isRayMesh(scatter), false, 'shared policy cannot override the scatter budget');
      }
      scatter.userData.raytrace = true;
      assert.equal(isRayMesh(scatter), true, 'mesh controls admission');
      syncRayMaterial(card.material, { raytrace: false });
      assert.equal(isRayMesh(scatter), false);
      assert.deepEqual(await counts(), [0, 0, 0, 0], 'a material exclusion still wins');
      delete card.material.userData.raytrace;
      delete scatter.userData.raytrace;
      assert.equal(isRayMesh(scatter), false, 'default large scatter guard');
      scatter.userData.raytrace = 'alpha';
      assert.equal(isRayMesh(scatter), true, 'explicit mesh opt-in');
      assert.deepEqual(await counts(), [1, 0, 2, 0], 'recovered without restart');
      card.removeFromParent(); scatter.dispose(); card.geometry.dispose(); card.material.dispose();

      // Guardrail 3: in-place sky texture mutation triggers DDGI clear, while F-044 camera-area ambient scaling does NOT!
      const area = e.gfx.areas.add({ name: 'indoor-zone', box: { min: [-10, -10, -10], max: [10, 10, 10] }, blend: 0, ambient: 0.25 });
      const clearsBeforeArea = e.quality.describe().gi.ddgi.clears;
      await runFrames(e, 2);
      assert.equal(e.quality.describe().gi.ddgi.clears, clearsBeforeArea, 'F-044: camera-area ambient scaling must not spuriously clear DDGI');
      area.remove();
      await runFrames(e, 1);
      assert.equal(e.quality.describe().gi.ddgi.clears, clearsBeforeArea, 'F-044: removing camera-area ambient scaling must not spuriously clear DDGI');

      const clears0 = e.quality.describe().gi.ddgi.clears;
      for (const intensity of [0.001, 8, 0]) {
        lamp.intensity = intensity;
        await runFrames(e, 2);
        assert.equal(e.quality.describe().gi.ddgi.clears, clears0, 'a local switch must not discard all probe cascades');
      }
      lamp.intensity = 1; // a simultaneous sky change still wins
      skyData.fill(0.9);
      sky.needsUpdate = true;
      await runFrames(e, 1);
      const clearsAfterSky = e.quality.describe().gi.ddgi.clears;
      assert.ok(clearsAfterSky > clears0, `in-place sky texture change must clear DDGI (${clearsAfterSky} > ${clears0})`);

      // Guardrail 4a: camera swap clears DDGI!
      const cam2 = new T.PerspectiveCamera(50, 128 / 96, 0.1, 100);
      cam2.position.set(0, 0, 4);
      e.camera = cam2;
      await runFrames(e, 1);
      const clearsAfterCamSwap = e.quality.describe().gi.ddgi.clears;
      assert.ok(clearsAfterCamSwap > clearsAfterSky, `camera swap must clear DDGI (${clearsAfterCamSwap} > ${clearsAfterSky})`);

      // Guardrail 4b: camera teleport clears DDGI!
      cam2.position.set(120, 0, 120);
      cam2.updateMatrixWorld(true);
      await runFrames(e, 1);
      const clearsAfterTeleport = e.quality.describe().gi.ddgi.clears;
      assert.ok(clearsAfterTeleport > clearsAfterCamSwap, `camera teleport must clear DDGI (${clearsAfterTeleport} > ${clearsAfterCamSwap})`);
      sky.dispose();
      console.log('ok   DDGI guardrails 1/3/4 (state separation, sky mutation clear, camera swap + teleport clear)');
    } finally {
      await e.dispose();
    }
  }

  // Guardrail 4c: non-RayQuery fallback (WARP software adapter) falls back cleanly to static environment.
  {
    const e = createEngine({
      headless: true, tools: true, warp: true, width: 96, height: 64, lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: fixedExposure(1.0), log: false },
    });
    try {
      e.scene.add(new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial({ color: 0xaaaaaa })));
      await e.start();
      await runFrames(e, 2);
      const qd = e.quality.describe();
      assert.equal(qd.giState.hardware, false);
      await checkRasterStatus(e, 'none', 'quality.ddgi');
      assert.equal(qd.giState.mounted, false);
      assert.equal(qd.giState.contributing, false);
      console.log('ok   DDGI guardrail 4c: non-RayQuery (WARP) static environment fallback');
    } finally {
      await e.dispose();
    }
  }
}

// 4. Keep the historical lighting controls as observations. Four static frames are not a transition.
function validateAB(report) {
  const keys = new Set();
  for (const row of report) {
    const { ddgi, expMode, scenario, gain, path, meanLuma, clipPct, subject } = row;
    checkExposure(row, expMode === 'auto' ? 'auto' : 'fixed', gain);
    if (expMode === 'fixed1') assert.ok(Math.abs(gain - 1) < 0.001);
    const gi = path.giState;
    assert.equal(gi.requested, ddgi ? 'ddgi' : 'none');
    assert.equal(gi.state, gi.requested);
    for (const k of ['mounted', 'enabled', 'updated']) assert.equal(gi[k], ddgi, 'GI ' + k);
    assert.ok(Number.isFinite(meanLuma) && meanLuma > 0 && meanLuma < 255);
    assert.ok(Number.isFinite(clipPct) && clipPct >= 0 && clipPct < 100);
    assert.ok(Number.isFinite(subject) && subject > 0 && subject < 1, 'blank subject');
    keys.add([ddgi, expMode, scenario].join('/'));
  }
  assert.equal(report.length, 16);
  for (const g of [false, true]) for (const m of ['auto', 'fixed1']) {
    for (const s of ['outdoor', 'indoor', 'backlit', 'intermediate']) {
      const key = [g, m, s].join('/');
      assert.ok(keys.has(key), 'missing or duplicate case ' + key);
    }
  }
}

async function testFourScenarioAB() {
  const scenarios = [
    { name: 'outdoor', sun: 5.0, amb: 2.0, bg: 0x88bbff, sunPos: [5, 8, 4] },
    { name: 'indoor',  sun: 0.4, amb: 0.25, bg: 0x111118, sunPos: [2, 3, 2] },
    { name: 'backlit', sun: 6.0, amb: 0.6, bg: 0xffeecc, sunPos: [0, 1, -6] },
    { name: 'intermediate', sun: 3.0, amb: 0.8, bg: 0x557799, sunPos: [3, 5, 3] },
  ];
  const report = [];
  for (const ddgi of [false, true]) {
    for (const expMode of ['auto', 'fixed1']) {
      const e = createEngine({
        headless: true, width: 96, height: 64, lights: false,
        autoExposure: expMode === 'auto',
        renderProfile: { toneMapping: 'neutral', exposure: expMode === 'auto' ? 'auto' : 'fixed', lighting: 'none', ao: false },
        quality: {
          preset: 'low', rt: false, ddgi, upscaler: 'off', log: false,
          ...(expMode === 'fixed1' ? { exposure: fixedExposure(1.0) } : {}),
        },
      });
      try {
        const sun = new T.DirectionalLight(0xfff5e7, 1);
        const amb = new T.HemisphereLight(0xc4dfff, 0x978a7d, 1);
        const box = new T.Mesh(new T.BoxGeometry(1.5, 1.5, 1.5), new T.MeshStandardMaterial({ color: 0xb8865c, roughness: 0.7 }));
        e.scene.add(sun, amb, box);
        e.camera.position.set(0, 0.5, 4);
        e.camera.lookAt(0, 0, 0);
        await e.start();
        for (const sc of scenarios) {
          sun.intensity = sc.sun;
          sun.position.set(...sc.sunPos);
          amb.intensity = sc.amb;
          e.scene.background = new T.Color(sc.bg);
          e.quality.resetHistory();
          await runFrames(e, 4);
          const px = e.renderer.readPixels();
          let clipped = 0, sumL = 0, n = px.length / 4;
          for (let i = 0; i < px.length; i += 4) {
            if (px[i] >= 254 || px[i + 1] >= 254 || px[i + 2] >= 254) clipped++;
            sumL += lum(px[i], px[i + 1], px[i + 2]);
          }
          const { path, exposure } = e.quality.describe();
          report.push({
            ddgi, path, exposure, expMode,
            scenario: sc.name,
            meanLuma: sumL / n,
            clipPct: clipped / n * 100,
            subject: computeRegionStats(px, 96, 64, { x: 44, y: 28, width: 8, height: 8 }).meanLuma,
            gain: await e.quality.readExposure(),
          });
        }
      } finally {
        await e.dispose();
      }
    }
  }
  console.log('Static A/B observations (no default quality or GI contribution verdict)', JSON.stringify(report));
  validateAB(report);
  for (const fault of [rows => rows.pop(), rows => { rows[0] = rows[1]; }, rows => { rows[0].subject = 0; },
    rows => { rows[0].subject = 1; }, rows => { rows[0].gain = null; }, rows => { rows[0].meanLuma = NaN; },
    rows => { rows[0].exposure.mode = 'fixed'; }, rows => { rows.at(-1).path.giState.updated = false; }]) {
    const bad = structuredClone(report);
    fault(bad);
    assert.throws(() => validateAB(bad));
  }
  validateAB(report);
  console.log('ok   16 distinct static observations, mode, path, subject and negative controls');
}

// Run one real project entry per process. Keep optional brick GI absent: the
// Native GI tier must still follow the preset, including after a rebase.
async function checkStarter(tier) {
  const { importEntry } = await import('../src/launch.js');
  const { presetSettings } = await import('../src/quality.js');
  const entry = fileURLToPath(new URL('../templates/main.mjs', import.meta.url));
  const saveDir = mkdtempSync(join(tmpdir(), '3dog-starter-'));
  let e;
  try {
    await importEntry(entry, opts => e = createEngine({ ...opts, headless: true, width: 384, height: 216, argv: [], saveDir,
      warp: tier === 'warp', ...(tier === 'off' ? { quality: { ddgi: false } } :
        ['auto', 'warp'].includes(tier) ? {} : { quality: tier }) }));
    const check = async () => {
      await runFrames(e, 4);
      const q = e.quality.describe(), p = q.path;
      const level = presetSettings(e.gfx.quality.preset).gi;
      assert.equal(p.requested, 'raster');
      assert.equal(p.path, 'raster');
      assert.equal(q.gi.perPixel ?? false, false);
      assert.equal(p.giState.ddgiRequested, tier !== 'off');
      const probes = p.rayHardware && tier !== 'off';
      assert.equal(p.rayUse, probes ? 'ddgi-probes' : 'none');
      if (probes) {
        assert.equal(p.giState.updated, true);
        assert.equal(q.levels.gi, level);
        assert.equal(q.gi.ddgi.raysPerProbe, 64);
      }
      const pixels = e.renderer.readPixels();
      const region = (x,y) => computeRegionStats(pixels, 384, 216, {x,y,width:8,height:8}).medianRgb;
      const sun = region(220,188), shade = region(247,139);
      assert.ok(lum(...sun) > lum(...shade), 'ground must receive the knot shadow');
      console.log('starter', tier, e.gfx.quality.preset, p.rayUse, q.levels.gi, sun, shade);
    };
    await check();
    if (tier === 'low') {
      for (const preset of ['high', 'medium', 'low']) {
        e.gfx.quality.rebase({ preset });
        await check();
      }
    }
  } finally {
    await e?.dispose();
    rmSync(saveDir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--starter')) {
  await checkStarter(process.argv[process.argv.indexOf('--starter') + 1] ?? 'auto');
} else if (process.argv.includes('--managed')) {
  // Use the launcher's runGame path, including daylight settlement, in one process.
  const { importEntry } = await import('../src/launch.js');
  const entry = fileURLToPath(new URL('./fixtures/managed-exposure.mjs', import.meta.url));
  const saveDir = mkdtempSync(join(tmpdir(), '3dog-managed-exposure-'));
  try {
    await importEntry(entry, opts => createEngine({ ...opts, tools: true, headless: true, argv: [], saveDir }));
  } finally { rmSync(saveDir, { recursive: true, force: true }); }
} else {
  await testExposurePriorityAndAuthorControl();
  await testThreeStylesAndBandsShadow();
  await testDdgiGuardrails();
  await testFourScenarioAB();
  console.log('PASS m3-visual-contracts-check');
}
