#!/usr/bin/env node
// Formal maintenance verification for cards B1 (linear workflow), B2 (PBR & light units),
// and B3 (sky & sun consistency). Uses only controlled analytic fixtures and courtyard-hall.js.
// No legacy villa/bedroom scenes are loaded anywhere in this script.
import '../src/register.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const THREE = await import('three/webgpu');
const { runFrames } = await import('../src/scripted.js');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { sky } = await import('@threedog/kits/open-world');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { skyGround } = await import('../scene/skyGround.js');
const { build: buildCourtyard, CAMERAS: CAM_COURTYARD, PROBE_POINTS } = await import('../scene/courtyard-hall.js');

// Standard IEC 61966-2-1 sRGB piecewise transfer functions.
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c) => {
  const x = Math.max(0, Math.min(1, c));
  return x <= 0.0031308 ? x * 12.92 : 1.055 * (x ** (1 / 2.4)) - 0.055;
};
const luma = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
const round = (v, n = 5) => (Number.isFinite(v) ? +v.toFixed(n) : null);

function meanRegion(data, width, height, cx, cy, half = 12, stride = 4) {
  const x0 = Math.max(0, Math.floor(cx - half));
  const x1 = Math.min(width - 1, Math.floor(cx + half));
  const y0 = Math.max(0, Math.floor(cy - half));
  const y1 = Math.min(height - 1, Math.floor(cy + half));
  const sum = [0, 0, 0, 0];
  let n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * width + x) * stride;
      for (let c = 0; c < 4; c++) sum[c] += data[i + c] ?? 0;
      n++;
    }
  }
  return n > 0 ? sum.map((v) => v / n) : [0, 0, 0, 0];
}

function makeUniformEnv(value, size = 4) {
  const data = new Float32Array(size * (size / 2) * 4);
  for (let i = 0; i < size * (size / 2); i++) {
    data[i * 4] = value;
    data[i * 4 + 1] = value;
    data[i * 4 + 2] = value;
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

function makeSolidTexture(r, g, b, a, colorSpace) {
  const data = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  const tex = new THREE.DataTexture(data, 4, 4, THREE.RGBAFormat);
  tex.colorSpace = colorSpace;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

async function stepFrames(engine, count) {
  let maxAlias = 0;
  for (let i = 0; i < count; i++) {
    await runFrames(engine, 1);
    const av = engine.renderer.frame?.describe?.()?.memory?.aliasViolations ?? 0;
    if (av > maxAlias) maxAlias = av;
  }
  return maxAlias;
}

async function readLinearCenter(engine, cx = null, cy = null, half = 16) {
  engine.quality.linearView(true);
  const av = await stepFrames(engine, 4);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  const x = cx ?? Math.floor(img.width / 2);
  const y = cy ?? Math.floor(img.height / 2);
  return { rgba: meanRegion(img.data, img.width, img.height, x, y, half, 4), img, aliasViolations: av };
}

async function readDisplayCenter(engine, cx = null, cy = null, half = 16) {
  const av = await stepFrames(engine, 4);
  const px = engine.renderer.readPixels();
  const sz = engine.renderer.getDrawingBufferSize(new THREE.Vector2());
  const w = sz.width;
  const h = sz.height;
  const x = cx ?? Math.floor(w / 2);
  const y = cy ?? Math.floor(h / 2);
  return { rgba: meanRegion(px, w, h, x, y, half, 4), px, width: w, height: h, aliasViolations: av };
}

function projectToPixel(worldPt, camera, width, height) {
  const v = new THREE.Vector3(...worldPt).project(camera);
  return {
    x: Math.round(((v.x + 1) * 0.5) * width),
    y: Math.round(((1 - v.y) * 0.5) * height),
    ndcZ: v.z,
  };
}

function frameStats(linData, dispData, width, height) {
  const count = width * height;
  const lums = new Float32Array(count);
  let sum = 0;
  let hdrClip = 0;
  let srgbClip = 0;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const L = luma([linData[o], linData[o + 1], linData[o + 2]]);
    lums[i] = L;
    sum += L;
    if (L > 1.0) hdrClip++;
    if (dispData[o] >= 254 || dispData[o + 1] >= 254 || dispData[o + 2] >= 254) srgbClip++;
  }
  const sorted = Float32Array.from(lums).sort();
  const pct = (p) => sorted[Math.min(count - 1, Math.floor(count * p))];
  return {
    meanLum: round(sum / count),
    p50Lum: round(pct(0.5)),
    p95Lum: round(pct(0.95)),
    p99Lum: round(pct(0.99)),
    hdrAbove1Pct: round((hdrClip / count) * 100, 3),
    displayClip254Pct: round((srgbClip / count) * 100, 3),
  };
}

async function withAnalyticEngine({ width = 256, height = 256, ev100 = exposureToEv100(1), autoExposure = false, toneMapping = THREE.NoToneMapping, ddgi = false, lights = false } = {}, fn) {
  const quality = { preset: 'low', rt: false, ddgi, upscaler: 'off', log: false };
  if (!autoExposure && ev100 !== null) quality.exposure = { ev100 };
  const engine = standaloneQuality({
    title: 'b-stage-check',
    width,
    height,
    headless: true,
    lights,
    autoExposure,
    urlState: false,
    quality,
  });
  try {
    await engine.start();
    engine.renderer.toneMapping = toneMapping;
    engine.renderer.toneMappingExposure = 1.0;
    const cam = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
    cam.position.set(0, 0, 4);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    engine.camera = cam;
    return await fn(engine, cam);
  } finally {
    await engine.dispose();
  }
}

// ---------------------------------------------------------------------------
// B1: Linear workflow
// ---------------------------------------------------------------------------
async function runB1() {
  const out = {
    srgbAndHdr: [],
    toneMappingCompare: [],
    textureColorSpace: null,
    exposureDoubling: null,
    alphaBlend: [],
    offscreenReadback: [],
    aliasViolations: 0,
  };

  // 1) sRGB piecewise decoding/encoding and super-white HDR preservation at [0, 0.18, 0.5, 1.0, 2.5].
  const testVals = [0.0, 0.18, 0.5, 1.0, 2.5];
  await withAnalyticEngine({ toneMapping: THREE.NoToneMapping }, async (engine) => {
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0, 0), toneMapped: true })
    );
    engine.scene.add(quad);
    await engine.quality.prepare(engine.scene, engine.camera);
    for (const v of testVals) {
      quad.material.color.setRGB(v, v, v, THREE.LinearSRGBColorSpace);
      quad.material.needsUpdate = true;
      const lin = await readLinearCenter(engine);
      const disp = await readDisplayCenter(engine);
      out.aliasViolations += lin.aliasViolations + disp.aliasViolations;
      const measLin = lin.rgba[0];
      const measSrgb = disp.rgba[0] / 255;
      const expSrgb = linearToSrgb(Math.min(1, v));
      out.srgbAndHdr.push({
        inputLinear: v,
        expectedSrgb8: Math.round(expSrgb * 255),
        measuredLinear: round(measLin),
        linearAbsErr: round(Math.abs(measLin - v)),
        measuredSrgb8: round(disp.rgba[0], 2),
        displaySrgbAbsErr: round(Math.abs(measSrgb - expSrgb)),
        displaySrgb8Err: round(Math.abs(disp.rgba[0] - expSrgb * 255), 2),
        preservedAbove1: v > 1 ? measLin > 1.0 : null,
      });
    }
  });

  // 2) NoToneMapping vs NeutralToneMapping comparison at [0.18, 0.5, 1.0, 2.5].
  await withAnalyticEngine({ toneMapping: THREE.NeutralToneMapping }, async (engine) => {
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0, 0), toneMapped: true })
    );
    engine.scene.add(quad);
    await engine.quality.prepare(engine.scene, engine.camera);
    for (const v of [0.18, 0.5, 1.0, 2.5]) {
      quad.material.color.setRGB(v, v, v, THREE.LinearSRGBColorSpace);
      quad.material.needsUpdate = true;
      const lin = await readLinearCenter(engine);
      const disp = await readDisplayCenter(engine);
      out.aliasViolations += lin.aliasViolations + disp.aliasViolations;
      const noTmRow = out.srgbAndHdr.find((r) => r.inputLinear === v);
      out.toneMappingCompare.push({
        inputLinear: v,
        neutralPreTmLinear: round(lin.rgba[0]),
        noTmSrgb8: noTmRow.measuredSrgb8,
        neutralSrgb8: round(disp.rgba[0], 2),
        deltaSrgb8: round(disp.rgba[0] - noTmRow.measuredSrgb8, 2),
      });
    }
  });

  // 3) Non-color normalMap (NoColorSpace, flat 128,128,255) vs SRGB normalMap counter-example, and sRGB albedo map decode.
  await withAnalyticEngine({ toneMapping: THREE.NoToneMapping }, async (engine) => {
    const light = new THREE.DirectionalLight(0xffffff, 2.0);
    light.position.set(1, 1, 2).normalize().multiplyScalar(10);
    engine.scene.add(light);
    engine.scene.background = new THREE.Color(0, 0, 0);
    const flatNoColor = makeSolidTexture(128, 128, 255, 255, THREE.NoColorSpace);
    const flatSrgbWrong = makeSolidTexture(128, 128, 255, 255, THREE.SRGBColorSpace);
    const albedoByte = 128;
    const albedoSrgb = makeSolidTexture(albedoByte, albedoByte, albedoByte, 255, THREE.SRGBColorSpace);
    const albedoLinear = makeSolidTexture(albedoByte, albedoByte, albedoByte, 255, THREE.LinearSRGBColorSpace);

    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 6),
      new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1.0, metalness: 0.0 })
    );
    engine.scene.add(mesh);
    await engine.quality.prepare(engine.scene, engine.camera);

    const base = await readLinearCenter(engine);
    mesh.material.normalMap = flatNoColor;
    mesh.material.needsUpdate = true;
    const withNoColorNormal = await readLinearCenter(engine);

    mesh.material.normalMap = flatSrgbWrong;
    mesh.material.needsUpdate = true;
    const withSrgbNormal = await readLinearCenter(engine);

    // Albedo map decode check (unlit MeshBasicMaterial avoids shading geometry terms).
    const texMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 6),
      new THREE.MeshBasicMaterial({ map: albedoSrgb, toneMapped: false })
    );
    mesh.visible = false;
    engine.scene.add(texMesh);
    const srgbMapRes = await readLinearCenter(engine);
    texMesh.material.map = albedoLinear;
    texMesh.material.needsUpdate = true;
    const linMapRes = await readLinearCenter(engine);

    const expSrgbDecode = srgbToLinear(albedoByte / 255);
    const expLinDecode = albedoByte / 255;

    out.textureColorSpace = {
      normalUnmappedLum: round(luma(base.rgba)),
      normalFlatNoColorLum: round(luma(withNoColorNormal.rgba)),
      normalFlatNoColorBias: round(luma(withNoColorNormal.rgba) - luma(base.rgba)),
      normalFlatSrgbWrongLum: round(luma(withSrgbNormal.rgba)),
      normalFlatSrgbWrongBias: round(luma(withSrgbNormal.rgba) - luma(base.rgba)),
      albedoByte,
      srgbMapExpectedLinear: round(expSrgbDecode),
      srgbMapMeasuredLinear: round(srgbMapRes.rgba[0]),
      srgbMapAbsErr: round(Math.abs(srgbMapRes.rgba[0] - expSrgbDecode)),
      linearMapExpectedLinear: round(expLinDecode),
      linearMapMeasuredLinear: round(linMapRes.rgba[0]),
      linearMapAbsErr: round(Math.abs(linMapRes.rgba[0] - expLinDecode)),
    };

    flatNoColor.dispose();
    flatSrgbWrong.dispose();
    albedoSrgb.dispose();
    albedoLinear.dispose();
    out.aliasViolations += base.aliasViolations + withNoColorNormal.aliasViolations + withSrgbNormal.aliasViolations + srgbMapRes.aliasViolations + linMapRes.aliasViolations;
  });

  // 4) +1 EV exposure doubling (ev100 - 1 => 2.0x linear exposed output within +-2%).
  const evBase = exposureToEv100(1);
  let ev0Lum = 0;
  let evPlus1Lum = 0;
  for (const [label, ev] of [['ev0', evBase], ['evPlus1', evBase - 1]]) {
    await withAnalyticEngine({ ev100: ev, toneMapping: THREE.NoToneMapping }, async (engine) => {
      const quad = new THREE.Mesh(
        new THREE.PlaneGeometry(8, 8),
        new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(0.18, 0.18, 0.18, THREE.LinearSRGBColorSpace) })
      );
      engine.scene.add(quad);
      await engine.quality.prepare(engine.scene, engine.camera);
      const res = await readLinearCenter(engine);
      out.aliasViolations += res.aliasViolations;
      if (label === 'ev0') ev0Lum = res.rgba[0];
      else evPlus1Lum = res.rgba[0];
    });
  }
  const evRatio = evPlus1Lum / ev0Lum;
  out.exposureDoubling = {
    ev100Base: round(evBase, 4),
    ev100Plus1: round(evBase - 1, 4),
    linearBase: round(ev0Lum),
    linearPlus1: round(evPlus1Lum),
    ratio: round(evRatio, 4),
    expected: 2.0,
    relErrPct: round(Math.abs(evRatio - 2.0) / 2.0 * 100, 3),
    within2Pct: Math.abs(evRatio - 2.0) <= 0.04,
  };

  // 5) Transparent alpha-blending linearity (0.5 alpha over black vs white).
  const blendCases = [
    { name: 'white0.5_over_black', bg: 0.0, fg: 1.0, alpha: 0.5, expectedLin: 0.5 },
    { name: 'black0.5_over_white', bg: 1.0, fg: 0.0, alpha: 0.5, expectedLin: 0.5 },
  ];
  for (const bc of blendCases) {
    await withAnalyticEngine({ toneMapping: THREE.NoToneMapping }, async (engine) => {
      engine.scene.background = new THREE.Color().setRGB(bc.bg, bc.bg, bc.bg, THREE.LinearSRGBColorSpace);
      const quad = new THREE.Mesh(
        new THREE.PlaneGeometry(8, 8),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color().setRGB(bc.fg, bc.fg, bc.fg, THREE.LinearSRGBColorSpace),
          transparent: true,
          opacity: bc.alpha,
          depthWrite: false,
        })
      );
      engine.scene.add(quad);
      await engine.quality.prepare(engine.scene, engine.camera);
      const lin = await readLinearCenter(engine);
      const disp = await readDisplayCenter(engine);
      out.aliasViolations += lin.aliasViolations + disp.aliasViolations;
      const expSrgb8 = linearToSrgb(bc.expectedLin) * 255;
      out.alphaBlend.push({
        case: bc.name,
        expectedLinear: bc.expectedLin,
        measuredLinear: round(lin.rgba[0]),
        linearAbsErr: round(Math.abs(lin.rgba[0] - bc.expectedLin)),
        expectedSrgb8: round(expSrgb8, 2),
        measuredSrgb8: round(disp.rgba[0], 2),
        displaySrgb8Err: round(Math.abs(disp.rgba[0] - expSrgb8), 2),
      });
    });
  }

  // 6) Offscreen RenderTarget pixel readback (zero double encoding, zero HDR clamp).
  await withAnalyticEngine({ toneMapping: THREE.NoToneMapping }, async (engine) => {
    const rt = new THREE.RenderTarget(32, 32, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const offScene = new THREE.Scene();
    const offCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    offCam.position.z = 1;
    const offQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0, 0), toneMapped: false })
    );
    offScene.add(offQuad);

    const screenQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshBasicMaterial({ map: rt.texture, toneMapped: false })
    );
    engine.scene.add(screenQuad);
    await engine.quality.prepare(engine.scene, engine.camera);

    for (const v of [0.18, 0.5, 2.5]) {
      offQuad.material.color.setRGB(v, v, v, THREE.LinearSRGBColorSpace);
      offQuad.material.needsUpdate = true;
      engine.renderer.setRenderTarget(rt);
      engine.renderer.render(offScene, offCam);
      engine.renderer.setRenderTarget(null);
      const raw = new Float32Array(await engine.renderer.readRenderTargetPixelsAsync(rt, 0, 0, 32, 32));
      const rtMean = meanRegion(raw, 32, 32, 16, 16, 4, 4)[0];

      // Sample that same offscreen texture on screen to verify zero double encoding.
      rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
      const screenLin = await readLinearCenter(engine);
      const screenDisp = await readDisplayCenter(engine);
      out.aliasViolations += screenLin.aliasViolations + screenDisp.aliasViolations;
      const expSrgb8 = linearToSrgb(Math.min(1, v)) * 255;
      out.offscreenReadback.push({
        inputLinear: v,
        rtReadbackLinear: round(rtMean),
        rtAbsErr: round(Math.abs(rtMean - v)),
        resampledLinear: round(screenLin.rgba[0]),
        resampledSrgb8: round(screenDisp.rgba[0], 2),
        expectedSrgb8: round(expSrgb8, 2),
        doubleEncodeDetected: Math.abs(screenLin.rgba[0] - v) > 0.02,
      });
    }
    rt.dispose();
  });

  return out;
}

// ---------------------------------------------------------------------------
// B2: PBR & light units
// ---------------------------------------------------------------------------
async function runB2() {
  const out = {
    roughnessSweep: { directional: [], environment: [], point: [] },
    cosineLaw: null,
    inverseSquare: null,
    intensityDoubling: null,
    autoExposureRestored: null,
    aliasViolations: 0,
  };

  // 1) Gray dielectric (metalness=0) and metallic (metalness=1) roughness sweep (0.1, 0.5, 0.9)
  //    under isolated directional light, environment, and point light.
  const configs = [
    {
      key: 'directional',
      setup: (scene) => {
        const d = new THREE.DirectionalLight(0xffffff, 4.0);
        d.position.set(2.5, 3.0, 4.0);
        scene.add(d);
        return () => {};
      },
    },
    {
      key: 'environment',
      setup: (scene) => {
        const env = makeUniformEnv(0.5);
        scene.environment = env;
        return () => env.dispose();
      },
    },
    {
      key: 'point',
      setup: (scene) => {
        const p = new THREE.PointLight(0xffffff, 40.0, 0, 2);
        p.position.set(1.5, 2.0, 3.0);
        scene.add(p);
        return () => {};
      },
    },
  ];

  for (const cfg of configs) {
    for (const metalness of [0.0, 1.0]) {
      for (const roughness of [0.1, 0.5, 0.9]) {
        await withAnalyticEngine({ width: 256, height: 256, toneMapping: THREE.NoToneMapping }, async (engine, cam) => {
          cam.position.set(0, 0, 3.2);
          cam.lookAt(0, 0, 0);
          cam.updateMatrixWorld(true);
          const cleanup = cfg.setup(engine.scene);
          const baseColor = metalness > 0.5 ? 0.8 : 0.5;
          const sphere = new THREE.Mesh(
            new THREE.SphereGeometry(0.85, 64, 48),
            new THREE.MeshStandardMaterial({
              color: new THREE.Color().setRGB(baseColor, baseColor, baseColor, THREE.LinearSRGBColorSpace),
              metalness,
              roughness,
            })
          );
          engine.scene.add(sphere);
          await engine.quality.prepare(engine.scene, engine.camera);
          const res = await readLinearCenter(engine, 128, 128, 4);
          out.aliasViolations += res.aliasViolations;
          // Peak luminance across the sphere crop.
          const img = res.img;
          let peakLum = 0;
          let sumLum = 0;
          let cnt = 0;
          for (let y = 64; y < 192; y++) {
            for (let x = 64; x < 192; x++) {
              const i = (y * img.width + x) * 4;
              const L = luma([img.data[i], img.data[i + 1], img.data[i + 2]]);
              if (L > peakLum) peakLum = L;
              sumLum += L;
              cnt++;
            }
          }
          cleanup();
          out.roughnessSweep[cfg.key].push({
            metalness,
            roughness,
            centerLum: round(luma(res.rgba)),
            cropMeanLum: round(sumLum / cnt),
            peakLum: round(peakLum),
          });
        });
      }
    }
  }

  // 2) Cosine law (N dot L at 0 deg vs 60 deg => 0.50x).
  await withAnalyticEngine({ width: 256, height: 256, toneMapping: THREE.NoToneMapping }, async (engine, cam) => {
    cam.position.set(0, 4, 0.001);
    cam.up.set(0, 0, -1);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(1, 1, 1, THREE.LinearSRGBColorSpace), roughness: 1.0, metalness: 0.0 })
    );
    const sun = new THREE.DirectionalLight(0xffffff, 2.0);
    sun.position.set(0, 10, 0);
    engine.scene.add(plane, sun);
    await engine.quality.prepare(engine.scene, engine.camera);

    const r0 = await readLinearCenter(engine);
    sun.position.set(Math.sin(Math.PI / 3) * 10, Math.cos(Math.PI / 3) * 10, 0);
    sun.updateMatrixWorld(true);
    const r60 = await readLinearCenter(engine);
    out.aliasViolations += r0.aliasViolations + r60.aliasViolations;

    const L0 = luma(r0.rgba);
    const L60 = luma(r60.rgba);
    const expLambert0 = 2.0 / Math.PI;
    const expLambert60 = 2.0 * Math.cos(Math.PI / 3) / Math.PI;
    out.cosineLaw = {
      dirIntensity: 2.0,
      deg0ExpectedLambert: round(expLambert0),
      deg0Measured: round(L0),
      deg0VsLambertRelErrPct: round(((L0 - expLambert0) / expLambert0) * 100, 3),
      deg60ExpectedLambert: round(expLambert60),
      deg60Measured: round(L60),
      deg60VsLambertRelErrPct: round(((L60 - expLambert60) / expLambert60) * 100, 3),
      ratio60Over0: round(L60 / L0, 4),
      expectedRatio: 0.5,
      ratioRelErrPct: round(Math.abs(L60 / L0 - 0.5) / 0.5 * 100, 3),
    };
  });

  // 3) Point-light inverse-square attenuation (d=2 m vs d=4 m => 4.0x).
  await withAnalyticEngine({ width: 256, height: 256, toneMapping: THREE.NoToneMapping }, async (engine, cam) => {
    cam.position.set(0, 6, 0.001);
    cam.up.set(0, 0, -1);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(1, 1, 1, THREE.LinearSRGBColorSpace), roughness: 1.0, metalness: 0.0 })
    );
    const pt = new THREE.PointLight(0xffffff, 16.0, 0, 2);
    pt.position.set(0, 2.0, 0);
    engine.scene.add(plane, pt);
    await engine.quality.prepare(engine.scene, engine.camera);

    const d2 = await readLinearCenter(engine, 128, 128, 4);
    pt.position.set(0, 4.0, 0);
    pt.updateMatrixWorld(true);
    const d4 = await readLinearCenter(engine, 128, 128, 4);
    out.aliasViolations += d2.aliasViolations + d4.aliasViolations;

    const L2 = luma(d2.rgba);
    const L4 = luma(d4.rgba);
    const exp2 = 16.0 / (4.0 * Math.PI);
    const exp4 = 16.0 / (16.0 * Math.PI);
    out.inverseSquare = {
      intensity: 16.0,
      decay: 2,
      d2ExpectedLambert: round(exp2),
      d2Measured: round(L2),
      d4ExpectedLambert: round(exp4),
      d4Measured: round(L4),
      ratioD2OverD4: round(L2 / L4, 4),
      expectedRatio: 4.0,
      ratioRelErrPct: round(Math.abs(L2 / L4 - 4.0) / 4.0 * 100, 3),
    };
  });

  // 4) Intensity doubling (2.0x) for directional and point light with indirect/auto-exposure isolated.
  await withAnalyticEngine({ width: 256, height: 256, toneMapping: THREE.NoToneMapping }, async (engine, cam) => {
    cam.position.set(0, 4, 0.001);
    cam.up.set(0, 0, -1);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(1, 1, 1, THREE.LinearSRGBColorSpace), roughness: 1.0, metalness: 0.0 })
    );
    const sun = new THREE.DirectionalLight(0xffffff, 2.0);
    sun.position.set(0, 10, 0);
    const pt = new THREE.PointLight(0xffffff, 0.0, 0, 2);
    pt.position.set(0, 2.0, 0);
    engine.scene.add(plane, sun, pt);
    await engine.quality.prepare(engine.scene, engine.camera);

    const sun1 = await readLinearCenter(engine, 128, 128, 8);
    sun.intensity = 4.0;
    const sun2 = await readLinearCenter(engine, 128, 128, 8);

    sun.intensity = 0.0;
    pt.intensity = 8.0;
    const pt1 = await readLinearCenter(engine, 128, 128, 8);
    pt.intensity = 16.0;
    const pt2 = await readLinearCenter(engine, 128, 128, 8);
    out.aliasViolations += sun1.aliasViolations + sun2.aliasViolations + pt1.aliasViolations + pt2.aliasViolations;

    out.intensityDoubling = {
      directional1: round(luma(sun1.rgba)),
      directional2: round(luma(sun2.rgba)),
      directionalRatio: round(luma(sun2.rgba) / luma(sun1.rgba), 4),
      point1: round(luma(pt1.rgba)),
      point2: round(luma(pt2.rgba)),
      pointRatio: round(luma(pt2.rgba) / luma(pt1.rgba), 4),
      expectedRatio: 2.0,
    };
  });

  // 5) Restore defaults (environment + auto-exposure) and verify clean recovery.
  await withAnalyticEngine({ width: 256, height: 256, ev100: null, autoExposure: true, toneMapping: THREE.NeutralToneMapping }, async (engine, cam) => {
    cam.position.set(0, 3, 5);
    cam.lookAt(0, 0.5, 0);
    cam.updateMatrixWorld(true);
    const env = makeUniformEnv(0.5);
    engine.scene.environment = env;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.85, metalness: 0.0 })
    );
    const sun = new THREE.DirectionalLight(0xffffff, 10.0);
    sun.position.set(5, 8, 4);
    engine.scene.add(plane, sun);
    await engine.quality.prepare(engine.scene, engine.camera);
    const av = await stepFrames(engine, 30);
    const exp = await engine.quality.readExposure();
    const disp = await readDisplayCenter(engine);
    env.dispose();
    out.aliasViolations += av + disp.aliasViolations;
    out.autoExposureRestored = {
      exposureMode: engine.quality.describe().exposure.mode,
      exposureMultiplier: round(exp, 4),
      finitePositive: Number.isFinite(exp) && exp > 0,
      centerDisplayRgb: disp.rgba.slice(0, 3).map((v) => round(v, 1)),
    };
  });

  return out;
}

// ---------------------------------------------------------------------------
// B3: Sky & sun consistency
// ---------------------------------------------------------------------------
async function runB3SkyStates() {
  const out = {
    elevations: [],
    nightSkyGround: null,
    skySwapModule: null,
    sunlessDdgiSwap: null,
    userSunPreservation: null,
    aliasViolations: 0,
  };

  // 1) Noon (~65 deg) and low sun (~12 deg) via engine sky() module.
  const sunCases = [
    { name: 'noon_65deg', elevDeg: 65, azDeg: 35 },
    { name: 'low_12deg', elevDeg: 12, azDeg: 35 },
  ];
  for (const sc of sunCases) {
    const engine = standaloneQuality({
      title: `b3-${sc.name}`, lights: true,
      width: 320,
      height: 180,
      headless: true,
      autoExposure: false,
      urlState: false,
      quality: { preset: 'low', rt: false, upscaler: 'off', log: false, exposure: { ev100: exposureToEv100(1) } },
    });
    try {
      await engine.start();
      engine.scene.background = null;
      const ground = new THREE.Mesh(
        new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 })
      );
      engine.scene.add(ground);
      engine.use(sky({ time: 0.5 }));
      const el = (sc.elevDeg * Math.PI) / 180;
      const az = (sc.azDeg * Math.PI) / 180;
      const dir = new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
      engine.gfx.sky.override({ name: sc.name, sun: { dir } });
      engine.gfx.sky.addEnvironment({ into: engine.scene });
      engine.camera = new THREE.PerspectiveCamera(55, 320 / 180, 0.1, 300);
      engine.camera.position.set(0, 1.8, 0);
      engine.camera.lookAt(0, 0.0, -5);
      engine.camera.updateMatrixWorld(true);
      await engine.quality.prepare(engine.scene, engine.camera);
      const av1 = await stepFrames(engine, 12);
      const groundRes = await readLinearCenter(engine, 160, 130, 16);

      engine.camera.lookAt(0, 4.5, -10);
      engine.camera.updateMatrixWorld(true);
      const skyRes = await readLinearCenter(engine, 160, 36, 16);
      out.aliasViolations += av1 + groundRes.aliasViolations + skyRes.aliasViolations;

      const s = engine.gfx.sky.sun;
      out.elevations.push({
        case: sc.name,
        targetElevDeg: sc.elevDeg,
        actualElevDeg: round((s.elevation * 180) / Math.PI, 2),
        sunIlluminance: round(s.illuminance, 3),
        sunHorizontal: round(s.horizontal, 3),
        sunColor: s.color.map((c) => round(c, 4)),
        sunRedOverBlue: round(s.color[0] / Math.max(1e-5, s.color[2]), 3),
        groundLinearRgb: groundRes.rgba.slice(0, 3).map((c) => round(c, 4)),
        groundLum: round(luma(groundRes.rgba), 4),
        skyDomeLum: round(luma(skyRes.rgba), 4),
      });
    } finally {
      await engine.dispose();
    }
  }

  // 2) Live sky swap inside engine sky() module + user-authored sun preservation check.
  {
    const engine = standaloneQuality({
      title: 'b3-sky-swap-and-sun-owner', lights: true,
      width: 320,
      height: 180,
      headless: true,
      autoExposure: false,
      urlState: false,
      quality: { preset: 'low', rt: false, upscaler: 'off', log: false, exposure: { ev100: exposureToEv100(1) } },
    });
    try {
      await engine.start();
      engine.scene.background = null;
      const ground = new THREE.Mesh(
        new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 })
      );
      engine.scene.add(ground);
      engine.use(sky({ time: 0.5 }));
      const envHandle = engine.gfx.sky.addEnvironment({ into: engine.scene });
      engine.camera = new THREE.PerspectiveCamera(55, 320 / 180, 0.1, 300);
      engine.camera.position.set(0, 1.8, 0);
      engine.camera.lookAt(0, 0, -5);
      engine.camera.updateMatrixWorld(true);
      await engine.quality.prepare(engine.scene, engine.camera);
      await stepFrames(engine, 10);

      const envBeforeUuid = engine.scene.environment?.uuid ?? null;
      const envBeforeTex = envHandle.texture;
      const beforeRes = await readLinearCenter(engine, 160, 130, 16);

      // Swap sky tint/gain live and force environment rebuild.
      const ov = engine.gfx.sky.override({ name: 'warm-dim-swap', sky: { tint: [1.8, 0.55, 0.25], gain: 0.35 } });
      const envHandle2 = engine.gfx.sky.addEnvironment({ into: engine.scene });
      await stepFrames(engine, 10);
      const envAfterUuid = engine.scene.environment?.uuid ?? null;
      const envAfterTex = envHandle2.texture;
      const afterRes = await readLinearCenter(engine, 160, 130, 16);
      ov.remove();

      out.skySwapModule = {
        envUuidBefore: envBeforeUuid,
        envUuidAfter: envAfterUuid,
        envTextureReplaced: envBeforeTex !== envAfterTex || envBeforeUuid !== envAfterUuid,
        groundBeforeRgb: beforeRes.rgba.slice(0, 3).map((c) => round(c, 4)),
        groundAfterRgb: afterRes.rgba.slice(0, 3).map((c) => round(c, 4)),
        redOverBlueBefore: round(beforeRes.rgba[0] / Math.max(1e-5, beforeRes.rgba[2]), 3),
        redOverBlueAfter: round(afterRes.rgba[0] / Math.max(1e-5, afterRes.rgba[2]), 3),
      };

      // User-authored sun preservation: direct write must NOT be overwritten per frame.
      const sun = engine.gfx.lights.sun;
      const targetColor = [0.2, 0.9, 0.4];
      const targetIntensity = 7.77;
      const targetPos = [12, 34, 56];
      sun.color.setRGB(...targetColor, THREE.LinearSRGBColorSpace);
      sun.intensity = targetIntensity;
      sun.position.set(...targetPos);
      await stepFrames(engine, 20);
      out.userSunPreservation = {
        expectedColor: targetColor,
        actualColor: [round(sun.color.r), round(sun.color.g), round(sun.color.b)],
        expectedIntensity: targetIntensity,
        actualIntensity: round(sun.intensity, 4),
        expectedPosition: targetPos,
        actualPosition: [round(sun.position.x), round(sun.position.y), round(sun.position.z)],
        preserved:
          Math.abs(sun.color.r - targetColor[0]) < 1e-4 &&
          Math.abs(sun.color.g - targetColor[1]) < 1e-4 &&
          Math.abs(sun.color.b - targetColor[2]) < 1e-4 &&
          Math.abs(sun.intensity - targetIntensity) < 1e-4 &&
          Math.abs(sun.position.x - targetPos[0]) < 1e-4 &&
          Math.abs(sun.position.y - targetPos[1]) < 1e-4 &&
          Math.abs(sun.position.z - targetPos[2]) < 1e-4,
      };
      out.aliasViolations += beforeRes.aliasViolations + afterRes.aliasViolations;
    } finally {
      await engine.dispose();
    }
  }

  // 3) Sunless night sky (skyGround) + live swap without a sun with DDGI enabled.
  await withAnalyticEngine({ width: 320, height: 180, ev100: exposureToEv100(1), ddgi: true, toneMapping: THREE.NoToneMapping }, async (engine, cam) => {
    cam.position.set(0, 2.2, 5);
    cam.lookAt(0, 0.5, 0);
    cam.updateMatrixWorld(true);
    const nightTex = skyGround(0x0b1628, 0x05080d, 0.25);
    const warmTex = skyGround(0xffd28a, 0x553b22, 1.8);
    engine.scene.background = engine.scene.environment = nightTex;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 })
    );
    engine.scene.add(plane);
    await engine.quality.prepare(engine.scene, engine.camera);
    const av1 = await stepFrames(engine, 25);
    const nightRes = await readLinearCenter(engine, 160, 120, 16);
    const clearsBefore = engine.quality.describe().gi?.ddgi?.clears ?? null;

    // Swap sunless sky immediately (no directional light present).
    engine.scene.background = engine.scene.environment = warmTex;
    const av2 = await stepFrames(engine, 2);
    const clearsAfter2 = engine.quality.describe().gi?.ddgi?.clears ?? null;
    const swapEarlyRes = await readLinearCenter(engine, 160, 120, 16);
    const av3 = await stepFrames(engine, 30);
    const swapLateRes = await readLinearCenter(engine, 160, 120, 16);
    const clearsAfter30 = engine.quality.describe().gi?.ddgi?.clears ?? null;

    nightTex.dispose();
    warmTex.dispose();
    out.aliasViolations += av1 + av2 + av3 + nightRes.aliasViolations + swapEarlyRes.aliasViolations + swapLateRes.aliasViolations;

    out.nightSkyGround = {
      sunCount: 0,
      groundLinearRgb: nightRes.rgba.slice(0, 3).map((c) => round(c, 5)),
      groundLum: round(luma(nightRes.rgba), 5),
      blueOverRed: round(nightRes.rgba[2] / Math.max(1e-6, nightRes.rgba[0]), 3),
    };
    out.sunlessDdgiSwap = {
      ddgiActive: !!engine.quality.describe().gi?.ddgi,
      clearsBefore,
      clearsAfter2Frames: clearsAfter2,
      clearsAfter32Frames: clearsAfter30,
      autoClearedOnSunlessSwap: clearsBefore !== null && clearsAfter2 !== null ? clearsAfter2 > clearsBefore : null,
      nightRgb: nightRes.rgba.slice(0, 3).map((c) => round(c, 5)),
      earlySwapRgb: swapEarlyRes.rgba.slice(0, 3).map((c) => round(c, 5)),
      lateSwapRgb: swapLateRes.rgba.slice(0, 3).map((c) => round(c, 5)),
    };
  });

  return out;
}

async function runB3CourtyardAblation() {
  const W = 960;
  const H = 540;
  const FIXED_EXP = 0.18;
  const states = [
    { key: 'sunOnly', sunOn: true, skyOn: false, autoExposure: false },
    { key: 'skyOnly', sunOn: false, skyOn: true, autoExposure: false },
    { key: 'combined', sunOn: true, skyOn: true, autoExposure: false },
    { key: 'autoExposure', sunOn: true, skyOn: true, autoExposure: true },
  ];

  const results = {
    scene: 'courtyard-hall',
    view: 'hall',
    resolution: `${W}x${H}`,
    fixedExposure: FIXED_EXP,
    ddgi: true,
    noLamp: true,
    note: 'noLamp: true isolates sun and sky as the only two light sources for exact additive ablation.',
    samplePoints: {},
    states: {},
    additiveCheck: {},
    aliasViolations: 0,
  };

  // Sample coordinates in world space (all verified inside the 960x540 hall camera frustum):
  //   windowEdge: sunlit floor near the colonnade window
  //   deepInterior: shadowed upper north wall corner beside the divider wall
  //   backlitFace: ceiling corner facing downward ([0, -1, 0]), strictly away from the +Y sun
  //   underTable: shaded floor patch beneath the oak reading table
  const WORLD_ROIS = {
    windowEdge: PROBE_POINTS.nearWindowFloor,
    deepInterior: [1.0, 2.5, -4.45],
    backlitFace: [1.0, 3.3, -4.0],
    underTable: PROBE_POINTS.underTableFloor,
  };

  for (const st of states) {
    const { scene, camera } = buildCourtyard({ cam: 'hall', noLamp: true });
    camera.aspect = W / H;
    camera.fov = CAM_COURTYARD.hall.fov;
    camera.position.set(...CAM_COURTYARD.hall.pos);
    camera.lookAt(...CAM_COURTYARD.hall.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const daylight = staticDaylight(scene);
    const sun = scene.getObjectByName('sun');
    if (!st.sunOn && sun) sun.intensity = 0;
    if (!st.skyOn) {
      scene.environment = null;
      scene.background = new THREE.Color(0, 0, 0);
    }

    const quality = { preset: 'low', rt: false, ddgi: true, upscaler: 'off', log: false };
    if (!st.autoExposure) quality.exposure = { ev100: exposureToEv100(FIXED_EXP) };

    const engine = standaloneQuality({
      title: `b3-courtyard-${st.key}`,
      width: W,
      height: H,
      headless: true,
      lights: false,
      autoExposure: st.autoExposure,
      urlState: false,
      quality,
    });
    try {
      await engine.start();
      engine.renderer.toneMapping = THREE.NeutralToneMapping;
      engine.scene = scene;
      engine.camera = camera;
      await engine.quality.prepare(scene, camera);
      const av1 = await stepFrames(engine, 30);

      engine.quality.linearView(true);
      const av2 = await stepFrames(engine, 4);
      const linImg = await engine.quality.readLinear();
      engine.quality.linearView(false);

      const av3 = await stepFrames(engine, 4);
      const dispPx = engine.renderer.readPixels();
      const expMult = await engine.quality.readExposure();

      const rois = {};
      for (const [roiName, pt] of Object.entries(WORLD_ROIS)) {
        const px = projectToPixel(pt, camera, W, H);
        results.samplePoints[roiName] = { world: pt, pixel: px };
        const linRgb = meanRegion(linImg.data, W, H, px.x, px.y, 12, 4).slice(0, 3);
        const dispRgb = meanRegion(dispPx, W, H, px.x, px.y, 12, 4).slice(0, 3);
        rois[roiName] = {
          linearRgb: linRgb.map((c) => round(c, 4)),
          linearLum: round(luma(linRgb), 4),
          displayRgb: dispRgb.map((c) => round(c, 1)),
        };
      }

      const stats = frameStats(linImg.data, dispPx, W, H);
      results.aliasViolations += av1 + av2 + av3;
      results.states[st.key] = {
        path: engine.quality.describe().path.gi,
        exposureMode: engine.quality.describe().exposure.mode,
        exposureMultiplier: round(expMult, 4),
        stats,
        rois,
      };
    } finally {
      daylight.map.dispose();
      await engine.dispose();
    }
  }

  // Additive linearity check: sunOnly + skyOnly vs combined (linear HDR pre-tone-mapping).
  const s = results.states.sunOnly;
  const k = results.states.skyOnly;
  const c = results.states.combined;
  for (const roiName of Object.keys(WORLD_ROIS)) {
    const sumLum = s.rois[roiName].linearLum + k.rois[roiName].linearLum;
    const combLum = c.rois[roiName].linearLum;
    const relErrPct = combLum > 1e-5 ? Math.abs(sumLum - combLum) / combLum * 100 : 0;
    results.additiveCheck[roiName] = {
      sunOnly: s.rois[roiName].linearLum,
      skyOnly: k.rois[roiName].linearLum,
      sum: round(sumLum, 4),
      combined: combLum,
      relErrPct: round(relErrPct, 2),
    };
  }
  const sumMean = s.stats.meanLum + k.stats.meanLum;
  const combMean = c.stats.meanLum;
  results.additiveCheck.frameMean = {
    sunOnly: s.stats.meanLum,
    skyOnly: k.stats.meanLum,
    sum: round(sumMean, 4),
    combined: combMean,
    relErrPct: round(Math.abs(sumMean - combMean) / Math.max(1e-5, combMean) * 100, 2),
  };

  return results;
}

function checkReport(report) {
  const { b1, b2, b3 } = report;
  assert.equal(report.totalAliasViolations, 0, 'B stage frame alias violations');
  assert.equal(b1.exposureDoubling.within2Pct, true, 'B1 +1 EV must double exposure within 2%');
  assert.ok(b1.srgbAndHdr.some(r => r.inputLinear > 1 && r.preservedAbove1 === true), 'B1 super-white HDR clamped');
  for (const row of b1.offscreenReadback) {
    assert.ok(Number.isFinite(row.resampledLinear) && !row.doubleEncodeDetected, 'B1 invalid or double-encoded offscreen readback');
  }
  assert.equal(b2.autoExposureRestored.exposureMode, 'auto');
  assert.equal(b2.autoExposureRestored.finitePositive, true);
  assert.equal(b3.skyStates.userSunPreservation.preserved, true, 'B3 game sun overwritten');
  for (const [key, row] of Object.entries(b3.courtyardAblation.states)) {
    assert.equal(row.exposureMode, key === 'autoExposure' ? 'auto' : 'fixed', 'B3 exposure: ' + key);
    assert.ok(Number.isFinite(row.exposureMultiplier) && row.exposureMultiplier > 0, 'B3 invalid exposure: ' + key);
  }
  for (const [key, r] of Object.entries(b3.courtyardAblation.additiveCheck)) {
    assert.ok([r.sunOnly, r.skyOnly, r.combined, r.relErrPct].every(Number.isFinite), 'B3 invalid ablation reading: ' + key);
  }
}

async function main() {
  mkdirSync(resolve('out'), { recursive: true });
  const outPath = resolve('out/b-stage-result.json');
  const onlyAblation = process.argv.includes('--only-ablation');

  if (onlyAblation) {
    if (!existsSync(outPath)) {
      throw new Error(`--only-ablation requires existing ${outPath}`);
    }
    const prev = JSON.parse(readFileSync(outPath, 'utf8'));
    const b3Ablation = await runB3CourtyardAblation();
    b3Ablation.timestamp = new Date().toISOString();
    prev.b3.courtyardAblation = b3Ablation;
    prev.totalAliasViolations =
      prev.b1.aliasViolations +
      prev.b2.aliasViolations +
      prev.b3.skyStates.aliasViolations +
      b3Ablation.aliasViolations;
    writeFileSync(outPath, JSON.stringify(prev, null, 2));
    checkReport(prev);
    console.log('B3_ABLATION_SUMMARY ' + JSON.stringify(b3Ablation));
    console.log(`B_STAGE_ABLATION_DONE aliasViolations=${b3Ablation.aliasViolations} total=${prev.totalAliasViolations} out=${outPath}`);
    return;
  }

  const b1 = await runB1();
  const b2 = await runB2();
  const b3Sky = await runB3SkyStates();
  const b3Ablation = await runB3CourtyardAblation();

  const totalAlias = b1.aliasViolations + b2.aliasViolations + b3Sky.aliasViolations + b3Ablation.aliasViolations;
  const report = {
    timestamp: new Date().toISOString(),
    b1,
    b2,
    b3: {
      skyStates: b3Sky,
      courtyardAblation: b3Ablation,
    },
    totalAliasViolations: totalAlias,
  };

  writeFileSync(outPath, JSON.stringify(report, null, 2));
  checkReport(report);
  console.log('B1_SUMMARY ' + JSON.stringify(b1));
  console.log('B2_SUMMARY ' + JSON.stringify(b2));
  console.log('B3_SKY_SUMMARY ' + JSON.stringify(b3Sky));
  console.log('B3_ABLATION_SUMMARY ' + JSON.stringify(b3Ablation));
  console.log(`B_STAGE_DONE aliasViolations=${totalAlias} out=${outPath}`);
}

await main();
process.exit(0);
