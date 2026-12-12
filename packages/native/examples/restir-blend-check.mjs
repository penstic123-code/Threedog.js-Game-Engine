#!/usr/bin/env node
// Point and spot lights on blended (transparent) surfaces under ReSTIR. ReSTIR (src/restir.js) shades the G-buffer; a blended surface that writes no depth is not in it
// (lighting.js offGBuffer: its draw leaves depth and guides to the surface behind), so it keeps the two analytic roads: the per-light slot road (shadow casters) and the clustered road.
// Scene (tier high, ray path): no environment, no sun, black background. Four 1.2 m quads facing the camera, each with its own point light 0.5 m in front (range 1.2 m, so it reaches
// only its quad): half-transparent depthWrite off with a shadowless light (clustered road), the same with a shadow caster (slot road), half-transparent with depthWrite on, opaque.
// Measure: mean linear luminance over each quad's middle (quality.readLinear, fixed exposure 1) with restir 'off' (the roads light everything) and restir 'on'.
// Pass: each depthWrite-off transparent quad with ReSTIR on is within TOL of its reading with ReSTIR off (same lights, same road, only the frame's noise apart;
// before the fix they read 0.26 against 1.19); the opaque control is lit. Needs ray hardware; skips without.
// Usage: node examples/restir-blend-check.mjs
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 640, H = 160, TOL = 0.15;
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failed = true; };

// One quad per road; x positions far enough apart (1.2 m quads, lights with a 1.2 m range) that each light reaches only its own quad
const QUADS = [
  { x: -3.3, key: 'cluster', what: 'transparent, depthWrite off, shadowless light (clustered road)', transparent: true, depthWrite: false, shadow: false },
  { x: -1.1, key: 'slot', what: 'transparent, depthWrite off, shadow-casting light (slot road)', transparent: true, depthWrite: false, shadow: true },
  { x: 1.1, key: 'depth', what: 'transparent, depthWrite on (three\'s default), shadowless light', transparent: true, depthWrite: true, shadow: false },
  { x: 3.3, key: 'opaque', what: 'opaque control', transparent: false, depthWrite: true, shadow: false },
];

async function measure(restir) {
  const e = createEngine({ headless: true, width: W, height: H, lights: false, autoExposure: false, urlState: false,
    quality: { preset: 'high', rt: true, restir, log: false, exposure: { ev100: exposureToEv100(1) } } });
  for (const q of QUADS) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: q.transparent, opacity: q.transparent ? 0.5 : 1, depthWrite: q.depthWrite }));
    m.position.set(q.x, 0, 0); e.scene.add(m);
    const l = new THREE.PointLight(0xffffff, 2, 1.2, 2);
    l.position.set(q.x, 0, 0.5); l.castShadow = q.shadow; e.scene.add(l);
  }
  await e.start();
  if (!e.quality.caps?.rayQuery) { await e.dispose(); return null; }
  const cam = e.camera = new THREE.PerspectiveCamera(40, W / H, 0.1, 100);
  cam.position.set(0, 0, 7); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
  for (let i = 0; i < 40; i++) await e.dev.step(1 / 60);   // ReSTIR history and the denoiser settle
  e.quality.linearView(true);
  await e.dev.step(1 / 60); await e.dev.step(1 / 60);
  const L = await e.quality.readLinear();
  e.quality.linearView(false);
  const at = x => {
    const v = new THREE.Vector3(x, 0, 0).project(cam), cx = (v.x + 1) / 2 * L.width, cy = (1 - v.y) / 2 * L.height;
    let s = 0, k = 0;
    for (let y = Math.round(cy - 8); y < Math.round(cy + 8); y++) for (let px = Math.round(cx - 8); px < Math.round(cx + 8); px++) { s += lum(L.data, (y * L.width + px) * 4); k++; }
    return s / k;
  };
  const r = { restir: !!e.renderer.lighting?.restir };
  for (const q of QUADS) r[q.key] = at(q.x);
  await e.dispose();
  return r;
}

const off = await measure('off');
if (!off) { console.log('restir-blend-check: skip (no hardware ray queries)'); process.exit(0); }
const on = await measure('on');
const f = v => v.toFixed(4);
console.log(`high, ReSTIR off: ${QUADS.map(q => `${q.key} ${f(off[q.key])}`).join(', ')}`);
console.log(`high, ReSTIR on:  ${QUADS.map(q => `${q.key} ${f(on[q.key])}`).join(', ')}`);
check(!off.restir && on.restir, 'ReSTIR is active only in the second run');
const rel = k => Math.abs(on[k] - off[k]) / Math.max(off[k], 1e-9), pct = k => `${(rel(k) * 100).toFixed(1)} % apart`;
for (const q of QUADS.filter(q => q.transparent && !q.depthWrite)) check(off[q.key] > 0.05 && rel(q.key) <= TOL, `${q.what}: ReSTIR on ${f(on[q.key])} vs off ${f(off[q.key])} (${pct(q.key)}, bound ${TOL * 100} %)`);
// the opaque control only has to be lit: ReSTIR's point samples and the analytic roads differ by ~14 % on it (RTX 5060 Laptop), a gap of ReSTIR itself, not of this road split
check(on.opaque > 0.5 * off.opaque, `opaque control lit by ReSTIR: ${f(on.opaque)} vs ${f(off.opaque)} with the roads (${pct('opaque')})`);
// shortcut: a blended surface that writes depth owns its G-buffer pixel, so ReSTIR shades it as an opaque surface (its opacity ignored); reported, not asserted, until ReSTIR shades blended surfaces itself (material-side RIS)
console.log(`note ${QUADS[2].what}: ReSTIR on ${f(on.depth)} vs off ${f(off.depth)} (${pct('depth')}; shaded as opaque by ReSTIR, known limit)`);
process.exit(failed ? 1 : 0);
