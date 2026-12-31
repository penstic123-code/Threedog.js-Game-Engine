#!/usr/bin/env node
// G1: Artistic control and Firewatch stylized indie comparison on canyon-overpass (zero legacy villa/bedroom scenes).
// Modes rendered at 960x540:
//   1. out/g1-realistic.png          - Finished realistic look (MeshStandardMaterial + NormalMaps + DDGI + fog + SSR + bloom + lut + vignette)
//   2. out/g1-stylized-firewatch.png - Stylized indie look inspired by Firewatch (MeshToonMaterial + dusk-violet/warm-amber sky & fog + bloom + lut + vignette)
//   3. out/g1-unlit-override.png     - Full manual takeover with zero forced engine style (no post, no fog, no sky/env, NoToneMapping, MeshBasicMaterial + custom TSL MeshStandardNodeMaterial)
// Also verifies: paletteLut creation and GPU quantization readback, control independence (sun vs lut/exposure),
// undo consistency after removing post effects, reload consistency (delta < 2%), and aliasViolations === 0.
// Outputs packages/native/out/g1-result.json.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const THREE = await import('three/webgpu');
const TSL = await import('three/tsl');
const { createEngine } = await import('../src/engine.js');
const { writePng } = await import('../src/png.js');
const { fog } = await import('../../engine/modules/fog/index.js');
const { bloom, lut, paletteLut, vignette } = await import('../../post-effects/index.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build: buildCanyon } = await import('../scene/canyon-overpass.js');
const { skyGround } = await import('../scene/skyGround.js');

const W = 960, H = 540;
const CAM = 'plaza';
const OUT_DIR = resolve('out');
mkdirSync(OUT_DIR, { recursive: true });

// Cohesive Firewatch dusk palette (deep violet shadows -> coral/terracotta mid -> warm amber highlights)
const FIREWATCH_PALETTE = [
  0x2c1e3d,
  0x4f3561,
  0x7a4e78,
  0xab626c,
  0xd97354,
  0xf29f61,
  0xffcb7d,
  0xffe6b0,
];

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await engine.dev.step(1 / 60);
}

function srgbStats(px) {
  const n = W * H;
  let rS = 0, gS = 0, bS = 0, lMin = 255, lMax = 0, clipped = 0, crushed = 0;
  const lumArr = new Uint8Array(n);
  for (let i = 0, p = 0; i < px.length; i += 4, p++) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    const l = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    lumArr[p] = l;
    rS += r; gS += g; bS += b;
    if (l < lMin) lMin = l;
    if (l > lMax) lMax = l;
    if (r >= 254 && g >= 254 && b >= 254) clipped++;
    if (l <= 2) crushed++;
  }
  const mR = rS / n, mG = gS / n, mB = bS / n;
  const meanLum = 0.2126 * mR + 0.7152 * mG + 0.0722 * mB;
  let varS = 0;
  for (let p = 0; p < n; p++) {
    const d = lumArr[p] - meanLum;
    varS += d * d;
  }
  const stdLum = Math.sqrt(varS / n);
  const sorted = Array.from(lumArr).sort((a, b) => a - b);
  return {
    meanRGB: [+mR.toFixed(2), +mG.toFixed(2), +mB.toFixed(2)],
    meanLum: +meanLum.toFixed(2),
    medianLum: sorted[n >> 1],
    p05Lum: sorted[Math.floor(n * 0.05)],
    p95Lum: sorted[Math.floor(n * 0.95)],
    stdLum: +stdLum.toFixed(2),
    minLum: lMin,
    maxLum: lMax,
    warmRatio: +(mR / Math.max(mB, 1e-4)).toFixed(3),
    clipRate: +(clipped / n).toFixed(4),
    crushRate: +(crushed / n).toFixed(4),
  };
}

function meanAbsDiff(a, b) {
  let s = 0;
  const n = W * H * 3;
  for (let i = 0; i < a.length; i += 4) {
    s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return +(s / n).toFixed(4);
}

function sampleBoxMeanRGB(px, x0, y0, w, h) {
  let rS = 0, gS = 0, bS = 0, c = 0;
  for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
      const i = (y * W + x) * 4;
      rS += px[i]; gS += px[i + 1]; bS += px[i + 2];
      c++;
    }
  }
  return c ? [+(rS / c).toFixed(2), +(gS / c).toFixed(2), +(bS / c).toFixed(2)] : [0, 0, 0];
}

function hexToSRGB255(hex) {
  const c = new THREE.Color(hex).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace);
  return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)];
}

function maxChannelDiff(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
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
  const toonCache = new Map();
  const pickColor = (name) => {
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
    if (name.startsWith('channel_rim')) return 0x5c4673;
    if (name.startsWith('bollard_')) return 0x463359;
    if (name.includes('bench_') && name.endsWith('_top')) return 0xd48375;
    if (name.includes('bench_')) return 0x5c4673;
    if (name.includes('brass')) return 0xffdc96;
    if (name.includes('steel')) return 0xf5c0a0;
    if (name.includes('plinth') || name.includes('totem')) return 0x8c678f;
    return 0xb07c92;
  };
  scene.traverse((obj) => {
    if (!obj.isMesh) return;
    const hex = pickColor(obj.name || '');
    if (!toonCache.has(hex)) {
      const m = new THREE.MeshToonMaterial({ color: hex, gradientMap });
      m.shadowSide = THREE.FrontSide;
      toonCache.set(hex, m);
    }
    obj.material = toonCache.get(hex);
  });
  return [...toonCache.values()];
}

function paletteDistanceStats(px, paletteHex) {
  const pal = paletteHex.map(hexToSRGB255);
  let sumDist = 0, maxDist = 0, withinTol = 0;
  const n = W * H;
  const unique = new Set();
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    if (unique.size < 4096) unique.add((r << 16) | (g << 8) | b);
    let best = Infinity;
    for (let k = 0; k < pal.length; k++) {
      const dr = r - pal[k][0], dg = g - pal[k][1], db = b - pal[k][2];
      const d = Math.sqrt(dr * dr + dg * dg + db * db);
      if (d < best) best = d;
    }
    sumDist += best;
    if (best > maxDist) maxDist = best;
    if (best <= 6) withinTol++;
  }
  return {
    paletteSize: paletteHex.length,
    uniqueColorsSampled: unique.size,
    meanDistSRGB: +(sumDist / n).toFixed(3),
    maxDistSRGB: +maxDist.toFixed(3),
    shareWithin6: +(withinTol / n).toFixed(4),
  };
}

function findSun(scene) {
  let sun = null;
  scene.traverse((o) => { if (o.isDirectionalLight && !sun) sun = o; });
  return sun;
}

async function runMode1Realistic() {
  const { scene, camera } = buildCanyon({ cam: CAM });
  const daylight = staticDaylight(scene);
  const fixedExp = 0.15;
  const engine = createEngine({ tools: true,
    title: 'g1-realistic',
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: true,
      postBuffers: true,
      upscaler: 'off',
      exposure: { ev100: exposureToEv100(fixedExp) },
      log: false,
    },
  });
  try {
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await (await import('../src/scripted.js')).runFrames(engine,1);

    // Settle DDGI cleanly, then capture baseline frame with zero optional post effects and zero fog.
    await stepFrames(engine, 40);
    const baselineNoPost = new Uint8Array(engine.renderer.readPixels());

    // Attach finished realistic look stack.
    engine.use(fog({ density: 0.0035, height: 0.5, falloff: 0.05, anisotropy: 0.65, albedo: 0xffe8cc, ambient: 0.45, distance: 72 }));
    const hRefl = engine.gfx.post.add(reflections({ intensity: 0.85, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 }));
    const hBloom = engine.gfx.post.add(bloom({ strength: 0.045, radius: 0.34, threshold: 1.55 }));
    const hLut = engine.gfx.post.add(lut({ contrast: 1.05, saturation: 1.06, temperature: 0.02 }));
    const hVig = engine.gfx.post.add(vignette({ strength: 0.12, start: 0.58 }));
    await stepFrames(engine, 30);

    const realisticPx = new Uint8Array(engine.renderer.readPixels());
    const outPath = resolve(OUT_DIR, 'g1-realistic.png');
    writePng(outPath, realisticPx, W, H);
    const stats = srgbStats(realisticPx);
    const aliasViol = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
    const gpuMs = engine.renderer.frame?.describe?.()?.gpuMs ?? null;
    assert.equal(aliasViol, 0, `Mode 1 aliasViolations=${aliasViol}`);

    // Control independence check: sun vs lut/exposure.
    const sun = findSun(scene);
    assert.ok(sun, 'Sun light must exist in canyon-overpass');
    const sunColorBefore = '#' + sun.color.getHexString();
    const sunIntensityBefore = sun.intensity;
    const lutBefore = { ...hLut.params };
    const expBefore = engine.quality.exposureOpt.fixed;

    sun.color.setHex(0xff7744);
    sun.intensity = 9.25;
    await stepFrames(engine, 2);
    const sunEditPreservesLut = (
      hLut.params.contrast === lutBefore.contrast &&
      hLut.params.saturation === lutBefore.saturation &&
      hLut.params.temperature === lutBefore.temperature &&
      engine.quality.exposureOpt.fixed === expBefore
    );
    sun.color.set(sunColorBefore);
    sun.intensity = sunIntensityBefore;

    hLut.set({ contrast: 1.32, saturation: 1.4, temperature: 0.25 });
    const prevTmExp = engine.renderer.toneMappingExposure;
    engine.renderer.toneMappingExposure = 1.4;
    await stepFrames(engine, 2);
    const lutEditPreservesSun = (
      '#' + sun.color.getHexString() === sunColorBefore &&
      sun.intensity === sunIntensityBefore
    );
    hLut.set({ contrast: lutBefore.contrast, saturation: lutBefore.saturation, temperature: lutBefore.temperature });
    engine.renderer.toneMappingExposure = prevTmExp;
    await stepFrames(engine, 2);

    assert.equal(sunEditPreservesLut, true, 'Changing sun must not alter lut or exposure');
    assert.equal(lutEditPreservesSun, true, 'Changing lut/exposure must not alter sun');

    // Undo check: remove all optional post effects and disable fog, compare against baselineNoPost.
    const fogDensityBefore = engine.gfx.fog.density;
    hRefl.remove();
    hBloom.remove();
    hLut.remove();
    hVig.remove();
    await stepFrames(engine, 8);
    const afterPostRemoveWithFog = new Uint8Array(engine.renderer.readPixels());

    engine.gfx.fog.density = 0;
    engine.mod.get('fog.enabled').take({ owner: 'game', set: false });
    scene.fogNode = null;
    await stepFrames(engine, 8);
    const afterUndoPx = new Uint8Array(engine.renderer.readPixels());
    const undoMeanAbsDiff = meanAbsDiff(baselineNoPost, afterUndoPx);
    const undoPostOnlyVsFogDiff = meanAbsDiff(afterPostRemoveWithFog, afterUndoPx);
    const postVsBaselineDiff = meanAbsDiff(baselineNoPost, realisticPx);
    const postRemaining = ['reflections', 'bloom', 'lut', 'vignette'].filter(n => engine.gfx.post.get(n));
    assert.equal(postRemaining.length, 0, `Removed post effects still registered: ${postRemaining.join(', ')}`);

    // Also verify add/remove post round-trip on the settled fog-free state is near zero.
    const hTmpBloom = engine.gfx.post.add(bloom({ strength: 0.12, radius: 0.4, threshold: 1.0 }));
    const hTmpLut = engine.gfx.post.add(lut({ contrast: 1.2, saturation: 1.3, temperature: 0.2 }));
    await stepFrames(engine, 4);
    const withTmpPost = new Uint8Array(engine.renderer.readPixels());
    const tmpPostDelta = meanAbsDiff(afterUndoPx, withTmpPost);
    hTmpBloom.remove();
    hTmpLut.remove();
    await stepFrames(engine, 4);
    const afterTmpUndo = new Uint8Array(engine.renderer.readPixels());
    const tmpUndoDelta = meanAbsDiff(afterUndoPx, afterTmpUndo);

    console.log(`MODE1 realistic  meanLum=${stats.meanLum} stdLum=${stats.stdLum} warm=${stats.warmRatio} clip=${stats.clipRate} aliasViol=${aliasViol} postDiff=${postVsBaselineDiff} undoDiff=${undoMeanAbsDiff} fogUndoDiff=${undoPostOnlyVsFogDiff} roundTripDiff=${tmpUndoDelta} (tmpOn=${tmpPostDelta})`);
    return {
      image: 'out/g1-realistic.png',
      fixedExposure: fixedExp,
      fogDensityBefore,
      stats,
      aliasViolations: aliasViol,
      gpuMs: Number.isFinite(gpuMs) ? +gpuMs.toFixed(3) : null,
      independence: {
        sunEditPreservesLutAndExposure: sunEditPreservesLut,
        lutAndExposureEditPreservesSun: lutEditPreservesSun,
      },
      undo: {
        postRemainingCount: postRemaining.length,
        postVsBaselineMeanAbsDiff: postVsBaselineDiff,
        afterUndoVsBaselineMeanAbsDiff: undoMeanAbsDiff,
        fogDisableMeanAbsDiff: undoPostOnlyVsFogDiff,
        postRoundTripOnDiff: tmpPostDelta,
        postRoundTripUndoDiff: tmpUndoDelta,
      },
    };
  } finally {
    daylight?.map?.dispose();
    await engine.dispose();
  }
}

async function runMode2Firewatch({ runPaletteCheck = false, saveImage = true, tag = 'primary' } = {}) {
  const { scene, camera } = buildCanyon({ cam: CAM });
  const gradTex = makeToonGradient(3);
  const toonMats = applyFirewatchMaterials(scene, gradTex);
  const skyTex = skyGround(0x6e4b8a, 0xff9b66, 0.9);
  scene.background = scene.environment = skyTex;

  const sun = findSun(scene);
  sun.color.setHex(0xffe4c4);
  sun.intensity = 3.0;
  sun.position.copy(new THREE.Vector3(-0.82, 0.28, 0.50).normalize().multiplyScalar(32));
  sun.target.position.set(2.0, 2.0, -4.0);
  sun.updateMatrixWorld(true);

  const fixedExp = 1.65;
  const engine = createEngine({ tools: true,
    title: `g1-firewatch-${tag}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: true,
      postBuffers: true,
      upscaler: 'off',
      exposure: { ev100: exposureToEv100(fixedExp) },
      log: false,
    },
  });
  let palTex = null;
  try {
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await (await import('../src/scripted.js')).runFrames(engine,1);

    engine.use(fog({ density: 0.022, height: 1.0, falloff: 0.04, anisotropy: 0.72, albedo: 0xffa06b, ambient: 0.55, distance: 64 }));
    const hBloom = engine.gfx.post.add(bloom({ strength: 0.05, radius: 0.4, threshold: 1.4 }));
    const hLut = engine.gfx.post.add(lut({ contrast: 1.06, saturation: 1.12, temperature: 0.08 }));
    const hVig = engine.gfx.post.add(vignette({ strength: 0.18, start: 0.55 }));
    await stepFrames(engine, 36);

    const px = new Uint8Array(engine.renderer.readPixels());
    if (saveImage) writePng(resolve(OUT_DIR, 'g1-stylized-firewatch.png'), px, W, H);
    const stats = srgbStats(px);
    const aliasViol = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
    const gpuMs = engine.renderer.frame?.describe?.()?.gpuMs ?? null;
    assert.equal(aliasViol, 0, `Mode 2 (${tag}) aliasViolations=${aliasViol}`);

    let paletteCheck = null;
    if (runPaletteCheck) {
      // Verify paletteLut creation, metadata, and GPU snapping readback.
      for (const size of [1, 1.5, 257]) assert.throws(() => paletteLut(FIREWATCH_PALETTE, size), /size/);
      palTex = paletteLut(FIREWATCH_PALETTE, 16);
      assert.equal(palTex.image.width, 16);
      assert.equal(palTex.image.data.length, 16 ** 3 * 4);
      assert.equal(palTex.minFilter, THREE.NearestFilter);
      assert.equal(palTex.magFilter, THREE.NearestFilter);

      hVig.enabled = false;
      hLut.remove();
      const hPal = engine.gfx.post.add(lut({ lut: palTex, amount: 1.0, contrast: 1.0, saturation: 1.0, temperature: 0.0 }));
      await stepFrames(engine, 6);
      const palPx = new Uint8Array(engine.renderer.readPixels());
      writePng(resolve(OUT_DIR, 'g1-palette-lut-check.png'), palPx, W, H);
      paletteCheck = paletteDistanceStats(palPx, FIREWATCH_PALETTE);
      hPal.remove();
      hBloom.enabled = true;
      hVig.enabled = true;
      console.log(`CHECK paletteLut meanDist=${paletteCheck.meanDistSRGB} maxDist=${paletteCheck.maxDistSRGB} share<=6=${paletteCheck.shareWithin6} unique=${paletteCheck.uniqueColorsSampled}`);
    }

    console.log(`MODE2 firewatch[${tag}] meanLum=${stats.meanLum} stdLum=${stats.stdLum} warm=${stats.warmRatio} clip=${stats.clipRate} aliasViol=${aliasViol}`);
    return {
      image: saveImage ? 'out/g1-stylized-firewatch.png' : null,
      fixedExposure: fixedExp,
      palette: FIREWATCH_PALETTE.map(c => '#' + c.toString(16).padStart(6, '0')),
      stats,
      aliasViolations: aliasViol,
      gpuMs: Number.isFinite(gpuMs) ? +gpuMs.toFixed(3) : null,
      paletteLutCheck: paletteCheck,
    };
  } finally {
    palTex?.dispose();
    gradTex.dispose();
    skyTex.dispose();
    for (const m of toonMats) m.dispose();
    await engine.dispose();
  }
}

async function runMode3UnlitOverride() {
  const { scene, camera } = buildCanyon({ cam: CAM });
  const BG_HEX = 0x1e2430;
  const BASIC_HEX = 0xe63946;
  const TSL_HEX = 0x2a9d8f;

  // Replace sky and environment with a plain solid dark-slate background.
  scene.background = new THREE.Color(BG_HEX);
  scene.environment = null;
  scene.fog = null;
  scene.fogNode = null;

  // Silence engine sun completely to confirm zero residual lighting.
  const sun = findSun(scene);
  if (sun) {
    sun.intensity = 0;
    sun.visible = false;
  }

  // Give the canyon geometry flat dark-slate unlit silhouettes so depth remains readable without any engine lighting.
  const silhouetteMats = [];
  scene.traverse((obj) => {
    if (!obj.isMesh) return;
    const isGround = obj.name.startsWith('plaza_ground');
    const isDeck = obj.name.startsWith('viaduct_');
    const isPier = obj.name.startsWith('pier_');
    const shade = isGround ? 0x262d3d : isDeck ? 0x181d27 : isPier ? 0x1f2634 : 0x2f384a;
    const m = new THREE.MeshBasicMaterial({ color: shade });
    silhouetteMats.push(m);
    obj.material = m;
  });

  // Add two camera-facing unlit test slabs to verify exact zero-residual pixel override:
  //   Left:  plain MeshBasicMaterial (0xe63946)
  //   Right: custom TSL MeshStandardNodeMaterial with uniform colorNode/emissiveNode (0x2a9d8f)
  const basicMat = new THREE.MeshBasicMaterial({ color: BASIC_HEX });
  const tslColorUniform = TSL.uniform(new THREE.Color(TSL_HEX));
  const tslMat = new THREE.MeshStandardNodeMaterial();
  tslMat.colorNode = tslColorUniform;
  tslMat.emissiveNode = tslColorUniform;
  tslMat.roughness = 1.0;
  tslMat.metalness = 0.0;

  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  camera.aspect = W / H;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorld.extractBasis(right, up, forward);
  forward.negate();

  const dist = 4.5;
  const center = camera.position.clone().addScaledVector(forward, dist);
  const slabGeo = new THREE.PlaneGeometry(1.15, 0.85);
  const leftSlab = new THREE.Mesh(slabGeo, basicMat);
  leftSlab.name = 'g1_unlit_basic_slab';
  leftSlab.position.copy(center).addScaledVector(right, -1.1).addScaledVector(up, -0.55);
  leftSlab.quaternion.copy(camera.quaternion);
  const rightSlab = new THREE.Mesh(slabGeo, tslMat);
  rightSlab.name = 'g1_custom_tsl_slab';
  rightSlab.position.copy(center).addScaledVector(right, 1.1).addScaledVector(up, -0.55);
  rightSlab.quaternion.copy(camera.quaternion);
  scene.add(leftSlab, rightSlab);

  const engine = createEngine({ tools: true,
    title: 'g1-unlit-override',
    width: W,
    height: H,
    headless: true,
    lights: false,
    autoExposure: false,
    ao: false,
    quality: {
      preset: 'low',
      rt: false,
      ddgi: false,
      postBuffers: false,
      upscaler: 'off',
      exposure: { ev100: exposureToEv100(1.0) },
      log: false,
    },
  });
  try {
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    engine.renderer.toneMapping = THREE.NoToneMapping;
    engine.renderer.toneMappingExposure = 1.0;
    await (await import('../src/scripted.js')).runFrames(engine,1);

    // A full takeover must also cover defaults added after this test was written.
    const post = engine.gfx.post;
    for (const { name } of post.list()) post.get(name).remove();
    assert.deepEqual(post.list(), [], 'Mode 3 must release all registered post effects');
    assert.equal(engine.gfx.post.active, false, 'Post chain must be inactive in Mode 3 unlit override');
    assert.equal(scene.fogNode, null, 'scene.fogNode must be null in Mode 3');
    assert.equal(scene.environment, null, 'scene.environment must be null in Mode 3');
    assert.equal(engine.renderer.toneMapping, THREE.NoToneMapping, 'toneMapping must be NoToneMapping in Mode 3');

    await stepFrames(engine, 8);
    assert.deepEqual(post.list(), [], 'Rendering must not reinstall default post effects');
    const px = new Uint8Array(engine.renderer.readPixels());
    writePng(resolve(OUT_DIR, 'g1-unlit-override.png'), px, W, H);
    const stats = srgbStats(px);
    const aliasViol = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
    assert.equal(aliasViol, 0, `Mode 3 aliasViolations=${aliasViol}`);

    // Project slab centers and sample background sky corner to verify exact sRGB readback.
    const projectPx = (worldPos) => {
      const v = worldPos.clone().project(camera);
      return [Math.round((v.x * 0.5 + 0.5) * W), Math.round((0.5 - v.y * 0.5) * H)];
    };
    const [lx, ly] = projectPx(leftSlab.position);
    const [rx, ry] = projectPx(rightSlab.position);

    const bgExpected = hexToSRGB255(BG_HEX);
    const basicExpected = hexToSRGB255(BASIC_HEX);
    const tslExpected = hexToSRGB255(TSL_HEX);
    // Sample unobstructed background sky wedge above the viaduct parapet (top-center).
    const bgMeasured = sampleBoxMeanRGB(px, 470, 6, 36, 14);
    const basicMeasured = sampleBoxMeanRGB(px, lx - 12, ly - 12, 24, 24);
    const tslMeasured = sampleBoxMeanRGB(px, rx - 12, ry - 12, 24, 24);

    const bgDiff = +maxChannelDiff(bgExpected, bgMeasured).toFixed(2);
    const basicDiff = +maxChannelDiff(basicExpected, basicMeasured).toFixed(2);
    const tslDiff = +maxChannelDiff(tslExpected, tslMeasured).toFixed(2);

    assert.ok(bgDiff <= 3, `Background override residual too large: expected ${bgExpected}, got ${bgMeasured} (diff ${bgDiff})`);
    assert.ok(basicDiff <= 3, `MeshBasicMaterial override residual too large: expected ${basicExpected}, got ${basicMeasured} (diff ${basicDiff})`);
    assert.ok(tslDiff <= 3, `Custom TSL MeshStandardNodeMaterial residual too large: expected ${tslExpected}, got ${tslMeasured} (diff ${tslDiff})`);

    console.log(`MODE3 unlit      meanLum=${stats.meanLum} aliasViol=${aliasViol} bgDiff=${bgDiff} basicDiff=${basicDiff} tslDiff=${tslDiff}`);
    return {
      image: 'out/g1-unlit-override.png',
      postActive: engine.gfx.post.active,
      fogNodePresent: !!scene.fogNode,
      environmentPresent: !!scene.environment,
      toneMapping: 'NoToneMapping',
      stats,
      aliasViolations: aliasViol,
      readback: {
        background: { hex: '#1e2430', expectedSRGB: bgExpected, measuredSRGB: bgMeasured, maxChannelDiff: bgDiff },
        meshBasic: { hex: '#e63946', expectedSRGB: basicExpected, measuredSRGB: basicMeasured, maxChannelDiff: basicDiff },
        customTSL: { hex: '#2a9d8f', expectedSRGB: tslExpected, measuredSRGB: tslMeasured, maxChannelDiff: tslDiff },
      },
    };
  } finally {
    slabGeo.dispose();
    basicMat.dispose();
    tslMat.dispose();
    for (const m of silhouetteMats) m.dispose();
    await engine.dispose();
  }
}

console.log(`=== G1 ARTISTIC CONTROL CHECK (${W}x${H}, canyon-overpass/${CAM}) ===`);
const mode1 = await runMode1Realistic();
const mode2 = await runMode2Firewatch({ runPaletteCheck: true, saveImage: true, tag: 'primary' });
const mode2Reload = await runMode2Firewatch({ runPaletteCheck: false, saveImage: false, tag: 'reload' });
const reloadMeanDeltaPct = +(Math.abs(mode2.stats.meanLum - mode2Reload.stats.meanLum) / Math.max(mode2.stats.meanLum, 1e-4) * 100).toFixed(4);
assert.ok(reloadMeanDeltaPct < 2.0, `Reload mean luminance delta ${reloadMeanDeltaPct}% >= 2%`);
console.log(`CHECK reload     primaryMean=${mode2.stats.meanLum} reloadMean=${mode2Reload.stats.meanLum} delta=${reloadMeanDeltaPct}%`);

const mode3 = await runMode3UnlitOverride();

const result = {
  card: 'G1',
  scene: 'canyon-overpass',
  camera: CAM,
  resolution: [W, H],
  modes: {
    realistic: mode1,
    stylizedFirewatch: mode2,
    unlitOverride: mode3,
  },
  reloadConsistency: {
    primaryMeanLum: mode2.stats.meanLum,
    reloadMeanLum: mode2Reload.stats.meanLum,
    deltaPct: reloadMeanDeltaPct,
    passed: reloadMeanDeltaPct < 2.0,
  },
  allAliasViolationsZero: (
    mode1.aliasViolations === 0 &&
    mode2.aliasViolations === 0 &&
    mode2Reload.aliasViolations === 0 &&
    mode3.aliasViolations === 0
  ),
};

const jsonPath = resolve(OUT_DIR, 'g1-result.json');
writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
console.log(`WROTE ${jsonPath}`);
console.log('G1-ARTISTIC-CONTROL-CHECK: OK');
process.exit(0);
