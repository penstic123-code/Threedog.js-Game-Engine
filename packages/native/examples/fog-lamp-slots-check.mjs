#!/usr/bin/env node
// Volumetric fog in a corridor lit by more local lights than the raster path shades one by one: native mounts its many-light road (src/lighting.js NativeLighting),
// which draws a shadowed spot light through a stand-in slot, so the spot's own light.shadow.map is never drawn. The fog must read the slot's map
// (NativeLighting.shadowFor) or the cone shines through the board that hangs in it.
//   node examples/fog-lamp-slots-check.mjs [--out dir]   writes fog-lamp-slots.png (fog shadows on) and fog-lamp-slots-open.png (the fog's shadows off, the control)
// Also: a lamp off the camera's layers lights no fog (three lights a surface only from lights on the camera's layers).
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { optionReader } from '../src/cliOpt.js';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

const opt = optionReader(process.argv.slice(2));
const outDir = resolve(opt('--out') ?? join(import.meta.dirname, '../out'));
mkdirSync(outDir, { recursive: true });
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { writePng } = await import('../src/png.js');
const { fog } = await import('@threedog/kits/open-world');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.log(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const W = 640, H = 360;
const engine = createEngine({ title: 'fog-lamp-slots', name: 'fog-lamp-slots-check', width: W, height: H, headless: true, lights: false, autoExposure: false,
  quality: { preset: 'medium', rt: false, log: false, exposure: { ev100: exposureToEv100(1) } } });
const scene = engine.scene, cam = engine.camera;
const stone = new THREE.MeshStandardMaterial({ color: 0x8a8479, roughness: 0.9 });
const box = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), stone); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; scene.add(m); return m; };
box(6, 0.2, 40, 0, -0.1, -15);                                   // floor
box(0.2, 4, 40, -3.1, 2, -15); box(0.2, 4, 40, 3.1, 2, -15);     // walls
box(6.4, 0.2, 40, 0, 4.1, -15);                                  // ceiling
box(6.4, 4.2, 0.2, 0, 2, -30);                                   // the far end
box(0.7, 0.08, 0.7, 0, 2.6, -8);                                 // the board in the spot's cone
// six dim point lights down the corridor: more local lights than the lowest level's 4 analytic slots, so the many-light road is mounted
for (let i = 0; i < 6; i++) { const l = new THREE.PointLight(0xffc890, 1.5, 6, 2); l.position.set(i % 2 ? 2 : -2, 3.4, -14 - i * 3); l.castShadow = true; scene.add(l); }
const spot = new THREE.SpotLight(0xdde8ff, 120, 0, 0.5, 0.2, 2);
spot.position.set(0, 3.8, -8); spot.target.position.set(0, 0, -8);
spot.castShadow = true; spot.shadow.mapSize.setScalar(1024); spot.shadow.bias = -0.0005; Object.assign(spot.shadow.camera, { near: 0.3, far: 10 });
scene.add(spot, spot.target);
// a bright lamp on another layer, beside the spot: the camera does not see layer 1, so it lights neither the walls nor the fog
const hidden = new THREE.PointLight(0xff4020, 60, 5, 2); hidden.position.set(-2, 1.5, -3); hidden.layers.set(1); scene.add(hidden);
Object.assign(cam, { fov: 60, near: 0.1, far: 200 }); cam.updateProjectionMatrix();
cam.position.set(2.4, 1.5, 0); cam.lookAt(0, 1.5, -8); cam.updateMatrixWorld();
engine.use(fog({ density: 0.08, height: 0, falloff: 0, anisotropy: 0.3, end: 200, distance: 48 }));
await engine.start();
await runFrames(engine, 64);

const px = () => new Uint8Array(engine.renderer.readPixels());
const lum = (p, i) => 0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2];
// mean luminance in a small square around where a world point lands on screen
const at = (p, x, y, z, r = 4) => {
  const v = new THREE.Vector3(x, y, z).project(cam), cx = Math.round((v.x + 1) / 2 * W), cy = Math.round((1 - v.y) / 2 * H);
  let s = 0, n = 0;
  for (let j = cy - r; j <= cy + r; j++) for (let i = cx - r; i <= cx + r; i++) { s += lum(p, (j * W + i) * 4); n++; }
  return s / n;
};
try {
  const lighting = engine.renderer.lighting, d = lighting.describe?.();
  check(!!lighting.shadowFor && d?.analytic > 0, `the many-light road is mounted and gives the spot a slot (${JSON.stringify(d)})`);
  const fogD = engine.describe().fog;
  check(engine.gfx.fog.volumetric, `the fog is volumetric (${JSON.stringify(fogD?.mode)})`);
  const slotShadow = lighting.shadowFor(spot);
  check(!!slotShadow && slotShadow !== spot.shadow && !spot.shadow.map, 'the spot\'s drawn map is its slot\'s; nothing is written onto the spot\'s own shadow');
  const shut = px();
  engine.gfx.fog._P.shadowed.value = 0;   // the open control: the fog's shadows off
  await runFrames(engine, 64);
  const open = px();
  engine.gfx.fog._P.shadowed.value = 1;
  writePng(join(outDir, 'fog-lamp-slots.png'), Buffer.from(shut), W, H);
  writePng(join(outDir, 'fog-lamp-slots-open.png'), Buffer.from(open), W, H);
  // the air under the board, in its shadow: with the fog's shadows on it is darker than with them off (without the slot's map the two are the same)
  const under = at(shut, 0, 1.8, -8), underOpen = at(open, 0, 1.8, -8);
  check(under < 0.75 * underOpen, `the board's shadow is in the fog: the air under it ${under.toFixed(1)}, ${underOpen.toFixed(1)} with the fog's shadows off`);
  // the hidden lamp: the air beside it is no brighter than the same spot on the other side of the corridor
  const nearHidden = at(shut, -1.6, 1.5, -3), mirror = at(shut, 1.6, 1.5, -3);
  check(nearHidden < mirror * 1.15 + 2, `a lamp off the camera's layers lights no fog (${nearHidden.toFixed(1)} beside it, ${mirror.toFixed(1)} across)`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
