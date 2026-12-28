#!/usr/bin/env node
// The smallest room that shows whether indirect light is right: a closed box room (4 x 2.5 x 6 m inside, 0.2 m walls, every surface diffuse albedo 0.5) with one window
// opening and a table, lit only through the window. One column per process (one native process at a time):
//   node examples/gi-room-check.mjs --column pt|low|medium|high|low-noRT [--lighting sky|daylight] [--out dir] [--settle N] [--spp N] [--bounces N] [--diffuse]
//     --diffuse: pt column only, drops the specular lobe (pathtrace.js ptDiffuseOnly), so the room is pure Lambert 0.5 like an independent Cycles Diffuse-BSDF room (tools/ptcheck); write it to its own --out
//     --gi: low-noRT column only, puts one GI volume (engine.gfx.gi) on the room's inside faces and waits for its bake: the volume's light against the path tracer, in absolute terms (write it to its own --out)
//     --auto-gi: low-noRT only, use automatic placement instead of a manual volume. Reuse the pt column's AOV files in --out.
//     --bake-lightmap DIR [--bake-quality q] [--bake-spp n] [--spike-out dir]: pt column, bakes the room (all static) with the lightmap baker and stops; --lightmap DIR: low-noRT column, the raster path reads that bake instead of a GI volume, judged by --check on lightmap design 8 item 3's lines
//     --check fixture.json: with --gi, judge the volume against a stored path-traced reference (examples/fixtures/gi-room-sky-pt.json; see checkAgainst), exit 1 on a miss
//     --yaw DEG: turn the room about y (sky lighting; with --gi the volume is the turned room's world box, so the walls no longer sit on the probe grid: design 11.5 test 3)
//     --gi-level L: with --gi, the GI point's level (low | medium | high: probe spacing 1.5 / 1.25 / 1 m) instead of the column preset's
//     --gi-pass N: with --gi, measure after the volume's first N passes instead of when it is ready (pass by pass against the path tracer). N = 1 also prints the first-hop
//       table: on the window pixels of examples/fixtures/gi-room-window-pixels.json, the tier's E against the analytic first hop and against the ideal probe reading
//       (engine tests/fixtures/giRoomAnalytic.mjs: snapped probes holding the L2 projection of what they see, read by the shader's CPU twin readProbeCell). With --check as well, the run then bakes on
//       to ready and judges the converged frame, so one process gives both.
//     --probe-dump x,z1,z2,...: with --gi-pass 1, for the floor pixels nearest (x, 0, zi): the 8 probes of the cell (native positions, layers, SH E, wrap, Chebyshev r,
//       weights, alpha read back from the pool on the CPU), f, c0 / c1, keep, the sky ratio, the bounce factor and the fallback share, beside the ideal probes, and which
//       of the design's branches (gi-opening design §5 step 1) the numbers fall into
//     --probe-dump-wall y,z1,z2,...: the same for the side wall pixels (region 'side wall z0-2', x = 2) nearest (2, y, zi)
//     --probe-dump-window y,x1,x2,...: the same for the window wall's inside pixels (region 'window wall (inside)', z = 0) nearest (xi, y, 0)
//     --sh-face S: with --gi, the SH capture's face size in px (gi.shFace; shipped = probes.js SH_FACE, the same on every tier, not a game option): diagnosis only
//     --converge: with --gi-pass 1, after the first-hop table at S (= --sh-face or SH_FACE) re-bake pass 1 at S/4 and S/2 in the same process (h.refresh(), cold again) and judge
//       whether the mechanism reading (native / ideal) settles with precision: d1 = |r(S/2) - r(S/4)|, d2 = |r(S) - r(S/2)|, pass when d2 <= d1 / 2 or d2 <= 0.02
//       (gi-opening design §8.4: converged and within 10 % passes; converged but off is a mechanism or model bug; not converged = the capture still aliases). Then S again for --check
//     --shift-x / --shift-y / --shift-z D: move the whole room D metres along that axis (the probe grid stays): walls meet the grid at another phase (alignment sweep,
//       gi-opening design §8.7.7 item 4: the mechanism gate holds at every point of all three; the quality range [0.8, 1.25] is judged at the default phase only). The pt AOV of the unshifted room is reused (the cameras move with the room)
//     --refine K: with --gi, the captures per probe after the bounce passes converge (gi.refineK; shipped = the tier's 4 / 6 / 8): K = 1 for timing against the shipped K.
//       The run waits for the refine to finish before it measures (with --gi-pass 1 that is the K-capture mean of the pure first hop)
//     --seed S: with --gi, the rotation seed (gi.captureSeed, shipped 0). Each run writes its brick samples to brick-samples-<spacing>-k<K>-s<S>.json in --out
//   node examples/gi-room-check.mjs --seed-diff a.json b.json [c.json d.json]: report only (design §8.7.7 item 6): d(K) = rms over the samples of |E(a) - E(b)| / ideal L2
//     for two seeds at K (and d(2K) from c, d at 2K), the ratio d(2K) / d(K); below the noise floor it says so, d(K) = 0 is a failure (the rotation does nothing)
//   node examples/gi-room-check.mjs --dump-pixels [--out dir]   writes the window regions' pixels (position, normal) of the pt AOV in --out to
//     examples/fixtures/gi-room-window-pixels.json (geometry only, made once; the Node test gi snap window and the first-hop table read it)
//     --bounces: the pt column's indirect bounces (default 64); 1 = the ray tiers' own traced bounce, for comparing them without the radiance cache (write it to its own --out)
//   node examples/gi-room-check.mjs --table [--lighting sky|daylight] [--out dir]     prints every column that has run, as a ratio to the path tracer
// --lighting sky: a uniform sky of radiance 1 (scene.background = a Color), no sun; daylight: the physical sky and sun, the window turned to the sun.
// Exposure is fixed at 1, so the linear frame is radiance. The frame is cut into regions by world position (pathtrace.js aov, written by the pt column, which therefore runs first):
// a line of floor patches from the window to the back wall, the ceiling near and far, the back wall, the floor under the table against the open floor beside it, the floor
// corner against the floor centre. Pixels in direct sun are left out of every region (and reported alone), so a region's light is indirect light.
// Each tier column also reads its indirect irradiance alone (rtNodes debugView: E / PI, an albedo-1 surface), so "the light is missing" and "the light is not applied" can be told apart.
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { ceilingBlotch } from '../../engine/core/inspect/ceilingBlotch.js';
import { optionReader } from '../src/cliOpt.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const args = process.argv.slice(2), opt = optionReader(args);
const CHAR = args.includes('--character'), CHAR_AT = [-1.0, 3.0];
const LIGHTING = opt('--lighting') ?? 'sky', COLUMN = opt('--column');
const OUT = resolve(opt('--out') ?? resolve(import.meta.dirname, '../out/gi-room'));
const COLUMNS = ['pt', 'low', 'medium', 'high', 'low-noRT'];
const [W, H] = [480, 272];
const SETTLE = Number(opt('--settle') ?? 400), SPP = Number(opt('--spp') ?? 512), BOUNCES = Number(opt('--bounces') ?? 64);
const ALBEDO = 0.5, YAW = Number(opt('--yaw') ?? 0), SHIFT = ['x', 'y', 'z'].map(a => Number(opt(`--shift-${a}`) ?? 0));
const PIXELS = resolve(import.meta.dirname, 'fixtures/gi-room-window-pixels.json');
/** the read point the ideal model uses: the shader's own (R = readPoint, delta off the surface along the normal, picks the cell and the trilinear weights) */
const IDEAL_READ = 'R';
const ANALYTIC = '../../engine/tests/fixtures/giRoomAnalytic.mjs';
/** the window regions judged on the same pixels by the Node test and the first-hop table (gi-opening design §4) */
const WINDOW_REGIONS = ['floor z0-1', 'side wall z0-2', 'window wall (inside)', 'floor corner (0.15 m)'];
// Two views of the same room (room coordinates: x across, y up, z from the window wall at 0 to the back wall at 6): one from above for the floor line, the ceiling and the corner,
// one from the floor for what is under the table.
const CAMS = { high: { pos: [-1.6, 1.9, 5.6], target: [0.9, 0.4, 2.2], fov: 80 }, low: { pos: [-1.7, 0.35, 4.6], target: [0.6, 0.1, 2.6], fov: 70 }, up: { pos: [-1.6, 0.5, 5.6], target: [0.8, 2.4, 2.0], fov: 80 } };
mkdirSync(OUT, { recursive: true });
const resFile = c => resolve(OUT, `${LIGHTING}-${c}.json`);

// ---- regions: a name per pixel class, from the pixel's room-space position p and normal n (sun-lit pixels are handled by the caller)
function regionsOf(cam, p, n, up) {
  const out = [];
  const floor = n[1] > 0.9 && Math.abs(p[1]) < 0.02 && Math.abs(p[0]) < 2 && p[2] > 0 && p[2] < 6;
  if (cam === 'high') {
    if (floor && p[0] > 0.8 && p[0] < 1.7) out.push(`floor z${Math.floor(p[2])}-${Math.floor(p[2]) + 1}`);
    if (floor && p[0] > 1.85 && p[2] > 5.85) out.push('floor corner (0.15 m)');
    // floor profile at the side wall's foot, 5 cm bins from the wall inward (z 2.5-5.5): neighbours must not jump (a seam in the face coordinates would)
    if (floor && p[2] > 2.5 && p[2] < 5.5 && p[0] > 1.5 && p[0] < 2) out.push(`foot ${String(Math.floor((2 - p[0]) / 0.05)).padStart(2, '0')}`);
    if (floor && p[0] > 0.8 && p[0] < 1.4 && p[2] > 5 && p[2] < 5.6) out.push('floor near corner');
    if (n[2] < -0.9 && p[2] > 5.95 && p[1] > 0.5 && p[1] < 2) out.push('back wall');
    if (n[0] < -0.9 && p[0] > 1.95 && p[1] > 0.5 && p[1] < 2) out.push(`side wall z${Math.floor(p[2] / 2) * 2}-${Math.floor(p[2] / 2) * 2 + 2}`);
  }
  if (cam === 'low' && CHAR && floor) {
    const d = Math.hypot(p[0] - CHAR_AT[0], p[2] - CHAR_AT[1]);
    if (d > 0.28 && d < 0.5) out.push('feet ring 0.28-0.5 m');
    if (d > 0.9 && d < 1.2) out.push('floor 0.9-1.2 m from the feet');
  }
  if (cam === 'low') {
    if (floor && Math.abs(p[0]) < 0.45 && p[2] > 2.75 && p[2] < 3.25 && up < 1) out.push('floor under table');
    if (floor && p[0] > 0.8 && p[0] < 1.3 && p[2] > 2.75 && p[2] < 3.25) out.push('floor beside table');
  }
  if (cam === 'up') {
    if (n[1] < -0.9 && p[1] > 2.45) out.push(`ceiling z${Math.floor(p[2] / 2) * 2}-${Math.floor(p[2] / 2) * 2 + 2}`);
    if (n[2] > 0.9 && p[2] < 0.05 && p[2] > -0.05 && (p[1] < 0.8 || p[1] > 2.2)) out.push('window wall (inside)');
  }
  return out;
}

if (args.includes('--table')) { printTable(); process.exit(0); }
if (args.includes('--dump-pixels')) { dumpPixels(); process.exit(0); }
if (args.includes('--seed-diff')) process.exit(seedDiff(args.slice(args.indexOf('--seed-diff') + 1).filter(x => !x.startsWith('--'))));
if (!COLUMNS.includes(COLUMN)) throw new Error(`gi-room-check: --column ${COLUMN} (has ${COLUMNS.join(', ')})`);

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { getRTUniforms } = await import('../src/rtNodes.js');
const [tier, rt] = COLUMN === 'pt' ? ['low', true] : COLUMN === 'low-noRT' ? ['low', false] : [COLUMN, true];
const engine = createEngine({ tools: true, brickGi: args.includes('--gi') || args.includes('--auto-gi'), title: `gi-room ${LIGHTING} ${COLUMN}`, name: 'gi-room-check', width: W, height: H, headless: true, lights: false, quality: { preset: tier, rt, ddgi: false, exposure: { ev100: exposureToEv100(1) } }, assets: { root: dirname(import.meta.dirname), cacheDir: resolve(import.meta.dirname, '../out/room-cache') } });
// 这个夹具量的是一个体积对 pt（--gi）与没有体积的稳底（其余列）：自动铺在 render/gi.js 默认就是关的，这里仍写明关，让夹具不随默认变（开着屋檐、地面下的格会多出引擎自己放的 brick）
const autoGI = args.includes('--auto-gi');
if (autoGI && (COLUMN !== 'low-noRT' || args.includes('--gi') || opt('--lightmap'))) throw new Error('--auto-gi needs low-noRT without --gi or --lightmap');
engine.gfx.gi.set({ auto: autoGI });
await engine.start();
const scene = engine.scene;
if (COLUMN !== 'pt') engine.renderer.debug.captureIrradiance = true;
if (args.includes('--diffuse')) scene.userData.ptDiffuseOnly = true;

// ---- the room: boxes with thickness (closed solids, so no surface is seen from behind), one material
const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO), roughness: 1, metalness: 0 });
const room = new THREE.Group();
const box = (x0, x1, y0, y1, z0, z1) => { const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat); m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2); m.castShadow = m.receiveShadow = true; room.add(m); return m; };
const T = 0.2;
box(-2 - T, 2 + T, -T, 0, -T, 6 + T);           // floor slab
box(-2 - T, 2 + T, 2.5, 2.5 + T, -T, 6 + T);    // ceiling slab
box(-2 - T, -2, 0, 2.5, -T, 6 + T);             // side walls
box(2, 2 + T, 0, 2.5, -T, 6 + T);
box(-2, 2, 0, 2.5, 6, 6 + T);                   // back wall
box(-2, -1, 0, 2.5, -T, 0); box(1, 2, 0, 2.5, -T, 0); box(-1, 1, 0, 0.9, -T, 0); box(-1, 1, 2.1, 2.5, -T, 0);   // window wall: opening x -1..1, y 0.9..2.1
// table top and legs; the analytic first hop reads them as furniture (analyticRoom): from deep in the room the top hides the window's lower half
const furniture = [box(-0.6, 0.6, 0.70, 0.75, 2.6, 3.4)];
for (const [x, z] of [[-0.55, 2.65], [0.55, 2.65], [-0.55, 3.35], [0.55, 3.35]]) furniture.push(box(x - 0.03, x + 0.03, 0, 0.70, z - 0.03, z + 0.03));
const ground = new THREE.Mesh(new THREE.PlaneGeometry(190, 190).rotateX(-Math.PI / 2), mat);   // inside the 100 m reach of the GI rays, so every method sees the same ground
ground.position.y = -0.1; ground.receiveShadow = true;
scene.add(room, ground);
// --character: a 1.7 m figure (capsule, albedo 0.5) standing on the floor, moving (userData.static = false: not baked, hidden from the bake's rays, but in the pt reference and the raster picture).
// Its feet ring on the floor is what a lightmap cannot show (the bake has no character): the ratio of the ring against the path tracer (lightmap design 8 item 14, report only).
if (CHAR) { const c = new THREE.Mesh(new THREE.CapsuleGeometry(0.25, 1.2, 8, 16), mat); c.position.set(CHAR_AT[0], 0.85, CHAR_AT[1]); c.userData.static = false; c.castShadow = true; c.name = 'character'; scene.add(c); }

if (LIGHTING === 'sky') {
  scene.background = new THREE.Color(1, 1, 1);
  // without rays the sky reaches the surfaces through scene.environment only (a background colour lights nothing): the same uniform radiance 1 as an environment map,
  // so the ground outside the window is lit as the path tracer lights it (it sends light up through the window onto the ceiling)
  if (!rt) { const env = new THREE.DataTexture(new Float32Array(4 * 4 * 2).fill(1), 4, 2, THREE.RGBAFormat, THREE.FloatType); env.mapping = THREE.EquirectangularReflectionMapping; env.needsUpdate = true; scene.environment = env; }
}
else if (LIGHTING === 'daylight') {
  const { daylight, sunTravel, SUN_LUX } = await import('./room-view/daylight.js');
  const travel = sunTravel(THREE);
  room.rotation.y = Math.atan2(-travel.x, -travel.z) + Math.PI;   // the window's outward side (room -z) faces the sun
  room.updateMatrixWorld(true);
  await daylight(THREE, engine, scene, { center: new THREE.Vector3(0, 1.25, 0), radius: 12 });
  console.log(`sun elevation ${(Math.asin(-travel.y) * 180 / Math.PI).toFixed(1)} deg, ${SUN_LUX} lux`);
} else throw new Error(`gi-room-check: --lighting ${LIGHTING}`);
if (YAW) room.rotation.y = YAW * Math.PI / 180;
room.updateMatrixWorld(true);
// the pt AOV is of the unshifted room: its world positions go to room space through this matrix (the cameras move with the room, so the pixels are the same)
const aovToRoom = room.matrixWorld.clone().invert();
if (SHIFT.some(Boolean)) { room.position.add(new THREE.Vector3(...SHIFT)); room.updateMatrixWorld(true); }
const inner = () => { const b = new THREE.Box3(); for (const x of [-2, 2]) for (const y of [0, 2.5]) for (const z of [0, 6]) b.expandByPoint(new THREE.Vector3(x, y, z).applyMatrix4(room.matrixWorld)); return { min: b.min.toArray(), max: b.max.toArray() }; };

// --bake-lightmap DIR (pt column, which has the ray tracing the bake needs): bake this room (every mesh is static, the ground too, so the bake's ray scene holds all of them) and stop.
// --lightmap DIR (low-noRT column): read that bake on the raster path instead of a GI volume; judged with --check like a volume is.
if (opt('--bake-lightmap')) {
  if (COLUMN !== 'pt') throw new Error('gi-room-check: --bake-lightmap runs in the pt column (the bake needs ray tracing)');
  const { createLightmapBaker } = await import('../src/lightmapBake.js');
  const report = await createLightmapBaker(engine, { dir: resolve(opt('--bake-lightmap')), quality: opt('--bake-quality') ?? 'low', spp: opt('--bake-spp') ? Number(opt('--bake-spp')) : undefined, spikeOut: opt('--spike-out') ? resolve(opt('--spike-out')) : undefined }).done;
  console.log(`lightmap bake: ${report.meshes} meshes, ${report.pages.length} page(s), ${report.seconds.toFixed(1)} s, ${(report.raysPerSecond / 1e9).toFixed(3)} Gray/s over ${report.traceSeconds.toFixed(1)} s of tracing`);
  for (const p of report.pages) console.log(`  ${p.file} occupancy ${(100 * p.occupancy).toFixed(0)} %  valid ${(100 * p.validTexels).toFixed(0)} %  raster ${p.rasterSeconds.toFixed(1)} s, trace ${p.traceSeconds.toFixed(1)} s, clean-up ${p.cleanSeconds.toFixed(1)} s`);
  await engine.dispose();
  process.exit(0);
}
if (opt('--lightmap')) {
  if (COLUMN !== 'low-noRT') throw new Error('gi-room-check: --lightmap is for the low-noRT column');
  const set = await engine.gfx.lightmap.load(resolve(opt('--lightmap')));
  await set.whenReady;
  console.log('lightmap', JSON.stringify(engine.describe().render.lightmap));
}
const cam = engine.camera;
let vol = null, stopAt = Infinity, setupFailed = 0;
if (args.includes('--gi')) {
  if (COLUMN !== 'low-noRT') throw new Error('gi-room-check: --gi is for the low-noRT column (the ray tiers do not read GI volumes)');
  
  // --gi-pass N: the scheduler starts no pass after the N-th (gi.passLimit), so the SETTLE frames below show pass N and do not bake on to convergence
  stopAt = args.includes('--gi-pass') ? Number(args[args.indexOf('--gi-pass') + 1]) : Infinity;
  engine.gfx.gi.passLimit = stopAt;
  // a turned room: the volume is the world box of its inner box (fit: room is for rooms on the world axes)
  vol = engine.gfx.gi.add(YAW ? { kind: 'volume', name: 'room', box: inner() } : { kind: 'volume', name: 'room', fit: room });
  // --gi-level low|medium|high: the GI point's level (probe spacing 1.5 / 1.25 / 1 m), independent of the column's preset (the point exists once a volume does)
  if (opt('--gi-level')) engine.mod.get('gfx.gi').setBase(opt('--gi-level'));
  if (opt('--sh-face')) engine.gfx.gi.shFace = Number(opt('--sh-face'));
  if (opt('--refine')) engine.gfx.gi.refineK = Number(opt('--refine'));
  if (opt('--seed')) engine.gfx.gi.captureSeed = Number(opt('--seed'));
  // 第一跳表要纯第一跳：一遍分几批时后一批的第一遍读得到前一批刚烘的光（高档 12 个 brick = 8 + 4，后 4 个的贴窗探针多出 10-25%），所以量第一跳时烘焙索引全按冷的写
  if (stopAt === 1) { engine.gfx.gi.firstHopOnly = true; engine.gfx.gi.indexDirty = true; }
  // The fitted room stops below the open-sky sample layer. Capture a separate
  // control above the roof instead of reading uncaptured padding as black SH.
  const volumes = [vol];
  if (stopAt === 1 && LIGHTING === 'sky') {
    const [x, y, z] = SHIFT;
    volumes.push(engine.gfx.gi.add({ kind: 'volume', name: 'sky-control',
      box: { min: [x + 1, y + 9, z + 1], max: [x + 2, y + 10, z + 2] } }));
  }
  let done = false; Promise.all(volumes.map(v => v.whenReady)).then(() => { done = true; });
  for (let f = 0; f < 4000 && !done; f++) await engine.dev.step(1 / 60);
  // every pass, not just the first: the bounces come in pass by pass; --gi-pass N stops after N passes (pass 1 alone = the direct light and the sky through the window, no bounce yet)
  for (let f = 0; f < 4000 && vol.info().state !== 'ready' && vol.info().bakes < stopAt; f++) await engine.dev.step(1 / 60);
  // 精修排在反弹段之后、不挡 ready：等它做完（每个 brick 的均值里有 K 次采集，提前停的算做完），量的才是出货的 K 次平均
  const t0 = performance.now(), K = engine.gfx.gi.tierInfo.refine, refined = () => Math.min(...volumes.map(v => Number(v.info().refine.split('/')[0])));
  for (let f = 0; f < 8000 && refined() < K; f++) await engine.dev.step(1 / 60);
  // 超时还没做完：量到的不是出货的 K 次平均，判红（不是只打印）
  const refineDone = refined() >= K;
  if (!refineDone) setupFailed++;
  console.log(`${refineDone ? '' : '✗ refine did not finish within 8000 frames: '}gi refine ${vol.info().refine} (K = ${K}) after ${(performance.now() - t0).toFixed(0)} ms of stepped frames`);
  console.log('gi volume', JSON.stringify(vol.info()));
  console.log('gi pool lastBatch', JSON.stringify(engine.describe().render.gi.pool?.lastBatch));
}
const toRoom = aovToRoom, nRoom = new THREE.Matrix3().setFromMatrix4(toRoom);

function aim(c) {
  cam.position.set(...c.pos).applyMatrix4(room.matrixWorld); cam.near = 0.05; cam.far = 1000; cam.fov = c.fov; cam.updateProjectionMatrix();
  cam.lookAt(new THREE.Vector3(...c.target).applyMatrix4(room.matrixWorld)); cam.updateMatrixWorld();
}
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

const v = new THREE.Vector3(), nv = new THREE.Vector3();
/** one measurement: every camera, regions and blotch; also returns each camera's frames ({ L, E? }) for the first-hop table and the probe dump */
async function measure() {
const result = { lighting: LIGHTING, column: COLUMN, regions: {}, path: null }, byCam = {};
for (const [name, c] of Object.entries(CAMS)) {
  aim(c);
  if (autoGI && name === Object.keys(CAMS)[0]) {
    let stable = 0;
    for (let i = 0; i < 4000 && stable < 60; i++) {
      await engine.dev.step(1 / 60);
      const pool = engine.describe().render.gi.pool;
      stable = pool?.auto?.baked > 0 && !pool.pending && !pool.cover.queued ? stable + 1 : 0;
    }
    const pool = engine.describe().render.gi.pool;
    console.log('auto GI', JSON.stringify(pool?.auto));
    if (stable < 60) throw new Error('automatic probe placement did not reach a stable first bake');
  }
  for (let f = 0; f < SETTLE; f++) await engine.dev.step(1 / 60);
  const aovFile = resolve(OUT, `${LIGHTING}-${name}.aov.bin`);
  let frames;   // { L: total radiance, E?: indirect irradiance / PI }
  if (COLUMN === 'pt') {
    const { createPathTracer } = await import('../src/pathtrace.js');
    const tracer = createPathTracer(engine.renderer, scene, cam, { width: W, height: H, maxBounces: BOUNCES });
    frames = { L: await tracer.render(SPP) };
    const aov = await tracer.aov();
    writeFileSync(aovFile, Buffer.from(aov.buffer, aov.byteOffset, aov.byteLength));
    tracer.dispose();
  } else {
    const q = engine.quality, rtu = getRTUniforms();
    frames = {};
    for (const [key, dbg] of [['L', 0], ['E', 1]]) {
      rtu.debugView.value = dbg; q.linearView(true);
      for (let f = 0; f < 16; f++) await engine.dev.step(1 / 60);
      const img = await q.readLinear();
      if (img.width !== W || img.height !== H) throw new Error(`gi-room-check: frame is ${img.width}x${img.height}, wanted ${W}x${H}`);
      frames[key] = img.data;
    }
    rtu.debugView.value = 0; q.linearView(false);
  }
  byCam[name] = frames;
  if (!existsSync(aovFile)) throw new Error(`gi-room-check: run --column pt first (no ${aovFile})`);
  const buf = readFileSync(aovFile), aov = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  for (let i = 0; i < W * H; i++) {
    if (aov[i * 12 + 3] < 0.5) continue;
    v.set(aov[i * 12], aov[i * 12 + 1], aov[i * 12 + 2]).applyMatrix4(toRoom);
    nv.set(aov[i * 12 + 4], aov[i * 12 + 5], aov[i * 12 + 6]).applyMatrix3(nRoom);
    const sun = aov[i * 12 + 7] > 0, inside = Math.abs(v.x) < 2.01 && v.z > -0.01 && v.z < 6.01 && v.y > -0.01 && v.y < 2.51;
    const names = sun ? (inside && name === 'high' ? ['(in direct sun)'] : []) : regionsOf(name, v.toArray(), nv.toArray(), aov[i * 12 + 8]);
    for (const r of names) {
      const e = result.regions[r] ??= { n: 0, L: 0, E: 0 };
      e.n++; e.L += lum(frames.L, i * 4); if (frames.E) e.E += lum(frames.E, i * 4);
    }
  }
  if (name === 'up') result.blotch = Object.fromEntries(Object.entries(frames).map(([k, img]) => [k, blotchOf(img, aov)]));
}
for (const e of Object.values(result.regions)) { e.L /= e.n; e.E = COLUMN === 'pt' ? null : e.E / e.n; }
result.path = engine.quality?.describe().path ?? null;
return { result, byCam };
}
let { result, byCam } = await measure(), failed = setupFailed;
if (stopAt === 1 && vol) {
  failed += await brickCheck();
  const top = await firstHopTable(byCam);
  failed += top.bad;
  if (opt('--probe-dump')) { const [x, ...zs] = opt('--probe-dump').split(',').map(Number); await probeDump(byCam, 'floor z0-1', zs.map(z => [x, 0, z])); }
  if (opt('--probe-dump-window')) { const [y, ...xs] = opt('--probe-dump-window').split(',').map(Number); await probeDump(byCam, 'window wall (inside)', xs.map(x => [x, y, 0])); }
  if (opt('--probe-dump-wall')) { const [y, ...zs] = opt('--probe-dump-wall').split(',').map(Number); await probeDump(byCam, 'side wall z0-2', zs.map(z => [2, y, z])); }
  if (args.includes('--converge')) failed += await converge(top.mech);
}
if (stopAt < Infinity && vol && opt('--check')) {
  // bake on to ready and judge the converged frame in the same process
  engine.gfx.gi.passLimit = Infinity; engine.gfx.gi.firstHopOnly = false; engine.gfx.gi.indexDirty = true;
  for (let f = 0; f < 6000 && vol.info().state !== 'ready'; f++) await engine.dev.step(1 / 60);
  console.log('gi volume (converged)', JSON.stringify(vol.info()));
  ({ result } = await measure());
}
writeFileSync(resFile(COLUMN), JSON.stringify(result, null, 1));
console.log(`gi-room-check ${LIGHTING} ${COLUMN}: wrote ${resFile(COLUMN)}`);
if (opt('--check')) failed += checkAgainst(resolve(opt('--check')));
await engine.dispose();
process.exit(failed ? 1 : 0);

// --check fixture.json: the GI volume's light in absolute terms against a stored path-traced reference (examples/fixtures/gi-room-sky-pt.json: the pt column at 65536 spp,
// regions only, so the test chain does not re-render the reference; the pt column still runs first at 1 spp for its world-position AOV, which cuts the frame into regions).
// The room's deep half (z > 2 m, lit by bounces) must be within [0.75, 1.25] of the reference: that is what a volume is for, and the
// roof-blind sky light it replaces is 10-30 x too bright there. Not judged, reported: the window side (0.94 m probe spacing spreads the window's light, design 8.5) and the
// corners / under the table / back wall (GTAO darkens the probe light a second time, gi foundation design 8 progress). The ceiling blotch (ceilingBlotch.js) must be on the
// line inspect gi draws, with the reference in place of inspect gi's flat baseline: reference x 1.25 + 0.01.
function checkAgainst(file) {
  const ref = JSON.parse(readFileSync(file, 'utf8'));
  const WINDOW = ['window wall (inside)', 'floor z0-1', 'floor z1-2', 'side wall z0-2'];
  const DEEP = ['ceiling z2-4', 'ceiling z4-6', 'floor z2-3', 'floor z3-4', 'floor z4-5', 'floor z5-6', 'side wall z2-4', 'side wall z4-6', 'floor near corner'];
  let bad = 0;
  const ratio = n => { const e = result.regions[n], p = ref.regions[n]; return e && p ? e.L / p.L : NaN; };
  const deepMean = DEEP.reduce((s, n) => s + ratio(n), 0) / DEEP.length;
  // a lightmap is judged on its own lines (lightmap design 8, item 3): the deep nine and the corner / under the table / back wall, each L/pt within [0.9, 1.1], no deep-mean normalisation
  const LM_ONLY = ['floor corner (0.15 m)', 'floor under table', 'back wall'], lm = !!opt('--lightmap');
  for (const [name, p] of Object.entries(ref.regions)) {
    const k = ratio(name), win = !lm && WINDOW.includes(name), kw = k / deepMean, judged = DEEP.includes(name) || win || (lm && LM_ONLY.includes(name));
    const lo = lm ? 0.9 : 0.75, hi = lm ? 1.1 : 1.25;
    const ok = !judged || (win ? kw >= 0.75 && kw <= 1.25 : k >= lo && k <= hi);
    if (!ok) bad++;
    console.log(`${judged ? (ok ? '✓' : '✗') : ' '} ${name.padEnd(22)} L/pt ${Number.isFinite(k) ? k.toFixed(3) : '-'}${win ? `  / deep mean ${deepMean.toFixed(3)} = ${kw.toFixed(3)}  [0.75, 1.25]` : judged ? `  [${lo}, ${hi}]` : '  (reported)'}`);
  }
  // wall-foot profile (floor 5 cm bins): the ratio of neighbouring bins with pixels must stay <= 1.1 (design 11.5 test 3)
  const foot = Object.keys(result.regions).filter(n => n.startsWith('foot ')).sort().filter(n => result.regions[n].n >= 3);
  let worst = 1;
  for (let i = 1; i < foot.length; i++) { const a = result.regions[foot[i - 1]].L, b = result.regions[foot[i]].L; worst = Math.max(worst, a / b, b / a); }
  if (foot.length > 1) { const okF = worst <= 1.1; if (!okF) bad++; console.log(`${okF ? '✓' : '✗'} wall-foot profile ${foot.length} bins, worst neighbour ratio ${worst.toFixed(3)}  [<= 1.1]`); }
  const b = result.blotch?.L?.value, rb = ref.blotch?.L?.value, okB = b <= rb * 1.25 + 0.01;
  if (!okB) bad++;
  console.log(`${okB ? '✓' : '✗'} ceiling blotch ${b} on ${result.blotch?.L?.coverage} of the ceiling pixels (reference ${rb} on ${ref.blotch?.L?.coverage ?? 'an unknown share; regenerate the fixture with this measure'}, line x 1.25 + 0.01)`);
  console.log(bad ? `gi-room-check --check: ${bad} failed` : 'gi-room-check --check: ok');
  return bad;
}

// Ceiling blotch of the 'up' view with the engine's algorithm (core/inspect/ceilingBlotch.js, world-scale fit), but NOT on inspect gi's input: here each grid pixel is the mean
// of a 5 x 5 block of this frame over the block pixels on the centre pixel's plane (an edge pixel does not mix the wall into the ceiling), which averages the path tracer's
// noise down 25 times, and the frame is the total radiance L (sun included), not the indirect-only frame at 384 x 216 that inspect gi reads. On this ceiling the sun does not
// land (it comes through the window onto the floor), so L is indirect light here; the coverage printed beside the value says how much of the ceiling the 96 x 54 block grid resolves.
// shortcut: block grid and total light instead of inspect gi's per-pixel indirect frame, because full-resolution path-traced pixels carry too much noise for the fit and an
// indirect-only path-traced image needs a tracer run to check; upgrade when the tracer can render the indirect frame at 384 x 216 with enough samples (then call ceilingBlotch on it directly).
function blotchOf(img, aov) {
  const B = 5, w = Math.floor(W / B), h = Math.floor(H / B), L = new Float32Array(w * h * 4), N = new Float32Array(w * h * 4), P = new Float32Array(w * h * 4);
  for (let by = 0; by < h; by++) for (let bx = 0; bx < w; bx++) {
    const c = ((by * B + 2) * W + bx * B + 2) * 12, o = (by * w + bx) * 4;
    if (aov[c + 3] < 0.5) continue;
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = 0; dy < B; dy++) for (let dx = 0; dx < B; dx++) {
      const p = (by * B + dy) * W + bx * B + dx, a = p * 12;
      if (aov[a + 3] < 0.5) continue;
      const dot = aov[a + 4] * aov[c + 4] + aov[a + 5] * aov[c + 5] + aov[a + 6] * aov[c + 6];
      const off = (aov[a] - aov[c]) * aov[c + 4] + (aov[a + 1] - aov[c + 1]) * aov[c + 5] + (aov[a + 2] - aov[c + 2]) * aov[c + 6];
      if (dot < 0.95 || Math.abs(off) > 0.05) continue;
      r += img[p * 4]; g += img[p * 4 + 1]; b += img[p * 4 + 2]; n++;
    }
    L.set([r / n, g / n, b / n, 1], o); N.set([aov[c + 4], aov[c + 5], aov[c + 6], 1], o); P.set([aov[c], aov[c + 1], aov[c + 2], 1], o);
  }
  // world-scale fit (ceilingBlotch.js BLOTCH_H): pixels the grid cannot resolve are rejected, coverage says how much of the ceiling the number speaks for
  const { value, pixels, rejected, coverage } = ceilingBlotch(L, N, P, w, h);
  return { value: Math.round(value * 10000) / 10000, pixels, rejected, coverage: Math.round(coverage * 100) / 100 };
}

function printTable() {
  const res = Object.fromEntries(COLUMNS.filter(c => existsSync(resFile(c))).map(c => [c, JSON.parse(readFileSync(resFile(c), 'utf8'))]));
  if (!res.pt) throw new Error('gi-room-check: no pt column yet');
  const cols = Object.keys(res).filter(c => c !== 'pt'), names = Object.keys(res.pt.regions).sort();
  const pad = (s, n) => String(s).padEnd(n), num = x => x == null ? '   -  ' : x.toPrecision(3).padStart(7);
  console.log(`gi-room ${LIGHTING}: radiance L of each region (albedo ${ALBEDO}); per tier: L, L / path tracer, and albedo * E / PI over the path tracer's L (E = the tier's indirect irradiance alone)`);
  console.log(pad('region', 24) + pad('px', 7) + pad('pt L', 9) + cols.map(c => pad(`${c}: L  L/pt  aE/pt`, 26)).join(''));
  for (const r of names) {
    const p = res.pt.regions[r];
    if (p.n < 40) continue;
    console.log(pad(r, 24) + pad(p.n, 7) + pad(num(p.L), 9) + cols.map(c => { const e = res[c].regions[r]; return pad(e ? `${num(e.L)} ${num(e.L / p.L)} ${num(ALBEDO * e.E / p.L)}` : '-', 26); }).join(''));
  }
  const ratio = (a, b) => cols.map(c => { const x = res[c].regions[a], y = res[c].regions[b]; return `${c} ${x && y ? (x.L / y.L).toFixed(2) : '-'}`; }).join('  ');
  const pr = (a, b) => res.pt.regions[a] && res.pt.regions[b] ? (res.pt.regions[a].L / res.pt.regions[b].L).toFixed(2) : '-';
  for (const [a, b] of [['floor z0-1', 'floor z5-6'], ['floor under table', 'floor beside table'], ['floor corner (0.15 m)', 'floor near corner'], ['ceiling z0-2', 'ceiling z4-6'], ['ceiling z2-4', 'floor z2-3']])
    console.log(`  ${a} / ${b}: pt ${pr(a, b)}  ${ratio(a, b)}`);
  console.log(`  ceiling blotch ('up' view, the engine's ceilingBlotch.js on the block grid): pt ${res.pt.blotch?.L?.value ?? '-'} (coverage ${res.pt.blotch?.L?.coverage ?? '-'})  ${cols.map(c => `${c} ${res[c].blotch?.L?.value ?? '-'}`).join('  ')}`);
}

// ---- the first-hop gauge and the probe dump (gi-opening design §4-2, §5 step 1)


// --dump-pixels: the window regions' pixels of the pt AOV (unturned, unshifted room: world = room coordinates) -> the fixture, rows [cam, pixel, x, y, z, nx, ny, nz]
function dumpPixels() {
  const regions = Object.fromEntries(WINDOW_REGIONS.map(n => [n, []])), r5 = x => Math.round(x * 1e5) / 1e5;
  for (const name of Object.keys(CAMS)) {
    const file = resolve(OUT, `${LIGHTING}-${name}.aov.bin`);
    if (!existsSync(file)) throw new Error(`gi-room-check --dump-pixels: run --column pt first (no ${file})`);
    const buf = readFileSync(file), aov = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    for (let i = 0; i < W * H; i++) {
      if (aov[i * 12 + 3] < 0.5 || aov[i * 12 + 7] > 0) continue;
      const p = [0, 1, 2].map(k => aov[i * 12 + k]), n = [4, 5, 6].map(k => aov[i * 12 + k]);
      for (const r of regionsOf(name, p, n, aov[i * 12 + 8])) if (regions[r]) regions[r].push([name, i, ...p.map(r5), ...n.map(r5)]);
    }
  }
  const about = 'gi-room-check --dump-pixels: the window regions of the pt AOV (sky lighting, unturned room), rows [cam, pixel, x, y, z, nx, ny, nz] in room coordinates; geometry only';
  writeFileSync(PIXELS, JSON.stringify({ about, size: [W, H], regions }));
  console.log(`gi-room-check: wrote ${PIXELS} (${Object.entries(regions).map(([k, v]) => `${k} ${v.length}`).join(', ')})`);
}

/**
 * --converge: pass 1 again at S/4 and S/2 (S = the run's gi.shFace), each from cold (h.refresh redoes visibility too, which only depends on geometry, so the probes land where they did),
 * and the mechanism readings against S's. Returns the number of judged regions that do not converge. Leaves gi.shFace at S and the volume cold for the --check bake.
 * @param {Record<string, number>} atS region -> native / ideal at S
 */
async function converge(atS) {
  const gi = engine.gfx.gi, S = gi.shFace, r = { [S]: atS };
  const pass1 = async face => {
    gi.shFace = face; vol.refresh();
    const base = vol.info().bakes; gi.passLimit = base + 1;   // refresh 不清 bakes：停在下一遍结束
    for (let f = 0; f < 4000 && vol.info().bakes < base + 1; f++) await engine.dev.step(1 / 60);
  };
  for (const face of [S / 4, S / 2]) {
    await pass1(face);
    console.log(`
--converge: pass 1 at ${face} px`);
    r[face] = (await firstHopTable((await measure()).byCam)).mech;
  }
  await pass1(S);   // 后面的 --check 从出货精度接着烘到收敛
  let bad = 0;
  for (const name of Object.keys(atS)) {
    const [a, b, c] = [S / 4, S / 2, S].map(f => r[f][name]), d1 = Math.abs(b - a), d2 = Math.abs(c - b), ok = d2 <= d1 / 2 || d2 <= 0.02;
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} converge ${name.padEnd(16)} native/ideal at ${S / 4} / ${S / 2} / ${S} px: ${a.toFixed(3)} / ${b.toFixed(3)} / ${c.toFixed(3)}  d1 ${d1.toFixed(3)} d2 ${d2.toFixed(3)} (d2 <= d1/2 or <= 0.02)`);
  }
  return bad;
}

/** 第一跳真值的房间口径（giRoomAnalytic 的 RoomView）。地面（gi-opening 设计 §8.6.1）：无光追列给了 scene.environment，覆盖盒（volume.info().cover，brick 盒之并）外的地面没有 brick，
 *  按稳底 L0 亮（反照率 x 天空），盒内的第一遍是暗的；窗洞四壁落在盒外的部分同样亮（--shift-z 0.75 时盒从窗墙内面起，§8.7.10）；光追列不设环境图，不传（地平线以下全暗）。家具：桌面和桌腿的网格在房间坐标里的盒子（网格是 room 的子物体，
 *  matrix 就是 局部 → 房间），从场景读，不在解析里另写一份 @param {any} A giRoomAnalytic */
function analyticRoom(A) {
  const toRoom = room.matrixWorld.clone().invert();
  const boxes = furniture.map(m => { m.geometry.computeBoundingBox(); const b = m.geometry.boundingBox.clone().applyMatrix4(m.matrix); return [b.min.x, b.max.x, b.min.y, b.max.y, b.min.z, b.max.z]; });
  const ground = scene.environment ? A.roomGround({ albedo: ALBEDO, cover: vol.info().cover, toRoom: v => new THREE.Vector3(...v).applyMatrix4(toRoom).toArray() }) : undefined;
  return { ground, furniture: boxes };
}

/** --gi-pass 1: the tier's E on the fixture pixels against the analytic first hop and the ideal probe reading; returns the number of misses (mechanism <= 10 %, quality [0.8, 1.25] unshifted only) and the mechanism readings */
async function firstHopTable(byCam) {
  const A = await import(ANALYTIC), px = A.loadPixels(), s = engine.gfx.gi.pool.spacing, view = analyticRoom(A);
  const ideal = await A.bakeIdeal(s, { origin: A.latticeOrigin(s, SHIFT), n: 6, room: view });
  console.log(`first hop (pass 1), spacing ${s} m, SH capture ${engine.gfx.gi.shFace} px, shift ${SHIFT.join(', ')} m, ideal read '${IDEAL_READ}': region means of E (albedo-1 irradiance) on the fixture pixels`);
  let bad = 0; /** @type {Record<string, number>} */ const mechs = {};
  for (const name of ['floor z0-1', 'side wall z0-2', 'window wall (inside)']) {
    const rows = px[name] ?? [];
    let nat = 0, an = 0, id = 0;
    for (const [camName, i, x, y, z, nx, ny, nz] of rows) {
      const P0 = [x, y, z], n = [nx, ny, nz];
      nat += Math.PI * lum(byCam[camName].E, i * 4); an += A.firstHop(P0, n, view);
      id += (await A.readIdeal(ideal, P0, n, { read: IDEAL_READ, cam: A.CAMS[camName] })).E;
    }
    // 位移点（--shift-x/y/z）只判机制（native / 理想在 10% 以内）；质量区间 [0.8, 1.25] 只在默认相位判（gi-opening 设计 §8.7.7 第 4 条）：
    // 质量区间量的是这一档格距的表示误差，随墙与格的相位变（低档 1.5 m 格在 shift-y 0.375、shift-z 0.75 上理想 / 解析本身就在区间外），不是采集或读者的错
    const k = rows.length || 1, judged = name !== 'window wall (inside)', mech = nat / id, qual = nat / an, judgeQ = judged && !SHIFT.some(v => v !== 0);
    const okM = Math.abs(mech - 1) <= 0.1, okQ = !judgeQ || (qual >= 0.8 && qual <= 1.25);
    if (judged && !(okM && okQ)) bad++;
    if (judged) mechs[name] = mech;
    console.log(`${judged ? (okM && okQ ? '✓' : '✗') : ' '} ${name.padEnd(22)} px ${String(rows.length).padStart(5)}  E native ${(nat / k).toFixed(4)} analytic ${(an / k).toFixed(4)} ideal ${(id / k).toFixed(4)}`
      + `  native/analytic ${qual.toFixed(3)}${judgeQ ? ' [0.8, 1.25]' : judged ? ' (shifted: reported)' : ''}  ideal/analytic ${(id / an).toFixed(3)}  native/ideal ${mech.toFixed(3)}${judged ? ' [0.9, 1.1]' : ''}`);
  }
  return { bad, mech: mechs };
}

/**
 * --gi-pass 1, every level-0 brick: placement and capture of the probes inside the room, against the analytic room. Returns the number of misses.
 * Placement: a snapped probe sits delta from the face it was snapped to, so its distance to the nearest solid is delta within 0.05 s (gi-opening design §5 step 1, branch 1).
 * Capture: pass 1 holds the sky through the window and, below the horizon, the ground outside the GI cover box at L0 (the cover's own bricks are cold; analyticRoom), and the table blocks what it hides, so each probe's SH E(+y) and E(-z) against the analytic first hop at the probe's
 * own position: the median ratio within 10 % (branch 2), no probe above 1.5 x the ideal L2 at its own position (a probe whose SH was taken somewhere else than where it now stands)
 * and none below 1 / 1.5 x (a probe whose capture missed light it sees, gi-opening design §8.7.7 item 3).
 */
async function brickCheck() {
  const A = await import(ANALYTIC), { decodeW } = await import('../../engine/render/giCover.js'), { BRICK_N: NB } = await import('../../engine/render/probeGridRead.tsl.js');
  const { RELOCATE_MIN_FRONTFACE } = await import('../../engine/render/probeVisibility.js');
  const toRoomNow = room.matrixWorld.clone().invert(), nrm = new THREE.Matrix3().getNormalMatrix(room.matrixWorld);
  const sh = new THREE.SphericalHarmonics3(), tmp = new THREE.Vector3(), out = new THREE.Vector3();
  const dirs = [[0, 1, 0], [0, 0, -1]].map(d => ({ room: d, world: new THREE.Vector3(...d).applyMatrix3(nrm).normalize() }));
  const place = [], ratios = [], high = [], low = [], sky = [], view = analyticRoom(A), samples = [];
  for (const b of engine.gfx.gi.bricks.values()) {
    if (b.slot < 0 || b.lvl !== 0 || !b.shown || !b.snapped) continue;
    const delta = RELOCATE_MIN_FRONTFACE * b.s;
    for (let iy = 0; iy < NB; iy++) for (let iz = 0; iz < NB; iz++) for (let ix = 0; ix < NB; ix++) {
      const p = ix + iz * NB + iy * NB * NB, k = p * 4;
      if (decodeW(b.offsets[k + 3]).inactive) continue;
      const at = new THREE.Vector3(...[0, 1, 2].map(a => b.origin[a] + [ix, iy, iz][a] * b.s + b.offsets[k + a])).applyMatrix4(toRoomNow).toArray();
      if (at[1] > 2.7 + b.s && b.used?.[p] && b.captured?.[p]) {   // 屋顶以上一个间距：上半球整片天空（辐亮度 1），E(+y) = π 精确（L2 对半球阶跃的 +y 读数无截断误差）
        sh.fromArray(b.shown, ((iz * NB + iy) * NB + ix) * 27); sh.getIrradianceAt(tmp.copy(dirs[0].world), out);
        sky.push((0.2126 * out.x + 0.7152 * out.y + 0.0722 * out.z) / Math.PI);
      }
      if (!A.inRoom(at)) continue;
      if (b.snapped[p]) { const d = A.nearestSolid(at); if (Math.abs(d - delta) > 0.05 * b.s) place.push({ slot: b.slot, at, d }); }
      sh.fromArray(b.shown, ((iz * NB + iy) * NB + ix) * 27);
      const wsh = A.windowSH(at, view);   // 理想探针在这只探针自己的位置上存的 L2（同一种表示，§8.4），给噪声底与漏采门槛用
      for (const d of dirs) {
        sh.getIrradianceAt(tmp.copy(d.world), out);
        const e = 0.2126 * Math.max(out.x, 0) + 0.7152 * Math.max(out.y, 0) + 0.0722 * Math.max(out.z, 0), an = A.firstHop(at, d.room, view);
        samples.push({ slot: b.slot, at, dir: d.room, e, an, l2: A.shIrradiance(wsh, d.room), snapped: !!b.snapped[p] });   // 逐样本转储（定漏采门槛用，gi-opening 设计 §8.7.7）
        if (an < 0.02) continue;   // 几乎看不见窗的方向：比值只是噪点
        ratios.push(e / an);
        // > 1.5 倍比的是同一种表示（理想 L2），与漏采对称：探针刚好在窄缝的地平线上时（--shift-y 0.375 的 (0.75, 1.875, 0.75) 朝上），L2 截断本身就是精确 E 的 1.8 倍，
        // 拿精确 E 比红的是表示，不是"在别处采的"（gi-opening 设计 §8.4、§8.7.10）
        const l2 = samples.at(-1).l2;
        if (e / l2 > 1.5) high.push({ slot: b.slot, at, dir: d.room, e, an, l2, snapped: !!b.snapped[p] });
      }
    }
  }
  ratios.sort((a, b) => a - b);
  const med = ratios[ratios.length >> 1] ?? NaN, f3 = a => a.map(v => v.toFixed(3)).join(', '), q = f => (ratios[Math.floor(ratios.length * f)] ?? NaN).toFixed(3);
  const okP = !place.length, okC = Math.abs(med - 1) <= 0.1 && !high.length, row = r => `; slot ${r.slot} (${f3(r.at)}) dir ${r.dir} ${r.e.toFixed(3)} vs L2 ${r.l2.toFixed(3)} (exact ${r.an.toFixed(3)})${r.snapped ? ' snapped' : ''}`;
  console.log(`${okP ? '✓' : '✗'} placement: ${place.length} snapped probes in the room off delta by > 0.05 s${place.slice(0, 4).map(r => `; slot ${r.slot} (${f3(r.at)}) nearest solid ${r.d.toFixed(3)}`).join('')}`);
  console.log(`${okC ? '✓' : '✗'} capture (pass 1): SH E / analytic first hop at the probe, ${ratios.length} samples: median ${med.toFixed(3)} [0.9, 1.1], p10 ${q(0.1)} p90 ${q(0.9)}; ${high.length} above 1.5 x ideal L2${high.slice(0, 4).map(row).join('')}`);
  // 漏采（gi-opening 设计 §8.7.7 第 3 条，与 > 1.5 倍对称）：噪声底 = 暗方向（0 < 理想 L2 < 0.02，相对误差还没占上风）上 |native − 理想 L2| 的 p90
  // （p90 而不是最大值：少数漏采的探针不能自己把门槛抬过自己）；漏采要看得出来，缺的那 1/3 得高过噪声底，所以理想 L2 ≥ 3 x 噪声底的方向才判，比的是同一种表示（L2），不是精确 E
  const small = samples.filter(r => r.l2 > 0 && r.l2 < 0.02).map(r => Math.abs(r.e - r.l2)).sort((a, b) => a - b), nf = small[Math.floor(small.length * 0.9)] ?? NaN, gate = 3 * nf;
  const judged = samples.filter(r => r.l2 >= gate), miss = judged.filter(r => r.e < r.l2 / 1.5);
  // 门槛是自校准的：采集整体变吵（降采样、投影出错）时噪声底跟着升、判的方向变少，漏采反而查不出来。所以噪声底本身也有上限：
  // §8.6.2 的读数（低档 1.5 m 格 0.00178、高档 1 m 格 0.00111）的 2 倍，超了直接红。别的间距没有读数，只报
  const NF_READ = { 1.5: 0.00178, 1: 0.00111 }[engine.gfx.gi.pool.spacing], nfCap = NF_READ ? 2 * NF_READ : Infinity, okN = Number.isFinite(nf) && nf <= nfCap;
  const okL = okN && judged.length > 0 && !miss.length && samples.every(r => Number.isFinite(r.l2) && Number.isFinite(r.e));
  console.log(`${okL ? '✓' : '✗'} leak gate: noise floor p90 |native - ideal L2| on ${small.length} dim directions ${nf.toFixed(5)}${NF_READ ? ` (<= 2 x ${NF_READ} = ${nfCap.toFixed(5)}${okN ? '' : ' ✗ capture too noisy for the gate'})` : ' (no reading for this spacing: cap not judged)'}, gate 3 x = ${gate.toFixed(5)}; ${judged.length} directions judged, `
    + `${miss.length} below 1 / 1.5 x ideal L2${miss.slice(0, 6).map(r => `; slot ${r.slot} (${f3(r.at)}) dir ${r.dir} ${r.e.toFixed(4)} vs L2 ${r.l2.toFixed(4)} (exact ${r.an.toFixed(4)})${r.snapped ? ' snapped' : ''}`).join('')}`);
  // 角落缝探针（§8.7.7 第 2 条，低档的格上才有这只探针）：朝上只看见一条约 1° 的缝，对齐时整条漏掉；旋转后单次 rms 约 0.10，K 次平均 3 倍 rms 以内
  const K = engine.gfx.gi.tierInfo.refine, CORNER = [0.75, 0.15, 0.15], near = samples.filter(r => r.dir[1] === 1).map(r => ({ r, d: Math.hypot(...r.at.map((v, i) => v - CORNER[i])) })).sort((a, b) => a.d - b.d)[0];
  let okK = true;
  if (near && near.d < 0.05) {
    const ratio = near.r.e / near.r.l2, lim = 3 * 0.10 / Math.sqrt(K);
    okK = Math.abs(ratio - 1) <= lim;
    console.log(`${okK ? '✓' : '✗'} corner slit probe (${f3(near.r.at)}) E(+y) ${near.r.e.toFixed(4)} / ideal L2 ${near.r.l2.toFixed(4)} = ${ratio.toFixed(3)}, |ratio - 1| <= 3 x 0.10 / sqrt(${K}) = ${lim.toFixed(3)}`);
  } else console.log(`  corner slit probe: none within 0.05 m of (${CORNER.join(', ')}) at spacing ${engine.gfx.gi.pool.spacing} m (the gate is the low tier's)`);
  writeFileSync(resolve(OUT, `brick-samples-${engine.gfx.gi.pool.spacing}-k${K}-s${engine.gfx.gi.captureSeed}.json`), JSON.stringify(samples));
  sky.sort((a, b) => a - b);
  const skyMed = sky[sky.length >> 1] ?? NaN, okS = LIGHTING !== 'sky' || Math.abs(skyMed - 1) <= 0.05;
  if (LIGHTING === 'sky') console.log(`${okS ? '✓' : '✗'} open-sky probes (above the roof by a spacing, ${sky.length}): E(+y)/pi median ${skyMed.toFixed(3)} min ${(sky[0] ?? NaN).toFixed(3)} max ${(sky.at(-1) ?? NaN).toFixed(3)} [0.95, 1.05]`);
  return (okP ? 0 : 1) + (okC ? 0 : 1) + (okS ? 0 : 1) + (okL ? 0 : 1) + (okK ? 0 : 1);
}

/** --seed-diff：两个种子的同一组样本（同探针、同方向，顺序相同）之差 / 理想 L2 的 rms；只报（§8.7.7 第 6 条）。噪声底同漏采门槛（暗方向 |native − L2| 的 p90） */
function seedDiff([a, b, c, d]) {
  const load = f => JSON.parse(readFileSync(resolve(f), 'utf8'));
  const dOf = (x, y) => { const X = load(x), Y = load(y);
    if (X.length !== Y.length || ![X, Y].every(rows => rows.every(r => Number.isFinite(r.e) && Number.isFinite(r.l2)))) {
      throw Error('seed diff requires matching finite measurements');
    }
    const j = X.map((r, i) => [r, Y[i]]).filter(([r]) => r.l2 > 0.02);
    if (!j.length) throw Error('seed diff has no eligible samples');
    const small = X.filter(r => r.l2 > 0 && r.l2 < 0.02).map(r => Math.abs(r.e - r.l2)).sort((p, q) => p - q), nf = small[Math.floor(small.length * 0.9)] ?? null;
    return { d: Math.sqrt(j.reduce((s, [r, q]) => s + ((r.e - q.e) / r.l2) ** 2, 0) / j.length), nf: nf === null ? null : nf / 0.02, n: j.length }; };
  const k = dOf(a, b);
  console.log(`seed diff d(K) = ${k.d.toFixed(4)} over ${k.n} samples (noise floor ~ ${k.nf?.toFixed(4) ?? 'n/a'} relative)${k.d === 0 ? ' ✗ zero: the rotation does nothing' : k.d < k.nf ? ' (below the noise floor)' : ''}`);
  if (c && d) { const k2 = dOf(c, d); console.log(`seed diff d(2K) = ${k2.d.toFixed(4)}, ratio d(2K) / d(K) = ${k.nf !== null && k.d > k.nf ? (k2.d / k.d).toFixed(3) : 'n/a (d(K) below the noise floor)'} (report only)`); }
  return k.d > 0 && Number.isFinite(k.d) ? 0 : 1;
}

/** --probe-dump / --probe-dump-wall: the native cell of the region's pixel nearest each point (room coordinates) read back on the CPU (readProbeCell, the shader's twin) beside the ideal one.
 *  Both regions are seen from the high camera. @param {string} region @param {number[][]} points */
async function probeDump(byCam, region, points) {
  const A = await import(ANALYTIC);
  const { readProbeCell, readPointAt, DEPTH_N, DEPTH_TILE, BRICK_N: NB } = await import('../../engine/render/probeGridRead.tsl.js');
  const { RELOCATE_MIN_FRONTFACE } = await import('../../engine/render/probeVisibility.js');
  const { decodeW } = await import('../../engine/render/giCover.js'), { coverShareAt } = await import('../../engine/render/giCoverRead.js');
  const { slotPlace } = await import('../../engine/render/giPool.js');
  const { readLayer } = await import('../../engine/render/backend.js');
  const gi = engine.gfx.gi, pool = gi.pool, ring = pool.cover, s0 = pool.spacing, eb = vol.info().bounce ?? 1;
  const view = analyticRoom(A), ideal = await A.bakeIdeal(s0, { origin: A.latticeOrigin(s0, SHIFT), n: 6, room: view });
  const toWorld = room.matrixWorld, toRoomNow = toWorld.clone().invert(), nrm = new THREE.Matrix3().getNormalMatrix(toWorld);
  const roomOf = a => new THREE.Vector3(...a).applyMatrix4(toRoomNow).toArray();
  const half = THREE.DataUtils.fromHalfFloat, sh = new THREE.SphericalHarmonics3(), tmp = new THREE.Vector3(), out = new THREE.Vector3();
  const f3 = a => a.map(v => v.toFixed(3).padStart(7)).join(''), depth = new Map();
  for (const pt of points) {
    const near = r => Math.hypot(r[2] - pt[0], r[3] - pt[1], r[4] - pt[2]), row = A.loadPixels()[region].reduce((b, r) => near(r) < near(b) ? r : b), z = pt[2];
    // 像素是哪台相机拍的就用哪台（窗墙内侧的像素来自 up 相机）：帧、视线 V 与理想读法都按它
    const [camName, pix, rx, ry, rz, nx, ny, nz] = row, P0 = [rx, ry, rz], N0 = [nx, ny, nz], camW = new THREE.Vector3(...CAMS[camName].pos).applyMatrix4(toWorld);
    const pos = new THREE.Vector3(...P0).applyMatrix4(toWorld).toArray(), N = new THREE.Vector3(...N0).applyMatrix3(nrm).normalize().toArray();
    const V = new THREE.Vector3().subVectors(camW, new THREE.Vector3(...pos)).normalize().toArray();
    const P = pos.map((v, a) => v + (0.2 * N[a] + 0.8 * V[a]) * 0.225 * s0);   // biasedPoint (Chebyshev only)
    const R = readPointAt(pos, N, RELOCATE_MIN_FRONTFACE * s0);
    // the brick the shader picks (giPoolNode: Q = R − s0/2, level 0)
    const Bl = s0 * (NB - 1), org = R.map(v => Math.floor((v - s0 / 2) / Bl) * Bl + s0 / 2);
    const b = [...gi.bricks.values()].find(b => b.slot >= 0 && b.origin.every((v, a) => Math.abs(v - org[a]) < 1e-4));
    if (!b) { console.log(`probe dump z ${z}: no level-0 brick at ${org}`); continue; }
    if (!depth.has(b.slot)) {
      const at = slotPlace(pool.layout, b.slot), dw = NB * NB * DEPTH_TILE, dh = NB * DEPTH_TILE, d = await readLayer(engine.renderer, pool.depth, dw, dh, 0, at.bx * dw, at.by * dh);
      depth.set(b.slot, { d, dw, dh, ds: d.length / dh, dc: d.length / dh / dw });
    }
    const D = depth.get(b.slot);
    const tex = (X, Y, c) => { const v = D.d[Math.min(D.dh - 1, Math.max(0, Y)) * D.ds + Math.min(D.dw - 1, Math.max(0, X)) * D.dc + c]; return D.d instanceof Uint16Array ? half(v) : v; };
    const bil = (X, Y) => { const x0 = Math.floor(X - 0.5), y0 = Math.floor(Y - 0.5), fx = X - 0.5 - x0, fy = Y - 0.5 - y0; return [0, 1].map(c => tex(x0, y0, c) * (1 - fx) * (1 - fy) + tex(x0 + 1, y0, c) * fx * (1 - fy) + tex(x0, y0 + 1, c) * (1 - fx) * fy + tex(x0 + 1, y0 + 1, c) * fx * fy); };
    const oct = v => { const l = Math.abs(v[0]) + Math.abs(v[1]) + Math.abs(v[2]), ex = v[0] / l, ey = v[1] / l, sg = t => t >= 0 ? 1 : -1; return v[2] / l < 0 ? [(1 - Math.abs(ey)) * sg(ex), (1 - Math.abs(ex)) * sg(ey)] : [ex, ey]; };
    const cheb = (g, pp, fromProbe, d) => {
      const e = oct(fromProbe.map(v => v / Math.max(d, 1e-4))), m = bil((g[0] + g[1] * NB) * DEPTH_TILE + 1 + (e[0] * 0.5 + 0.5) * DEPTH_N, g[2] * DEPTH_TILE + 1 + (e[1] * 0.5 + 0.5) * DEPTH_N);
      if (!(d > m[0])) return 1;
      const variance = Math.abs(m[0] * m[0] - m[1]), t = d - m[0], c = variance / (variance + t * t);
      return c * c * c;
    };
    const probe = g => {
      const p = g[0] + g[2] * NB + g[1] * NB * NB, k = p * 4, w = decodeW(b.offsets[k + 3]), q = ((g[2] * NB + g[1]) * NB + g[0]) * 27;
      return { at: [0, 1, 2].map(a => b.origin[a] + g[a] * b.s + b.offsets[k + a]), covered: w.covered, eave: w.eave, inactive: w.inactive,
        E: dir => { sh.fromArray(b.shown, q); sh.getIrradianceAt(tmp.set(dir[0], dir[1], dir[2]), out); return 0.2126 * Math.max(out.x, 0) + 0.7152 * Math.max(out.y, 0) + 0.0722 * Math.max(out.z, 0); } };
    };
    const cs = coverShareAt(ring.maps(), pos.map((v, a) => v + N[a] * ring.texel), N, ring.texel, [ring.x0, ring.z0]), share = { ...cs, openSky: 1 - (gi.light?.dark ?? 0) * (1 - cs.open) };
    const r = readProbeCell({ origin: b.origin, s: b.s, probe, cheb }, R, P, pos, N, N, share), ir = (await A.readIdeal(ideal, P0, N0, { read: IDEAL_READ, cam: A.CAMS[camName] })).r;
    const frame = lum(byCam[camName].E, pix * 4), cpu = r.irr * eb / Math.PI + r.keep, idE = ir.irr / Math.PI, an = A.firstHop(P0, N0, view) / Math.PI;
    console.log(`\nprobe dump: ${region} pixel ${pix} at room (${f3(P0)} ), read point R room (${f3(roomOf(R))} ), brick slot ${b.slot} lvl ${b.lvl}, alpha native (${f3(r.alpha)} ) ideal (${f3(ir.alpha)} )`);
    console.log(`  E/pi: frame ${frame.toFixed(4)}  CPU on the native probes ${cpu.toFixed(4)} (irr x e.b ${(r.irr * eb / Math.PI).toFixed(4)} + fallback keep x L0 ${r.keep.toFixed(4)})  ideal ${idE.toFixed(4)}  analytic ${an.toFixed(4)}`);
    console.log(`  f ${share.f.toFixed(3)}  c1 ${r.c1.toFixed(3)}  c0 ${r.c0.toFixed(3)}  keep ${r.keep.toFixed(4)}  sky ratio B ${share.sky.toFixed(3)}  e.b ${eb}`);
    console.log('  i  native at (room)        layer     E/pi    wb     r    tri  |  ideal at (room)         layer     E/pi    tri  |  analytic E/pi at the native probe');
    const flags = [];
    for (let i = 0; i < 8; i++) {
      const p = r.probes[i], q = ir.probes[i], at = roomOf(p.at), lay = o => o.inactive ? 'off  ' : o.covered ? 'cover' : 'open ';
      const eN = p.E(N) / Math.PI, eA = A.firstHop(at, N0, view) / Math.PI, eI = q.E(N0) / Math.PI;
      console.log(`  ${i} ${f3(at)}  ${lay(p)} ${eN.toFixed(4).padStart(8)} ${(p.wb ?? 0).toFixed(2).padStart(5)} ${(p.r ?? 0).toFixed(2).padStart(5)} ${p.tri.toFixed(3).padStart(6)}${p.skipped ? '*' : ' '}|  ${f3(q.at)}  ${lay(q)} ${eI.toFixed(4).padStart(8)} ${q.tri.toFixed(3).padStart(6)}${q.skipped ? '*' : ' '}|  ${eA.toFixed(4)}`);
      if (Math.max(...at.map((v, a) => Math.abs(v - q.at[a]))) > 0.05 * b.s || lay(p) !== lay(q)) flags.push(`probe ${i}: position or layer differs from the ideal (placement: snap / move-away / capture pipeline)`);
      if (!p.skipped && p.tri > 0.02 && eA > 1e-3 && Math.abs(eN / eA - 1) > 0.1) flags.push(`probe ${i}: SH E ${eN.toFixed(4)} vs analytic ${eA.toFixed(4)} (> 10 %: capture)`);
      if (!q.skipped && q.tri > 0.02 && !p.skipped && p.r < 0.9) flags.push(`probe ${i}: visible in the ideal model but Chebyshev r = ${p.r.toFixed(2)} (< 0.9: self-shadow of a face-snapped probe; stop, back to design)`);
    }
    if (Math.abs(frame / cpu - 1) > 0.05) flags.push(`frame ${frame.toFixed(4)} vs CPU reading of the same probes ${cpu.toFixed(4)} (> 5 %: TSL and CPU disagree)`);
    if (r.keep > 0.1 * frame) flags.push(`fallback keep x L0 ${r.keep.toFixed(4)} is > 10 % of E ${frame.toFixed(4)}`);
    console.log(`  (* = skipped by the layer rule)  branch: ${flags.length ? flags.join('; ') : 'none of the design branches'}`);
  }
}
