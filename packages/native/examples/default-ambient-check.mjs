#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// The engine's default ambient (no sky module: the sky-ground map on scene.environment, engine render/lights.js) lights a surface the same on both native paths
// and in Chrome: up / side / down irradiance 0.95 / 0.531 / 0.111 (the map's exact cosine integral; Chrome measures 0.941 / 0.530 / 0.119 through three's PMREM,
// engine tests/specs/lighting-defaults.mjs). The ray path drops three's environment diffuse and reads the same light from the sky its missed rays see (src/sky.js),
// so a wrong miss source (the gray display background, a hemisphere's sky colour only) shows here as sides and bottom too bright and no gradient.
// Scene: the engine's own (default lights, sun turned off), one floating white matte cube, nothing under it. Measure: the frame as it goes into tone mapping
// (quality.linearView, exposed linear, fixed exposure 1) at the middle of the up / +X side / down face, radiance x PI = irradiance x the material's diffuse share.
// Pass: on each path every face within 12 % of the map's value (the white standard material keeps a few % for its specular layer, three's PMREM moves down
// by +7 %), and down / up below 0.2 (a flat sky gives 1).
// Second case, a game's AmbientLight (no engine lights, no environment, one white AmbientLight of intensity 1): three lights every normal with irradiance
// color * intensity = 1, so every face reads 1; the ray path has it as a uniform radiance 1 / PI around the scene (src/sky.js). Same 12 %.
// Usage: node examples/default-ambient-check.mjs [--path rays|raster]   (both by default; rays skip without hardware ray queries)
import '../src/register.js';
const THREE = await import('three');
const { createEngine, runFrames } = await import('../src/core.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 320, H = 180, TOL = 0.12;
const WANT = { up: 0.95, side: 0.531, down: 0.111 }, WANT_AMBIENT = { up: 1, side: 1, down: 1 };
const FACES = { up: [0, 1, 0], side: [1, 0, 0], down: [0, -1, 0] };
const only = process.argv.includes('--path') ? process.argv[process.argv.indexOf('--path') + 1] : null;
if (only !== null && !['raster', 'rays'].includes(only)) throw Error('expected --path raster or rays');
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
const fails = [];

async function run(path, ambientLight) {
  const rt = path === 'rays', name = `${path}${ambientLight ? ' AmbientLight' : ''}`, want = ambientLight ? WANT_AMBIENT : WANT;
  const e = createEngine({ headless: true, width: W, height: H, autoExposure: false, urlState: false, lights: !ambientLight,
    quality: { preset: 'high', rt, log: false, exposure: { ev100: exposureToEv100(1) } } });
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }));
  box.position.set(0, 3, 0);
  e.scene.add(box);
  if (ambientLight) e.scene.add(new THREE.AmbientLight(0xffffff, 1));
  try {
    if (rt) { if (!await startRays(e)) return false; }
    else await e.start();
    if (e.quality.caps.path !== path) throw Error('expected ' + path + ', got ' + e.quality.caps.path);
    if (ambientLight) e.scene.environment = null;
    else e.gfx.lights.sun.intensity = 0;
    const cam = e.camera = new THREE.PerspectiveCamera(30, W / H, 0.1, 100);
    const out = {};
    for (const [face, n] of Object.entries(FACES)) {
      const v = new THREE.Vector3(...n);
      cam.up.set(0, Math.abs(v.y) > 0.5 ? 0 : 1, Math.abs(v.y) > 0.5 ? 1 : 0);
      cam.position.copy(box.position).addScaledVector(v, 2.5); cam.lookAt(box.position); cam.updateMatrixWorld();
      await runFrames(e, 24);   // the ray path's temporal accumulation settles after a camera cut
      e.quality.linearView(true);
      await runFrames(e, 1); await runFrames(e, 1);
      const L = await e.quality.readLinear();
      e.quality.linearView(false);
      let s = 0, k = 0;   // the face's middle 30 x 30 px (the face covers about 110 px of the 180)
      for (let y = (L.height >> 1) - 15; y < (L.height >> 1) + 15; y++) for (let x = (L.width >> 1) - 15; x < (L.width >> 1) + 15; x++) { s += lum(L.data, (y * L.width + x) * 4); k++; }
      out[face] = s / k * Math.PI;
    }
    const gi = e.renderer.engineGI?.perPixel ? 'per-pixel GI' : 'no engine GI';
    if (rt && !e.renderer.engineGI?.perPixel) throw Error('ray GI did not mount');
    const r = out.down / out.up;
    console.log(`${name} (${gi}): up ${out.up.toFixed(3)}  side ${out.side.toFixed(3)}  down ${out.down.toFixed(3)}  (down/up ${r.toFixed(3)}, side/up ${(out.side / out.up).toFixed(3)})`);
    for (const f of Object.keys(want)) if (!(Math.abs(out[f] - want[f]) <= want[f] * TOL)) fails.push(`${name}: ${f} ${out[f].toFixed(3)} not within ${TOL * 100}% of ${want[f]}`);
    if (!ambientLight && !(r < 0.2)) fails.push(`${name}: down / up ${r.toFixed(3)} >= 0.2 (no sky-ground gradient)`);
    return true;
  } finally { await e.dispose(); }
}

let tested = false;
for (const p of ['raster', 'rays']) if (!only || only === p) {
  if (!await run(p, false)) continue;
  if (!await run(p, true)) throw Error('lost ray support between checks');
  tested = true;
}
if (!tested) process.exit(77);
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'default-ambient-check: ok');
process.exit(fails.length ? 1 : 0);
