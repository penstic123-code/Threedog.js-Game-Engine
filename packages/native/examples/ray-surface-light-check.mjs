#!/usr/bin/env node
// Two surfaces whose light the ray path must take from the scene the rays see, not from a stand-in. Both broke the showcase inn on the ray path (records/nred):
// its flames (MeshBasicMaterial, colour 10 scene units) were read as a lit surface of albedo 10, so every bounce through them multiplied the light (the room red,
// the path tracer's mean 1e30), and its varnished bar (clearcoat) reflected the open sky from every face indoors.
//
// unlit: an unlit sphere (MeshBasicMaterial, linear colour L) of radius r above a grey matte floor, nothing else: no sun, no environment, black background.
//   three draws an unlit surface as its colour whatever lights it, so its radiance is L, and a sphere of radiance L wholly above a point lights it with
//   E = PI L (r / D)^2 cos(theta) (D the distance to its centre, theta from the floor's normal). Measured: the floor patch the camera sees, the frame as it goes
//   into tone mapping (quality.linearView, fixed exposure 1), against (albedo / PI) E per pixel. Pass: mean ratio within 15 %: the floor's 4 % specular layer
//   and the albedo form of its diffuse share move it by a few %, the rest is the noise of the GI's cosine rays hitting a sphere that fills 1/9 of the sky.
//   Read as a lit surface (the bug) the sphere has nothing to reflect and the floor is black: ratio 0. Measured 1.064 - 1.068 (RTX 5060 Laptop, 2026-12-12).
// clearcoat: two equal cubes in a sealed room lit by one dim point light, the right one with a clearcoat (1, roughness 0.1); outside, the engine's placeholder
//   sun and sky-ground environment, kept on purpose (the engine warns that a game light adds to them). The coat reflects the room, as the base does, so the coated
//   cube reads about as bright as the plain one (three takes the coat's Fresnel off the base, the coat adds about as much back). Pass: coated / plain within
//   0.85 - 1.15 on the faces the camera sees: a dim room under a bright sky, as the inn's bar was. Measured 1.020; reading scene.environment (the bug) the coat
//   adds 4 % of the open sky, about as much again as the room's own light here: 1.964.
// Usage: node examples/ray-surface-light-check.mjs   (skips without hardware ray queries)
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 320, H = 180;
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
const fails = [];

async function engineFor(lights) {
  const e = createEngine({ tools: true, headless: true, width: W, height: H, autoExposure: false, urlState: false, lights,
    quality: { preset: 'high', rt: true, log: false, exposure: { ev100: exposureToEv100(1) } } });
  await e.start();
  if (!e.quality.caps?.rayQuery) { await e.dispose(); return null; }
  return e;
}
/** The linear frame once the ray path's temporal accumulation has settled on a still camera */
async function settledFrame(e) {
  for (let i = 0; i < 48; i++) await e.dev.step(1 / 60);
  if (!e.renderer.engineGI?.perPixel) throw new Error('ray-surface-light-check: the ray path has no per-pixel GI at preset high');
  e.quality.linearView(true);
  await e.dev.step(1 / 60); await e.dev.step(1 / 60);
  const L = await e.quality.readLinear();
  e.quality.linearView(false);
  return L;
}
const box = (scene, size, at, mat) => { const m = new THREE.Mesh(new THREE.BoxGeometry(...size), mat); m.position.set(...at); m.castShadow = m.receiveShadow = true; scene.add(m); return m; };

async function unlit() {
  const e = await engineFor(false);
  if (!e) { console.log('unlit: skip (no hardware ray queries)'); return; }
  const ALBEDO = 0.5, L = 2, R = 0.5, C = new THREE.Vector3(0, 1.2, 0);
  e.scene.environment = null; e.scene.background = new THREE.Color(0, 0, 0);
  box(e.scene, [40, 0.2, 40], [0, -0.1, 0], new THREE.MeshStandardMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO), roughness: 1 }));
  const sphere = new THREE.Mesh(new THREE.SphereGeometry(R, 48, 24), new THREE.MeshBasicMaterial({ color: new THREE.Color(L, L, L) }));
  sphere.position.copy(C); e.scene.add(sphere);
  const cam = e.camera = new THREE.PerspectiveCamera(30, W / H, 0.1, 100);
  cam.position.set(0, 1.0, 3.5); cam.lookAt(0, 0, 1.0); cam.updateMatrixWorld();
  const F = await settledFrame(e);
  // the middle 60 x 40 px: each pixel's floor point (its centre ray down to y = 0), the analytic radiance there
  const o = cam.position, d = new THREE.Vector3(), P = new THREE.Vector3();
  let got = 0, want = 0;
  for (let y = (F.height >> 1) - 20; y < (F.height >> 1) + 20; y++) for (let x = (F.width >> 1) - 30; x < (F.width >> 1) + 30; x++) {
    d.set((2 * (x + 0.5)) / F.width - 1, 1 - (2 * (y + 0.5)) / F.height, 0.5).unproject(cam).sub(o);
    P.copy(o).addScaledVector(d, -o.y / d.y);
    const D = P.distanceTo(C), cos = (C.y - P.y) / D;
    want += ALBEDO / Math.PI * Math.PI * L * (R / D) ** 2 * cos;
    got += lum(F.data, (y * F.width + x) * 4);
  }
  await e.dispose();
  const ratio = got / want;
  console.log(`unlit: floor ${(got / 2400).toFixed(4)} against ${(want / 2400).toFixed(4)} from a sphere of radiance ${L}: ratio ${ratio.toFixed(3)}`);
  if (!(Math.abs(ratio - 1) <= 0.15)) fails.push(`unlit: floor / analytic ${ratio.toFixed(3)} not within 15 % of 1 (0 = the unlit sphere was read as a lit surface)`);
}

async function clearcoat() {
  const e = await engineFor(true);
  if (!e) { console.log('clearcoat: skip (no hardware ray queries)'); return; }
  const grey = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 0.9 });
  // the sealed room: floor, ceiling, four walls, 4 x 3 x 4 m inside
  for (const [size, at] of [[[4.4, 0.2, 4.4], [0, -0.1, 0]], [[4.4, 0.2, 4.4], [0, 3.1, 0]], [[0.2, 3, 4], [-2.1, 1.5, 0]], [[0.2, 3, 4], [2.1, 1.5, 0]], [[4, 3, 0.2], [0, 1.5, -2.1]], [[4, 3, 0.2], [0, 1.5, 2.1]]]) box(e.scene, size, at, grey);
  const base = { color: new THREE.Color(0.5, 0.5, 0.5), roughness: 0.6 };
  const plain = box(e.scene, [0.8, 0.8, 0.8], [-0.7, 0.4, 0], new THREE.MeshPhysicalMaterial(base));
  const coated = box(e.scene, [0.8, 0.8, 0.8], [0.7, 0.4, 0], new THREE.MeshPhysicalMaterial({ ...base, clearcoat: 1, clearcoatRoughness: 0.1 }));
  const lamp = new THREE.PointLight(0xffffff, 0.04, 0, 2); lamp.position.set(0, 2.6, 1.2); e.scene.add(lamp);
  const cam = e.camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
  cam.position.set(0, 1.1, 1.9); cam.lookAt(0, 0.4, 0); cam.updateMatrixWorld();
  const F = await settledFrame(e);
  // 10 x 10 px around the middle of each cube's front face
  const faceMean = m => {
    const p = m.position.clone().add(new THREE.Vector3(0, 0, 0.4)).project(cam);
    const cx = Math.round((p.x + 1) / 2 * F.width), cy = Math.round((1 - p.y) / 2 * F.height);
    let s = 0;
    for (let y = cy - 5; y < cy + 5; y++) for (let x = cx - 5; x < cx + 5; x++) s += lum(F.data, (y * F.width + x) * 4);
    return s / 100;
  };
  const a = faceMean(plain), b = faceMean(coated);
  await e.dispose();
  const ratio = b / a;
  console.log(`clearcoat: plain ${a.toFixed(4)}  coated ${b.toFixed(4)}  coated / plain ${ratio.toFixed(3)}`);
  if (!(ratio >= 0.85 && ratio <= 1.15)) fails.push(`clearcoat: coated / plain ${ratio.toFixed(3)} outside 0.85 - 1.15 (above: the coat reflects the sky outside the sealed room)`);
}

await unlit();
await clearcoat();
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'ray-surface-light-check: ok');
process.exit(fails.length ? 1 : 0);
