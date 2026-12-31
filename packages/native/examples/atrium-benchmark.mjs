// Multi-story sunlit-atrium benchmark for N4 RayQuery DDGI + C3 SSR vs offline path-traced reference.
// Computes Key-to-Fill luminance ratio, warm/cool B/R separation, indoor vs outdoor brass B/R, steady GPU ms, VRAM MB, and writes screenshots.
import '../src/register.js';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { writePng } = await import('../src/png.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { build: buildAtrium } = await import('../scene/sunlit-atrium.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 960, H = 540;
const FIXED_EXP = 0.16;
const EV100 = exposureToEv100(FIXED_EXP);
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
  assert.ok(vals.length, 'no positive GPU timing samples');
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

mkdirSync(resolve('out'), { recursive: true });
const refPath = resolve('out/atrium-ref.pfm');
const refPfm = existsSync(refPath) ? readPfmTopDown(refPath, FIXED_EXP) : null;

for (const camKey of ['atrium', 'mezzanine', 'terrace']) {
  const { scene, camera } = buildAtrium({ cam: camKey });
  const daylight = staticDaylight(scene);
  const engine = standaloneQuality({ tools: true,
    title: `atrium-${camKey}`, width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, postBuffers: camKey === 'atrium', upscaler: 'off', exposure: { ev100: EV100 }, log: false },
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
    const ddgiInfo = engine.quality.describe().gi.ddgi;
    const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations;
    writePng(resolve(`out/atrium-ddgi-${camKey}.png`), engine.renderer.readPixels(), W, H);

    if (camKey === 'atrium') {
      const lin = await readLin(engine);
      const boxes = {
        frame: [0, 0, W, H],
        terracottaWall: worldBox(camera, [-3.8, 2.2, -5.34], 20),
        mezzSoffit: worldBox(camera, [2.6, 2.90, -2.5], 16),
        nookWall: worldBox(camera, [3.6, 1.8, -5.45], 16),
        upperTravertine: worldBox(camera, [-0.5, 4.8, -5.45], 18),
        sunFloor: worldBox(camera, [-4.8, 0.03, -1.5], 14),
        shadeFloor: worldBox(camera, [2.4, 0.03, -4.0], 14),
        inBrass: worldBox(camera, [-0.35, 1.15, -3.75], 7),
        inBasalt: worldBox(camera, [0.54, 0.88, -3.76], 6),
        extBrass: worldBox(camera, [-8.8, 1.16, -1.6], 5),
        windowSky: worldBox(camera, [-6.2, 4.4, -0.5], 16),
      };
      console.log('=== SUNLIT-ATRIUM HERO METRICS (FIXED EXP 0.16) ===');
      const cur = {};
      for (const [k, b] of Object.entries(boxes)) {
        cur[k] = boxStats(lin, b);
        const ref = refPfm ? boxStats(refPfm, b) : null;
        const ratio = ref && ref.median > 1e-5 ? (cur[k].median / ref.median).toFixed(2) + 'x' : 'n/a';
        console.log(`${k.padEnd(16)} DDGI=${cur[k].median.toFixed(4).padStart(7)} ${ref ? `PT=${ref.median.toFixed(4).padStart(7)} (${ratio}) B/R:${ref.bOverR ?? 'n/a'}->${cur[k].bOverR ?? 'n/a'}` : `B/R=${cur[k].bOverR ?? 'n/a'}`}`);
      }
      const keyToFill = cur.shadeFloor.median > 1e-5 ? +(cur.sunFloor.median / cur.shadeFloor.median).toFixed(2) : null;
      console.log(`ATRIUM_CONTRAST keyToFill=${keyToFill} hiClip=${cur.frame.hiClip} darkClip=${cur.frame.darkClip} gpuMs=${gpuMs} memMB=${ddgiInfo.memoryMB} aliasViol=${aliasViol}`);

      // Also render DDGI + C3 SSR variant (half-res, maxDistance=10)
      const ssrFx = engine.gfx.post.add(reflections({ intensity: 0.8, maxDistance: 10, thickness: 0.35, resolutionScale: 0.5 }));
      await stepFrames(engine, 10);
      const ssrGpuMs = await medianGpuMs(engine, 30);
      writePng(resolve('out/atrium-ddgi-ssr.png'), engine.renderer.readPixels(), W, H);
      const ssrLin = await readLin(engine);
      console.log(`ATRIUM_SSR gpuMs=${ssrGpuMs} (+${(ssrGpuMs - gpuMs).toFixed(3)} ms) inBrass=${boxStats(ssrLin, boxes.inBrass).median} inBasalt=${boxStats(ssrLin, boxes.inBasalt).median}`);
      ssrFx.remove();
    }
    console.log(`ATRIUM_CAM ${JSON.stringify({ camKey, warmMs, gpuMs, clears: ddgiInfo.clears, memoryMB: ddgiInfo.memoryMB, aliasViol })}`);
    assert.equal(aliasViol, 0);
  } finally {
    daylight?.map?.dispose();
    await engine.dispose();
  }
}

// Auto-exposure hero view
{
  const { scene, camera } = buildAtrium({ cam: 'atrium' });
  const daylight = staticDaylight(scene);
  const engine = standaloneQuality({ tools: true,
    title: 'atrium-auto', renderProfile: { exposure: 'auto' }, width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', log: false },
  });
  try {
    await engine.start();
    engine.scene = scene;
    engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    await stepFrames(engine, 30);
    engine.quality.resetExposure();
    await stepFrames(engine, 30);
    assert.equal(engine.quality.describe().exposure.mode, 'auto');
    const autoExp = await engine.quality.readExposure();
    assert.ok(Number.isFinite(autoExp) && autoExp > 0, 'invalid metered exposure');
    writePng(resolve('out/atrium-ddgi-auto.png'), engine.renderer.readPixels(), W, H);
    console.log(`ATRIUM_AUTO exposure=${autoExp?.toFixed(4)}`);
  } finally {
    daylight?.map?.dispose();
    await engine.dispose();
  }
}
console.log('ATRIUM BENCHMARK COMPLETE');
process.exit(0);
