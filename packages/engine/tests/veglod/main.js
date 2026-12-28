// Per-plant LOD (modules/vegetation/draw.js + lodFade.tsl.js), tests/specs/veglod.mjs. Trees whose far level is a recoloured copy of the mesh (red near,
// blue far, same silhouette), so a pixel's colour says which level drew it:
//   window.lodChunk()   two trees in one chunk, one near and one far of the switch distance: both levels draw at once, each tree its own
//   window.lodBand()    one tree at three distances: mesh below the band, a dither of both inside it, far level above it; no holes in the band
//   window.lodLeak()    chunks built and released again and again: the render objects three keeps must not pile up
//   window.terrainLeak()  the same for terrain tiles alone
//   window.lodCamera()  a second camera beside a plant the main camera sees from afar: it must still draw the far level
//   window.lodEdge()    band 0 leaves no hole at the switch distance; a species redefined without a far level keeps drawing its mesh
//   window.lodPerf()    draw calls and CPU per frame of a forest (reported, not checked)
//   ?view               the forest of lodPerf as a page for `threedog shot` 
import * as THREE from 'three';
import { createEngine, mergeColored } from '../../index.js';
import { terrain, vegetation } from '@threedog/kits/open-world';
import { stats } from '../../render/backend.js';

const Q = new URLSearchParams(location.search), W = Q.has('view') ? 960 : 320, H = Q.has('view') ? 540 : 200;
const read = c => { const x = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true });
  x.drawImage(c, 0, 0, W, H); return x.getImageData(0, 0, W, H).data; };
const treeOf = color => mergeColored([[new THREE.ConeGeometry(1.6, 5, 7).translate(0, 4.5, 0), color], [new THREE.CylinderGeometry(0.25, 0.3, 2, 6).translate(0, 1, 0), color]]);
const RED = 0xc8322a, BLUE = 0x2a3ac8;
/**
 * switch distance 40 m, band 16 m: mesh below 32, far level above 48. These metres hold on the reference lens (50 degrees, assetLod.js REF_FOV); the engine's
 * default camera is 55, where the switch sits at 40 / 1.116 m. So make() builds the engine with fov 50 and the test distances are the metres written here.
 */
const LOD = { lodDistance: 40, lodBand: 16 };

let n = 0;
async function make(defs, { viewDistance = 100, focus = [32, 0, 32], ready = [32, 32] } = {}) {
  const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
  canvas.style.cssText = `display:block;width:${W}px;height:${H}px`;   // the engine sizes its buffer from the CSS box: one canvas pixel per test pixel
  document.body.append(canvas);
  const e = createEngine({ canvas, renderer: 'webgpu', fov: 50, pixelRatio: 1, adaptiveResolution: false, antialias: false, ui: { loading: false }, urlState: false, saveKey: 'test-veglod-' + n++ });
  e.use(terrain({ height: () => 0, viewDistance }), vegetation());
  for (const [name, o] of Object.entries(defs)) e.vegetation.define(name, { wind: 0, castShadow: false, ...o });
  await e.start();
  e.dev.halt();
  e.view.focus.set(...focus);   // the stream follows the focus, the levels follow the camera: the tests move only the camera
  for (let i = 0; i < 200 && !e.terrain.readyAt?.({ x: ready[0], z: ready[1] }); i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
  for (let i = 0; i < 30; i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
  return e;
}
const look = (e, from, to) => { e.camera.position.set(...from); e.camera.lookAt(...to); e.camera.updateMatrixWorld(); };

/** one frame (colour tests by ratio: the sun's strength at the moment changes brightness, not hue): pixels where red clearly leads (the mesh), where blue clearly leads (the far level), their bounding columns, and how mixed they are */
function shot(e) {
  return frame(e);
}
function frame(e) {
  e.dev.step(1 / 60);
  const a = read(e.renderer.domElement), red = new Uint8Array(W * H), blue = new Uint8Array(W * H);
  let r = 0, b = 0, rx0 = W, rx1 = -1, bx0 = W, bx1 = -1;
  for (let i = 0; i < W * H; i++) {
    const R = a[i * 4], G = a[i * 4 + 1], B = a[i * 4 + 2], x = i % W;
    if (R > 24 && R > 1.6 * G && R > 1.6 * B) { red[i] = 1; r++; rx0 = Math.min(rx0, x); rx1 = Math.max(rx1, x); }
    else if (B > 24 && B > 1.6 * R && B > 1.6 * G) { blue[i] = 1; b++; bx0 = Math.min(bx0, x); bx1 = Math.max(bx1, x); }
  }
  // dither: the share of red pixels with a blue neighbour to the right or below (two halves of a split tree would have almost none)
  let mixed = 0;
  for (let i = 0; i < W * H - W - 1; i++) if (red[i] && (blue[i + 1] || blue[i + W])) mixed++;
  return { draws: stats(e.renderer).drawCalls, red: r, blue: b, redCols: [rx0, rx1], blueCols: [bx0, bx1], mixed: r ? mixed / r : 0, masks: hash(red) + ':' + hash(blue) };
}
const hash = u => { let h = 2166136261; for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 16777619); return (h >>> 0).toString(16); };

window.lodChunk = async () => {
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), ...LOD, positions: [[12, 28, 2.5], [56, 36, 2.5]] } });
  look(e, [0, 4, 32], [60, 5, 32]);
  const out = { ...shot(e) };
  const chunks = [...e.terrain.chunks.values()].filter(c => c.plants?.tree?.n);
  out.chunksWithTrees = chunks.length; out.treesInChunk = chunks[0]?.plants.tree.n;
  const rec = e.gfx.vegetation.meshes.get(chunks[0]);
  out.meshVisible = !!rec?.ims.tree?.visible; out.lowVisible = !!rec?.lows.tree?.visible;
  out.error = e.error ? String(e.error.message).slice(0, 300) : null;
  e.dispose();
  return out;
};

window.lodBand = async () => {
  const one = { positions: [[40, 32, 3]] };
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), ...LOD, ...one } });
  const ref = await make({ tree: { geometry: treeOf(RED), ...one } });   // the mesh alone: the silhouette the band must keep whole
  const out = {};
  // the camera 4 m up and 29 / 40 / 51 m (3D) from the tree: below the band (32), at its middle, above it (48)
  for (const [name, dist] of [['near', 29], ['mid', 40], ['far', 51]]) {
    const d = Math.sqrt(dist * dist - 16);
    look(e, [40 - d, 4, 32], [40, 5, 32]); look(ref, [40 - d, 4, 32], [40, 5, 32]);
    out[name] = shot(e); out[name].whole = shot(ref).red;
  }
  out.error = e.error ? String(e.error.message).slice(0, 300) : null;
  e.dispose(); ref.dispose();
  return out;
};

/** chunks of the trees built and released again and again: the render objects three keeps per drawn mesh must not pile up (a low-poly mesh left unreleased keeps its own, for good) */
window.lodLeak = async () => {
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), ...LOD, positions: [[12, 28, 2.5], [56, 36, 2.5]] } });
  look(e, [0, 4, 32], [60, 5, 32]);
  // the plants' own: terrain tiles keep theirs too (not this test's business)
  const objs = () => [...e.renderer._objects._renderObjects].filter(ro => ro.object.userData.species).length, treeChunks = () => [...e.terrain.chunks.values()].filter(c => c.plants?.tree?.n).length;
  const settle = async (want, at) => {
    e.view.focus.set(...at);
    for (let i = 0; i < 120 && !want(); i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
    for (let i = 0; i < 5; i++) frame(e);
  };
  const counts = [], built = [];
  for (let k = 0; k < 8; k++) {
    await settle(() => treeChunks() === 0, [3000, 0, 3000]);
    await settle(() => treeChunks() > 0 && !!e.terrain.readyAt?.({ x: 32, z: 32 }), [32, 0, 32]);
    const rec = e.gfx.vegetation.meshes.get([...e.terrain.chunks.values()].find(c => c.plants?.tree?.n));
    built.push(!!rec?.lows.tree);
    counts.push(objs());
  }
  const out = { counts, builtLow: built.every(Boolean), error: e.error ? String(e.error.message).slice(0, 300) : null };
  e.dispose();
  return out;
};

/** terrain chunks (no plants) built and released again and again: the render objects three keeps for tiles already released (not in the scene any more) must not pile up either */
window.terrainLeak = async () => {
  const e = await make({});
  look(e, [0, 4, 32], [60, 5, 32]);
  const inScene = o => { while (o && o !== e.scene) o = o.parent; return !!o; };
  const objs = () => [...e.renderer._objects._renderObjects].filter(ro => !inScene(ro.object) && ro.object.parent?.userData.budgetTag === 'terrain');   // render objects of tile meshes that left the scene (the page's few other detached meshes are not tiles)
  const settle = async (want, at) => {
    e.view.focus.set(...at);
    for (let i = 0; i < 120 && !want(); i++) { e.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
    for (let i = 0; i < 5; i++) frame(e);
  };
  const counts = [];
  for (let k = 0; k < 8; k++) {
    await settle(() => e.terrain.chunks.size === 0, [3000, 0, 3000]);
    await settle(() => !!e.terrain.readyAt?.({ x: 32, z: 32 }), [32, 0, 32]);
    const o = objs(); counts.push(o.length);
  }
  const out = { counts, tiles: e.gfx.terrain.meshes.size, error: e.error ? String(e.error.message).slice(0, 300) : null };
  e.dispose();
  return out;
};

/** a second camera (a probe, a reflection, a split screen) drawing the same scene from beside a tree the main camera sees from afar: the tree must still show the level the main camera chose */
window.lodCamera = async () => {
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), ...LOD, positions: [[40, 32, 3]] } });
  look(e, [-40, 4, 32], [40, 5, 32]);   // main camera 80 m away: the far level
  e.dev.step(1 / 60);
  const side = new THREE.PerspectiveCamera(60, W / H, 0.1, 500);
  side.position.set(40 - 14, 4, 32); side.lookAt(40, 5, 32); side.updateMatrixWorld();   // 14 m away: below the band, where the shader's own camera would drop the far level
  e.renderer.render(e.scene, side);
  const a = read(e.renderer.domElement);
  let red = 0, blue = 0;
  for (let i = 0; i < W * H; i++) { const R = a[i * 4], G = a[i * 4 + 1], B = a[i * 4 + 2]; if (R > 24 && R > 1.6 * G && R > 1.6 * B) red++; else if (B > 24 && B > 1.6 * R && B > 1.6 * G) blue++; }
  const out = { red, blue, error: e.error ? String(e.error.message).slice(0, 300) : null };
  e.dispose();
  return out;
};

/** split screen: the second render camera stands beside a tree the main camera sees from afar; drawn for that camera the tree is judged from its position (the mesh), where a camera that is not a render camera keeps the main camera's far level (lodCamera above) */
window.lodSplit = async () => {
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), ...LOD, positions: [[40, 32, 3]] } });
  look(e, [-40, 4, 32], [40, 5, 32]);
  const side = new THREE.PerspectiveCamera(60, W / H, 0.1, 500);
  side.position.set(40 - 14, 4, 32); side.lookAt(40, 5, 32); side.updateMatrixWorld();
  const real = e.cameras.renderCameras;
  e.cameras.renderCameras = () => [e.camera, side];
  e.dev.step(1 / 60);
  e.renderer.render(e.scene, side);
  const a = read(e.renderer.domElement);
  let red = 0, blue = 0;
  for (let i = 0; i < W * H; i++) { const R = a[i * 4], G = a[i * 4 + 1], B = a[i * 4 + 2]; if (R > 24 && R > 1.6 * G && R > 1.6 * B) red++; else if (B > 24 && B > 1.6 * R && B > 1.6 * G) blue++; }
  e.cameras.renderCameras = real;
  const out = { red, blue, error: e.error ? String(e.error.message).slice(0, 300) : null };
  e.dispose();
  return out;
};

/** a hard edge (band 0) leaves no hole at, nor either side of, the switch distance; a species redefined without its far level draws the mesh at any distance */
window.lodEdge = async () => {
  const one = { positions: [[40, 32, 3]] }, out = {};
  const e = await make({ tree: { geometry: treeOf(RED), lodGeometry: treeOf(BLUE), lodDistance: 40, lodBand: 0, ...one } });
  const at = dist => { const d = Math.sqrt(dist * dist - 16); look(e, [40 - d, 4, 32], [40, 5, 32]); return shot(e); };
  for (const dist of [39.9, 40, 40.1]) { const f = at(dist), k = 'd' + String(dist).replace('.', '_'); out[k] = f.red + f.blue; out[k + 'mixed'] = Math.min(f.red, f.blue); }
  e.vegetation.define('tree', { wind: 0, castShadow: false, geometry: treeOf(RED), ...one });   // no far level now
  for (let i = 0; i < 5; i++) e.dev.step(1 / 60);
  const f = at(60); out.redefined = { red: f.red, blue: f.blue };
  const rec = e.gfx.vegetation.meshes.get([...e.terrain.chunks.values()].find(c => c.plants?.tree?.n));
  out.lodLeft = rec.ims.tree.userData.lod !== undefined;
  out.error = e.error ? String(e.error.message).slice(0, 300) : null;
  e.dispose();
  return out;
};

/** a forest around the focus: pines with a low-poly level, oaks with cards */
const forest = () => ({
  pine: { geometry: treeOf(0x2f6b2a), lodGeometry: new THREE.ConeGeometry(1.6, 7, 4).translate(0, 3.5, 0), rule: { perChunk: 160, scale: [1.5, 2.5] }, lodDistance: 80, lodBand: 24 },
  oak: { geometry: treeOf(0x4a7a2e), impostor: true, rule: { perChunk: 160, scale: [1.5, 2.5] }, lodDistance: 80, lodBand: 24 },
});
const forestEngine = () => make(forest(), { viewDistance: 200, ready: [32, 100] });

window.lodPerf = async () => {
  const e = await forestEngine(), t = [];
  let draws = 0, frames = 0;
  for (let i = 0; i < 50; i++) {   // the camera walks 20 m: levels change as it goes
    const x = 20 + i * 0.4;
    look(e, [x, 4, 32], [x + 60, 6, 40]);
    const t0 = performance.now(); e.dev.step(1 / 60); t.push(performance.now() - t0);
    if (i >= 15) { draws += stats(e.renderer).drawCalls; frames++; }
  }
  t.splice(0, 15); t.sort((a, b) => a - b);
  const out = { draws: Math.round(draws / frames), stepMsMedian: +t[t.length >> 1].toFixed(2), stepMsMean: +(t.reduce((a, b) => a + b, 0) / t.length).toFixed(2) };
  // the share of it that is vegetation's own module work: the per-frame hooks of the draw part
  const D = e.gfx.vegetation, h = [];
  for (let i = 0; i < 100; i++) { D._camera.set(NaN, NaN, NaN); const t0 = performance.now(); D.updateLod?.(); D.updateCards(); h.push(performance.now() - t0); }
  h.sort((a, b) => a - b); out.hooksMsMedian = +h[h.length >> 1].toFixed(3);
  e.dispose();
  return out;
};

// the runner waits for window.engine: an empty one, or the forest for ?view
window.engine = Q.has('view') ? await forestEngine() : await make({});
if (Q.has('view')) look(window.engine, [32, 22, -10], [32, 3, 100]);
window.ready = true;
