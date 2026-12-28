// Impostor cards (vegetation.define({ impostor }), docs/plans/done/2026-11-09-impostors.md), tests/specs/impostor.mjs. Two WebGPU engines plant the same
// red trees on flat ground; one draws them as meshes everywhere, the other as baked cards beyond lodDistance 20. The camera stands in ring 0 and
// looks over the far rings, so what it sees of the trees is the far drawing: draws, tree pixels and their colour are compared, then every far
// tree is felled on the card engine and its cards must go.
import * as THREE from 'three';
import { createEngine, mergeColored } from '../../index.js';
import { terrain, vegetation } from '@threedog/kits/open-world';
import { stats } from '../../render/backend.js';
import { materialPatches } from '../../render/patches.js';
import { bake } from '../../render/impostor.tsl.js';

const W = 320, H = 200;
const read = c => { const x = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true });
  x.drawImage(c, 0, 0, W, H); return x.getImageData(0, 0, W, H).data; };

async function make(impostor) {
  const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
  document.body.append(canvas);
  const e = createEngine({ canvas, renderer: 'webgpu', pixelRatio: 1, adaptiveResolution: false, antialias: false, ao: false, ui: { loading: false }, urlState: false, saveKey: 'test-impostor-' + impostor });
  e.use(terrain({ height: () => 0, viewDistance: 100 }), vegetation());
  // a trunk and a crown: two parts, as a real tree (the mesh draws a group each); red so tree pixels are easy to tell from the ground
  const crown = new THREE.ConeGeometry(1.6, 5, 7).translate(0, 4.5, 0), trunk = new THREE.CylinderGeometry(0.25, 0.3, 2, 6).translate(0, 1, 0);
  e.vegetation.define('tree', { geometry: mergeColored([[crown, 0xc8322a], [trunk, 0x8a3a24]]), wind: 0, lodDistance: 20, lodBand: 8, castShadow: false, rule: { perChunk: 40, scale: [0.9, 1.3] },
    densityMap: (x, z) => (x >= 0 && x < 64 && z >= 0 && z < 64 ? 0 : 1),   // none in the chunk the camera stands in: every tree it sees is a far one
    ...(impostor && { impostor }) });
  await e.start();
  e.dev.halt();
  // stand in the middle of chunk (0, 0), look along +x over the far chunks
  e.view.focus.set(32, 0, 32);
  for (let i = 0; i < 200 && !e.terrain.readyAt?.({ x: 160, z: 32 }); i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
  for (let i = 0; i < 30; i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
  e.camera.position.set(4, 7, 32); e.camera.lookAt(120, 2, 32);
  if (new URLSearchParams(location.search).has('close')) { e.camera.position.set(88, 5, 20); e.camera.lookAt(110, 3, 30); }   // rings follow the focus, not the camera: a close look at far cards
  e.camera.updateMatrixWorld();
  return e;
}

/** one frame: draw calls and the tree pixels (red clearly above green and blue), their count and mean colour */
function shot(e) {
  e.dev.step(1 / 60);
  const draws = stats(e.renderer).drawCalls, a = read(e.renderer.domElement);
  let n = 0, r = 0, g = 0, b = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] > a[i + 1] + 40 && a[i] > a[i + 2] + 40) { n++; r += a[i]; g += a[i + 1]; b += a[i + 2]; }
  return { draws, trees: n, color: n ? [r / n, g / n, b / n].map(Math.round) : null };
}

window.singleView = async () => {
  const e = await make({ views: 1 });
  try {
    const I = e.gfx.vegetation.kind('tree').impostor;
    return { ...shot(e), views: I.bake.views, array: !!I.bake.albedo.isArrayTexture, count: I.mesh.geometry.instanceCount };
  } finally { e.dispose(); }
};

window.impostorCards = async () => {
  const mesh = meshEngine, card = await make(true);
  const out = { mesh: shot(mesh), card: shot(card), errors: [] };
  const k = card.gfx.vegetation.kind('tree'), I = k?.impostor;
  out.cardMesh = { made: !!I?.mesh, count: I?.mesh?.geometry.instanceCount ?? 0, layers: I?.bake?.albedo.image.depth ?? 0 };
  // rings: how many chunks are past the switch distance, so the far drawing really is what the camera sees
  out.far = [...card.terrain.chunks.values()].filter(c => c.ring > 0 && c.plants?.tree).length;
  // fell every far tree: the cards must go with them (zero-scale slots, count unchanged)
  for (const c of card.terrain.chunks.values()) {
    if (!(c.ring > 0) || !c.plants?.tree) continue;
    for (const id of c.plants.tree.ids) card.vegetation.cut('tree', c.cx, c.cz, id);
  }
  card.dev.step(1 / 60);
  out.felled = shot(card);
  out.felledCount = I?.mesh?.geometry.instanceCount ?? 0;
  // a species' own material is patched in place (wind, season): the bake reads an unpatched copy, the drawn far mesh keeps its patches
  const own = new THREE.MeshLambertMaterial({ vertexColors: true });
  card.vegetation.define('bush', { geometry: new THREE.BoxGeometry(1, 1, 1), material: own, wind: 0.05, impostor: true, rule: { perChunk: 1 } });
  out.bakeSource = { drawn: materialPatches(own), baked: materialPatches(card.gfx.vegetation.kind('bush').impostor.src.material) };
  // bad impostor values (content data can carry them) throw instead of sizing a render target
  out.refused = [{ views: 0 }, { views: NaN }, { size: 1e5 }, 'yes', { views: 2.5 }].map(v => {
    try { card.vegetation.define('bad', { geometry: new THREE.BoxGeometry(1, 1, 1), impostor: v }); return false; } catch { return true; }
  });
  out.errors = [mesh.error, card.error].filter(Boolean).map(x => String(x.message).slice(0, 300));
  mesh.dispose(); card.dispose();
  return out;
};

// ---- where the card goes darker than the mesh: three separate readings (docs/plans/native/2026-12-11-hard-items-design.md H9b) ----
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);

/** A: the baked albedo layers of a one-colour model, read back: mean colour of the covered texels (alpha > 0.5) over the material colour in the layer's own (linear) space */
async function albedoReading(e) {
  const color = new THREE.Color(0xc8322a);   // sRGB hex -> linear working colour, which is what an 8-bit non-colour-space target holds
  const src = { geometry: new THREE.ConeGeometry(1.6, 5, 7).translate(0, 2.5, 0), material: new THREE.MeshLambertMaterial({ color }) };
  const b = bake(e.renderer, src, { views: 8, size: 128 });
  const rt = b.albedo.renderTarget, out = [];
  for (let layer = 0; layer < 8; layer++) {
    const { data: a } = await e.dev.pixels(rt, { layer });
    let n = 0; const s = [0, 0, 0];
    for (let i = 0; i < a.length; i += 4) if (a[i + 3] > 127) { n++; s[0] += a[i]; s[1] += a[i + 1]; s[2] += a[i + 2]; }
    out.push(n ? [s[0] / n / 255 / color.r, s[1] / n / 255 / color.g, s[2] / n / 255 / color.b].map(v => +v.toFixed(4)) : null);
  }
  b.dispose();
  return { expected: [color.r, color.g, color.b].map(v => +v.toFixed(4)), perLayerRatio: out };
}

/** only the lights that pass `keep` shine (intensity 0 for the rest: a light's visibility flag is not always re-read by an already compiled material); returns what to put back */
function lightsOnly(e, keep) {
  const off = [];
  e.scene.traverse(o => { if (o.isLight && o.intensity > 0 && !keep(o)) { off.push([o, o.intensity]); o.intensity = 0; } });
  return () => off.forEach(([o, v]) => { o.intensity = v; });
}

/** mean linear luminance of the tree pixels over a few frames of one engine (tonemapping and exposure are the same for both engines) */
function treeLum(e) {
  let n = 0, l = 0; const c = [0, 0, 0];
  for (let f = 0; f < 3; f++) {
    e.dev.step(1 / 60);
    const a = read(e.renderer.domElement);
    for (let i = 0; i < a.length; i += 4) if (a[i] > a[i + 1] + 40 && a[i] > a[i + 2] + 40) { n++; l += lum([a[i], a[i + 1], a[i + 2]]); c[0] += a[i]; c[1] += a[i + 1]; c[2] += a[i + 2]; }
  }
  return { n: n / 3, lum: n ? l / n : 0, rgb: c.map(v => Math.round(v / (n || 1))) };
}

window.impostorMeasure = async () => {
  const mesh = meshEngine, card = await make(true), out = { lights: [] };
  card.scene.traverse(o => { if (o.isLight) out.lights.push(o.type); });
  out.A = await albedoReading(card);
  // This is the bake performed during startup, before any animation frame. The isolated bake above runs later.
  const { data } = await card.dev.pixels(card.gfx.vegetation.kind('tree').impostor.bake.albedo.renderTarget, { layer: 0 });
  let peak = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 127) peak = Math.max(peak, data[i]);
  out.startupRed = peak / 255;
  const ratio = (m, c) => ({ mesh: m, card: c, ratio: +(c.lum / m.lum).toFixed(4) });
  const under = async (keep, extra) => {
    const back = [lightsOnly(mesh, keep), lightsOnly(card, keep)], add = extra?.();
    await new Promise(r => setTimeout(r, 100));
    const r = ratio(treeLum(mesh), treeLum(card)); add?.(); back.forEach(f => f()); return r;
  };
  // no light at all: whatever is left on the mesh is light that does not come from a light object (scene.environment's fill); a card without it is black
  out.noLights = await under(() => false);
  // surface colour alone: one white ambient light of intensity PI makes the diffuse term equal the albedo, so what is left between card and mesh is view choice, mip and coverage
  out.ambientPI = await under(() => false, () => { const l = [mesh, card].map(e => { const a = new THREE.AmbientLight(0xffffff, Math.PI); e.scene.add(a); return a; }); return () => l.forEach(a => a.removeFromParent()); });
  out.sunOnly = await under(l => l.isDirectionalLight);
  out.skyOnly = await under(l => !l.isDirectionalLight);
  out.all = await under(() => true);
  out.errors = [mesh.error, card.error].filter(Boolean).map(x => String(x.message).slice(0, 300));
  mesh.dispose(); card.dispose();
  return out;
};
// the test runner waits for window.engine: the mesh engine is made at load
// (?card: the card engine instead, to look at with threedog shot /tests/impostor/index.html?card)
const meshEngine = window.engine = await make(new URLSearchParams(location.search).has('card'));
window.ready = true;
