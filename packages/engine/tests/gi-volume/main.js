// GI volume page (tests/specs/gi-volume.mjs): a closed box room (8 x 3 x 6 m inside, 0.2 m walls, a window in the +x wall) on a sunlit ground, the engine's
// default picture otherwise. giRun() measures the inside on clay frames before and after engine.gfx.gi.add({ kind: 'volume', fit: room }): floor deep in the room
// against floor beside the window (both in shade), the ceiling, and engine.dev.inspect.gi() (indoor ratio, ceiling blotch, wall-foot leak, the suggested box).
import * as THREE from 'three/webgpu';
import { createEngine } from '../../index.js';
import { readLayer, countedTextureBytes, programCount } from '../../render/backend.js';
import { coveredAt, decodeW, EPS, TEXELS_PER_SPACING } from '../../render/giCover.js';
import { coverShareAt } from '../../render/giCoverRead.js';
import { slotPlace } from '../../render/giPool.js';
import { brickBox } from '../../render/giBricks.js';
import { heightField, skyShareAt } from '../../render/heightField.js';
import { coverRingCheck } from './coverRingCheck.js';
import { solidCountCheck } from './solidCountCheck.js';
import { coverShareCheck } from './coverShareCheck.js';
import { visSubsetCheck } from './visSubsetCheck.js';
import { relocateFlushCheck } from './relocateFlushCheck.js';

// ?webgl2: the same page on WebGPURenderer's WebGL2 backend (the thin-wall spec runs on both: probe visibility is one algorithm on every backend)
const canvas = document.getElementById('view');
const renderer = new URLSearchParams(location.search).has('webgl2') ? new THREE.WebGPURenderer({ canvas, forceWebGL: true }) : undefined;
// a game-supplied renderer keeps the game's settings: shadows on as the engine's own renderer has them (the sun must not shine through the roof)
if (renderer) renderer.shadowMap.enabled = true;
const engine = window.engine = createEngine({ canvas, renderer, pixelRatio: 1, adaptiveResolution: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-gi-volume', urlState: false });
// 这一页量的是游戏放的体积（盒子房的 pt 夹具、薄墙、池的读回）：关掉自动铺，"before" 才是没有 GI 的样子。自动铺另有旅馆大厅页与 giCover.js 的 Node 测试
engine.gfx.gi.set({ auto: false });
const params = new URLSearchParams(location.search);
// ?early: a volume added before start() (the room's box), so the startup compile must already see the GI light (render/gi.js _beforeCompile)
// a lit mesh is there too, so the startup compile builds a lit program for the scene's light set. It is made like the room's boxes (same material kind and
// settings, casting and receiving shadows), so the programs the startup compile builds for the bake are the ones the room built after start needs
// ?autoearly: auto GI on before start() and the same lit mesh, no volume: the pool and its light are built for the startup compile with no brick yet, so the
// capture draws that compile builds are the ones the first bake after start (a volume added after ready) draws again
if (params.has('autoearly')) {
  engine.gfx.gi.set({ auto: true });
  engine.scene.add(Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 })), { name: 'early-lit', castShadow: true, receiveShadow: true }));
}
if (params.has('early')) {
  engine.gfx.gi.add({ kind: 'volume', name: 'early', box: { min: [-4, 0, -3], max: [4, 3, 3] } });
  engine.scene.add(Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 })), { name: 'early-lit', castShadow: true, receiveShadow: true }));
}
// ?autoempty: auto GI on before start() and no static caster in the scene: nothing to lay bricks under, so the startup compile builds no pool and the loading
// wait on gi:auto is over at once (render/giLayout.js _needsPool); the room added after start is the first caster and brings the pool the late way (giFrame.js _frame)
const autoEmpty = params.has('autoempty');
let autoDone = false;
if (autoEmpty) { engine.gfx.gi.set({ auto: true }); engine.gfx.gi.autoReady.then(() => { autoDone = true; }); }
await engine.start();
// without a volume before start the startup compile adds nothing for GI: no pool, no light, no brick storage (render/gi.js _beforeCompile)
window.atReady = { pool: !!engine.gfx.gi.pool, light: !!engine.gfx.gi.light,
  ...(autoEmpty ? { autoDone, standInSun: !!engine.gfx.gi._sun, noPool: engine.describe().render.gi.noPool ?? null, compileMs: engine.dev.startup.compileMs, loading: engine.loading.view().pending } : {}) };
engine.dev.halt();

const mat = new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 });
const box = (name, sx, sy, sz, x, y, z, parent) => { const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat); m.name = name; m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };
const room = new THREE.Group(); room.name = 'room';
// inside x -4..4, y 0..3, z -3..3; walls 0.2 thick outside that; the +x wall has a window z -0.75..0.75, y 1..2.2
box('floor', 8.4, 0.2, 6.4, 0, -0.1, 0, room); box('ceiling', 8.4, 0.2, 6.4, 0, 3.1, 0, room);
box('wallW', 0.2, 3, 6.4, -4.1, 1.5, 0, room); box('wallN', 8, 3, 0.2, 0, 1.5, -3.1, room); box('wallS', 8, 3, 0.2, 0, 1.5, 3.1, room);
box('wallE1', 0.2, 3, 2.25, 4.1, 1.5, -1.875, room); box('wallE2', 0.2, 3, 2.25, 4.1, 1.5, 1.875, room);
box('wallE3', 0.2, 1, 1.5, 4.1, 0.5, 0, room); box('wallE4', 0.2, 0.8, 1.5, 4.1, 2.6, 0, room);
engine.scene.add(room);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), mat); ground.position.y = -0.21; ground.receiveShadow = true; ground.name = 'ground';
engine.scene.add(ground);
// the sun from +x, 35 degrees up: a patch on the floor inside the window
const sun = engine.gfx.lights.sun;
if (sun) { sun.target.position.set(2.5, 0, 0); sun.position.set(2.5 + 40 * Math.cos(0.61), 40 * Math.sin(0.61), 0); sun.target.updateMatrixWorld(); sun.updateMatrixWorld(); }
const cam = engine.camera;
cam.position.set(-3.6, 1.7, 2.6); cam.lookAt(3, 0.8, -2); cam.fov = 75; cam.updateProjectionMatrix(); cam.updateMatrixWorld();

// clay luminance at world points, linear, no post (the same frame inspect gi reads). clay: false reads the scene's own materials; camera: another view; sunOff: the sun at 0 for this frame
const W = 192, H = 108, rt = new THREE.RenderTarget(W, H, { type: THREE.FloatType });
async function points(list, { clay = true, camera = cam, sunOff = false } = {}) {
  const r = engine.renderer, over = clay ? new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 }) : null, keep = r.toneMapping, sunWas = sun?.intensity ?? 0;
  if (sun && sunOff) sun.intensity = 0;
  // engine.gfx.renderOnce, not renderer.render: each call is a node frame of its own. three writes a light's colour x intensity once per node frame, so a plain
  // render() in the same frame as the last read drew a lamp (or the sun of sunOff) switched between the two reads with the earlier intensity
  const view = camera === cam ? cam.clone() : camera;   // not the engine camera itself: renderOnce draws that one through the post chain, tone mapped
  engine.scene.overrideMaterial = over; r.toneMapping = THREE.NoToneMapping; engine.gfx.renderOnce(rt, view); r.toneMapping = keep; engine.scene.overrideMaterial = null;
  if (sun) sun.intensity = sunWas;
  const px = new Float32Array(await r.readRenderTargetPixelsAsync(rt, 0, 0, W, H)); over?.dispose();
  const out = {};
  for (const [name, p] of Object.entries(list)) {
    const v = new THREE.Vector3(...p).project(camera), x = Math.round((v.x * 0.5 + 0.5) * (W - 1));
    // rows: try both orders and keep the one whose pixel is drawn (a readback is top-first on WebGPU, bottom-first on WebGL2); the page checks by a known point
    const yb = Math.round((v.y * 0.5 + 0.5) * (H - 1)), y = engine.renderer.backend.isWebGPUBackend ? H - 1 - yb : yb, i = (y * W + x) * 4;
    out[name] = +(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]).toFixed(4);
  }
  return out;
}
const PTS = { deep: [-3.5, 0.01, -2.5], window: [3.6, 0.01, 0], patch: [1.7, 0.01, 0], side: [3.6, 0.01, -2.2], ceiling: [0, 2.99, 0], wallFoot: [-1, 0.1, -2.99], wallMid: [-1, 1.2, -2.99] };
const settle = async () => { for (let i = 0; i < 4; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };

window.giRun = async () => {
  await settle();
  const before = { points: await points(PTS), inspect: (await engine.dev.inspect.gi()).data };
  const t0 = performance.now(), h = engine.gfx.gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  const ms = performance.now() - t0;
  // the last passes fade in over render/gi.js BLEND_S (6 time constants = 2.4 s): measure the converged light, not the blend
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const after = { points: await points(PTS), inspect: (await engine.dev.inspect.gi()).data, text: (await engine.dev.inspect.gi()).text };
  const info = h.info(), describe = engine.describe().render.gi;
  h.set({ bounce: 0 }); await settle();
  const zero = await points(PTS);
  h.remove(); await settle();
  const removed = { points: await points(PTS), poolUsed: engine.describe().render.gi.pool?.used, volumes: engine.describe().render.gi.volumes.length };
  let refused = null;
  try { engine.gfx.gi.add({ kind: 'volume' }); } catch (err) { refused = err.code; }
  return { box: h.box, info, ms: Math.round(ms), describe: { method: describe.method, volumes: describe.volumes.map(v => v.name) }, before, after, zero, removed, refused, backend: engine.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// thin wall: the room's bricks are laid on the world grid, so their outer probe planes sit outside the walls (high tier: probes at z = -3.5, 0.3 m beyond the north
// wall's outer face, and at -2.5 inside), and the floor and wall foot at z = -2.95 take about half their trilinear weight from the outside plane. A glowing strip on the
// ground just outside the north wall (hidden in every other run) lights those outside probes many times brighter than anything inside, and the room sees none of it
// (it lies behind the wall plane, out of sight of the window). The same volume is baked with the strip off and on: with probe visibility the outside probes cannot
// see the inside points and the inside does not change; without it the strip's light leaks through the wall. passes' mean (all probes of the bricks) shows the
// strip did light the outside probes, so a passing inside is visibility at work, not a strip too dim to matter.
const strip = new THREE.Mesh(new THREE.PlaneGeometry(7.5, 1.3).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0, emissive: 0xffffff, emissiveIntensity: 20 }));
strip.position.set(-0.25, -0.19, -3.9); strip.name = 'glowStrip'; strip.visible = false;
engine.scene.add(strip);
window.leakRun = async () => {
  const P = { foot: [-1, 0.1, -2.99], mid: [-1, 1.2, -2.99], floor: [-1, 0.01, -2.95], floor2: [1, 0.01, -2.95] };
  const bake = async glow => {
    strip.visible = glow;
    const t0 = performance.now(), h = engine.gfx.gi.add({ kind: 'volume', name: 'leak', fit: room });
    for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
    const ms = Math.round(performance.now() - t0);
    for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
    await settle();
    const p = await points(P), { state, bricks, inactive, relocated, bakes, lastBakeMs, lastVisMs, passes } = h.info();
    // the probe plane outside the north wall (grid z beyond the wall's outer face -3.2, across the wall's span): where each of them ended up after relocation and
    // snapping (render/giSnap.js): indoors (active, in front of the inner face -3), still outside and active (the reader would take the strip's light from it), or inactive
    const row = { probes: 0, indoors: 0, outside: 0, inactive: 0 }, N = 5;
    for (const b of engine.gfx.gi.bricks.values()) for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
      const g = [ix, iy, iz].map((v, a) => b.origin[a] + v * b.s);
      if (!(g[2] < -3.2 && g[2] > -3.2 - b.s && g[0] > -4.2 && g[0] < 4.2 && g[1] > -0.2 && g[1] < 3.2)) continue;
      const k = (ix + iz * N + iy * N * N) * 4, z = g[2] + b.offsets[k + 2];
      row.probes++;
      if (decodeW(b.offsets[k + 3]).inactive) row.inactive++; else if (z > -3) row.indoors++; else row.outside++;
    }
    h.remove(); strip.visible = false; await settle();
    return { p, row, info: { state, bricks, inactive, relocated, bakes, ms, lastBakeMs, lastVisMs, mean: passes.at(-1)?.mean } };
  };
  await settle();
  const dark = await bake(false);
  const glow = await bake(true);
  return { dark, glow, backend: engine.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// pool readback: every brick of the fitted volume, the numbers the CPU holds against the same slot read back from the GPU pools. The CPU side is what the bake read
// (readGrid of the capture grid, probes in syncFaces' order ((iz * 5 + iy) * 5 + ix) x 27) and what relocation wrote (offsets, three's bake order); the GPU side is where
// giPool.js put them (copyBake, upload, copyDepth, writeOffsets at slotPlace). A wrong slot address or block order shows here as a mismatch, not as a dim room.
window.poolRun = async () => {
  const gi = engine.gfx.gi, h = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  // compare a still pool: no batch in flight (a finishing batch rewrites the neighbours' shared faces on the CPU, uploaded the frame after), no refine pass still to run
  // (render/gi.js: after the bounce passes converge each brick takes K - 1 more captures and writes the mean back to both pools), nothing fading or waiting to upload
  const still = () => !gi.job && [...gi.bricks.values()].every(b => b.pending === 0 && !b.refine && b.faded < 0 && !b.dirty);
  for (let i = 0; i < 3000 && !still(); i++) { engine.dev.step(1 / 60); if (i % 20 === 0) await new Promise(requestAnimationFrame); }
  await settle();
  const r = engine.renderer, pool = gi.pool, L = pool.layout, N = 5, SHN = 27, zSub = N * L.sz, { fromHalfFloat, toHalfFloat } = THREE.DataUtils,
    // the half rounding the upload uses (giPool.js upload: Float16Array where the browser has it, round to nearest even; else three's toHalfFloat): the refine mean m is a float32 average, not a half
    F16 = /** @type {any} */ (globalThis).Float16Array, h1 = F16 && new F16(1), toHalf = v => (h1 ? (h1[0] = v, h1[0]) : fromHalfFloat(toHalfFloat(v)));
  // rows as the shaders count them on both backends (readLayer); RGBA16F comes back as half bits (Uint16Array), RGBA32F as floats; rows may be padded (WebGPU)
  const read = async (rt, x, y, w, hh, layer) => { const px = await readLayer(r, rt, w, hh, layer, x, y); return { px, stride: px.length / hh }; };
  const out = [];
  for (const b of gi.bricks.values()) {
    if (b.slot < 0) continue;
    const at = slotPlace(L, b.slot);
    let show = 0, bake = 0, interior = 0, off = 0;
    for (let t = 0; t < 7; t++) for (let iz = 0; iz < N; iz++) {
      const [s, k] = await Promise.all([read(pool.sh.show, at.x, at.y, N, N, t * zSub + at.z + iz), read(pool.sh.bake, at.x, at.y, N, N, t * zSub + at.z + iz)]);
      for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) for (let c = 0; c < 4; c++) {
        const j = t * 4 + c; if (j >= SHN) continue;
        const p = ((iz * N + iy) * N + ix) * SHN + j, g = q => fromHalfFloat(q.px[iy * q.stride + ix * 4 + c]);
        show = Math.max(show, Math.abs(g(s) - toHalf(b.shown[p])));   // the upload rounds to half the same way (Float16Array or toHalfFloat)
        // the bake pool holds the last capture as it came off the GPU (half floats already), or the refine mean m written back through the same half rounding as the display
        // upload; the CPU target has its face probes rewritten by the neighbours (syncFaces), so compare the inside
        if (ix > 0 && iy > 0 && iz > 0 && ix < N - 1 && iy < N - 1 && iz < N - 1) { bake = Math.max(bake, Math.abs(g(k) - toHalf(b.target[p]))); interior++; }
      }
    }
    // 池里的偏移 = gi.js _poolOffsets：不采的探针（体积盒外扩一个间距以外的、上次没采到的）标停用，读者跳过；CPU 的 b.offsets 保留真分层，所以拿它算出的那份比
    const o = await read(pool.offset, at.ox * N * N, at.oy * N, N * N, N, 0), want = gi._poolOffsets(b);
    for (let pz = 0; pz < N; pz++) for (let x = 0; x < N * N; x++) {
      const ix = x % N, iy = Math.floor(x / N), cpu = (ix + pz * N + iy * N * N) * 4;
      for (let c = 0; c < 4; c++) off = Math.max(off, Math.abs(o.px[pz * o.stride + x * 4 + c] - want[cpu + c]));
    }
    out.push({ brick: `${b.lvl}:${b.coord}`, slot: b.slot, show, bake, interior, off, mean: +b.mean.toFixed(4) });
  }
  // the cover ring block in the offset pool (giPool.js writeCover) against the CPU ring the probes were classified with: same texel address on both sides
  const c = pool.cover, cv = await read(pool.offset, 0, pool.coverBase, c.size, c.size, 0);
  // B = the sky share precomputed for the covered fallback (heightField.js skyShareOf): the same number on the GPU, and small under the room's roof
  let coverErr = 0, roofed = 0, skyErr = 0, roofSky = 0;
  for (let k = 0; k < c.size * c.size; k++) {
    const at = Math.floor(k / c.size) * cv.stride + (k % c.size) * 4, t = Number.isNaN(c.top[k]) ? -1e9 : c.top[k], bo = Number.isNaN(c.bottom[k]) ? 1e9 : c.bottom[k];
    coverErr = Math.max(coverErr, Math.abs(cv.px[at] - t), Math.abs(cv.px[at + 1] - bo));
    skyErr = Math.max(skyErr, Math.abs(cv.px[at + 2] - (c.sky?.[k] ?? NaN)));
    if (c.top[k] - c.bottom[k] >= 2) { roofed++; roofSky += c.sky?.[k] ?? NaN; }
  }
  h.remove(); await settle();
  return { bricks: out, layout: L, cover: { coverErr, roofed, texels: c.size * c.size, skyErr, roofSky: +(roofSky / roofed).toFixed(3) } };
};
// cover ring on this backend (coverRingCheck.js): a walked window's ring block read back against the CPU ring and against a whole draw at the end
window.coverRingRun = async () => { await settle(); return coverRingCheck(engine.renderer, engine.scene); };
// a batched village in the height maps: 8 houses (walls, floor, roof) opted into engine.gfx.batching, so their originals sit on the batch layer and an InstancedMesh draws them;
// grass blades as an InstancedMesh between them. The top and bottom maps (camera layers = the main camera's, as GI and the fog pass them) drawn batched and again with
// batching off (the originals back on their own layer) must be equal texel by texel: the roofs are in the map through their originals, the grass is not in it either way
window.batchedHeightRun = async () => {
  await settle();
  const B = engine.gfx.batching, r = engine.renderer, mat = new THREE.MeshStandardMaterial(), made = [], ox = 300, oz = 20;
  const G = { wall: new THREE.BoxGeometry(6, 3, 0.2), side: new THREE.BoxGeometry(0.2, 3, 6), slab: new THREE.BoxGeometry(6.4, 0.2, 6.4) };
  const mesh = (g, x, y, z, parent) => { const m = new THREE.Mesh(g, mat); m.position.set(x, y, z); m.castShadow = true; parent.add(m); return m; };
  const roots = [];
  for (let i = 0; i < 8; i++) {
    const root = new THREE.Group(); root.userData.batch = true; root.position.set(ox + (i % 4) * 9, 0, oz + Math.floor(i / 4) * 9);
    mesh(G.wall, 0, 1.5, -3, root); mesh(G.wall, 0, 1.5, 3, root); mesh(G.side, -3, 1.5, 0, root); mesh(G.side, 3, 1.5, 0, root); mesh(G.slab, 0, -0.1, 0, root); mesh(G.slab, 0, 3.1, 0, root);
    engine.scene.add(root); roots.push(root); made.push(root);
  }
  const ground = new THREE.Mesh(new THREE.BoxGeometry(60, 0.2, 40), mat); ground.position.set(ox + 13.5, -0.3, oz + 4.5); ground.castShadow = true; engine.scene.add(ground); made.push(ground);
  const grass = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.5, 0.1), mat, 200), m4 = new THREE.Matrix4();
  for (let k = 0; k < 200; k++) grass.setMatrixAt(k, m4.makeTranslation(ox + 4.5 + (k % 10) * 0.1, 0.05, oz - 2 + Math.floor(k / 10) * 0.4));
  grass.castShadow = true; engine.scene.add(grass); made.push(grass);
  const frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  await frames(6);
  const parts = roots.flatMap(o => o.children), at = { x: ox + 13.5, y: 2, z: oz + 4.5, half: 24, layers: engine.camera.layers.mask };
  const state = () => ({ batched: parts.filter(m => B.of(m)?.length).length, offDefault: parts.filter(m => (m.layers.mask & engine.camera.layers.mask) === 0).length });
  const draw = async () => {
    const top = heightField(r, { size: 128 }), bottom = heightField(r, { size: 128, fromBelow: true });
    top.draw(engine.scene, at); bottom.draw(engine.scene, at);
    const [a, b] = await Promise.all([top.read(), bottom.read()]); top.dispose(); bottom.dispose();
    const cx = ox, cz = oz, y = 1.5;   // the first house's middle
    return { a, b, roof: a.at(cx, cz), floor: b.at(cx, cz), grassTop: a.at(ox + 5, oz), covered: coveredAt(a.at(cx, cz), b.at(cx, cz), y, 0), sky: skyShareAt(a.at, cx, y, cz) };
  };
  const on = { ...state(), ...(await draw()) };
  B.enabled = false; await frames(3);
  const off = { ...state(), ...(await draw()) };
  B.enabled = true;
  const same = (/** @type {Float32Array} */ p, /** @type {Float32Array} */ q) => p.reduce((n, v, k) => n + (Number.isNaN(v) && Number.isNaN(q[k]) || Math.abs(v - q[k]) < 1e-5 ? 0 : 1), 0);
  for (const o of made) engine.scene.remove(o);
  mat.dispose(); for (const g of Object.values(G)) g.dispose();
  await frames(2);
  const pick = o => ({ batched: o.batched, offDefault: o.offDefault, roof: +o.roof.toFixed(3), floor: +o.floor.toFixed(3), grassTop: +o.grassTop.toFixed(3), covered: o.covered, sky: +o.sky.toFixed(4) });
  return { parts: parts.length, on: pick(on), off: pick(off), topDiff: same(on.a.data, off.a.data), bottomDiff: same(on.b.data, off.b.data) };
};
// a height-map pass across light-set changes (heightField.js drawStatic draws with three's Lighting off): the programs three builds for its draws, per draw,
// while a point light is added and removed between them; the renderer's lighting switch after each draw; the heights stay the same
window.heightLightsRun = async () => {
  await settle();
  const r = engine.renderer, mat = new THREE.MeshStandardMaterial(), geo = new THREE.BoxGeometry(2, 0.2, 2), made = [], ox = -300, oz = 40;
  for (let i = 0; i < 16; i++) { const m = new THREE.Mesh(geo, mat); m.position.set(ox + (i % 4) * 3, 3, oz + Math.floor(i / 4) * 3); m.castShadow = true; engine.scene.add(m); made.push(m); }
  const frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  await frames(3);
  const hf = heightField(r, { size: 64 }), at = { x: ox + 4.5, y: 2, z: oz + 4.5, half: 8, layers: engine.camera.layers.mask }, light = new THREE.PointLight(0xffffff, 1, 10);
  light.position.set(ox, 6, oz);
  const draws = [];
  const draw = async name => { const p0 = programCount(r); hf.draw(engine.scene, at); const m = await hf.read(); draws.push({ name, built: programCount(r) - p0, lighting: r.lighting.enabled, roof: +m.at(ox, oz).toFixed(3) }); };
  await draw('first');
  engine.scene.add(light); await draw('light added');
  engine.scene.remove(light); await draw('light removed');
  hf.dispose(); for (const o of made) engine.scene.remove(o);
  mat.dispose(); geo.dispose(); light.dispose();
  await frames(2);
  return draws;
};
// buried-probe counts on this backend (solidCountCheck.js): signed face counts at every lattice point and probe row against the analytic ones
window.solidCountRun = async () => { await settle(); return solidCountCheck(engine.renderer); };
// the shading point's layer share on this backend (coverShareCheck.js): GPU coverShare against the CPU criterion (coverShareAt) over a 5 cm grid, and the profile through a roof edge
window.coverShareRun = async () => { await settle(); return coverShareCheck(engine.renderer); };
// probe visibility redrawing only the moved probes = redrawing all (visSubsetCheck.js): a probe moved out of a thick wall into open space
window.relocateFlushRun = async offs => { await settle(); return relocateFlushCheck(engine.renderer, offs); };
window.visSubsetRun = async () => { await settle(); return visSubsetCheck(engine.renderer); };
// samplers: the floor's fragment WGSL with 1 volume and with 10 (one GI light for all, giPoolNode.tsl.js); a validation error scope around the 10-volume frames catches a pipeline
// that does not build (17 samplers > 16 per stage was the failure before the pool)
window.samplerRun = async () => {
  const r = engine.renderer, floor = room.getObjectByName('floor'), dev = r.backend.device;
  const shader = async () => {
    for (let i = 0; i < 6; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
    const f = (await r.debug.getShaderAsync(engine.scene, cam, floor)).fragmentShader ?? '';
    // textures: WGSL `name : texture_2d<f32>` or GLSL `uniform highp sampler2D name` (WebGL2 counts a texture per sampler unit)
    return { samplers: (f.match(/_sampler\s*:/g) ?? []).length, textures: (f.match(/:\s*texture_/g) ?? []).length + (f.match(/uniform\s+(?:lowp\s+|mediump\s+|highp\s+)?[iu]?sampler/g) ?? []).length, pool: /GIPool|lightProbeIrradiance/i.test(f) || f.includes('giKeep') };
  };
  const none = await shader();   // before the first volume: no GI light yet, so ten.textures - none.textures is what the GI reader binds
  const hs = [engine.gfx.gi.add({ kind: 'volume', name: 'v0', fit: room })];
  const one = await shader();
  dev?.pushErrorScope('validation');
  for (let i = 1; i < 10; i++) hs.push(engine.gfx.gi.add({ kind: 'volume', name: `v${i}`, box: { min: [-4 + (i % 3) * 2, 0, -3 + (i % 2) * 2], max: [-1 + (i % 3) * 2, 3, 0 + (i % 2) * 2] }, priority: i }));
  const ten = await shader();
  const err = await dev?.popErrorScope();
  const volumes = engine.describe().render.gi.volumes.length;
  for (const h of hs) h.remove();
  await settle();
  return { none, one, ten, gi: ten.textures - none.textures, backend: r.backend.isWebGPUBackend ? 'webgpu' : 'webgl2', volumes, error: err ? String(err.message).slice(0, 300) : null };
};
// level 1: a volume with spacing >= 1.5 x the tier spacing lays level-1 bricks (probe spacing 2 s0). The capture grids are shared by both levels and only moved per brick;
// every placement (updateBoundingBox, which visibility and the SH capture both read their spacing from) is recorded with three's own probe (0,0,0) and (4,4,4) positions,
// and each level-1 brick must have been captured on its own lattice: probe 0 at the brick origin, probe 4 at origin + 4 x its spacing (not 4 x the level-0 spacing).
window.levelRun = async () => {
  // what the capture really drew from: every render with a capture camera array (render/probeCapture.js placeCameras, the one entry of SH and visibility captures)
  // records the positions of its active probe slots (6 faces per probe share one position)
  const gi = engine.gfx.gi, r = engine.renderer, keep = r.render, seen = [];
  r.render = function (scene, camera) {
    if (camera?.isArrayCamera) for (let k = 0; k < camera.cameras.length; k += 6) { const c = camera.cameras[k]; if (c.layers.mask) seen.push(c.position.toArray()); }
    return keep.apply(this, arguments);
  };
  let h;
  try {
    h = gi.add({ kind: 'volume', name: 'coarse', fit: room, spacing: 3 });
    for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 1); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  } finally { r.render = keep; }
  // the capture moves every probe a few mm off its position (probeCapture.js SHIFT, so no face lies exactly on a wall plane): 1 cm still separates it from the next probe, at least 1 s0 = 1 m away
  const near = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < 1e-2), N = 5;
  // a brick's probes as the bake placed them (origin + i x s + offset, s = the brick's own spacing): each one must be a position the capture drew from; the corner probes
  // with no offset sit on the brick's own lattice (probe 4 at origin + 4 x s), not on the tier's
  const bricks = [...gi.bricks.values()].map(b => {
    let found = 0, ends = [];
    for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
      const k = (ix + iz * N + iy * N * N) * 4, p = [ix, iy, iz].map((v, a) => b.origin[a] + v * b.s + b.offsets[k + a]);
      if (seen.some(q => near(q, p))) found++;
      if ((ix === 0 || ix === N - 1) && iy === ix && iz === ix && Math.hypot(b.offsets[k], b.offsets[k + 1], b.offsets[k + 2]) === 0) ends.push(p);
    }
    const onLattice = ends.every(p => [0, 1, 2].every(a => Math.abs(((p[a] - b.origin[a]) / b.s) - Math.round((p[a] - b.origin[a]) / b.s)) < 1e-6));
    return { brick: `${b.lvl}:${b.coord}`, lvl: b.lvl, s: b.s, origin: b.origin, found, ok: found === N * N * N && onLattice, ends };
  });
  const info = h.info(), s0 = gi.pool.spacing;
  h.remove(); await settle();
  return { s0, level: info.level, state: info.state, captures: seen.length, bricks };
};
// outer wall of a rotated house: the room turned 30 degrees about y, a volume box 1.5 m beyond its outer walls, and the north wall's outer face looked at from a grazing
// camera (about 9 degrees to the wall) and from straight in front; the north wall, which the sun from +x never lights, so its light is the GI read alone. Along the wall at 1.5 m, every 0.1 m, 1 cm off the face: the clay luminance and the layer the reader
// gives the point (giCover.js, the same texel and test as giPoolNode.tsl.js, on the CPU copy of the cover maps). A layer that depends on the view or flips along the wall
// lights the wall in vertical stripes (covered points read only the probes indoors, open ones the probes outside).
window.stripeRun = async () => {
  const gi = engine.gfx.gi, r = engine.renderer;
  room.rotation.y = Math.PI / 6; room.updateMatrixWorld(true);
  const local = (x, y, z) => room.localToWorld(new THREE.Vector3(x, y, z));
  const bb = new THREE.Box3().setFromObject(room).expandByScalar(1.5);
  const keepCam = { p: cam.position.clone(), q: cam.quaternion.clone() };
  const view = (from, to) => { cam.position.copy(local(...from)); cam.lookAt(local(...to)); cam.updateMatrixWorld(); };
  view([-7, 1.7, -5], [4, 1.5, -3.2]);
  const h = gi.add({ kind: 'volume', name: 'turned', box: { min: bb.min.toArray(), max: bb.max.toArray() } });
  for (let i = 0; i < 600 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const N = new THREE.Vector3(0, 0, -1).applyQuaternion(room.quaternion), pts = [];
  for (let x = -3.8; x <= 3.8 + 1e-6; x += 0.1) pts.push(local(x, 1.5, -3.21));
  const W2 = 800, H2 = 450, rt2 = new THREE.RenderTarget(W2, H2, { type: THREE.FloatType });
  const shot = async () => {
    const clay = new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 }), keep = r.toneMapping;
    engine.scene.overrideMaterial = clay; r.toneMapping = THREE.NoToneMapping; r.setRenderTarget(rt2); r.render(engine.scene, cam); r.setRenderTarget(null); r.toneMapping = keep; engine.scene.overrideMaterial = null;
    const px = new Float32Array(await r.readRenderTargetPixelsAsync(rt2, 0, 0, W2, H2)); clay.dispose();
    const pool = gi.pool, maps = pool.cover.maps(), s0 = pool.spacing, texel = s0 / 4;
    const lum = [], biased = [], normal = [];
    for (const p of pts) {
      const v = p.clone().project(cam), x = Math.round((v.x * 0.5 + 0.5) * (W2 - 1)), yb = Math.round((v.y * 0.5 + 0.5) * (H2 - 1)), y = r.backend.isWebGPUBackend ? H2 - 1 - yb : yb, i = (y * W2 + x) * 4;
      lum.push(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]);
      const V = cam.position.clone().sub(p).normalize();
      const layer = q => coveredAt(maps.top(q.x, q.z), maps.bottom(q.x, q.z), q.y, 0) ? 'c' : 'o';
      biased.push(layer(p.clone().addScaledVector(N, 0.2 * 0.225 * s0).addScaledVector(V, 0.8 * 0.225 * s0)));
      normal.push(layer(p.clone().addScaledVector(N, texel)));
    }
    const mean = lum.reduce((a, b) => a + b, 0) / lum.length;
    let rough = 0, spike = 0; for (let i = 1; i < lum.length - 1; i++) { const d = Math.abs(lum[i] - (lum[i - 1] + lum[i + 1]) / 2); rough += d; spike = Math.max(spike, d); }
    const flips = a => a.reduce((n, c, i) => n + (i && c !== a[i - 1] ? 1 : 0), 0);
    return { mean: +mean.toFixed(4), rough: +(rough / (lum.length - 2) / mean).toFixed(4), spike: +(spike / mean).toFixed(4), lum: lum.map(v => +v.toFixed(3)).join(' '), min: +Math.min(...lum).toFixed(4), max: +Math.max(...lum).toFixed(4),
      biased: biased.join(''), normal: normal.join(''), biasedFlips: flips(biased), normalFlips: flips(normal) };
  };
  const grazing = await shot();
  view([0, 1.7, -10], [0, 1.5, -3.2]); await settle();
  const front = await shot();
  h.remove(); room.rotation.y = 0; room.updateMatrixWorld(true); cam.position.copy(keepCam.p); cam.quaternion.copy(keepCam.q); cam.updateMatrixWorld(); await settle();
  return { grazing, front, info: { state: h.info().state, bricks: h.info().bricks }, backend: r.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// house front under an eave (the backyard of a house): a wall (outer face z = -6.05) under a flat roof slab overhanging it by 1.35 m, a patio slab in front of its west
// half (x -4.5..0.5) and bare ground in front of its east half (the ground is userData.static = false for the run: the bottom map draws every static mesh, casting or not, and a static ground would cover the east half too), a game volume over the yard reaching the wall face and
// stopping under the roof (top 3.5 m, the roof's underside 4 m). The wall faces +z and the sun comes along it from +x: the wall is in shade. Over the patio the cover map
// has a roof above and a floor below, so the wall's points are covered (f = 1); its probes in front are under-the-eave probes (COVER.eave), the covered probes are none.
// Over the bare ground the same space is open (f = 0) and reads the same probes as open ones. Profiles the clay luminance up the wall at x = -2.5 (covered) and x = 2.5
// (open): the two halves see nearly the same light, so a covered wall that cannot use its eave probes (falling back to L0 x the small sky ratio) shows as a dark band
const house = new THREE.Group(); house.name = 'house';
box('houseWall', 14, 4.21, 0.3, 0, 1.895, -6.2, house); box('houseRoof', 15, 0.2, 3.7, 0, 4.1, -6.4, house); box('patio', 5, 0.1, 4, -2, -0.16, -4.05, house);
// { auto: true }: the same house with the engine's automatic placement instead of the game volume (the procedural world's default path). Auto bricks capture only
// covered and eave probes; the patio past the drip line and its one-texel layer band (x = -2.5, z -4.25..-2.15) must stay one smooth L0 open ground, not dark out to about one spacing and then step.
// The sun is off in that run: the patio is lit by the indirect light alone, so a step in it is not hidden under the direct sun. The house moves 0.4 m to +z there: the
// eave probe row then sits 0.35 m inside the drip line and the open patio past it shares a probe cell with that row (on the unmoved grid it does not)
window.eaveRun = async ({ auto = false } = {}) => {
  const gi = engine.gfx.gi, r = engine.renderer, sunI = sun?.intensity;
  if (auto && sun) sun.intensity = 0;
  const dz = auto ? 0.4 : 0;
  ground.userData.static = false;
  house.position.z = dz; engine.scene.remove(room); engine.scene.add(house); house.updateMatrixWorld(true);
  const keepCam = { p: cam.position.clone(), q: cam.quaternion.clone() };
  cam.position.set(0, 1.8, 4); cam.lookAt(0, 2, -6.05); cam.updateMatrixWorld();
  const W2 = 800, H2 = 450, rt2 = new THREE.RenderTarget(W2, H2, { type: THREE.FloatType });
  const ys = []; for (let y = 0.2; y <= 3.9 + 1e-6; y += 0.1) ys.push(+y.toFixed(2));
  const X = { covered: -2.5, open: 2.5 }, zs = []; for (let z = -4.25; z <= -2.15 + 1e-6; z += 0.1) zs.push(+z.toFixed(2));
  const shot = async () => {
    const clay = new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1 }), keep = r.toneMapping;
    engine.scene.overrideMaterial = clay; r.toneMapping = THREE.NoToneMapping; r.setRenderTarget(rt2); r.render(engine.scene, cam); r.setRenderTarget(null); r.toneMapping = keep; engine.scene.overrideMaterial = null;
    const px = new Float32Array(await r.readRenderTargetPixelsAsync(rt2, 0, 0, W2, H2)); clay.dispose();
    const at = (x, y, z) => {
      const v = new THREE.Vector3(x, y, z).project(cam), ix = Math.round((v.x * 0.5 + 0.5) * (W2 - 1)), yb = Math.round((v.y * 0.5 + 0.5) * (H2 - 1)), iy = r.backend.isWebGPUBackend ? H2 - 1 - yb : yb, i = (iy * W2 + ix) * 4;
      return +(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]).toFixed(4);
    };
    const out = Object.fromEntries(Object.entries(X).map(([k, x]) => [k, ys.map(y => at(x, y, -6.04 + dz))]));
    return { ...out, ground: zs.map(z => at(-2.5, -0.105, z + dz)) };
  };
  await settle();
  const before = await shot();
  const h = auto ? null : gi.add({ kind: 'volume', name: 'yard', box: { min: [-5, -0.2, -6.05], max: [5, 3.5, -1] } });
  if (auto) gi.set({ auto: true });
  const done = () => h ? h.info().state === 'ready' && h.info().bakes >= 2 : gi.bricks.size > 0 && !gi.job && [...gi.bricks.values()].every(b => b.slot < 0 || (b.onGpu && b.pending === 0 && b.bakes >= 2));
  for (let i = 0; i < 1200 && !done(); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const after = await shot();
  // the layer share of the wall's points on each half (the reader's layer point: one cover texel along the normal) and the probe layers in front of the wall
  const pool = gi.pool, maps = pool.cover.maps(), t = pool.cover.texel;
  const f = Object.fromEntries(Object.entries(X).map(([k, x]) => [k, [...new Set(ys.map(y => coverShareAt(maps, [x, y, -6.05 + dz + t], [0, 0, 1], t, [pool.cover.x0, pool.cover.z0]).f))]]));
  // the open-air openness the reader takes on the patio (upward, one texel up as its layer point): what the open ground keeps of the sky the house hides
  const groundOpen = zs.map(z => +coverShareAt(maps, [-2.5, -0.105 + t, z + dz], [0, 1, 0], t, [pool.cover.x0, pool.cover.z0]).open.toFixed(4));
  const layers = { covered: 0, eave: 0, open: 0 };
  for (const b of gi.bricks.values()) for (let k = 0; k < 125; k++) {
    const w = decodeW(b.offsets[k * 4 + 3]), z = b.origin[2] + Math.floor(k / 5) % 5 * b.s + b.offsets[k * 4 + 2];
    if (!w.inactive && z > -6.05 + dz && z < -4.55 + dz) layers[w.covered ? 'covered' : w.eave ? 'eave' : 'open']++;
  }
  const info = h ? { state: h.info().state, bakes: h.info().bakes, s0: pool.spacing } : { state: done() ? 'ready' : 'baking', bricks: gi.bricks.size, s0: pool.spacing };
  if (h) h.remove(); else gi.set({ auto: false });
  if (sun) sun.intensity = sunI;
  delete ground.userData.static;
  house.position.z = 0; engine.scene.remove(house); engine.scene.add(room); cam.position.copy(keepCam.p); cam.quaternion.copy(keepCam.q); cam.updateMatrixWorld(); await settle();
  return { ys, zs, before, after, f, groundOpen, layers, info, backend: r.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// auto GI around a roofed house with a doorway built after start() (the cover must see casters added later) and the sun off (ambient only). Open ground in front
// of the wall: with / without GI along z at x = -3; the probes there see the sky the pixels outside the bricks read (giBake.js captureScene) and the wall, nothing more.
// { dx, dz }: the house moved on the ground (the brick lattice stays: high tier faces at x, z = ..., -3.5, 0.5, 4.5, ...); scan: also the ground across brick faces
// and the reader's state there (gi.readAt), for the seam check
window.doorRun = async ({ dx = 0, dz = 0, scan = false } = {}) => {
  const gi = engine.gfx.gi, r = engine.renderer, sunI = sun?.intensity;
  if (sun) sun.intensity = 0;
  engine.scene.remove(room);
  const house = new THREE.Group(), box = (sx, sy, sz, x, y, z) => { const o = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat); o.position.set(x, y, z); o.castShadow = o.receiveShadow = true; house.add(o); };
  // inside x -4..4, y 0..4, z -2..2; door in the +z wall x -1.05..1.05, y 0..2.9
  box(8.4, 0.2, 4.4, 0, -0.1, 0); box(8.4, 0.2, 4.4, 0, 4.1, 0); box(0.2, 4, 4.4, -4.1, 2, 0); box(0.2, 4, 4.4, 4.1, 2, 0); box(8, 4, 0.2, 0, 2, -2.1);
  box(2.95, 4, 0.2, -2.525, 2, 2.1); box(2.95, 4, 0.2, 2.525, 2, 2.1); box(2.1, 1.1, 0.2, 0, 3.45, 2.1);
  house.position.set(dx, 0, dz);
  engine.scene.add(house); house.updateMatrixWorld(true);
  const keepCam = { p: cam.position.clone(), q: cam.quaternion.clone() };
  cam.position.set(dx, 9, 10 + dz); cam.lookAt(dx, 0, 1.5 + dz); cam.updateMatrixWorld();
  const W2 = 800, H2 = 500, rt2 = new THREE.RenderTarget(W2, H2, { type: THREE.FloatType }), zs = [];
  for (let z = 2.4; z <= 6.4 + 1e-6; z += 0.1) zs.push(+z.toFixed(2));
  // the wall foot: from just outside the wall face (z 2.2) through the first metre
  const foot = []; for (let z = 2.22; z <= 3.2 + 1e-6; z += 0.02) foot.push(+z.toFixed(2));
  // ground lines across brick faces: along x at fixed z, along z at fixed x (world, 5 cm apart)
  const lines = scan ? [...[3.2, 4, 5.2, 6].map(z => ({ axis: 'x', at: z + dz, from: -3.4 + dx, to: 3.4 + dx })), ...[-3, -2, 2.6].map(x => ({ axis: 'z', at: x + dx, from: 2.6 + dz, to: 7 + dz }))] : [];
  const linePts = l => { const out = []; for (let t = l.from; t <= l.to + 1e-6; t += 0.05) out.push(l.axis === 'x' ? [+t.toFixed(3), -0.21, l.at] : [l.at, -0.21, +t.toFixed(3)]); return out; };
  const shot = async () => {
    const keep = r.toneMapping;
    r.toneMapping = THREE.NoToneMapping; r.setRenderTarget(rt2); r.render(engine.scene, cam); r.setRenderTarget(null); r.toneMapping = keep;
    const px = new Float32Array(await r.readRenderTargetPixelsAsync(rt2, 0, 0, W2, H2));
    const at = (x, y, z) => { const v = new THREE.Vector3(x, y, z).project(cam), ix = Math.round((v.x * 0.5 + 0.5) * (W2 - 1)), yb = Math.round((v.y * 0.5 + 0.5) * (H2 - 1)), iy = r.backend.isWebGPUBackend ? H2 - 1 - yb : yb, i = (iy * W2 + ix) * 4;
      return 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; };
    return { ground: zs.map(z => at(-3 + dx, -0.2, z + dz)), foot: foot.map(z => at(-3 + dx, -0.2, z + dz)), wall: at(-3 + dx, 1.5, 2.201 + dz), lines: lines.map(l => linePts(l).map(p => at(...p))) };
  };
  await settle();
  const before = await shot();
  gi.set({ auto: true });
  const done = () => gi.bricks.size > 0 && !gi.job && [...gi.bricks.values()].every(b => b.slot < 0 || (b.onGpu && b.pending === 0 && b.bakes >= 2));
  for (let i = 0; i < 1200 && !done(); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const after = await shot(), auto = { ...engine.describe().render.gi.pool?.auto, environment: !!engine.scene.environment, ready: done() };
  const pool = engine.describe().render.gi.pool, s0 = pool?.spacing, Bk = pool?.brickSize;
  // the reader's state along each line (one row per point: covered share, open-sky ratio, fallback share, confidences, brick, the 8 probe classes)
  const brief = rows => rows.map(q => [q.f, q.open ?? null, q.keep, q.irr, q.c0 ?? null, q.c1 ?? null, q.brick?.key ?? null, q.probes ? q.probes.map(p => p.layer[0] + (p.snapped ? '*' : '')).join('') : '']);
  const reads = scan ? await Promise.all(lines.map(async l => brief(await gi.readAt(linePts(l).map(pos => ({ pos, normal: [0, 1, 0] })))))) : null;
  const footReads = scan ? brief(await gi.readAt(foot.map(z => ({ pos: [-3 + dx, -0.21, z + dz], normal: [0, 1, 0] })))) : null;
  // the doorway's faces (review transects): outer wall at y 1.5 across both jambs, outer wall above the lintel, inner wall at y 1.5
  const xs = []; for (let x = -3.8; x <= 3.8 + 1e-6; x += 0.2) xs.push(+x.toFixed(2));
  const ys = []; for (let y = 2.95; y <= 4.15 + 1e-6; y += 0.1) ys.push(+y.toFixed(2));
  const walls = scan ? { xs, ys, outer: brief(await gi.readAt(xs.map(x => ({ pos: [x + dx, 1.5, 2.2 + dz], normal: [0, 0, 1] })))), lintel: brief(await gi.readAt(ys.map(y => ({ pos: [dx, y, 2.2 + dz], normal: [0, 0, 1] })))),
    inner: brief(await gi.readAt(xs.map(x => ({ pos: [x + dx, 1.5, 2.0 + dz], normal: [0, 0, -1] })))) } : null;
  gi.set({ auto: false }); rt2.dispose();
  if (sun) sun.intensity = sunI;
  engine.scene.remove(house); engine.scene.add(room); cam.position.copy(keepCam.p); cam.quaternion.copy(keepCam.q); cam.updateMatrixWorld(); await settle();
  // what the ground should read with GI over without: the house front takes a cosine-weighted share F of the sky over each point and shows its own radiance
  // (its pixel, sun off: no direct light) instead: E / E_sky = (1 - F) + L_wall F albedo / (ground pixel without GI), albedo = the clay's linear 0.451
  const share = z => { let f = 0, t = 0; for (let i = 0; i < 90; i++) for (let j = 0; j < 180; j++) { const th = (i + 0.5) / 90 * Math.PI / 2, ph = (j + 0.5) / 180 * 2 * Math.PI, d = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)], w = Math.cos(th) * Math.sin(th);
    t += w; if (d[2] < 0) { const k = (2.2 - z) / d[2], x = -3 + k * d[0], y = -0.2 + k * d[1]; if (x > -4.2 && x < 4.2 && y < 4.2) f += w; } } return f / t; };
  const albedo = mat.color.r, ratio = (a, b) => a.map((v, i) => +(v / Math.max(b[i], 1e-6)).toFixed(4)), expect = (zz, base) => zz.map((z, i) => { const F = share(z); return +((1 - F) + after.wall * F * albedo / base[i]).toFixed(4); });
  return { zs, ratio: ratio(after.ground, before.ground), expected: expect(zs, before.ground), wall: after.wall, auto, s0, brickSize: Bk, probes: pool?.probes, walls,
    foot: { zs: foot, ratio: ratio(after.foot, before.foot), expected: expect(foot, before.foot), reads: footReads },
    lines: lines.map((l, k) => ({ ...l, ratio: ratio(after.lines[k], before.lines[k]), reads: reads?.[k] ?? null })) };
};
// a closed room on the ground whose floor is a non-casting slab (y 0..0.3, as the showcase inn's floors): walls and ceiling cast, the floor does not. Auto GI, sun
// off: nothing lights the inside, so its true indirect light is 0, while without GI the floor reads three's roofless sky light. The bottom map draws every static mesh
// (giCover.js coverHeights), so the floor is the face below the room and the floor's points are covered. The page's ground is userData.static = false for the run, so
// the floor slab is the only face below the room (a static ground under it would cover the room by itself). { dx, dz }: the house moved against the brick lattice.
// late: the floor is added after the walls have been drawn into the cover (giLayout.js _watchStatics must redraw the cover over it)
window.floorRun = async ({ dx = 0, dz = 0, late = false } = {}) => {
  const gi = engine.gfx.gi, r = engine.renderer, sunI = sun?.intensity;
  if (sun) sun.intensity = 0;
  ground.userData.static = false;
  engine.scene.remove(room);
  const house = new THREE.Group(), box = (sx, sy, sz, x, y, z, cast = true) => { const o = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat); o.position.set(x, y, z); o.castShadow = cast; o.receiveShadow = true; house.add(o); return o; };
  // inside x -3..3, y 0.3..3.3, z -2..2; walls 0.2 thick from the ground, ceiling 0.2
  box(0.2, 3.5, 4.4, -3.1, 1.75, 0); box(0.2, 3.5, 4.4, 3.1, 1.75, 0); box(6, 3.5, 0.2, 0, 1.75, -2.1); box(6, 3.5, 0.2, 0, 1.75, 2.1); box(6.4, 0.2, 4.4, 0, 3.4, 0);
  const floor = box(6, 0.3, 4, 0, 0.15, 0, false);
  if (late) house.remove(floor);
  house.position.set(dx, 0, dz);
  engine.scene.add(house); house.updateMatrixWorld(true);
  const keepCam = { p: cam.position.clone(), q: cam.quaternion.clone() };
  cam.position.set(dx - 2.5, 2.8, dz + 1.6); cam.lookAt(dx + 1, 0.3, dz - 0.5); cam.updateMatrixWorld();
  const pts = [[-2, -1.2], [-1, 0.8], [0, 0], [1, -1], [2, 1], [2.6, -1.6]].map(([x, z]) => [x + dx, 0.301, z + dz]);
  const shot = async () => {
    const keep = r.toneMapping, W2 = 400, H2 = 250, rt2 = new THREE.RenderTarget(W2, H2, { type: THREE.FloatType });
    r.toneMapping = THREE.NoToneMapping; r.setRenderTarget(rt2); r.render(engine.scene, cam); r.setRenderTarget(null); r.toneMapping = keep;
    const px = new Float32Array(await r.readRenderTargetPixelsAsync(rt2, 0, 0, W2, H2)); rt2.dispose();
    return pts.map(p => { const v = new THREE.Vector3(...p).project(cam), ix = Math.round((v.x * 0.5 + 0.5) * (W2 - 1)), yb = Math.round((v.y * 0.5 + 0.5) * (H2 - 1)), iy = r.backend.isWebGPUBackend ? H2 - 1 - yb : yb, i = (iy * W2 + ix) * 4;
      return +(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]).toFixed(5); });
  };
  await settle();
  const off = await shot();
  gi.set({ auto: true });
  const done = () => gi.bricks.size > 0 && !gi.job && [...gi.bricks.values()].every(b => b.slot < 0 || (b.onGpu && b.pending === 0 && b.bakes >= 2));
  for (let i = 0; i < 1200 && !done(); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  if (late) {   // the floor arrives once the walls' bricks have baked
    house.add(floor); house.updateMatrixWorld(true);
    for (let i = 0; i < 30; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
    for (let i = 0; i < 1200 && !done(); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  }
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const on = await shot(), reads = await gi.readAt(pts.map(pos => ({ pos: [pos[0], 0.3, pos[2]], normal: [0, 1, 0] })));
  const auto = { ...engine.describe().render.gi.pool?.auto, ready: done() };
  gi.set({ auto: false });
  if (sun) sun.intensity = sunI;
  delete ground.userData.static;
  engine.scene.remove(house); engine.scene.add(room); cam.position.copy(keepCam.p); cam.quaternion.copy(keepCam.q); cam.updateMatrixWorld(); await settle();
  return { on, off, auto, reads: reads?.map(q => ({ f: q.f, keep: q.keep, irr: q.irr, c1: q.c1 ?? null, brick: q.brick?.key ?? null })) };
};
// brick storage lives with the pool (giPool.js constructor says why it is never resized): the same volume baked twice, with the pool emptied in between. The
// pool's memory is the same with and without bricks, the bake targets go when the pool empties, and the second bake reads the same light
window.storeRun = async () => {
  const gi = engine.gfx.gi, r = engine.renderer, state = () => ({ memoryMB: gi.pool?.memoryMB ?? null, bytes: countedTextureBytes(r), targets: gi._targets.length });
  const bake = async () => {
    const h = gi.add({ kind: 'volume', fit: room });
    for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
    for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
    await settle();
    const on = { ...state(), p: await points(PTS), ready: h.info().state };
    h.remove();
    for (let i = 0; i < 400 && gi.job; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
    await settle();
    return { on, off: state() };
  };
  await settle();
  const before = state(), one = await bake(), two = await bake();
  return { before, one, two, backend: r.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// Clearcoat under a volume (tests/specs/gi-volume.mjs 'gi volume clearcoat'): three samples the environment a second time for a clearcoat layer, and the indirect-owner patch
// scales that reflection like the base layer's. Two dark boxes in the room's deep half and two on the open ground, in each pair one plain and one under a clearcoat, read with the
// sun off: the coat's excess over the plain box is its reflection of the environment. Each pair is read by a camera at the same offset from the coated box's top, and a point lamp
// (at 0 except inside the reads, so the bake never sees it) sits on the mirror ray of the indoor coated top, so the lamp's increment there is the coat's direct highlight. Read without a volume, then with the room's baked
window.clearcoatRun = async () => {
  const gi = engine.gfx.gi, base = { color: 0x202020, roughness: 0.8 }, plain = new THREE.MeshStandardMaterial(base), coat = new THREE.MeshPhysicalMaterial({ ...base, clearcoat: 1, clearcoatRoughness: 0.1 });
  const pairs = new THREE.Group(); pairs.name = 'clearcoatPairs';
  const put = (/** @type {string} */ name, /** @type {THREE.Material} */ m, /** @type {number} */ x, /** @type {number} */ z) => { const b = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.5, 0.8), m); b.name = name; b.position.set(x, 0.25, z); pairs.add(b); };
  put('inPlain', plain, -2, -1.6); put('inCoat', coat, -2, -0.4); put('outPlain', plain, 12, 3); put('outCoat', coat, 12, 4.2);
  const IN = { plain: [-2, 0.5, -1.6], coat: [-2, 0.5, -0.4] }, OUT = { plain: [12, 0.5, 3], coat: [12, 0.5, 4.2] };
  const offset = new THREE.Vector3(-1.6, 1.2, 3), view = (/** @type {number[]} */ at) => { const c = cam.clone(); c.position.fromArray(at).add(offset); c.lookAt(...at); c.updateMatrixWorld(); return c; };
  const inCam = view(IN.coat), outCam = view(OUT.coat);
  // the lamp on the ray from the indoor camera's mirror image (below the top) through the coated top's centre, 2.9 m beyond it
  const top = new THREE.Vector3(...IN.coat), mirror = inCam.position.clone().setY(2 * top.y - inCam.position.y);
  const lamp = new THREE.PointLight(0xffffff, 0, 0, 2); lamp.position.copy(top).addScaledVector(top.clone().sub(mirror), 0.8); lamp.name = 'coatLamp'; lamp.userData.static = false;
  engine.scene.add(pairs, lamp);
  const read = async () => {
    const o = { in: await points(IN, { clay: false, camera: inCam, sunOff: true }), out: await points(OUT, { clay: false, camera: outCam, sunOff: true }) };
    lamp.intensity = 30; o.lit = await points(IN, { clay: false, camera: inCam, sunOff: true }); lamp.intensity = 0;
    return o;
  };
  await settle();
  const none = await read();
  const h = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  for (let i = 0; i < 150; i++) engine.dev.step(1 / 60);
  await settle();
  const volume = { ...(await read()), state: h.info().state };
  h.remove();
  for (let i = 0; i < 400 && gi.job; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  pairs.removeFromParent(); lamp.removeFromParent(); lamp.dispose(); plain.dispose(); coat.dispose();
  return { volume, none };
};
// A lamp that moves (tests/specs/gi-volume.mjs 'gi moving light'): a point lamp with a 1.5 m range inside the room is baked in, then moved 2 m. The next frame wakes the
// bricks its old or new range sphere reaches (render/giBricks.js lightWakes), and the stepped frames until each of them finished a bounce pass are counted
window.lightMoveRun = async () => {
  const gi = engine.gfx.gi, lamp = new THREE.PointLight(0xffcc88, 30, 1.5);
  lamp.position.set(-2.5, 1.5, -1.5); lamp.name = 'movingLamp'; engine.scene.add(lamp);
  const h = gi.add({ kind: 'volume', fit: room });
  const still = () => !gi.job && [...gi.bricks.values()].every(b => b.pending === 0 && !b.refine);
  for (let i = 0; i < 3000 && !(h.info().state === 'ready' && still()); i++) { engine.dev.step(1 / 60); if (i % 5 === 0) await new Promise(requestAnimationFrame); }
  const idle = still(), bricks = [...gi.bricks.values()], was = lamp.position.clone(), bakes = new Map(bricks.map(b => [b, b.bakes]));
  lamp.position.x += 2;
  engine.dev.step(1 / 60);
  const key = list => list.map(b => b.origin.join(',')).sort().join(' ');
  const woken = bricks.filter(b => b.pending > 0), want = bricks.filter(b => brickBox(b).distanceToPoint(was) <= 1.5 || brickBox(b).distanceToPoint(lamp.position) <= 1.5);
  let frames = 1;
  for (; frames < 300 && !woken.every(b => b.bakes > bakes.get(b)); frames++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  h.remove(); lamp.removeFromParent();
  for (let i = 0; i < 400 && gi.job; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  return { idle, bricks: bricks.length, woken: key(woken), want: key(want), count: woken.length, frames };
};
// A lamp marked userData.static = false (tests/specs/gi-volume.mjs 'gi moving light opted out'): it lights the picture directly but takes no part in the bake. Baked with it on
// and baked again (refresh) with it off, the bricks read the same light; moved and brightened in between it wakes no brick; it is visible again after every capture
window.optOutRun = async () => {
  const gi = engine.gfx.gi, lamp = new THREE.PointLight(0xffcc88, 40, 4);
  lamp.position.set(-2, 1.5, 0); lamp.name = 'carriedLamp'; lamp.userData.static = false; engine.scene.add(lamp);
  const h = gi.add({ kind: 'volume', fit: room }), under = { under: [-2, 0.01, 0] };
  const still = () => !gi.job && [...gi.bricks.values()].every(b => b.pending === 0 && !b.refine);
  const rest = async () => { for (let i = 0; i < 3000 && !(h.info().state === 'ready' && still()); i++) { engine.dev.step(1 / 60); if (i % 5 === 0) await new Promise(requestAnimationFrame); } return still(); };
  const means = () => [...gi.bricks.values()].map(b => b.mean);
  const idle = await rest(), on = means(), shown = lamp.visible;
  await settle();
  const direct = (await points(under)).under;
  lamp.position.x += 2; lamp.intensity *= 2;
  let woke = 0;
  for (let i = 0; i < 10; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); woke = Math.max(woke, [...gi.bricks.values()].filter(b => b.pending > 0).length + (gi.job ? 1 : 0)); }
  lamp.intensity = 0;
  await settle();
  const dark = (await points(under)).under;
  h.refresh();
  const idle2 = await rest(), off = means();
  const worst = Math.max(...on.map((v, i) => Math.abs(v - off[i]) / Math.max(off[i], 1e-6)));
  h.remove(); lamp.removeFromParent();
  for (let i = 0; i < 400 && gi.job; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
  return { idle, idle2, shown, direct, dark, woke, worst, on: on.map(v => +v.toPrecision(4)), off: off.map(v => +v.toPrecision(4)) };
};
// A carried lamp (tests/specs/gi-volume.mjs 'gi carried lamp'): a point lamp marked userData.static = false, added after start at intensity 0 and switched on only
// inside the reads, back to back in one task with no frame in between. Its increment on the floor under it is read with no GI, with the room's volume baked,
// after the volume is removed, and with auto GI on: each change of the scene's light set (the pool light, the stand-in sun, the lamp hidden for the captures)
// leaves it lighting the view as before
window.carriedLampRun = async () => {
  const gi = engine.gfx.gi, frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  const lamp = new THREE.PointLight(0xffffff, 0, 0, 2); lamp.position.set(-2, 1.5, 0); lamp.name = 'carriedLamp0'; lamp.userData.static = false;
  engine.scene.add(lamp);
  const P = { under: [-2, 0.01, 0] }, read = async () => (await points(P, { clay: false, sunOff: true })).under;
  const reads = async () => {
    const out = [];
    for (let i = 0; i < 4; i++) { lamp.intensity = 0; const off = await read(); lamp.intensity = 30; out.push(+(await read() - off).toFixed(4)); }
    lamp.intensity = 0;
    return out;
  };
  await settle();
  const none = await reads();
  const h = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) await frames(1);
  await settle();
  const volume = await reads(), state = h.info().state;
  h.remove();
  for (let i = 0; i < 400 && gi.job; i++) await frames(1);
  await settle();
  const removed = await reads();
  gi.set({ auto: true });
  const baked = () => gi.bricks.size > 0 && !gi.job && [...gi.bricks.values()].every(b => b.bakes > 0);
  for (let i = 0; i < 600 && !baked(); i++) await frames(1);
  await settle();
  const auto = await reads(), autoBricks = gi.bricks.size;
  gi.set({ auto: false });
  for (let i = 0; i < 400 && gi.job; i++) await frames(1);
  lamp.removeFromParent(); lamp.dispose();
  return { none, volume, state, removed, auto, autoBricks };
};
// What the GI frame does with no demand: after the last volume left (and the batch ended) nothing but a single wind-down runs, and with the switch off the camera's
// window does no work. Counted: the calls that move the window, re-lay the pool or re-sync the row. Returns the counts for each phase.
window.giIdleRun = async () => {
  const gi = engine.gfx.gi, cam = engine.camera, frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  const h = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) await frames(1);
  const pool = gi.pool, light = gi.light, poolMB = pool.memoryMB, moveTo = pool.cover.moveTo.bind(pool.cover);
  const counts = { moveTo: 0, drop: 0, ensure: 0, sync: 0, rebuild: 0 }, wrap = (o, k, name) => { const f = o[k].bind(o); o[k] = (...a) => { counts[name]++; return f(...a); }; };
  wrap(pool.cover, 'moveTo', 'moveTo'); wrap(gi, '_drop', 'drop'); wrap(gi, '_ensurePool', 'ensure'); wrap(gi, '_sync', 'sync'); wrap(gi, '_rebuild', 'rebuild');
  const reset = () => { for (const k of Object.keys(counts)) counts[k] = 0; }, take = () => ({ ...counts });
  // the switch off: the window stays where it was while the camera walks
  const sw = engine.mod.get('gi.enabled'); sw.take({ owner: 'idle-test', set: false });
  await frames(5); reset();
  cam.position.x += 30; await frames(30);
  const off = take();
  reset(); sw.release('idle-test'); await frames(10);
  const back = { moveTo: counts.moveTo, cellMoved: !!pool.cover.want };
  // the last volume leaves: one wind-down, then nothing
  h.remove();
  for (let i = 0; i < 400 && gi.job; i++) await frames(1);
  await frames(5); reset();
  cam.position.x += 30; await frames(30);
  const idle = take();
  const freed = { targets: gi._targets.length, memoryMB: gi.pool?.memoryMB, poolMB }, samePool = gi.pool === pool, sameLight = gi.light === light && light.parent === engine.scene, hookGone = gi._hook === null;   // the wind-down finished: the frame hook went with it
  // a volume added again takes the hook back (_sync) and bakes as before
  const h2 = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && h2.info().state !== 'ready'; i++) await frames(1);
  const again = { hook: gi._hook !== null, state: h2.info().state };
  return { off, back, idle, hookGone, again, samePool, sameLight, freed };
};
// a streamed block of static casters with auto GI on (render/giCover.js CoverRing scheduling): 300 roof slabs added over 10 frames stepped back to back, so no readback
// comes back in between. The first frame's bounds start a redraw, every later frame's merge into the window's one pending rectangle; once all landed, the CPU maps,
// the buried counts and the covered probes equal a full redraw of the window drawn afterwards
window.burstRun = async () => {
  const gi = engine.gfx.gi, frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  gi.set({ auto: true });
  const idle = () => gi.pool?.cover.at && !gi.pool.cover.queue.length && !gi.pool.cover.busy;
  for (let i = 0; i < 600 && !idle(); i++) await frames(1);
  const ring = gi.pool.cover, s0 = { ...ring.stats }, town = new THREE.Group();
  town.name = 'burst'; engine.scene.add(town);
  for (let f = 0; f < 10; f++) {
    for (let k = 0; k < 30; k++) { const n = f * 30 + k; box(`roof${n}`, 2, 0.2, 2, -30 + (n % 20) * 3, 2.5, 8 + Math.floor(n / 20) * 3, town); }
    engine.dev.step(1 / 60);
  }
  const burst = { frames: 10, meshes: town.children.length, redrawsWhileAdding: ring.stats.redraws - s0.redraws };
  for (let i = 0; i < 600 && !idle(); i++) await frames(1);
  const st = ring.stats;
  Object.assign(burst, { requests: st.requests - s0.requests, merged: st.merged - s0.merged, redraws: st.redraws - s0.redraws, passes: st.passes - s0.passes, lands: st.lands - s0.lands });
  // covered probes on the probe lattice over the window's probe rows (the layering test of probes, giCover.js coveredAt)
  const L = TEXELS_PER_SPACING, t = ring.texel, sp = L * t, at = ring.at, S = ring.size;
  const covered = (top, bottom) => { let n = 0; for (let j = 0; j < S; j += L) for (let i = 0; i < S; i += L) { const k = ring.index(at.x + i, at.z + j);
    for (let r = 0; r < ring.rows; r++) if (coveredAt(top[k], bottom[k], ring.lat0 + ((at.y + r) * L + 0.5) * t, EPS * sp)) n++; } return n; };
  const snap = { top: ring.top.slice(), bottom: ring.bottom.slice(), solid: ring.solid?.slice() ?? null };
  const w = ring.worldRect({ x0: at.x, z0: at.z, x1: at.x + S, z1: at.z + S });
  ring.invalidate({ min: { x: w.x0, z: w.z0 }, max: { x: w.x1 - t / 2, z: w.z1 - t / 2 } });
  for (let i = 0; i < 600 && !idle(); i++) await frames(1);
  const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
  let heights = 0, solid = 0;
  for (let k = 0; k < S * S; k++) if (!same(snap.top[k], ring.top[k]) || !same(snap.bottom[k], ring.bottom[k])) heights++;
  if (snap.solid) for (let k = 0; k < snap.solid.length; k++) if (snap.solid[k] !== ring.solid[k]) solid++;
  const result = { burst, sameWindow: ring.at === at, heightsDiffer: heights, countsDiffer: solid, counted: !!snap.solid, coveredAfterBurst: covered(snap.top, snap.bottom), coveredFull: covered(ring.top, ring.bottom) };
  engine.scene.remove(town); gi.set({ auto: false }); await frames(4);
  return result;
};
// Static content keeps its matrices (render/staticGeometry.js freezeContent) and so does the scene (Engine.js): a roof placed as level content has its matrices kept, a
// direct write moves nothing and the dev watch names it (static-moved), leaving the scene gives them back. A game roof moved by its handle (thing.set) still moves
// with nothing above forcing its matrix, and the GI cover redraws where it was and where it is (the move counts as leaving and entering, core/scene/sceneDelta.js reenter)
window.staticMoveRun = async () => {
  const gi = engine.gfx.gi, frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  gi.set({ auto: true });
  const ring = () => gi.pool?.cover, idle = () => ring()?.at && !ring().queue.length && !ring().busy, settle = async () => { for (let i = 0; i < 600 && (i < 4 || !idle()); i++) await frames(1); };
  await settle();
  const level = new THREE.Group(); level.name = 'levelBits'; level.position.set(-20, 0, 14);
  const slab = box('levelSlab', 2, 0.3, 2, 0, 3, 0, level);
  engine.add(level, { owner: 'level' });
  const prop = new THREE.Group(); prop.name = 'prop';
  const roof = box('propRoof', 3, 0.3, 3, 0, 0, 0, prop);
  prop.position.set(-12, 4, 9);
  engine.add(prop, { id: 'prop' });
  await settle();
  const c = ring(), top = (x, z) => c.top[c.index(c.texelOf(x), c.texelOf(z))];
  const kept = { level: !level.matrixAutoUpdate && !slab.matrixAutoUpdate, scene: !engine.scene.matrixAutoUpdate, prop: prop.matrixAutoUpdate && roof.matrixAutoUpdate, slabTop: top(-20, 14) };
  const before = { old: top(-12, 9), new: top(-4, 9) }, s0 = c.stats.requests;
  const ran = engine.ops.run('thing.set', { id: 'prop', position: [-4, 4, 9] });
  await settle();
  const after = { ok: ran.ok, world: new THREE.Vector3().setFromMatrixPosition(roof.matrixWorld).toArray(), requests: c.stats.requests - s0, old: top(-12, 9), new: top(-4, 9) };
  // written directly: the slab does not move (its matrix is kept) and the dev watch names it within one round of the kept set
  const warns = [], warn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); warn(...a); };
  slab.position.x += 2;
  try { await frames(8); } finally { console.warn = warn; }
  const direct = { world: new THREE.Vector3().setFromMatrixPosition(slab.matrixWorld).toArray(), said: warns.filter(t => t.includes('static-moved')).map(t => t.slice(0, 200)) };
  slab.position.x -= 2;
  engine.scene.remove(level); engine.remove(prop); gi.set({ auto: false }); await frames(4);
  return { kept, before, after, direct, thawed: level.matrixAutoUpdate && slab.matrixAutoUpdate };
};
// inspect gi / inspect hdr and the GI window (render/gi.js windowSync): the camera moved without a frame in between is "not synced" (a measurement would read the old ring
// indices), one step later it is; the reading back at the first pose equals the one before the trips. Jumps: far into negative coordinates, and exactly one window
// width (the ring modulo of the origin is the same, the origin is not).
window.giInspectMoveRun = async () => {
  const gi = engine.gfx.gi, cam = engine.camera, frames = async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); } };
  const h = gi.add({ kind: 'volume', fit: room });
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) await frames(1);
  await frames(150);
  const p = gi.pool, wide = p.window.size.x * p.brickSize;
  const home = cam.position.clone();
  // the small step goes towards the middle of the window cell, so it cannot cross a cell edge whichever side of the cell home is on
  const frac = (home.x - p.shift) / p.brickSize - Math.floor((home.x - p.shift) / p.brickSize), nudge = frac < 0.5 ? 0.01 : -0.01;
  const reading = async () => { const r = await engine.dev.inspect.gi(); return { ok: r.ok, notSynced: r.data?.notSynced ?? null, now: r.data?.now ?? null, baseline: r.data?.baseline ?? null }; };
  const first = await reading();
  const small = (() => { cam.position.x += nudge; return gi.windowSync(); })();   // inside the same cell: nothing to wait for
  cam.position.copy(home);
  const trips = [];
  for (const d of [[-1234.5, 0, 77.7], [wide, 0, 0], [-wide * 3 - 1, 0, -wide]]) {
    cam.position.copy(home).add(new THREE.Vector3(...d));
    const before = { sync: gi.windowSync(), gi: await reading(), hdr: await engine.dev.inspect.hdr({ width: 8, height: 8 }).then(() => null, err => err.code) };
    await frames(2);
    const after = { sync: gi.windowSync(), hdr: await engine.dev.inspect.hdr({ width: 8, height: 8 }).then(() => null, err => err.code) };
    trips.push({ d, before, after });
  }
  // the window left the room, so its bricks went and are baked again on the way back: wait for them as for the first time (the same converged light)
  cam.position.copy(home); await frames(2);
  for (let i = 0; i < 400 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) await frames(1);
  await frames(150);
  const back = await reading(), back2 = gi.windowSync();
  // the switch off: the window does not follow the camera, which is not a "stale" window
  const sw = engine.mod.get('gi.enabled'); sw.take({ owner: 'sync-test', set: false });
  await frames(3); cam.position.x += 500;
  const off = { sync: gi.windowSync(), gi: (await engine.dev.inspect.gi()).data?.notSynced ?? null }; sw.release('sync-test');
  return { first, small, trips, back, back2, off };
};

// A second engine with a volume before start, disposed during its startup compile: once the main compile settled (at 'main') or once the capture's compile
// items settled (at 'capture'). Nothing of the capture's warm-up may draw after the dispose (core/engine/startup.js, render/probeCapture.js compileCapture,
// render/gi.js _compileCapture): counted are draws through a camera array (the capture and the visibility pass) after it
window.disposeDuringStart = async at => {
  const c = document.createElement('canvas'); c.width = c.height = 64; document.body.append(c);
  const e = createEngine({ canvas: c, pixelRatio: 1, adaptiveResolution: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-gi-dispose', urlState: false });
  e.gfx.gi.set({ auto: false });
  e.gfx.gi.add({ kind: 'volume', name: 'disposed', box: { min: [-1, 0, -1], max: [1, 1, 1] } });
  e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ roughness: 0.7 })));
  const r = e.renderer, draw = r.render;
  let gone = false, after = 0, captureCompiles = 0;
  r.render = function (scene, camera) { if (gone && camera?.isArrayCamera) after++; return draw.apply(this, arguments); };
  const end = () => { gone = true; e.dispose(); };
  if (at === 'main') { const all = e.gfx.compileAll; e.gfx.compileAll = root => all(root).then(end); }
  // the capture's compileAsync is the one through a camera array
  if (at === 'capture') { const compile = r.compileAsync; r.compileAsync = function (obj, camera) { const p = compile.apply(this, arguments); return camera?.isArrayCamera ? p.then(end) : p; }; }
  const capture = e.gfx.gi._compileCapture;
  e.gfx.gi._compileCapture = function () { captureCompiles++; return capture.call(this); };
  const started = await e.start().then(() => 'started', err => err.code ?? String(err));
  for (let i = 0; i < 30; i++) await new Promise(requestAnimationFrame);   // what the warm-up chain would still do lands in these frames
  c.remove();
  return { at, started, gone, after, captureCompiles };
};
window.ready = true;
