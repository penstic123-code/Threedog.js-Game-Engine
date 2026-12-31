// Benchmark suite for orthogonal self-authored scenes: night-gallery (zero-sun multi-local-light + emissive)
// and canyon-overpass (40 m+ urban plaza + deep concrete viaduct underpass).
// Runs strictly serially on D3D12.
import '../src/register.js';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { writePng } = await import('../src/png.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { build: buildNight } = await import('../scene/night-gallery.js');
const { build: buildCanyon } = await import('../scene/canyon-overpass.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 960, H = 540;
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
function worldBox(cam, worldPos, halfPx = 10) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * W);
  const cy = Math.round((0.5 - v.y * 0.5) * H);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

async function runScene({ label, outPrefix, buildFn, camKeys, heroCam, fixedExp, useDaylight, refFile, makeBoxes, contrastPair }) {
  mkdirSync(resolve('out'), { recursive: true });
  const ev100 = exposureToEv100(fixedExp);
  const refPath = resolve(refFile);
  const refPfm = existsSync(refPath) ? readPfmTopDown(refPath, fixedExp) : null;

  for (const camKey of camKeys) {
    const { scene, camera } = buildFn({ cam: camKey });
    const daylight = useDaylight ? staticDaylight(scene) : null;
    const isHero = camKey === heroCam;
    const engine = standaloneQuality({ tools: true,
      title: `${outPrefix}-${camKey}`, width: W, height: H, headless: true, lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, postBuffers: isHero, upscaler: 'off', exposure: { ev100 }, log: false },
    });
    const t0 = performance.now();
    try {
      await engine.start();
      engine.scene = scene;
      engine.camera = camera;
      await engine.quality.prepare(scene, camera);
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);

      await stepFrames(engine, 24);
      const warmMs = Math.round(performance.now() - t0);
      const gpuMs = await medianGpuMs(engine, 30);
      const frameDesc = engine.renderer.frame?.describe?.();
      const ddgiInfo = engine.quality.describe().gi.ddgi;
      const aliasViol = frameDesc?.memory?.aliasViolations ?? 0;
      const ddgiPasses = (frameDesc?.passes || frameDesc?.nodes || []).filter(p => p.name?.startsWith('ddgi.')).map(p => ({ name: p.name, gpuMs: p.gpuMs }));
      writePng(resolve(`out/${outPrefix}-ddgi-${camKey}.png`), engine.renderer.readPixels(), W, H);

      if (isHero) {
        const lin = await readLin(engine);
        const boxes = makeBoxes(camera);
        console.log(`=== ${label} HERO METRICS (FIXED EXP ${fixedExp}) ===`);
        const cur = {};
        for (const [k, b] of Object.entries(boxes)) {
          cur[k] = boxStats(lin, b);
          const ref = refPfm ? boxStats(refPfm, b) : null;
          const ratio = ref && ref.median > 1e-5 ? (cur[k].median / ref.median).toFixed(2) + 'x' : 'n/a';
          console.log(`${k.padEnd(18)} DDGI=${cur[k].median.toFixed(4).padStart(7)} ${ref ? `PT=${ref.median.toFixed(4).padStart(7)} (${ratio}) B/R:${ref.bOverR ?? 'n/a'}->${cur[k].bOverR ?? 'n/a'}` : `B/R=${cur[k].bOverR ?? 'n/a'}`}`);
        }
        const [hiKey, loKey] = contrastPair;
        const ktf = cur[loKey]?.median > 1e-5 ? +(cur[hiKey].median / cur[loKey].median).toFixed(2) : null;
        console.log(`${label}_SUMMARY keyToFill=${ktf} hiClip=${cur.frame.hiClip} darkClip=${cur.frame.darkClip} gpuMs=${gpuMs} memMB=${ddgiInfo.memoryMB} aliasViol=${aliasViol} passes=${JSON.stringify(ddgiPasses)}`);

        const ssrFx = engine.gfx.post.add(reflections({ intensity: 0.85, maxDistance: 12, thickness: 0.35, resolutionScale: 0.5 }));
        await stepFrames(engine, 10);
        const ssrGpuMs = await medianGpuMs(engine, 30);
        writePng(resolve(`out/${outPrefix}-ddgi-ssr.png`), engine.renderer.readPixels(), W, H);
        const ssrLin = await readLin(engine);
        const ssrFloorKey = boxes.wetFloor ? 'wetFloor' : Object.keys(boxes)[1];
        console.log(`${label}_SSR gpuMs=${ssrGpuMs} (+${(ssrGpuMs - gpuMs).toFixed(3)} ms) ${ssrFloorKey}=${boxStats(lin, boxes[ssrFloorKey]).median}->${boxStats(ssrLin, boxes[ssrFloorKey]).median}`);
        ssrFx.remove();
      }
      console.log(`${label}_CAM ${JSON.stringify({ camKey, warmMs, gpuMs, clears: ddgiInfo.clears, memoryMB: ddgiInfo.memoryMB, aliasViol })}`);
      assert.equal(aliasViol, 0);
    } finally {
      daylight?.map?.dispose();
      await engine.dispose();
    }
  }
}

await runScene({
  label: 'NIGHT_GALLERY',
  outPrefix: 'night',
  buildFn: buildNight,
  camKeys: ['corridor', 'lounge'],
  heroCam: 'corridor',
  fixedExp: 0.45,
  useDaylight: false,
  refFile: 'out/night-ref.pfm',
  contrastPair: ['heroBrass', 'westWall'],
  makeBoxes: cam => ({
    frame: [0, 0, W, H],
    wetFloor: worldBox(cam, [0.0, 0.02, -2.5], 16),
    nicheCrimson: worldBox(cam, [-1.4, 1.8, -8.2], 14),
    westWall: worldBox(cam, [-3.94, 2.0, -0.4], 12),
    eastWall: worldBox(cam, [3.94, 2.0, -0.4], 12),
    heroBrass: worldBox(cam, [0.0, 1.43, -6.15], 7),
    ceilingMid: worldBox(cam, [0.0, 4.35, -3.5], 14),
  }),
});

await runScene({
  label: 'CANYON_OVERPASS',
  outPrefix: 'canyon',
  buildFn: buildCanyon,
  camKeys: ['underpass', 'plaza'],
  heroCam: 'underpass',
  fixedExp: 0.15,
  useDaylight: true,
  refFile: 'out/canyon-ref.pfm',
  contrastPair: ['sunPlaza', 'underSoffit'],
  makeBoxes: cam => ({
    frame: [0, 0, W, H],
    wetFloor: worldBox(cam, [-2.6, 0.08, 1.5], 14),
    underSoffit: worldBox(cam, [0.0, 5.15, -2.5], 18),
    sunPlaza: worldBox(cam, [-1.0, 0.02, 8.8], 16),
    ochreFacade: worldBox(cam, [14.4, 7.0, -2.0], 18),
    underBrass: worldBox(cam, [0.85, 1.55, -1.95], 8),
    sunSteel: worldBox(cam, [0.80, 1.55, 7.95], 8),
    farNorth: worldBox(cam, [-2.0, 5.5, -23.8], 16),
  }),
});

console.log('SCENE SUITE BENCHMARK COMPLETE');
process.exit(0);
