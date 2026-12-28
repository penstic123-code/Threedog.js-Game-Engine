// Dual-backend (WebGPU + WebGL2) runtime and pixel harness for @threedog/shaders.
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { createEngine } from 'threedog';
import { sky } from '@threedog/kits/open-world';
import {
  attachVolumetricClouds,
  caustics,
  createLut3DTexture,
  createProceduralMaterial,
  curlNoise,
  dissolve,
  forceField,
  hologram,
  kuwahara,
  lut3d,
  parseCubeLut,
  triplanarMap,
  tslTextures,
  voronoiNoise,
} from '@threedog/shaders';

const { float, normalWorld, positionWorld, sRGBTransferEOTF, uv, vec2, vec3 } = TSL;

/** Build a valid 4x4x4 .cube LUT that swaps the Red and Blue channels cleanly. */
function makeSwapRbCube() {
  const size = 4;
  const lines = ['TITLE "SwapRB"', `LUT_3D_SIZE ${size}`];
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        lines.push(`${(b / (size - 1)).toFixed(6)} ${(g / (size - 1)).toFixed(6)} ${(r / (size - 1)).toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/** Deterministic high-contrast checkerboard texture for triplanarMap and kuwahara probes. */
function makeCheckerTexture(size = 64, noisy = false) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const cell = ((x >> 3) + (y >> 3)) & 1;
      const base = cell ? 220 : 35;
      const jitter = noisy ? (((x * 73 + y * 151) % 37) - 18) : 0;
      const v = Math.max(0, Math.min(255, base + jitter));
      data[i] = v;
      data[i + 1] = cell ? Math.max(0, Math.min(255, 180 + jitter)) : Math.max(0, Math.min(255, 70 + jitter));
      data[i + 2] = cell ? Math.max(0, Math.min(255, 80 + jitter)) : Math.max(0, Math.min(255, 200 + jitter));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function panelStats(pixels, width, height, cols, rows, col, row) {
  const pw = width / cols;
  const ph = height / rows;
  const ix = Math.max(4, Math.floor(pw * 0.1));
  const iy = Math.max(4, Math.floor(ph * 0.1));
  const x0 = Math.floor(col * pw) + ix;
  const x1 = Math.floor((col + 1) * pw) - ix;
  const y0 = Math.floor(row * ph) + iy;
  const y1 = Math.floor((row + 1) * ph) - iy;

  let n = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let minL = 255;
  let maxL = 0;
  const lums = [];

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = pixels[idx];
      const g = pixels[idx + 1];
      const b = pixels[idx + 2];
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumR += r;
      sumG += g;
      sumB += b;
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
      lums.push(l);
      n++;
    }
  }
  const meanLum = lums.reduce((a, b) => a + b, 0) / Math.max(n, 1);
  const variance = lums.reduce((a, v) => a + (v - meanLum) ** 2, 0) / Math.max(n, 1);
  return {
    n,
    mean: [+(sumR / n).toFixed(2), +(sumG / n).toFixed(2), +(sumB / n).toFixed(2)],
    std: +Math.sqrt(variance).toFixed(3),
    minL: +minL.toFixed(2),
    maxL: +maxL.toFixed(2),
  };
}

function meanAbsDiffPct(a, b) {
  let s = 0;
  let c = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3) continue;
    s += Math.abs(a[i] - b[i]);
    c++;
  }
  return +(100 * s / (Math.max(c, 1) * 255)).toFixed(3);
}

function frameStats(pixels, width, height) {
  let n = 0;
  let minL = 255;
  let maxL = 0;
  let sumL = 0;
  const lums = [];
  const marginX = Math.floor(width * 0.1);
  const marginY = Math.floor(height * 0.1);
  for (let y = marginY; y < height - marginY; y++) {
    for (let x = marginX; x < width - marginX; x++) {
      const i = (y * width + x) * 4;
      const l = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
      sumL += l;
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
      lums.push(l);
      n++;
    }
  }
  const mean = sumL / Math.max(n, 1);
  const variance = lums.reduce((acc, v) => acc + (v - mean) ** 2, 0) / Math.max(n, 1);
  return { mean: +mean.toFixed(2), std: +Math.sqrt(variance).toFixed(3), minL: +minL.toFixed(2), maxL: +maxL.toFixed(2) };
}

const hostEngine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e1-shaders-host',
});
hostEngine.start();

async function makeEngine(mode, saveKey, w, h, extra = {}) {
  const canvas = document.createElement('canvas');
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  document.body.appendChild(canvas);

  const webglHost = {
    ...hostEngine.host,
    renderer: (c, o) => hostEngine.host.renderer(c, { ...o, forceWebGL: true }),
  };

  const opts = {
    canvas,
    headless: true,
    urlState: false,
    saveKey,
    ui: { loading: false },
    pixelRatio: 1,
    adaptiveResolution: false,
    ...(mode === 'webgl2' ? { host: webglHost } : {}),
    ...extra,
  };

  return { engine: createEngine(opts), canvas, restore: () => {} };
}

async function runFxPanelSuite(mode) {
  const { engine: E, canvas, restore } = await makeEngine(mode, `e1-fx-${mode}`, 512, 384, { renderProfile: 'unlit-flat' });
  const checker = makeCheckerTexture(64, false);
  const noisyChecker = makeCheckerTexture(64, true);
  const lutTex = createLut3DTexture(parseCubeLut(makeSwapRbCube()));
  const disposables = [checker, noisyChecker, lutTex];

  try {
    E.camera = new THREE.OrthographicCamera(-4, 4, 3, -3, 0.1, 20);
    E.camera.position.set(0, 0, 8);
    E.camera.lookAt(0, 0, 0);
    E.scene.background = new THREE.Color(0x050508);

    const makeBasic = colorExpr => {
      const m = new THREE.MeshBasicNodeMaterial();
      m.colorNode = colorExpr;
      return m;
    };

    // Row 0: tsl-textures marble, tsl-textures wood, voronoiNoise, curlNoise
    const matMarble = createProceduralMaterial(tslTextures.marble, { unlit: true, scale: 1.4, color: 0x2244cc, background: 0xf4f8ff });
    const matWood = createProceduralMaterial('wood', { unlit: true, scale: 1.8 });
    const matVoronoi = makeBasic(sRGBTransferEOTF(vec3(voronoiNoise(positionWorld.mul(2.4), 0.9))));
    const matCurl = makeBasic(sRGBTransferEOTF(curlNoise(positionWorld.mul(1.8), 0.02).mul(0.35).add(0.5).clamp(0, 1)));

    // Row 1: triplanarMap, dissolve, hologram, forceField
    const matTriplanar = makeBasic(triplanarMap(checker, positionWorld, normalWorld, 0.85, 4.0));
    const dis = dissolve(vec3(0.15, 0.65, 0.9), uv().x, 0.45, 0.14, 0xff5500);
    const matDissolve = new THREE.MeshBasicNodeMaterial({ transparent: true, alphaTest: 0.5 });
    matDissolve.colorNode = sRGBTransferEOTF(dis.color);
    matDissolve.opacityNode = dis.alpha;

    const holo = hologram(0x22ddff, float(1.4), { scanlineDensity: 14 });
    const matHologram = new THREE.MeshBasicNodeMaterial({ transparent: true });
    matHologram.colorNode = holo.rgb;
    matHologram.opacityNode = holo.a;

    const ff = forceField(0x3399ff, float(0.9), { scale: 3.5 });
    const matForceField = new THREE.MeshBasicNodeMaterial({ transparent: true });
    matForceField.colorNode = ff.rgb;
    matForceField.opacityNode = ff.a;

    // Row 2: caustics, kuwahara, lut3d(1.0), lut3d(0.0)
    const matCaustics = makeBasic(sRGBTransferEOTF(vec3(caustics(positionWorld.mul(2.2), float(0.7), { scale: 1.5, intensity: 1.5 }))));
    const matKuwahara = makeBasic(kuwahara(noisyChecker, uv(), vec2(1 / 64, 1 / 64), 2));
    const sampleDisplayRgb = vec3(0.85, 0.35, 0.15);
    const matLutOn = makeBasic(sRGBTransferEOTF(lut3d(sampleDisplayRgb, lutTex, 1.0)));
    const matLutOff = makeBasic(sRGBTransferEOTF(lut3d(sampleDisplayRgb, lutTex, 0.0)));

    // Also attach a real lit MeshStandardNodeMaterial off to the side/overlay check in a second render pass below
    const panels = [
      { col: 0, row: 0, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matMarble },
      { col: 1, row: 0, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matWood },
      { col: 2, row: 0, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matVoronoi },
      { col: 3, row: 0, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matCurl },
      { col: 0, row: 1, geo: new THREE.SphereGeometry(0.88, 24, 18), mat: matTriplanar },
      { col: 1, row: 1, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matDissolve },
      { col: 2, row: 1, geo: new THREE.SphereGeometry(0.88, 24, 18), mat: matHologram },
      { col: 3, row: 1, geo: new THREE.SphereGeometry(0.88, 24, 18), mat: matForceField },
      { col: 0, row: 2, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matCaustics },
      { col: 1, row: 2, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matKuwahara },
      { col: 2, row: 2, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matLutOn },
      { col: 3, row: 2, geo: new THREE.PlaneGeometry(1.9, 1.9), mat: matLutOff },
    ];

    for (const p of panels) {
      const mesh = new THREE.Mesh(p.geo, p.mat);
      mesh.position.set(-3 + p.col * 2, 2 - p.row * 2, 0);
      E.scene.add(mesh);
      disposables.push(p.geo, p.mat);
    }

    await E.start();
    E.dev.halt();
    E.dev.step(1 / 60, { describe: false });
    E.dev.step(1 / 60, { describe: false });

    const { width, height, data } = await E.dev.pixels();
    const backend = E.describe('renderer').renderer.backend;

    const stats = {
      marble: panelStats(data, width, height, 4, 3, 0, 0),
      wood: panelStats(data, width, height, 4, 3, 1, 0),
      voronoi: panelStats(data, width, height, 4, 3, 2, 0),
      curl: panelStats(data, width, height, 4, 3, 3, 0),
      triplanar: panelStats(data, width, height, 4, 3, 0, 1),
      dissolve: panelStats(data, width, height, 4, 3, 1, 1),
      hologram: panelStats(data, width, height, 4, 3, 2, 1),
      forceField: panelStats(data, width, height, 4, 3, 3, 1),
      caustics: panelStats(data, width, height, 4, 3, 0, 2),
      kuwahara: panelStats(data, width, height, 4, 3, 1, 2),
      lutOn: panelStats(data, width, height, 4, 3, 2, 2),
      lutOff: panelStats(data, width, height, 4, 3, 3, 2),
    };

    // Verify dissolve left side is dark background while right side is colored cyan-blue
    const pw = width / 4;
    const ph = height / 3;
    const disY = Math.floor(1.5 * ph);
    const disLeftIdx = (disY * width + Math.floor(pw + pw * 0.2)) * 4;
    const disRightIdx = (disY * width + Math.floor(pw + pw * 0.8)) * 4;
    const dissolveProbe = {
      leftRgb: [data[disLeftIdx], data[disLeftIdx + 1], data[disLeftIdx + 2]],
      rightRgb: [data[disRightIdx], data[disRightIdx + 1], data[disRightIdx + 2]],
    };

    // Second check: compile and render a real MeshStandardNodeMaterial (bricks) with directional lighting
    const litMat = createProceduralMaterial('bricks', { scale: 2.0, roughness: 0.7 });
    const litGeo = new THREE.BoxGeometry(2.4, 2.4, 2.4);
    const litMesh = new THREE.Mesh(litGeo, litMat);
    litMesh.position.set(0, 0, 2);
    litMesh.rotation.set(0.3, 0.5, 0);
    const dirLight = new THREE.DirectionalLight(0xffffff, 2.5);
    dirLight.position.set(3, 5, 6);
    const ambLight = new THREE.AmbientLight(0xffffff, 0.5);
    E.scene.add(litMesh, dirLight, ambLight);
    disposables.push(litGeo, litMat);

    E.dev.step(1 / 60, { describe: false });
    const litFrame = await E.dev.pixels();
    const litCenter = frameStats(litFrame.data, litFrame.width, litFrame.height);

    return { ok: true, mode, backend, stats, dissolveProbe, litCenter };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    E.dispose();
    for (const d of disposables) d.dispose?.();
    canvas.remove();
    restore();
  }
}

async function runCloudsSuite(mode) {
  const { engine: E, canvas, restore } = await makeEngine(mode, `e1-clouds-${mode}`, 240, 180, { autoExposure: false });
  const disposables = [];
  try {
    // Verify attachVolumetricClouds throws clearly when sky() is not installed
    let noSkyError = '';
    try {
      attachVolumetricClouds(E);
    } catch (err) {
      noSkyError = String(err?.message ?? err);
    }

    E.use(sky({ time: 0.35, clouds: { coverage: 1 } }));
    await E.start();
    E.dev.halt();

    // Fixed exposure for deterministic pixel comparison against Hillaire 2020 sky radiance
    E.renderer.toneMappingExposure = 0.08;
    const beforeFog = E.scene.fog;
    const beforeTone = E.renderer.toneMapping;
    const beforeExp = E.renderer.toneMappingExposure;
    const beforeAtmo = JSON.stringify(E.gfx.sky.atmosphere);

    // Freeze automatic cloud drift and let the initial Hillaire 2020 sky-view LUT job settle before baseline snapshot
    E.gfx.sky.uniforms.uSkyCloudSpeed.value.set(0, 0);
    E.gfx.uniforms.uWeatherCloud.value = 0.72;
    E.gfx.uniforms.uSkyCloudPhase.value.set(0.0, 0.0);
    for (let i = 0; i < 8; i++) E.dev.step(1 / 60, { describe: false });

    // Sky-looking camera
    const skyCam = new THREE.PerspectiveCamera(70, 240 / 180, 0.1, 2000);
    skyCam.position.set(0, 2, 0);
    skyCam.lookAt(0, 28, -40);
    skyCam.updateMatrixWorld();

    // Ground-looking camera for Beer cloud shadow verification
    const groundCam = new THREE.OrthographicCamera(-450, 450, 340, -340, 1, 2000);
    groundCam.position.set(0, 300, 0);
    groundCam.lookAt(0, 0, 0);
    groundCam.updateMatrixWorld();

    const snap = async cam => {
      E.camera = cam;
      E.gfx.sky.update();
      E.dev.step(1 / 60, { describe: false });
      E.dev.step(1 / 60, { describe: false });
      return (await E.dev.pixels()).data.slice();
    };

    const dumpSky = () => ({
      cov: E.gfx.sky.uniforms.uCloudCover.value,
      weather: E.gfx.uniforms.uWeatherCloud.value,
      phase: E.gfx.uniforms.uSkyCloudPhase.value.toArray(),
      cloudLight: E.gfx.sky.uniforms.uCloudLight.value,
      sunDir: E.gfx.uniforms.uSunDir.value.toArray().map(v => +v.toFixed(4)),
      viewVer: E.gfx.sky.light.version,
      time: +E.gfx.uniforms.uTime.value.toFixed(4),
    });

    const baseSky = await snap(skyCam);
    const baseState = dumpSky();

    // Verify re-attach + out-of-order remove() on a real Sky instance
    const builtins = { ...E.gfx.sky.uniforms };
    const h1 = attachVolumetricClouds(E, {
      steps: 10,
      shadowSteps: 3,
      altitude: 300,
      thickness: 220,
      scale: 0.0024,
      coverage: 0.68,
      density: 1.25,
      shadowStrength: 0.85,
      shadowDensity: 0.011,
    });
    const vc = attachVolumetricClouds(E, {
      steps: 10,
      shadowSteps: 3,
      altitude: 360,
      thickness: 220,
      scale: 0.0024,
      coverage: 0.68,
      density: 1.25,
      shadowStrength: 0.85,
      shadowDensity: 0.011,
    });
    // Stale handle remove() must not clobber the active handle `vc`
    h1.remove();
    const staleRemovePreserved = vc.uniforms.uVolCloudBase?.value === 360;

    const untouched = {
      fog: E.scene.fog === beforeFog,
      toneMapping: E.renderer.toneMapping === beforeTone,
      exposure: E.renderer.toneMappingExposure === beforeExp,
      atmosphere: JSON.stringify(E.gfx.sky.atmosphere) === beforeAtmo,
    };

    const volSkyA = await snap(skyCam);

    // Add unlit ground plane shaded strictly by vc.shadowNode (scaled into scene units for fixed 0.08 exposure)
    const groundGeo = new THREE.PlaneGeometry(1400, 1400).rotateX(-Math.PI / 2);
    const groundMat = new THREE.MeshBasicNodeMaterial();
    groundMat.colorNode = vec3(vc.shadowNode).mul(12.5);
    const groundMesh = new THREE.Mesh(groundGeo, groundMat);
    E.scene.add(groundMesh);
    disposables.push(groundGeo, groundMat);

    const shadowA = await snap(groundCam);
    const shadowStatsA = frameStats(shadowA, 240, 180);

    // Move shared engine sky cloud phase & weather cover -> BOTH sky clouds AND ground Beer shadows move together
    E.gfx.uniforms.uSkyCloudPhase.value.set(7.4, -5.2);
    E.gfx.uniforms.uWeatherCloud.value = 0.42;
    const shadowB = await snap(groundCam);
    const volSkyB = await snap(skyCam);

    // Remove ground plane and restore original weather before verifying clean remove() restoration
    E.scene.remove(groundMesh);
    E.gfx.uniforms.uSkyCloudPhase.value.set(0.0, 0.0);
    E.gfx.uniforms.uWeatherCloud.value = 0.72;

    vc.remove();
    vc.dispose(); // idempotent second call
    const restoredSky = await snap(skyCam);
    const restoredState = dumpSky();

    const leakedUniforms = [...new Set([...Object.keys(builtins), ...Object.keys(E.gfx.sky.uniforms)])].filter(k => E.gfx.sky.uniforms[k] !== builtins[k]);
    const backend = E.describe('renderer').renderer.backend;

    return {
      ok: true,
      mode,
      backend,
      noSkyError,
      untouched,
      skyChangedPct: meanAbsDiffPct(baseSky, volSkyA),
      skyPhaseMovedPct: meanAbsDiffPct(volSkyA, volSkyB),
      shadowMovedPct: meanAbsDiffPct(shadowA, shadowB),
      shadowStatsA,
      restoredDiffPct: meanAbsDiffPct(baseSky, restoredSky),
      baseMean: frameStats(baseSky, 240, 180),
      restoredMean: frameStats(restoredSky, 240, 180),
      baseState,
      restoredState,
      leakedUniforms,
      staleRemovePreserved,
      shadowIsNode: vc.shadowNode?.isNode === true,
    };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    E.dispose();
    for (const d of disposables) d.dispose?.();
    canvas.remove();
    restore();
  }
}

window.runE1ShadersSuite = async () => {
  hostEngine.dev.halt();
  const fxWebgpu = await runFxPanelSuite('webgpu');
  const fxWebgl2 = await runFxPanelSuite('webgl2');
  const cloudsWebgpu = await runCloudsSuite('webgpu');
  const cloudsWebgl2 = await runCloudsSuite('webgl2');
  return { fxWebgpu, fxWebgl2, cloudsWebgpu, cloudsWebgl2 };
};
