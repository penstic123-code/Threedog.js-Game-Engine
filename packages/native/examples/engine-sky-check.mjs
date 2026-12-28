#!/usr/bin/env node
// The engine sky module's dome on native (modules/sky): at noon the sky part of the frame shows the sky model's own radiance, not a black clear.
// Cases, each a fresh engine, tier high, fixed exposure 1:
//   own    the engine's scene with the default lights (the engine sun in the scene: the sky installs, the engine's cascades go on that sun)
//          and scene.background = null written before sky() (clearing the gray placeholder is no background to yield the dome to)
//   swap   a game's own scene assigned to engine.scene before sky(), as bin/shot.mjs does (three's Scene starts with background null)
//   rays   swap on the ray path (rt: true), skipped without hardware ray queries
// Measure: the frame as it goes into tone mapping (quality.linearView, exposed linear) at a grid of sky pixels over the horizon, against the sky table's
// radiance in that pixel's direction (engine.gfx.sky.light.radiance, the same numbers the dome samples). Pass: the sky's mean luminance over the grid is
// > 0.2 x the model's (a black sky is 0) and the mean of the per-pixel ratios is within 10 % of 1 (measured 0.999-1.002: dithering, the half-float table and the dome's bilinear
// lookup against the CPU's differ by far less than that; a wrong exposure, missing table rows or a tint-less dome land outside).
// Usage: node examples/engine-sky-check.mjs
import '../src/register.js';
const THREE = await import('three');
const { createEngine, runFrames } = await import('../src/core.js');
const { sky } = await import('@threedog/kits/open-world');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 320, H = 180;
const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const fails = [];

async function run(name, { rt = false, swap = false } = {}) {
  const e = createEngine({ headless: true, width: W, height: H, lights: true, autoExposure: false, urlState: false,
    quality: { preset: 'high', rt, log: false, exposure: { ev100: exposureToEv100(1) } } });
  await e.start();
  if (rt && e.quality.caps.path !== 'rays') { console.log(`${name}: skip (${e.quality.caps.why})`); await e.dispose(); return; }
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x777777 }));
  if (swap) {
    const scene = new THREE.Scene();   // background null, as three makes it
    scene.add(ground, new THREE.HemisphereLight(0xffffff, 0x444444, 0.3));
    e.scene = scene;
    e.camera = new THREE.PerspectiveCamera(60, W / H, 0.1, 300);
  } else {
    e.scene.background = null;
    e.scene.add(ground);
  }
  e.use(sky({ mode: 'physical', time: 0.5 }));
  const cam = e.camera;
  cam.position.set(0, 1.7, 0); cam.lookAt(0, 6, -10); cam.updateMatrixWorld();
  await runFrames(e, 12);
  e.quality.linearView(true);
  await runFrames(e, 1); await runFrames(e, 1);
  const L = await e.quality.readLinear();
  e.quality.linearView(false);
  const S = e.gfx.sky, sun = S.sun.dir, sunAz = Math.atan2(sun.x, sun.z), v = new THREE.Vector3(), m = [0, 0, 0];
  let sumPix = 0, sumModel = 0, sumRatio = 0, n = 0;
  for (let py = 4; py < H * 0.45; py += 8) for (let px = 4; px < W; px += 16) {
    v.set((px + 0.5) / L.width * 2 - 1, 1 - (py + 0.5) / L.height * 2, 0.5).unproject(cam).sub(cam.position).normalize();
    if (v.y < 0.05) continue;   // sky only, above the ground's horizon
    const el = Math.asin(v.y), az = Math.atan2(v.x, v.z) - sunAz;
    if (Math.acos(Math.max(-1, Math.min(1, v.dot(sun)))) < 0.05) continue;   // not the sun disc
    S.light.radiance(el, az, m);
    const i = (Math.round(py * L.height / H) * L.width + Math.round(px * L.width / W)) * 4;
    const pix = lum([L.data[i], L.data[i + 1], L.data[i + 2]]), mod = lum(m);
    sumPix += pix; sumModel += mod; sumRatio += pix / mod; n++;
  }
  const meanPix = sumPix / n, meanModel = sumModel / n, ratio = sumRatio / n;
  console.log(`${name}: ${n} sky pixels, frame ${meanPix.toFixed(3)} vs model ${meanModel.toFixed(3)} (mean ratio ${ratio.toFixed(3)}), dome visible ${S.dome.visible}`);
  if (!(n >= 20)) fails.push(`${name}: only ${n} sky pixels sampled`);
  if (!(meanPix > 0.2 * meanModel)) fails.push(`${name}: sky ${meanPix.toFixed(3)} <= 0.2 x model ${meanModel.toFixed(3)} (black sky)`);
  if (!(Math.abs(ratio - 1) <= 0.1)) fails.push(`${name}: sky / model ratio ${ratio.toFixed(3)} outside 1 +- 0.1`);
  await e.dispose();
}

await run('own');
await run('swap', { swap: true });
if (!process.argv.includes('--raster-only')) await run('rays', { swap: true, rt: true });
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'engine-sky-check: ok');
process.exit(fails.length ? 1 : 0);
