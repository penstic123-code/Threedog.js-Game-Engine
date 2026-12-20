#!/usr/bin/env node
// Lucent villa / apartment viewer: loads a glb (geometry + material textures; the model's own lights are dropped) and lights it from its *.scene.json
// (sun, point lights, sky: lucentScene.js; exposure is the engine's default), with Quality managing the tiers like the bedroom scene.
//   Interactive (fly): node examples/lucent-view/main.js [--model <glb>] [--quality low|medium|high|ultra|auto]
//       click = lock mouse; WASD move, Space / Ctrl up / down, Shift fast, mouse look, Esc releases the mouse; 1-9 jump to a camera shot
//       automatic check: --frames 120 --press KeyW:0-100 [--shot out.png] (a real window opens, the keys are injected)
//   Headless pictures: node examples/lucent-view/main.js --headless --cams all --out <dir> [--quality high] [--size 1280x720] [--reference <spp> [--bounces N] [--tiles N]]
//       --tiles N: split each reference sample into N dispatches (a heavy scene hangs the GPU in one)
//       --reference: the path-traced reference (src/pathtrace.js) of the same shots, presented with the metered exposure
//       one picture per shot, <dir>/<model name>-<shot>.png; one process loads the model once.
//   Shots: --cams all | name,name | auto:N
//       the shots are the shots file's, else the scene file's Cameras (the apartment: LivingPanorama, Kitchen, HallToBedroom);
//       the villa has a shots file (villa_cams.json next to the model, or --cams-file <json>: {name: {pos, target, fov}});
//       a model without one gets N automatic indoor points (default 4): a grid over the bounding box, kept where rays find a floor within 2 m below the eye,
//       a ceiling within 4 m above and at least 1.5 m free in the 8 horizontal directions; the roomiest points spread out by 3 m are used, each looking at the farthest free direction.
//   --walk <json>: a camera path instead of shots, {"frames": N, "points": [{pos, target, fov}, ...]} (straight legs between the points, one frame per step at 60 Hz, no settling
//       between them): prints one line per `--every` frames (default 6) with the exposure the pipeline has, the mean screen luminance and the frame's wall time in ms, a CSV over time
//   --aov (with --reference): per shot also <dir>/<model>-<shot>.aov.bin + .aov.json, the picture's geometry (position, normal, sun visibility, distance up; see-through vertical panes) for examples/lighting-gate.mjs
//   --cams-add <json>: extra named shots {name: {pos, target, fov}} on top of the pool
//   --no-rt: raster with shadow maps and optional probe GI or baked lightmaps. Each realtime picture has a <dir>/<model>-<shot>.path.json with the path that ran.
//   --hdr <shot,shot>: for these shots also <dir>/<model>-<shot>.hdr.f32 (linear exposed frame before tone mapping; tools/lib/hdrFile.mjs) and, realtime only, .irr.f32 (indirect irradiance E / PI alone: an albedo-1 surface lit by E)
//   --glass-report: <dir>/<model>-glass.json, every see-through material and whether the ray scene has it; --no-glass: the see-through meshes removed from the scene
//   every realtime picture also gets <dir>/<model>-<shot>.dynres.json: describe().frame.dynRes and the six passes that took the most dynamic descriptors
//   --frame-stats: per shot also <dir>/<model>-<shot>.frame.json, describe().frame (every pass with its draws and GPU ms) and engine.gfx.batching.stats
//   --bake-lightmap <dir> [--bake-quality preview|low|high] [--bake-tile texels]: bake the model's static meshes with the lightmap baker (src/lightmapBake.js; needs ray tracing) and exit; --lightmap <dir>: read such a bake before the shots (the raster path then takes its indirect light from the map)
//   --no-batch: the model's repeated parts stay one mesh (one draw) each instead of engine.gfx.batching's InstancedMeshes: the before side of a batching comparison
//   --no-timing: realtime pictures without the 60 timed frames (the gate wants the picture, not the cost)
//   --ev100 <x>: a fixed exposure (EV100, engine/render/units.js) instead of the engine's default auto exposure (realtime and reference alike): a like-for-like brightness comparison
//   --model: a .glb path, or villa-day | villa-dusk | apartment-day | apartment-night | apartment-day-high | apartment-night-high; THREEDOG_LUCENT is the Lucent scenes root (default Z:/Lucent/scenes).
//   The assets are private (never in the repo); the baked cache lives under out/lucent-cache.
import '../../src/register.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { optionReader } from '../../src/cliOpt.js';
import { isSeeThrough, isRayMesh } from '../../src/raySceneRules.js';
import { writeHdr } from '../../../tools/lib/hdrFile.mjs';
import { lucentModelPath, readLucentScene, lightLucentScene, lucentCamera } from './lucentScene.js';
import { exposureToEv100 } from '../../../engine/render/units.js';

const args = process.argv.slice(2), opt = optionReader(args);
const headless = args.includes('--headless');
const modelArg = opt('--model') ?? 'villa-day';
const GLB = lucentModelPath(modelArg);
if (!existsSync(GLB)) throw new Error(`lucent-view: model not found: ${GLB} (--model <glb> or THREEDOG_LUCENT)`);
const MODEL = basename(GLB, '.glb');
const [W, H] = (opt('--size') ?? '1280x720').split('x').map(Number);
const quality = opt('--quality') ?? 'auto';
const HERE = import.meta.dirname, CACHE = resolve(HERE, '../../out/lucent-cache');

// three and everything that imports it come after register.js has run (dynamic imports): static imports are resolved before any module runs, so a
// static one would get the bundled three/tsl and a second TSL instance (examples/single-three-check.mjs)
const THREE = await import('three/webgpu');
const { getRTUniforms } = await import('../../src/rtNodes.js');
const { firstPersonRig } = await import('../../../engine/modules/camera/index.js');
const { createEngine } = await import('../../src/engine.js');
const { runFrames, untilDisposed } = await import('../../src/scripted.js');
const { writePng } = await import('../../src/png.js');

// the Lucent scene file next to the model (villa/x.glb) or beside its folder (imported/x/x.glb)
const SCENE_FILE = [GLB.replace(/\.glb$/, '.scene.json'), resolve(dirname(GLB), '..', `${MODEL}.scene.json`)].find(existsSync);
if (!SCENE_FILE) throw new Error(`lucent-view: no ${MODEL}.scene.json next to the model (the sun, lights and cameras come from it)`);
const info = readLucentScene(SCENE_FILE);

const engine = createEngine({ title: `lucent-view ${MODEL}`, name: 'lucent-view', width: W, height: H, headless, lights: false, quality: { preset: quality, ...(args.includes('--no-rt') && {rt:false}), ...(args.includes('--no-upscale') && {upscaler:'off'}), exposure: opt('--ev100') ? { ev100: Number(opt('--ev100')) } : {} }, assets: { root: HERE, cacheDir: CACHE } });
// the first-person rig owns mouse look and mouse lock; the body it follows is an empty object we fly ourselves
const body = new THREE.Object3D();
const rig = engine.cameras.add(firstPersonRig({ height: 0, fov: 65, hideTarget: false, pointerLock: true, smoothing: 60, target: body })).rig;
await engine.start();
if (!args.includes('--no-gi')) engine.gfx.gi.set({ auto: true });   // interiors on the raster path need auto GI (no-op on the ray path)

const t0 = performance.now();
const model = await engine.assets.model(GLB, { batch: !args.includes('--no-batch') });   // the apartment's repeated planks / tiles / leaves draw as InstancedMeshes (engine.gfx.batching); --no-batch: one draw each
// the model's own lights are dropped: the engine lights it
const lights = []; model.traverse(o => { if (o.isLight) lights.push(o); });
for (const l of lights) l.removeFromParent();
model.traverse(o => { if (o.isMesh) { o.receiveShadow = true; o.castShadow = !(o.material?.transmission > 0 || o.material?.transparent); } });
const seeThroughMeshes = []; model.traverse(o => { if (o.isMesh && isSeeThrough(Array.isArray(o.material) ? o.material[0] : o.material)) seeThroughMeshes.push(o); });
if (args.includes('--clay')) {   // the lighting alone: every solid surface becomes one diffuse grey (albedo 0.5, no maps), so a difference to the reference is light, not material reading
  const clay = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0 });
  model.traverse(o => { if (o.isMesh && !seeThroughMeshes.includes(o)) o.material = clay; });
}
if (args.includes('--no-aomap')) model.traverse(o => { if (o.isMesh) for (const m of [o.material].flat()) if (m?.aoMap) { m.aoMap = null; m.needsUpdate = true; } });   // the materials' baked occlusion maps off: the raster multiplies the indirect light by them, the rays and the path tracer do not read them
if (args.includes('--no-glass')) for (const o of seeThroughMeshes) o.removeFromParent();   // the glass test: windows with nothing in them
engine.scene.add(model);
model.updateMatrixWorld(true);
// bounds of the building: a huge ground plane (apartment: 200 m) would otherwise own the box, the sun and the auto shots
const box = new THREE.Box3(), mb = new THREE.Box3(), mv = new THREE.Vector3();
model.traverse(o => { if (o.isMesh && mb.setFromObject(o).getSize(mv) && Math.max(mv.x, mv.z) < 60) box.union(mb); });
if (box.isEmpty()) box.setFromObject(model);
const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
const radius = size.length() / 2;
await lightLucentScene(THREE, engine, engine.scene, info, { center, radius });
console.log(`loaded ${MODEL} in ${Math.round(performance.now() - t0)} ms (${lights.length} model lights dropped), bounds ${size.toArray().map(v => v.toFixed(1)).join(' x ')} m`);
if (opt('--bake-lightmap')) {
  for (let f = 0; f < 30; f++) await engine.dev.step(1 / 60);   // the scene settles before the first ray, as bin/bakeLightmap.mjs
  const { createLightmapBaker } = await import('../../src/lightmapBake.js');
  const report = await createLightmapBaker(engine, { dir: resolve(opt('--bake-lightmap')), quality: opt('--bake-quality') ?? 'low', tile: opt('--bake-tile') ? Number(opt('--bake-tile')) : undefined, onProgress: p => console.log(`page ${p.page}/${p.pages}  spp ${p.spp}/${p.sppTotal}  ${p.graysPerSec.toFixed(3)} Gray/s  ${Math.round(p.etaSec)} s left`) }).done;
  console.log(`lightmap bake: ${report.meshes} meshes in ${report.groups} geometries, ${report.pages.length} page(s), ${report.seconds.toFixed(1)} s, ${(report.raysPerSecond / 1e9).toFixed(3)} Gray/s over ${report.traceSeconds.toFixed(1)} s of tracing; skipped ${report.skipped.length}, warnings ${report.warnings.length}`);
  for (const p of report.pages) console.log(`  ${p.file} occupancy ${(100 * p.occupancy).toFixed(0)} %  valid ${(100 * p.validTexels).toFixed(0)} %  raster ${p.rasterSeconds.toFixed(1)} s, trace ${p.traceSeconds.toFixed(1)} s, clean-up ${p.cleanSeconds.toFixed(1)} s`);
  await engine.dispose();
  process.exit(0);
}
if (opt('--lightmap')) { const set = await engine.gfx.lightmap.load(resolve(opt('--lightmap'))); await set.whenReady; console.log('lightmap', JSON.stringify(engine.describe().render.lightmap)); }

// ---- camera shots
const shots = {};   // name -> { pos: Vector3, target: Vector3, fov }
const camsFile = opt('--cams-file') ?? resolve(dirname(GLB), `${MODEL.replace(/_(mid_)?(day|dusk|night)(_wsolid)?$/, '')}_cams.json`);
// the pool of named shots: the shots file if the model has one (the villa), else the scene file's Cameras (the apartment)
const pool = {};
if (existsSync(camsFile)) { for (const [n, c] of Object.entries(JSON.parse(readFileSync(camsFile, 'utf8')))) pool[n] = { pos: new THREE.Vector3(...c.pos), target: new THREE.Vector3(...c.target), fov: c.fov }; }
else for (const [n, c] of Object.entries(info.cameras)) pool[n] = lucentCamera(THREE, c);
if (opt('--cams-add')) { for (const [n, c] of Object.entries(JSON.parse(readFileSync(resolve(opt('--cams-add')), 'utf8')))) pool[n] = { pos: new THREE.Vector3(...c.pos), target: new THREE.Vector3(...c.target), fov: c.fov }; }   // extra named shots on top of the pool (the gate's own)
const camsOpt = opt('--cams') ?? (Object.keys(pool).length ? 'all' : 'auto:4');
if (camsOpt.startsWith('auto')) {
  for (const [i, s] of autoShots(Number(camsOpt.split(':')[1] ?? 4)).entries()) shots[`auto${i + 1}`] = s;
} else {
  for (const n of camsOpt === 'all' ? Object.keys(pool) : camsOpt.split(',')) { if (!pool[n]) throw new Error(`lucent-view: no shot "${n}" (has ${Object.keys(pool).join(', ') || 'none: --cams auto:N or --cams-file'})`); shots[n] = pool[n]; }
}
if (!Object.keys(shots).length) { const d = new THREE.Vector3(0.6, 0.45, 1).normalize().multiplyScalar(radius * 2.2); shots.overview = { pos: center.clone().add(d), target: center, fov: 45 }; }

/** Indoor points by ray tests against the model (see header): the model has no shots file */
function autoShots(n) {
  const meshes = []; model.traverse(o => { if (o.isMesh) meshes.push(o); });
  const rc = new THREE.Raycaster(); rc.layers.enableAll();   // batched originals sit on the batching layer (not drawn), the ray test still wants them
  const hit = (o, d, far) => { rc.set(o, d); rc.far = far; const h = rc.intersectObjects(meshes, false); return h.length ? h[0].distance : Infinity; };
  const up = new THREE.Vector3(0, 1, 0), down = new THREE.Vector3(0, -1, 0), cand = [];
  const step = Math.max(0.8, Math.max(size.x, size.z) / 16);
  for (let x = box.min.x + step / 2; x < box.max.x; x += step) for (let z = box.min.z + step / 2; z < box.max.z; z += step) {
    for (let y = box.min.y + 1.5; y < box.max.y; y += 2.8) {
      const eye = new THREE.Vector3(x, y, z), fl = hit(eye, down, 2), ce = hit(eye, up, 4);
      if (!(fl < 2) || !(ce < 4) || fl < 1.2) continue;
      let best = 0, bestDir = null, minFree = Infinity;
      for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, d = new THREE.Vector3(Math.cos(a), 0, Math.sin(a)), f = hit(eye, d, 12); minFree = Math.min(minFree, f); if (f > best) { best = f; bestDir = d; } }
      if (minFree < 1.5) continue;
      cand.push({ eye: eye.setY(y - fl + 1.6), best: Math.min(best, 12), dir: bestDir });
    }
  }
  cand.sort((a, b) => b.best - a.best);
  const out = [];
  for (const c of cand) { if (out.every(o => o.eye.distanceTo(c.eye) > 3)) out.push(c); if (out.length >= n) break; }
  return out.map(c => ({ pos: c.eye, target: c.eye.clone().addScaledVector(c.dir, 4).setY(c.eye.y - 0.2), fov: 70 }));
}

/** Mean screen luminance of an 8-bit sRGB picture, linear (Rec.709 weights on the decoded channels): what "how bright is the picture" means across tiers and exposures */
function meanLuminance(rgba) {
  const lin = new Float32Array(256); for (let i = 0; i < 256; i++) { const c = i / 255; lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
  let sum = 0; for (let i = 0; i < rgba.length; i += 4) sum += 0.2126 * lin[rgba[i]] + 0.7152 * lin[rgba[i + 1]] + 0.0722 * lin[rgba[i + 2]];
  return sum / (rgba.length / 4);
}

/** The region-analysis inputs of one shot (--aov): the ray-scene geometry per pixel (pathtrace.js aov) and what the ray scene leaves out, the see-through vertical panes (windows):
 *  their world boxes, and per GLASS_STRIDE-th pixel the distance to the first pane the camera ray crosses (1e4 = none). Horizontal see-through surfaces (water) are not windows. */
const GLASS_STRIDE = 4;
function writeAov(outDir, name, s, gbuf) {
  const panes = []; model.traverse(o => { const m = Array.isArray(o.material) ? o.material[0] : o.material; if (o.isMesh && isSeeThrough(m)) panes.push(o); });
  const vertical = new THREE.Vector3(), tri = new THREE.Triangle(), nrm = new THREE.Vector3();
  const boxes = [], paneMeshes = [];
  for (const o of panes) {   // a pane = a mesh whose triangles mostly stand up (area-weighted |n.y| < 0.5)
    const g = o.geometry, pos = g.attributes.position, idx = g.index, n = idx ? idx.count : pos.count;
    let area = 0, upright = 0;
    for (let i = 0; i < n; i += 3) {
      const at = k => vertical.fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(o.matrixWorld).clone();
      tri.set(at(0), at(1), at(2)); const a = tri.getArea(); tri.getNormal(nrm); area += a; if (Math.abs(nrm.y) < 0.5) upright += a;
    }
    if (area > 0 && upright / area > 0.5) { paneMeshes.push(o); boxes.push(new THREE.Box3().setFromObject(o)); }
  }
  const cam = engine.camera, rc = new THREE.Raycaster(), dir = new THREE.Vector3(), gw = W / GLASS_STRIDE, gh = H / GLASS_STRIDE, glassT = new Float32Array(gw * gh).fill(1e4);
  rc.near = 0; rc.far = 1e4;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (!paneMeshes.length) break;
    rc.setFromCamera(new THREE.Vector2((x + 0.5) / gw * 2 - 1, 1 - (y + 0.5) / gh * 2), cam);
    const h = rc.intersectObjects(paneMeshes, false)[0];
    if (h) glassT[y * gw + x] = h.distance;
  }
  const base = resolve(outDir, `${MODEL}-${name}.aov`);
  writeFileSync(`${base}.bin`, Buffer.concat([Buffer.from(gbuf.buffer, gbuf.byteOffset, gbuf.byteLength), Buffer.from(glassT.buffer)]));
  const sd = getRTUniforms().sunDir.value;
  writeFileSync(`${base}.json`, JSON.stringify({ width: W, height: H, glassStride: GLASS_STRIDE, camPos: s.pos.toArray(), sunDir: sd.toArray(), panes: boxes.map(b => [...b.min.toArray(), ...b.max.toArray()]) }));
}

/** --glass-report: every material that lets light through (see-through per raySceneRules.isSeeThrough) with its mesh count and area, and which paths have it */
function writeGlassReport(outDir) {
  const byMat = new Map(), tri = new THREE.Triangle(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const area = o => { const g = o.geometry, pos = g.attributes.position, idx = g.index, n = idx ? idx.count : pos.count; let s = 0;
    for (let i = 0; i < n; i += 3) { const at = (k, v) => v.fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(o.matrixWorld); s += tri.set(at(0, a), at(1, b), at(2, c)).getArea(); } return s; };
  for (const o of seeThroughMeshes) {
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    const e = byMat.get(m) ?? { name: m.name, type: m.type, transmission: m.transmission ?? 0, transparent: m.transparent, opacity: m.opacity, alphaTest: m.alphaTest, ior: m.ior, thickness: m.thickness, color: m.color?.getHexString(), meshes: 0, areaM2: 0,
      inRayScene: isRayMesh(o), drawnByRaster: o.visible, castShadow: o.castShadow };
    e.meshes++; e.areaM2 += area(o); byMat.set(m, e);
  }
  const list = [...byMat.values()].map(e => ({ ...e, areaM2: +e.areaM2.toFixed(2) }));
  writeFileSync(resolve(outDir, `${MODEL}-glass.json`), JSON.stringify({ count: seeThroughMeshes.length, materials: list }, null, 1));
}
const hdrShots = new Set((opt('--hdr') ?? '').split(',').filter(Boolean));

function aim(s) {
  const cam = engine.camera;
  cam.position.copy(s.pos); cam.near = 0.05; cam.far = radius * 20; cam.fov = s.fov ?? 65; cam.updateProjectionMatrix();
  cam.lookAt(s.target); cam.updateMatrixWorld();
}

if (headless) {
  const outDir = resolve(opt('--out') ?? resolve(HERE, '../../out/lucent'));
  mkdirSync(outDir, { recursive: true });
  if (args.includes('--glass-report')) writeGlassReport(outDir);
  const settle = Number(opt('--frames') ?? 400);   // auto exposure eases over seconds (1/s): 12 frames is a picture still adapting
  if (opt('--walk')) {
    const { frames, points } = JSON.parse(readFileSync(resolve(opt('--walk')), 'utf8')), every = Number(opt('--every') ?? 6), legs = points.length - 1;
    const at = (f) => { const u = f / (frames - 1) * legs, i = Math.min(legs - 1, Math.floor(u)), t = u - i, a = points[i], b = points[i + 1], l = (x, y) => x.map((v, k) => v + (y[k] - v) * t);
      return { pos: new THREE.Vector3(...l(a.pos, b.pos)), target: new THREE.Vector3(...l(a.target, b.target)), fov: a.fov ?? 65 }; };
    aim(at(0));
    for (let f = 0; f < settle; f++) await engine.dev.step(1 / 60);   // the first view settled: the walk starts from an adapted eye
    console.log('frame,exposure,meanLuminance,ms');   // ms: the frame's wall time with the GPU waited for (step + readPixels), the cost of a scroll / jump of the probe grid shows here
    for (let f = 0; f < frames; f++) {
      const t0 = performance.now();
      aim(at(f)); await engine.dev.step(1 / 60);
      if (f % every === 0) { const px = engine.renderer.readPixels(); console.log(`${f},${(await engine.quality?.readExposure()).toFixed(4)},${meanLuminance(px).toFixed(4)},${(performance.now() - t0).toFixed(1)}`); }
    }
    await engine.dispose();
    process.exit(0);
  }
  const exposureTrim = engine.renderer.toneMappingExposure;   // the reference sets it per shot from this copy; scaling in place would carry the first shot's exposure into the next
  const referenceSpp = Number(opt('--reference') ?? 0);   // path-traced reference (src/pathtrace.js) instead of the realtime pipeline: the standard a detail / lighting difference is judged against
  for (const [name, s] of Object.entries(shots)) {
    aim(s);
    if (referenceSpp) {
      for (let f = 0; f < settle; f++) await engine.dev.step(1 / 60);   // the pipeline builds the ray scene and settles the auto exposure (the same frames as the realtime picture), so the reference is presented with the exposure the realtime picture has
      const exposure = await engine.quality?.readExposure();
      const { createPathTracer } = await import('../../src/pathtrace.js');
      const tracer = createPathTracer(engine.renderer, engine.scene, engine.camera, { width: W, height: H, maxBounces: Number(opt('--bounces') ?? 64), tiles: Number(opt('--tiles') ?? 1) });
      const linear = await tracer.render(referenceSpp);
      // the realtime pipeline multiplies the metered exposure in itself and leaves renderer.toneMappingExposure as a trim; the presenter has no such
      // multiplier, so the metered value goes in through the trim: the same scale as the realtime picture
      engine.renderer.toneMappingExposure = exposureTrim * (exposure ?? 1);
      const rgba = tracer.present(linear);
      if (hdrShots.has(name)) { const e = exposure ?? 1, data = new Float32Array(linear.length); for (let i = 0; i < data.length; i++) data[i] = linear[i] * e; writeHdr(resolve(outDir, `${MODEL}-${name}.hdr.f32`), { width: W, height: H, data }); }   // exposed like the realtime frame
      if (args.includes('--aov')) writeAov(outDir, name, s, await tracer.aov());
      tracer.dispose();
      const png = resolve(outDir, `${MODEL}-${name}.png`);
      writePng(png, rgba, W, H);
      console.log(`wrote ${png} (reference ${referenceSpp} spp, exposure ${exposure})`);
      continue;
    }
    let first = 0;   // the first frame after the camera jumped: every pipeline / resource the new view needs is built there
    for (let f = 0; f < settle; f++) { const t = performance.now(); await engine.dev.step(1 / 60); if (f === 0) first = performance.now() - t; }
    // On raster with auto GI, wait for remaining probe bricks to finish baking so unbaked bricks do not show as dark 4m squares.
    let extra = 0;
    for (;; extra++) {
      const pool = engine.describe().render?.gi?.pool;
      if (!pool?.auto?.on) break;
      if (pool.cover.ready && !pool.cover.queued && !pool.unsettled && !pool.auto.pending && pool.auto.baked === pool.auto.bricks) break;
      if (extra >= 4000) throw Error('Automatic GI did not settle: ' + JSON.stringify(pool.auto));
      await engine.dev.step(1 / 60);
    }
    if (extra > 0) { engine.quality?.resetExposure?.(); for (let f = 0; f < 4; f++) await engine.dev.step(1 / 60); }
    await new Promise(r => setTimeout(r, 50));   // streaming textures / baked swap settle
    engine.renderer.readPixels();   // waits for the GPU, so the next timing is real frame cost
    // steady cost: the median of 60 frames, each waited for on the GPU (a 5-frame mean moved by 20 ms between identical runs on this laptop)
    if (args.includes('--bench')) {
      const meter = (await import('../../src/frameMeter.js')).meter(engine, 30);
      for (let i = 0; i < 240; i++) { meter.take(i); await engine.dev.step(1 / 60); }
      meter.save(resolve(outDir, MODEL + '-' + name + '.png.bench.json'));
    }
    const times = [], gpu = [];
    for (let f = 0; f < (args.includes('--no-timing') ? 1 : 60); f++) { const t1 = performance.now(); await engine.dev.step(1 / 60); engine.renderer.readPixels(); times.push(performance.now() - t1); gpu.push(engine.describe().frame?.gpuMs ?? 0); }
    const rgba = engine.renderer.readPixels(), ms = times.sort((a, b) => a - b)[times.length >> 1];
    const png = resolve(outDir, `${MODEL}-${name}.png`);
    writePng(png, rgba, W, H);
    if (engine.quality) writeFileSync(resolve(outDir, `${MODEL}-${name}.path.json`), JSON.stringify({ levels: engine.quality.describe().levels, ...engine.quality.describe().path, autoGI: engine.describe().render?.gi?.pool?.auto }));
    {   // the dynamic descriptors the frame used (describe().frame.dynRes), with the passes that took the most: the ring is 32768 per frame and a pass cannot split it yet
      const fr = engine.describe().frame ?? {};
      writeFileSync(resolve(outDir, `${MODEL}-${name}.dynres.json`), JSON.stringify({ dynRes: fr.dynRes, top: (fr.passes ?? []).filter(p => p.dynRes).sort((x, y) => y.dynRes - x.dynRes).slice(0, 6).map(p => ({ name: p.name, dynRes: p.dynRes, draws: p.draws ?? 0, dispatches: p.dispatches ?? 0 })) }));
    }
    if (args.includes('--frame-stats')) {   // the whole frame record (passes with draws and GPU ms, CPU ms) and the batching counts: where a slow shot spends its time
      writeFileSync(resolve(outDir, `${MODEL}-${name}.frame.json`), JSON.stringify({ frame: engine.describe().frame, batching: engine.gfx.batching.stats }, null, 1));
    }
    if (hdrShots.has(name) && engine.quality) {   // after the picture, so the png is the normal output
      const q = engine.quality, rtu = getRTUniforms();
      for (const [ext, irr] of [['hdr', false], ['irr', true]]) {
        rtu.debugView.value = irr ? 1 : 0; q.linearView(true);
        for (let f = 0; f < 8; f++) await engine.dev.step(1 / 60);   // the output switch recompiles once; the upscaler's history settles on the new picture
        writeHdr(resolve(outDir, `${MODEL}-${name}.${ext}.f32`), await q.readLinear());
      }
      rtu.debugView.value = 0; q.linearView(false); await engine.dev.step(1 / 60);
    }
    console.log(`wrote ${png} (${engine.quality?.describe().levels.shadows ?? 'off'}, ${ms.toFixed(1)} ms/frame steady (median of 60; GPU ${gpu.sort((a, b) => a - b)[gpu.length >> 1].toFixed(1)} ms), CPU+GPU wall; first frame after the move ${first.toFixed(0)} ms) exposure ${await engine.quality?.readExposure()} meanLuminance ${meanLuminance(rgba).toFixed(4)}`);
  }
  await engine.dispose();
  process.exit(0);
}

// ---- interactive
engine.scene.add(body);
const keys = { fwd: ['KeyW', 'ArrowUp'], back: ['KeyS', 'ArrowDown'], left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'], up: ['Space'], down: ['ControlLeft', 'KeyC'], fast: ['ShiftLeft'] };
const shotNames = Object.keys(shots);
const bindings = { ...keys, ...Object.fromEntries(shotNames.slice(0, 9).map((_, i) => [`shot${i + 1}`, [`Digit${i + 1}`]])) };
engine.input.bind(bindings);
const go = s => { body.position.copy(s.pos); const d = s.target.clone().sub(s.pos); rig.yaw = Math.atan2(-d.x, -d.z); rig.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z)); };
go(shots[shotNames[0]]);
const fwd = new THREE.Vector3(), rightV = new THREE.Vector3();
const speed = Math.max(1.5, radius / 6);
engine.onFrame(dt => {
  const i = engine.input;
  shotNames.slice(0, 9).forEach((n, k) => { if (i.pressed(`shot${k + 1}`)) go(shots[n]); });
  fwd.set(-Math.sin(rig.yaw) * Math.cos(rig.pitch), Math.sin(rig.pitch), -Math.cos(rig.yaw) * Math.cos(rig.pitch));
  rightV.set(Math.cos(rig.yaw), 0, -Math.sin(rig.yaw));
  const k = (a, b) => (i.down(a) ? 1 : 0) - (i.down(b) ? 1 : 0), v = (i.down('fast') ? 4 : 1) * speed * dt;
  body.position.addScaledVector(fwd, k('fwd', 'back') * v).addScaledVector(rightV, k('right', 'left') * v).y += k('up', 'down') * v;
});
console.log(`lucent-view: ${MODEL}; click the window to lock the mouse; WASD / Space / Ctrl / Shift; keys 1-${Math.min(9, shotNames.length)} = shots (${shotNames.slice(0, 9).join(', ')})`);
// --frames N [--press KeyW:0-60] [--shot png]: an automatic run (checks that the keys move the camera); without them it runs until the window closes
if (opt('--frames')) await runFrames(engine, Number(opt('--frames')), { press: opt('--press'), shot: opt('--shot') });
else await untilDisposed(engine);
if (opt('--frames')) console.log(`camera ended at ${engine.camera.position.toArray().map(v => v.toFixed(2)).join(' ')} (started ${shots[shotNames[0]].pos.toArray().join(' ')})`);
await engine.dispose();
process.exit(0);
