// 3-column finished-look benchmark across all 4 self-authored scenes (NO legacy villa/bedroom):
//   (a) Pure Raster Finished Look (NO DDGI, NO RayQuery: static probe bake + CSM + GTAO + C3 SSR + L2 SH indoor specular fallback + fog + bloom + lut + vignette)
//   (b) Lightweight RayQuery DDGI Finished Look (exact same finished-look stack, GI switched to 3-cascade DDGI)
//   (c) Same-scene 128-spp Offline PT Reference
// Outputs side-by-side composites: out/compare-3col-{courtyard,atrium,night,canyon}.png
// Runs strictly serially on D3D12.
import '../src/register.js';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import sharp from 'sharp';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { writePng } = await import('../src/png.js');
const { fog } = await import('../../engine/modules/fog/index.js');
const { bloom, lut, vignette } = await import('../../post-effects/index.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');
const { build: buildAtrium } = await import('../scene/sunlit-atrium.js');
const { build: buildNight } = await import('../scene/night-gallery.js');
const { build: buildCanyon } = await import('../scene/canyon-overpass.js');

const W = 960, H = 540, GAP = 4;
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function stepFrames(engine, n = 1) {
  for (let i = 0; i < n; i++) await engine.dev.step(1 / 60);
}
async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}
async function medianGpuMs(engine, frames = 30) {
  const vals = [];
  for (let i = 0; i < frames; i++) {
    await engine.dev.step(1 / 60);
    const ms = engine.renderer.frame?.describe?.().gpuMs;
    if (Number.isFinite(ms) && ms > 0) vals.push(ms);
  }
  if (!vals.length) return null;
  vals.sort((a, b) => a - b);
  return +(vals[vals.length >> 1]).toFixed(3);
}
function readPfmTopDown(filePath, expScale = 1) {
  const buf = readFileSync(filePath);
  const header = /^PF\n(\d+) (\d+)\n(-?[\d.]+)\n/.exec(buf.toString('ascii', 0, 32));
  if (!header) throw new Error('Invalid PFM header: ' + filePath);
  const w = Number(header[1]), h = Number(header[2]), off = header[0].length;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = h - 1 - y;
    for (let x = 0; x < w; x++) {
      const so = off + (sy * w + x) * 12, d = (y * w + x) * 4;
      data[d] = buf.readFloatLE(so) * expScale;
      data[d + 1] = buf.readFloatLE(so + 4) * expScale;
      data[d + 2] = buf.readFloatLE(so + 8) * expScale;
      data[d + 3] = 1;
    }
  }
  return { width: w, height: h, data };
}
function boxStats(img, [x0, y0, w, h]) {
  const vals = [];
  let rS = 0, gS = 0, bS = 0, hi = 0, dark = 0;
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      const v = lum(r, g, b);
      vals.push(v); rS += r; gS += g; bS += b;
      if (v > 1.0) hi++;
      if (v < 0.001) dark++;
    }
  }
  vals.sort((a, b) => a - b);
  if (!vals.length) return { median: 0, mean: 0, bOverR: null, hiClip: 0, darkClip: 0, empty: true };
  const n = vals.length;
  const mR = rS / n, mG = gS / n, mB = bS / n;
  return {
    median: +vals[n >> 1].toFixed(5),
    mean: +lum(mR, mG, mB).toFixed(5),
    bOverR: mR > 1e-6 ? +(mB / mR).toFixed(3) : null,
    hiClip: +(hi / n).toFixed(4),
    darkClip: +(dark / n).toFixed(4),
  };
}
function worldBox(cam, worldPos, halfPx = 12) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * W);
  const cy = Math.round((0.5 - v.y * 0.5) * H);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

function attachFinishedLook(engine, spec) {
  if (spec.fog) engine.use(fog(spec.fog));
  const post = engine.gfx.post;
  post.add(reflections({ intensity: 0.85, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 }));
  post.add(bloom(spec.bloom));
  post.add(lut(spec.lut));
  post.add(vignette({ strength: spec.vignette ?? 0.16, start: 0.58 }));
}

async function renderColumn(spec, mode) {
  const isDDGI = mode === 'ddgi';
  const { scene, camera, beforeRender } = spec.buildFn({ cam: spec.cam });
  const daylight = spec.useDaylight ? staticDaylight(scene) : null;
  const ev100 = exposureToEv100(spec.fixedExp);
  const engine = standaloneQuality({ tools: true,
    brickGi: !isDDGI,
    title: `3col-${spec.key}-${mode}`,
    width: W,
    height: H,
    headless: true,
    lights: false,
    quality: { preset: 'low', rt: false, ddgi: isDDGI, postBuffers: true, upscaler: 'off', exposure: { ev100 }, log: false },
  });
  const t0 = performance.now();
  try {
    if (!isDDGI) engine.gfx.gi.set({ auto: true });
    await engine.start();
    if (beforeRender) await beforeRender(engine.renderer);
    engine.scene = scene;
    engine.camera = camera;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await engine.quality.prepare(scene, camera);
    attachFinishedLook(engine, spec);
    if (isDDGI) {
      await stepFrames(engine, 30);
    } else {
      // Wait for pure-raster static probe pool to bake all visible bricks (capped cleanly).
      const auto = () => engine.gfx.gi.poolInfo()?.auto ?? null;
      // A large cover needs more batches. Bound stalls separately from total work.
      let best = 0, lastProgress = 0;
      for (let f = 0; f < 4000 && f - lastProgress < 420; f++) {
        await engine.dev.step(1 / 60);
        const a = auto();
        if (a && a.baked > best) { best = a.baked; lastProgress = f; }
        if (f >= 12 && a?.on && a.baked > 0 && a.pending === 0) break;
      }
      await stepFrames(engine, 12);
    }
    const warmMs = Math.round(performance.now() - t0);
    const gpuMs = await medianGpuMs(engine, 30);
    const frameDesc = engine.renderer.frame?.describe?.();
    const aliasViol = frameDesc?.memory?.aliasViolations;
    const { giState, gi } = engine.quality.describe();
    if (isDDGI) assert.ok(giState.state === 'ddgi' && giState.updated, 'DDGI did not update: ' + JSON.stringify(giState));
    const giInfo = isDDGI
      ? { set: 'ddgi', memMB: gi.ddgi?.memoryMB }
      : { set: 'raster-auto', ...(engine.gfx.gi.poolInfo()?.auto ?? {}) };
    if (!isDDGI) assert.ok(giInfo.on && giInfo.baked > 0 && giInfo.pending === 0, 'Unfinished raster GI: ' + JSON.stringify(giInfo));
    const outPng = resolve(`out/look-${mode}-${spec.key}.png`);
    writePng(outPng, engine.renderer.readPixels(), W, H);
    const lin = await readLin(engine);
    const boxes = spec.makeBoxes(camera);
    const stats = {};
    for (const [k, b] of Object.entries(boxes)) stats[k] = boxStats(lin, b);
    assert.equal(aliasViol, 0, `${spec.key}/${mode} aliasViolations=${aliasViol}`);
    console.log(`COL ${spec.key} ${mode.padEnd(6)} warmMs=${warmMs} gpuMs=${gpuMs} aliasViol=${aliasViol} gi=${JSON.stringify({ set: giInfo.set, bricks: giInfo.bricks, baked: giInfo.baked, memMB: giInfo.memMB })}`);
    return { outPng, stats, warmMs, gpuMs, aliasViol, giInfo, boxes };
  } finally {
    daylight?.map?.dispose();
    await engine.dispose();
  }
}

async function stitch3Col(aPath, bPath, cPath, outPath) {
  const totalW = W * 3 + GAP * 2;
  const buf = await sharp({
    create: { width: totalW, height: H, channels: 4, background: { r: 20, g: 22, b: 26, alpha: 1 } },
  })
    .composite([
      { input: aPath, left: 0, top: 0 },
      { input: bPath, left: W + GAP, top: 0 },
      { input: cPath, left: (W + GAP) * 2, top: 0 },
    ])
    .png()
    .toBuffer();
  await sharp(buf).toFile(outPath);
}

const SCENES = [
  {
    key: 'courtyard',
    buildFn: buildCourtyard,
    cam: 'hall',
    fixedExp: 0.18,
    useDaylight: true,
    refPng: 'out/ch-current-ref.png',
    refPfm: 'out/ch-current-ref.pfm',
    fog: { density: 0.005, height: 0.2, falloff: 0.12, anisotropy: 0.68, albedo: 0xfff0dc, ambient: 0.45, distance: 40 },
    bloom: { strength: 0.06, radius: 0.38, threshold: 1.35 },
    lut: { contrast: 1.05, saturation: 1.06, temperature: 0.02 },
    vignette: 0.14,
    makeBoxes: cam => ({
      frame: [0, 0, W, H],
      terracottaWall: worldBox(cam, [-1.5, 2.0, -4.45], 20),
      ceilingMid: worldBox(cam, [-1.2, 3.78, -0.8], 16),
      shadedOpenFloor: worldBox(cam, [0.4, 0.02, -2.5], 12),
      brassLampPole: worldBox(cam, [0.72, 0.9, -2.05], 2),
    }),
  },
  {
    key: 'atrium',
    buildFn: buildAtrium,
    cam: 'atrium',
    fixedExp: 0.16,
    useDaylight: true,
    refPng: 'out/atrium-ref.png',
    refPfm: 'out/atrium-ref.pfm',
    fog: { density: 0.0045, height: 0.5, falloff: 0.08, anisotropy: 0.70, albedo: 0xfff0d8, ambient: 0.42, distance: 48 },
    bloom: { strength: 0.055, radius: 0.36, threshold: 1.45 },
    lut: { contrast: 1.06, saturation: 1.07, temperature: 0.02 },
    vignette: 0.14,
    makeBoxes: cam => ({
      frame: [0, 0, W, H],
      terracottaWall: worldBox(cam, [-3.8, 2.2, -5.34], 20),
      mezzSoffit: worldBox(cam, [2.6, 2.90, -2.5], 16),
      sunFloor: worldBox(cam, [-4.8, 0.03, -1.5], 14),
      inBrass: worldBox(cam, [-0.35, 1.15, -3.75], 7),
    }),
  },
  {
    key: 'night',
    buildFn: buildNight,
    cam: 'corridor',
    fixedExp: 0.45,
    useDaylight: false,
    refPng: 'out/night-ref.png',
    refPfm: 'out/night-ref.pfm',
    fog: { density: 0.010, height: 0.0, falloff: 0.05, anisotropy: 0.55, albedo: 0xcbe2ff, ambient: 0.10, distance: 32 },
    bloom: { strength: 0.085, radius: 0.45, threshold: 0.95 },
    lut: { contrast: 1.06, saturation: 1.08, temperature: -0.01 },
    vignette: 0.20,
    makeBoxes: cam => ({
      frame: [0, 0, W, H],
      wetFloor: worldBox(cam, [0.0, 0.02, -2.5], 16),
      westWall: worldBox(cam, [-3.94, 2.0, -0.4], 12),
      eastWall: worldBox(cam, [3.94, 2.0, -0.4], 12),
      heroBrass: worldBox(cam, [0.0, 1.43, -6.15], 7),
    }),
  },
  {
    key: 'canyon',
    buildFn: buildCanyon,
    cam: 'underpass',
    fixedExp: 0.15,
    useDaylight: true,
    refPng: 'out/canyon-ref.png',
    refPfm: 'out/canyon-ref.pfm',
    fog: { density: 0.0035, height: 0.5, falloff: 0.05, anisotropy: 0.65, albedo: 0xffe8cc, ambient: 0.45, distance: 72 },
    bloom: { strength: 0.045, radius: 0.34, threshold: 1.55 },
    lut: { contrast: 1.05, saturation: 1.06, temperature: 0.02 },
    vignette: 0.12,
    makeBoxes: cam => ({
      frame: [0, 0, W, H],
      underSoffit: worldBox(cam, [0.0, 5.15, -2.5], 18),
      sunPlaza: worldBox(cam, [-1.0, 0.02, 8.8], 16),
      underBrass: worldBox(cam, [0.85, 1.55, -1.95], 8),
      farNorth: worldBox(cam, [-2.0, 5.5, -23.8], 16),
    }),
  },
];

mkdirSync(resolve('out'), { recursive: true });
for (const spec of SCENES) {
  const refPng = resolve(spec.refPng);
  const refPfm = existsSync(resolve(spec.refPfm)) ? readPfmTopDown(resolve(spec.refPfm), spec.fixedExp) : null;
  console.log(`\n=== 3-COLUMN LOOK BENCHMARK: ${spec.key} ===`);
  const colA = await renderColumn(spec, 'raster');
  const colB = await renderColumn(spec, 'ddgi');
  const outComp = resolve(`out/compare-3col-${spec.key}.png`);
  await stitch3Col(colA.outPng, colB.outPng, refPng, outComp);
  console.log(`WROTE ${outComp}`);
  for (const [k, b] of Object.entries(colA.boxes)) {
    const ra = colA.stats[k];
    const rb = colB.stats[k];
    const rc = refPfm ? boxStats(refPfm, b) : null;
    const pRatio = (s) => (rc && rc.median > 1e-5 ? (s.median / rc.median).toFixed(2) + 'x' : 'n/a');
    console.log(`  ${k.padEnd(16)} RASTER=${ra.median.toFixed(4)} (${pRatio(ra)}, B/R ${ra.bOverR ?? 'n/a'}) | DDGI=${rb.median.toFixed(4)} (${pRatio(rb)}, B/R ${rb.bOverR ?? 'n/a'}) | PT=${rc ? `${rc.median.toFixed(4)} (B/R ${rc.bOverR ?? 'n/a'})` : 'n/a'}`);
  }
}
console.log('\nALL 4 THREE-COLUMN LOOK BENCHMARKS COMPLETE');
process.exit(0);
