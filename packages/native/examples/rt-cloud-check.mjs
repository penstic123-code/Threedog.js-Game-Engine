#!/usr/bin/env node
// The engine's cloud shadow (engine render/fx/cloudShadow.tsl.js, the 'clouds' patch on a material's direct sun) reaches the ray path's hits: a cloud-shaded
// ground seen in a mirror and as bounce light on a wall is as dark as the same ground seen directly. Before the fix the hits ignored it (records/ncloud):
// the mirror showed the ground at its clear-sky brightness (cloud / clear 0.999 against 0.323 seen directly) and the wall's bounce did not change (1.006).
//
// Scene: a grey matte ground (applyEffects: the built-in cloud term), a white wall facing away from the sun (lit by the ground's bounce only), a mirror
// (metal, roughness 0.02) turned to show sunlit ground, an emissive box, and a spot light on a patch of ground in the wall's sun shadow. Black sky,
// no environment, one sun. Measured: the frame as it goes into tone mapping (quality.linearView, fixed exposure 1), each region's mean, once with
// uCloudShadow 0 and once with DARK; regions are found per pixel by a CPU raycast through the same scene.
// uniform: full cover (uWeatherCloud 1) over a cloud far larger than the scene (uCloudShadowScale 1e-5): one cloud factor k everywhere.
//   Pass (rays): mirror cloud / clear within 0.05 of the ground's (the reflection is the ground's own radiance); wall within 0.12 of it (its light is the
//   sunlit ground's bounce, plus a little from the spot-lit patch, which no cloud touches). Both paths: the emissive box and the spot-lit patch keep their
//   light (cloud / clear >= 0.95): the cloud shadow takes only sunlight, which is why it is not a colour grade over the whole frame.
// pattern (rays only): half cover, clouds a few metres across and drifted off the origin. Each mirror pixel is paired with the screen pixel that shows the ground
//   point it reflects; pass: the mean |difference| of their cloud / clear ratios below 0.06 while the ratios across the pairs spread far wider (std >= 0.1),
//   so the hits use the screen's cloud at the same place (phase, scale and cover put in the same way), not only the same darkness.
// Usage: node examples/rt-cloud-check.mjs [--path rays|raster] [--out dir]   (rays skip without hardware ray queries; --out writes tone-mapped pictures)
import '../src/register.js';
import { startRays } from './ray-path.mjs';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { applyEffects } = await import('../../engine/render/materials.js');

const W = 480, H = 270, DARK = 0.7;
const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null;
const only = arg('--path'), outDir = arg('--out');
if (only !== null && !['raster', 'rays'].includes(only)) throw Error('expected --path raster or rays');
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
const fails = [];

function build(scene) {
  const add = (geo, mat, at, rot) => { const m = new THREE.Mesh(geo, mat); m.position.set(...at); if (rot) m.rotation.set(...rot); m.castShadow = m.receiveShadow = true; scene.add(m); return m; };
  const ground = add(new THREE.BoxGeometry(60, 0.2, 60), applyEffects(new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1 })), [0, -0.1, 0]);
  const wall = add(new THREE.BoxGeometry(10, 4, 0.2), new THREE.MeshStandardMaterial({ color: new THREE.Color(0.8, 0.8, 0.8), roughness: 1 }), [0, 2, -4]);
  const mirror = add(new THREE.BoxGeometry(2.2, 1.6, 0.05), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.02 }), [2.6, 1.2, 1.5], [0.2, -0.9, 0]);
  const glow = add(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 0.5, roughness: 1 }), [-3, 0.4, 2]);
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(-3, 10, -10); sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, near: 0.1, far: 60 });
  sun.shadow.mapSize.set(2048, 2048);
  // straight down onto ground in the wall's sun shadow; the cone (0.66 m at the ground) stays off the wall, so the wall's light is the bounce
  const spot = new THREE.SpotLight(0xffffff, 6, 0, 0.5, 0.2, 2);
  spot.position.set(-2, 1.2, -2.5); spot.target.position.set(-2, 0, -2.5);
  scene.add(sun, sun.target, spot, spot.target);
  return { ground, wall, mirror, glow, sun, spot };
}

// Per pixel (every second one), which region it shows: ground in sun, ground under the spot (in the wall's sun shadow), wall front, emissive box,
// mirror showing sunlit ground (with the screen pixel that shows the same ground point, when there is one)
function regions(cam, o) {
  const rc = new THREE.Raycaster(), sunDir = o.sun.position.clone().sub(o.sun.target.position).normalize();
  const solid = [o.ground, o.wall, o.mirror, o.glow];
  const hit = (from, dir) => { rc.set(from, dir); rc.near = 1e-3; rc.far = 1e3; return rc.intersectObjects(solid, false)[0] ?? null; };
  const sunlit = p => !hit(p.clone().addScaledVector(sunDir, 0.02), sunDir);
  const rayAt = (x, y) => new THREE.Vector3((2 * (x + 0.5)) / W - 1, 1 - (2 * (y + 0.5)) / H, 0.5).unproject(cam).sub(cam.position).normalize();
  const groundAt = (x, y) => { const a = hit(cam.position, rayAt(x, y)); return a && a.object === o.ground && a.face.normal.y > 0.9 ? a.point : null; };
  const R = { ground: [], spot: [], wall: [], glow: [], mirror: [], pairs: [] };
  const foot = new THREE.Vector3(o.spot.position.x, 0, o.spot.position.z);
  for (let y = 2; y < H - 2; y += 2) for (let x = 2; x < W - 2; x += 2) {
    const d = rayAt(x, y), a = hit(cam.position, d);
    if (!a) continue;
    const i = y * W + x, n = a.face.normal.clone().transformDirection(a.object.matrixWorld);
    if (a.object === o.ground && n.y > 0.9) {
      if (sunlit(a.point)) R.ground.push(i);
      else if (a.point.distanceTo(foot) < 0.4) R.spot.push(i);
    } else if (a.object === o.wall && n.z > 0.9 && a.point.y > 0.5) R.wall.push(i);
    else if (a.object === o.glow) R.glow.push(i);
    else if (a.object === o.mirror && n.dot(d) < 0) {
      const b = hit(a.point.clone().addScaledVector(n, 0.01), d.clone().reflect(n));
      if (!(b && b.object === o.ground && b.point.distanceTo(a.point) > 0.5 && sunlit(b.point))) continue;
      R.mirror.push(i);
      const q = b.point.clone().project(cam), qx = Math.round((q.x + 1) / 2 * W - 0.5), qy = Math.round((1 - q.y) / 2 * H - 0.5);
      const g = qx > 1 && qx < W - 2 && qy > 1 && qy < H - 2 ? groundAt(qx, qy) : null;
      if (g && g.distanceTo(b.point) < 0.05) R.pairs.push([i, qy * W + qx]);
    }
  }
  return R;
}

async function frame(e) {
  for (let i = 0; i < 64; i++) await e.dev.step(1 / 60);   // the ray path's temporal accumulation settles
  e.quality.linearView(true);
  await e.dev.step(1 / 60); await e.dev.step(1 / 60);
  const L = await e.quality.readLinear();
  e.quality.linearView(false);
  return L;
}
const mean = (L, list) => { let s = 0; for (const i of list) s += lum(L.data, i * 4); return s / list.length; };
async function png(L, file) {
  const sharp = (await import('sharp')).default, px = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) for (let c = 0; c < 3; c++) { const v = L.data[i * 4 + c]; px[i * 3 + c] = Math.round(255 * Math.min(1, Math.max(0, v / (1 + v)) ** (1 / 2.2))); }
  await sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toFile(file);
}

async function run(path, kase) {
  const rt = path === 'rays', name = `${path} ${kase}`;
  const e = createEngine({ tools: true, headless: true, width: W, height: H, autoExposure: false, urlState: false, lights: false,
    quality: { preset: 'high', rt, log: false, exposure: { ev100: exposureToEv100(1) } } });
  let A, B, R, gi;
  try {
    const o = build(e.scene);
    if (rt) {
      if (!await startRays(e)) return false;
    } else await e.start();
    if (e.quality.caps.path !== path) throw Error('unexpected cloud shadow path');
    e.scene.environment = null; e.scene.background = new THREE.Color(0, 0, 0);
    const U = e.gfx.uniforms;
    if (kase === 'uniform') { U.uWeatherCloud.value = 1; U.uCloudShadowScale.value = 1e-5; }
    else { U.uWeatherCloud.value = 0.5; U.uCloudShadowScale.value = 0.35; U.uCloudShadowSpeed.value.set(0, 0); U.uCloudShadowPhase.value.set(3.7, 1.3); }
    const cam = e.camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 200);
    cam.position.set(0, 2.2, 7); cam.lookAt(0, 0.6, -1); cam.updateMatrixWorld();
    e.scene.updateMatrixWorld(true);
    R = regions(cam, o);
    U.uCloudShadow.value = 0;
    A = await frame(e);
    U.uCloudShadow.value = DARK;
    B = await frame(e);
    gi = e.renderer.engineGI?.perPixel ? 'per-pixel GI' : 'no engine GI';
    if (outDir) { await png(A, `${outDir}/${path}-${kase}-clear.png`); await png(B, `${outDir}/${path}-${kase}-cloud.png`); }
  } finally { await e.dispose(); }
  const ratio = list => mean(B, list) / mean(A, list);
  console.log(`${name} (${gi}):`);
  const r = {};
  for (const k of ['ground', 'mirror', 'wall', 'spot', 'glow']) {
    r[k] = ratio(R[k]);
    console.log(`  ${k.padEnd(7)} px ${String(R[k].length).padStart(5)}  clear ${mean(A, R[k]).toFixed(4)}  cloud ${mean(B, R[k]).toFixed(4)}  cloud/clear ${r[k].toFixed(3)}`);
  }
  for (const k of ['spot', 'glow']) if (!(r[k] >= 0.95)) fails.push(`${name}: ${k} cloud / clear ${r[k].toFixed(3)} < 0.95 (the cloud shadow must take only sunlight)`);
  if (!(r.ground >= 0 && r.ground < 1)) fails.push(name + ': cloud did not darken the sunlit ground');
  if (!rt) return;
  if (kase === 'uniform') {
    if (!(Math.abs(r.mirror - r.ground) <= 0.05)) fails.push(`${name}: mirror cloud / clear ${r.mirror.toFixed(3)} not within 0.05 of the ground's ${r.ground.toFixed(3)} (the reflection misses the cloud shadow)`);
    if (!(Math.abs(r.wall - r.ground) <= 0.12)) fails.push(`${name}: wall cloud / clear ${r.wall.toFixed(3)} not within 0.12 of the ground's ${r.ground.toFixed(3)} (the bounce misses the cloud shadow)`);
    return;
  }
  // per pair: the mirror pixel's ratio against the ratio of the pixel showing the same ground point
  const pr = i => lum(B.data, i * 4) / Math.max(lum(A.data, i * 4), 1e-6);
  let diff = 0, s = 0, s2 = 0;
  for (const [m, g] of R.pairs) { const a = pr(m), b = pr(g); diff += Math.abs(a - b); s += b; s2 += b * b; }
  const n = R.pairs.length, md = diff / n, std = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
  console.log(`  pairs ${n}: mean |mirror - ground| ratio ${md.toFixed(3)}, ground ratio spread (std) ${std.toFixed(3)}`);
  if (!(n >= 200)) fails.push(`${name}: only ${n} mirror / ground pairs (scene changed?)`);
  else if (!(md < 0.06 && std >= 0.1)) fails.push(`${name}: mirror vs ground cloud / clear per pair differ by ${md.toFixed(3)} (spread ${std.toFixed(3)}); the hits' cloud is not the screen's at the same place`);
}

for (const p of ['raster', 'rays']) if (!only || only === p) {
  if (await run(p, 'uniform') === false) {
    if (only) process.exit(77);
    continue;
  }
  if (p === 'rays' && await run(p, 'pattern') === false) throw Error('lost ray support between cloud cases');
}
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'rt-cloud-check: ok');
process.exit(fails.length ? 1 : 0);
