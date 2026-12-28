#!/usr/bin/env node
// One analytic lighting case on one column, run by examples/lighting-gate.mjs (one native process each). No reference picture: the expected value is a formula.
//   node examples/lighting-analytic.mjs --case furnace1|furnace05|sun|sky --column low|medium|high|low-noRT|pt [--settle N] [--cam-y Y]
//   --settle N  frames stepped before the readout (default 200); --cam-y Y  camera height in m (default 2): moving it shifts the probe grid's phase against the plane
//   prints one line: RESULT {json}  (case, column, measured linear radiance rgb, expected rgb, the GI path that ran, describe().gi)
// The scene is an open white plane (no occluders: nothing above it but sky) seen from straight above, exposure fixed at 1, so the frame's linear value IS the radiance:
//   furnace1 / furnace05  uniform sky radiance L (scene.background = a Color), albedo 1 / 0.5: the plane radiates albedo * L
//   sun                   the daylight sun only (the sky's radiance overridden to 0): albedo * E_sun * cos(theta) / PI per channel, E_sun = units.lux(SUN_LUX) times the sun's colour through
//                         the atmosphere (the CPU table, engine/modules/sky/atmosphere.js)
//   sky                   the physical sky, sun overridden to 0: albedo * E_sky / PI per channel; E_sky = the CPU table's cosine integral of the sky-view table at the sun's elevation
// Both expected values come from the atmosphere model's CPU tables (Node, no GPU): the picture has to reproduce the model, the model is not read back from the picture.
// The path tracer column draws the same scene with src/pathtrace.js; the tier columns read the pipeline's float frame (Quality.linearView / readLinear).
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { optionReader } from '../src/cliOpt.js';
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { SUN_LUX, sunTravel, daylight } from './room-view/daylight.js';
import { createAtmosphere } from '../../engine/modules/sky/atmosphere.js';
import { lux } from '../../engine/render/units.js';

const args = process.argv.slice(2), opt = optionReader(args);
const CASE = opt('--case'), COLUMN = opt('--column');
const FURNACE_L = 0.5;   // scene units of the uniform sky: below 1 so even a clipped 8-bit readout would be inside the range; the float frame has no clip anyway
const SPP = 256, SIZE = [320, 180];
const SETTLE = Number(opt('--settle') ?? 200), CAM_Y = Number(opt('--cam-y') ?? 2);   // the default settle covers the temporal accumulation of the per-pixel GI; --settle 2000 measures whether it is enough
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');


const [tier, rt] = COLUMN === 'pt' ? ['low', true] : COLUMN === 'low-noRT' ? ['low', false] : [COLUMN, true];
// Match room-view's explicit paths even on a machine where DDGI defaults to on.
const engine = createEngine({ tools: true, title: `analytic ${CASE} ${COLUMN}`, name: 'lighting-analytic', width: SIZE[0], height: SIZE[1], headless: true, lights: false, quality: { preset: tier, rt, ddgi: false, exposure: { ev100: exposureToEv100(1) } }, assets: { root: dirname(import.meta.dirname), cacheDir: resolve(import.meta.dirname, '../out/room-cache') } });
await engine.start();
const scene = engine.scene, albedo = CASE === 'furnace05' ? 0.5 : 1;
const plane = new THREE.Mesh(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: new THREE.Color(albedo, albedo, albedo), roughness: 1, metalness: 0 }));
plane.receiveShadow = true;
scene.add(plane);
const cam = engine.camera;
cam.position.set(0, CAM_Y, 0); cam.up.set(0, 0, -1); cam.near = 0.05; cam.far = 1000; cam.fov = 20; cam.updateProjectionMatrix(); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();

const sinElev = -sunTravel(THREE).y;
let expectedRgb, formula, sunNormal = lux(SUN_LUX), cos = sinElev;   // the plane faces up: cos(theta) = sin(elevation)
const atm = createAtmosphere();   // the model's CPU tables, the same function the sky module builds its own from
if (CASE.startsWith('furnace')) {
  scene.background = new THREE.Color(FURNACE_L, FURNACE_L, FURNACE_L);
  // On the raster path the plane receives diffuse sky irradiance from scene.environment, not scene.background alone.
  if (!rt) {
    const envData = new Float32Array(4 * 2 * 4);
    for (let i = 0; i < 4 * 2; i++) { envData[i * 4] = FURNACE_L; envData[i * 4 + 1] = FURNACE_L; envData[i * 4 + 2] = FURNACE_L; envData[i * 4 + 3] = 1; }
    const envTex = new THREE.DataTexture(envData, 4, 2, THREE.RGBAFormat, THREE.FloatType);
    envTex.mapping = THREE.EquirectangularReflectionMapping;
    envTex.needsUpdate = true;
    scene.environment = envTex;
  }
  expectedRgb = [albedo * FURNACE_L, albedo * FURNACE_L, albedo * FURNACE_L]; formula = `albedo ${albedo} * L ${FURNACE_L}`;
} else if (CASE === 'sun') {
  // the daylight sun and nothing else: the sky module's radiance is overridden to 0, so only the sun lights the plane
  await daylight(THREE, engine, scene, { center: new THREE.Vector3(), radius: 10 });
  engine.gfx.sky.override({ name: 'gate-no-sky', sky: { gain: 0 } });
  engine.gfx.sky.addEnvironment({ into: scene });   // the map is built again at once with the new override (a map is rebuilt only every few seconds on its own)
  const color = atm.sunAt(Math.asin(sinElev)).color;
  expectedRgb = color.map(c => albedo * sunNormal * c * cos / Math.PI); formula = `albedo * E_sun ${sunNormal.toFixed(3)} * sun colour ${color.map(c => c.toFixed(3))} * cos(theta) ${cos.toFixed(4)} / PI`;
} else if (CASE === 'sky') {
  await daylight(THREE, engine, scene, { center: new THREE.Vector3(), radius: 10 });
  engine.gfx.sky.override({ name: 'gate-no-sun', sun: { illuminance: 0 } });   // the map does not carry the sun disc: no rebuild needed
  const E = atm.skyIrradiance(atm.buildSkyView(Math.asin(sinElev)));
  expectedRgb = E.map(e => albedo * e / Math.PI); formula = `albedo * E_sky ${E.map(e => e.toFixed(3))} (the atmosphere table's cosine integral) / PI`;
} else throw new Error(`lighting-analytic: no case ${CASE}`);
const expected = (expectedRgb[0] + expectedRgb[1] + expectedRgb[2]) / 3;

for (let f = 0; f < SETTLE; f++) await engine.dev.step(1 / 60);
const [W, H] = SIZE, centre = (data, stride) => {   // the middle half of the frame: the plane only, away from the edges
  const m = [0, 0, 0]; let n = 0;
  for (let y = H / 4 | 0; y < H * 3 / 4; y++) for (let x = W / 4 | 0; x < W * 3 / 4; x++) { const i = (y * W + x) * stride; for (let c = 0; c < 3; c++) m[c] += data[i + c]; n++; }
  return m.map(v => v / n);
};
let measured;
if (COLUMN === 'pt') {
  const { createPathTracer } = await import('../src/pathtrace.js');
  const tracer = createPathTracer(engine.renderer, scene, cam, { width: W, height: H, maxBounces: 64 });
  measured = centre(await tracer.render(SPP), 4);
  tracer.dispose();
} else {
  engine.quality.linearView(true);
  for (let f = 0; f < 8; f++) await engine.dev.step(1 / 60);
  const img = await engine.quality.readLinear();
  if (img.width !== W || img.height !== H) throw new Error(`lighting-analytic: frame is ${img.width}x${img.height}, wanted ${W}x${H}`);
  measured = centre(img.data, 4);
}
const path = engine.quality?.describe().path ?? null, gi = engine.quality?.describe().gi ?? null;
console.log('RESULT ' + JSON.stringify({ case: CASE, column: COLUMN, measured, expected, expectedRgb, formula, sunNormal, sinElev, path, gi, settle: SETTLE, camY: CAM_Y }));
await engine.dispose();
process.exit(0);
