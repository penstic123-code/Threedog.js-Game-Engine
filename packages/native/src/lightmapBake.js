// The lightmap baker (CLI: `threedog bake lightmap`, bin/bakeLightmap.mjs): turns the static meshes of a running native scene into a lightmap directory
// (format: engine/render/lightmapFormat.js, writer: engine/bin/lightmapFiles.mjs) that the runtime loads unchanged.
// What it bakes: the indirect diffuse irradiance E, split by source into layers (sun, sky, one local layer per light group); direct light stays realtime. With a running day
// (engine.calendar with a finite dayLength) the sun and sky layers are baked for K time keys along the sun's track (bakeKeys): dense near sunrise and sunset, morning and
// afternoon apart (same elevation, other azimuth), one night key; the local layers do not depend on the time and are baked once. The runtime blends the two keys around the clock.
// Steps: collect the static meshes -> unwrap each distinct geometry once (three's unwrapUVs, on an identity-matrix temporary mesh) -> give every instance a square of
// the page (potpack) -> per page: draw the pages' triangles into uv space (G-buffer, jittered), trace one cosine ray per texel and pass (pathtrace.js tsl_ptTexel),
// drop texels inside solids, denoise (a-trous), dilate, stitch seams -> write the layers atomically. A bake can be cancelled between passes and resumed per page.
// The ray scene is the one the realtime rays use (raySceneRules.js isRayMesh) minus everything that is not part of the fixed world: the bake hides those objects
// for its duration, so the result does not depend on where the player or the camera stood.
// shortcut: the G-buffer is drawn on the CPU (a page of 2048^2 takes seconds), upgrade to the GPU rasteriser of three's LightMapper when pages dominate the time
// shortcut: every light group costs one more full pass (the shader's one local accumulator cannot tell groups apart); upgrade with a group id in the light record
// shortcut: positions are world coordinates in float32 (no per-page origin shift); a world beyond ~2 km needs the page-local frames of design 11
import * as THREE from 'three/webgpu';
import { unwrapUVs } from 'three/addons/utils/unwrapUVs.js';
import { potpack } from 'three/addons/libs/potpack.module.js';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTexelTracer } from './pathtrace.js';
import { writeSpikeRoom } from './lightmapSpike.js';
import { isSeeThrough } from './raySceneRules.js';
import { rasterTexels, dropBackfacing, dilate, atrous, findSeams, stitchSeams, halton, validBounds } from './lightmapTexels.js';
import { isStaticMesh, staticFlag } from '../../engine/render/staticGeometry.js';
import { geometryHash, meshKey, lightKey, PT_VERSION } from '../../engine/render/lightmapFormat.js';
import { fnv, bakeLights, lightGroup, lightsSignature, skySignature, materialsByPage, lightLevels } from '../../engine/render/lightmapSign.js';
import { writePageLayer, writeManifest, writeUv1 } from '../../engine/bin/lightmapFiles.mjs';

/** Bake quality: texel density (texels per metre), samples per texel, page edge limit. Only precision differs between levels (design 4.3) */
export const BAKE_QUALITY = {
  preview: { density: 5, spp: 128, page: 1024 },
  low: { density: 10, spp: 512, page: 2048 },
  high: { density: 20, spp: 2048, page: 2048 },
};
const CHUNK = 64;                 // metres: the block edge pages are split by (the grid a ChunkStream table streams them on); a mesh belongs to the block its bounding box centre is in
const PADDING = 4;                // texels of gutter between charts at the unwrap resolution (three's own default; its LightMapper asks for at least three)
const DILATE_RINGS = 8;          // texels the dilation fills out from a chart: what a bilinear or mip 1 read at a chart edge reaches
const JITTER_PASSES = 8;          // sample positions per texel the spp is split over (Halton), so an edge texel sees its whole square

const nextPow2 = (/** @type {number} */ n) => 2 ** Math.ceil(Math.log2(Math.max(1, n)));
const up4 = (/** @type {number} */ n) => Math.ceil(n / 4) * 4;

/** The scene owner of an object ('terrain', 'batching', ...) walking up the tree */
function ownerOf(engine, o) {
  for (let p = o; p; p = p.parent) { const w = engine._things?.byObj.get(p)?.owner; if (w) return w; }
  return null;
}

/** Surface area and uv area of a triangle list (indexed or not), positions scaled by `m` */
function areas(g) {
  const p = g.attributes.position, uv = g.attributes.uv1, idx = g.index, n = idx ? idx.count : p.count;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let world = 0, uvA = 0, bad = 0, outside = false;
  for (let t = 0; t < n; t += 3) {
    const i = [0, 1, 2].map(k => idx ? idx.getX(t + k) : t + k);
    a.fromBufferAttribute(p, i[0]); b.fromBufferAttribute(p, i[1]); c.fromBufferAttribute(p, i[2]);
    world += b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
    if (uv) {
      const ar = Math.abs((uv.getX(i[1]) - uv.getX(i[0])) * (uv.getY(i[2]) - uv.getY(i[0])) - (uv.getX(i[2]) - uv.getX(i[0])) * (uv.getY(i[1]) - uv.getY(i[0]))) / 2;
      uvA += ar; if (ar < 1e-12) bad++;
      for (const k of i) if (uv.getX(k) < 0 || uv.getX(k) > 1 || uv.getY(k) < 0 || uv.getY(k) > 1) outside = true;
    }
  }
  return { world, uv: uvA, bad, outside };
}

/** Keys a day bake takes without --keys: 7 day keys (morning and afternoon apart) + 1 night key (design 12-1, not final: the numbers of 8 item 9 decide) */
export const AUTO_KEYS = 8;

/**
 * The times of day (0-1) to bake: one key (the clock as it stands, or null without a calendar) unless the day runs; then `count - 1` day keys between sunrise and sunset, spaced on a
 * cosine (dense where the light changes fastest: near the horizon) and one key in the middle of the night. Sunrise and sunset are read from the calendar's own sun height, so a
 * latitude or an axis tilt of the game moves them. The track is the calendar's current day (shortcut: design 2.2 asks for the equinox track; a season's offset is item 9's to measure)
 * @param {any} calendar engine.calendar or undefined @param {'auto' | number} keys
 */
export function bakeKeys(calendar, keys = 'auto') {
  const runs = !!calendar && Number.isFinite(calendar.dayLength);
  const count = keys === 'auto' ? (runs ? AUTO_KEYS : 1) : Math.max(1, Math.floor(keys));
  if (!calendar) return [null];
  const now = calendar.timeOfDay;
  if (count === 1) return [now];
  const N = 288, up = [];
  for (let i = 0; i < N; i++) { calendar.timeOfDay = i / N; up.push(calendar.sunHeight > 0); }
  calendar.timeOfDay = now;
  const rise = up.findIndex((u, i) => u && !up[(i + N - 1) % N]), set = up.findIndex((u, i) => !u && up[(i + N - 1) % N]);
  if (rise < 0 || set < 0) return Array.from({ length: count }, (_, i) => i / count);   // polar day or night: even steps round the clock
  const r = rise / N, len = ((set - rise + N) % N) / N, day = count - 1;
  const times = Array.from({ length: day }, (_, i) => (r + len * (1 - Math.cos(Math.PI * (i + 0.5) / day)) / 2) % 1);
  return [...times, (r + len + (1 - len) / 2) % 1];
}

/** The source vertex of every vertex of the unwrapped geometry: the unwrap only copies attributes, so a vertex is found again by its bytes (position + normal + uv) */
function sourceVertices(source, unwrapped) {
  const key = (g, i) => ['position', 'normal', 'uv'].map(n => { const a = g.attributes[n]; return a ? Array.from({ length: a.itemSize }, (_, c) => a.getComponent(i, c)).join(',') : ''; }).join('|');
  const at = new Map();
  for (let i = 0; i < source.attributes.position.count; i++) { const k = key(source, i); if (!at.has(k)) at.set(k, i); }
  const from = new Uint32Array(unwrapped.attributes.position.count);
  for (let i = 0; i < from.length; i++) { const v = at.get(key(unwrapped, i)); if (v === undefined) throw new Error('lightmap bake: an unwrapped vertex has no source vertex'); from[i] = v; }
  return from;
}

/** The numbers a bake runs with, from the quality level and the overrides @param {{ quality?: string, page?: number, spp?: number, density?: number, chunk?: number }} opts */
export function bakeSettings(opts) {
  const q = { ...BAKE_QUALITY[/** @type {'low'} */ (opts.quality ?? 'low')] };
  if (!q.page) throw new Error(`lightmap bake: unknown quality ${opts.quality}`);
  return { ...q, ...(opts.page ? { page: opts.page } : {}), ...(opts.spp ? { spp: opts.spp } : {}), ...(opts.density ? { density: opts.density } : {}), chunk: opts.chunk ?? CHUNK };
}
/** The settings signature the manifest carries (the bake's numbers and the integrator's version): what `--check` compares a command line's settings with @param {ReturnType<typeof bakeSettings>} q */
export const settingsSignature = q => fnv(JSON.stringify([q, PT_VERSION, PADDING]));

/**
 * What a command line would bake differently from a directory (`bake lightmap --check`): 'settings' when quality, page, spp or chunk (a flag not given keeps the manifest's)
 * sign otherwise (another --quality is that level's numbers with the other flags on top), 'keys' when --keys is given and makes another number of time keys than the manifest holds. Only what changes a texel counts:
 *   --tile  splits the dispatches only: a texel's random sequence is seeded by its own index and the sample number, never by the dispatch it falls in, so the sums are the same
 *   --resume  skips a page whose own signature (scene, settings, placement) matches the run, so what it keeps is what the run would write
 * @param {any} manifest @param {{ quality?: string, page?: number, spp?: number, chunk?: number, keys?: 'auto' | number }} cli @param {any} calendar engine.calendar or undefined
 * @returns {string[]}
 */
export function settingsDiffer(manifest, cli, calendar) {
  const m = manifest.settings, out = [];
  // another quality level brings its own page, spp and density (as a bake with that flag would run); the same level keeps the manifest's numbers for the flags not given
  const own = !cli.quality || cli.quality === m.quality;
  const q = bakeSettings({ quality: cli.quality ?? m.quality, page: cli.page ?? (own ? m.page : undefined), spp: cli.spp ?? (own ? m.spp : undefined), density: own ? m.texelsPerUnit : undefined, chunk: cli.chunk ?? m.chunk });
  if (settingsSignature(q) !== manifest.signature.settings) out.push('settings');
  if (cli.keys != null && bakeKeys(calendar, cli.keys).length !== manifest.keys.length) out.push('keys');
  return out;
}

/**
 * @param {any} engine a native engine whose scene is loaded and settled
 * @param {{ dir: string, quality?: 'preview'|'low'|'high', page?: number, spp?: number, density?: number, chunk?: number, keys?: 'auto' | number, settle?: () => Promise<void>, resume?: boolean, denoise?: boolean, stitch?: boolean, keep?: boolean, tile?: number, spikeOut?: string, onProgress?: (p: any) => void }} opts
 *   keys: time keys (bakeKeys); settle: runs a few engine frames after the clock is set, so the sky has moved the sun and rebuilt its light before a key is traced
 * @returns {{ progress: () => any, cancel: () => void, done: Promise<any> }}
 */
export function createLightmapBaker(engine, opts) {
  const q = bakeSettings(opts);
  const size = q.page, state = { page: 0, pages: 0, spp: 0, sppTotal: q.spp, cancelled: false, phase: 'collect' };
  const done = run().finally(() => { state.phase = 'done'; });
  return { progress: () => ({ ...state }), cancel() { state.cancelled = true; }, done };

  async function run() {
    const t0 = performance.now(), scene = engine.scene, renderer = engine.renderer;
    scene.updateMatrixWorld(true);
    const report = { quality: opts.quality ?? 'low', settings: q, meshes: 0, groups: 0, nonUniform: 0, skipped: [], warnings: [], pages: [], kept: [], seconds: 0, cancelled: false };

    // ---- 1. the ray scene: hide what is not the fixed world (restored in the finally below)
    const hidden = [];
    const batchRoot = engine.gfx?.batching?.root;
    const fixedWorld = o => isStaticMesh(o) || ownerOf(engine, o) === 'terrain' || (batchRoot && o.isInstancedMesh && o.parent === batchRoot);
    scene.traverse(o => {
      const out = (o.isMesh || o.isPoints || o.isLine || o.isSprite) && o.visible && !fixedWorld(o);
      const lightOut = o.isLight && o.visible && staticFlag(o) === false;
      if (out || lightOut) { hidden.push(o); o.visible = false; }
    });
    const restore = [];
    try {
      // ---- 2. what gets a lightmap
      const meshes = [];
      scene.traverse(o => {
        if (!o.isMesh || !o.visible || !isStaticMesh(o) || !o.geometry?.attributes?.position || !o.geometry.attributes.normal) return;
        const owner = ownerOf(engine, o);
        if (owner === 'terrain' || owner === 'hlod' || owner === 'batching') { report.skipped.push({ key: o.name, reason: `owner ${owner}` }); return; }
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        if (isSeeThrough(m)) { report.skipped.push({ key: o.name, reason: 'see-through material' }); return; }
        meshes.push(o);
      });
      const lights = bakeLights(scene), groupOf = lightGroup;
      const groups = ['static', ...new Set(lights.map(groupOf).filter(g => g !== 'static'))];

      // scene scale -> ray start offset and longest ray (design B7)
      const box = new THREE.Box3(); for (const m of meshes) box.expandByObject(m);
      const diag = box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length();
      const eps = Math.max(0.01, diag * 1e-5), tMax = Math.max(1e3, diag * 2);

      // ---- 3. unwrap every distinct geometry once, give each instance its rectangle
      const geoms = new Map();   // key -> { hash, unwrapped, from, index, uv1, seams, aGeo, aUv, source, instances, asset, scale }
      const insts = [];
      for (const mesh of meshes) {
        mesh.updateWorldMatrix(true, false);
        const e = mesh.matrixWorld.elements, sc = [Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10])];
        const nonUniform = Math.max(...sc) / Math.min(...sc) > 1.25;
        const hash = geometryHash(mesh.geometry), gk = nonUniform ? `${hash}_${fnv(sc.map(v => v.toFixed(3)).join())}` : hash;
        if (nonUniform) report.nonUniform++;
        let g = geoms.get(gk);
        if (!g) geoms.set(gk, g = { hash, file: gk, geo: mesh.geometry, scale: nonUniform ? sc : null, instances: [], minScale: Infinity });
        const s = nonUniform ? 1 : (sc[0] + sc[1] + sc[2]) / 3;
        g.minScale = Math.min(g.minScale, s);
        const inst = { mesh, g, s, rect: 0, x: 0, y: 0, page: -1, id: insts.length + 1 };
        g.instances.push(inst); insts.push(inst);
      }
      for (const g of geoms.values()) {
        const src = g.geo, shaped = g.scale ? src.clone().applyMatrix4(new THREE.Matrix4().makeScale(...g.scale)) : src;   // a stretched instance is unwrapped as it looks
        let asset = false;
        if (src.attributes.uv1 && !g.scale) { const a = areas(src); asset = !a.outside && !a.bad && a.uv > 0; }   // shortcut: an asset's uv1 is trusted when it is in [0,1] with no flat triangle; overlap and gutter width are not checked
        if (asset) { g.unwrapped = src; g.uv1Name = 'asset'; }
        else {
          const R = Math.min(size / 2, Math.max(32, nextPow2(q.density * g.minScale * Math.sqrt(areas(shaped).world) / 0.6)));   // 0.6: the share of the atlas the charts fill; the smallest instance gets about its target density at this resolution
          let tmp, atlas = null;
          for (let res = R; !atlas && res <= size; res *= 2) {   // the charts did not fit: ask again at twice the resolution (the page edge is the limit)
            tmp = new THREE.Mesh(shaped.clone());   // identity matrix, in no scene: unwrapUVs measures in world space and swaps the geometry
            if (tmp.geometry.attributes.uv1) tmp.geometry.deleteAttribute('uv1');
            atlas = unwrapUVs(tmp, { attribute: 'uv1', mode: 'lightmap', resolution: res, padding: PADDING });
          }
          if (!atlas) { report.skipped.push({ key: g.hash, reason: 'unwrap failed' }); g.failed = true; continue; }
          const w = atlas.warnings ?? {};
          if (w.excludedFaces || w.tinyFaces || w.singleTriangleCharts) report.warnings.push({ geometry: g.hash, ...w });
          g.unwrapped = tmp.geometry; g.uv1Name = g.file;
          g.from = sourceVertices(shaped, g.unwrapped);
        }
        const a = areas(g.unwrapped);
        g.edgeMeters = Math.sqrt(a.world / a.uv);   // metres of surface behind one edge of the uv square (at instance scale 1)
        const pos = g.unwrapped.attributes.position, uv = g.unwrapped.attributes.uv1, idx = g.unwrapped.index;
        g.seams = findSeams(pos.array, idx ? idx.array : Uint32Array.from({ length: pos.count }, (_, i) => i), uv.array);
      }
      const live = insts.filter(i => !i.g.failed);
      for (const i of live) {
        // edge of the instance's square so that texels per metre = density: area scales with s^2, a uv-square holds `uv` of the surface area
        i.rect = Math.min(size, up4(Math.max(8, q.density * i.s * i.g.edgeMeters)));
        if (q.density * i.s * i.g.edgeMeters > size) report.warnings.push({ mesh: i.mesh.name, note: `needs ${Math.ceil(q.density * i.s * i.g.edgeMeters)} texels, capped at the page size ${size}` });
      }
      report.meshes = live.length; report.groups = geoms.size;

      // ---- 4. pack: pages of `size`, per block (the grid the runtime streams on); the largest prefix of the block's remaining squares that fits goes on its next page
      const blocks = new Map(), box3 = new THREE.Box3(), mid = new THREE.Vector3();
      for (const i of live) {
        box3.setFromObject(i.mesh).getCenter(mid);
        const c = [Math.floor(mid.x / q.chunk), Math.floor(mid.z / q.chunk)], key = c.join(',');
        if (!blocks.has(key)) blocks.set(key, { chunk: c, instances: [] });
        blocks.get(key).instances.push(i);
      }
      const pageList = [];
      for (const [, block] of [...blocks].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
        const order = [...block.instances].sort((a, b) => b.rect - a.rect);
        for (let from = 0, n = 0; from < order.length; n++) {
          let lo = 1, hi = order.length - from;
          const fits = k => { const boxes = order.slice(from, from + k).map(i => ({ w: i.rect, h: i.rect })); const r = potpack(boxes); return r.w <= size && r.h <= size; };
          while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
          const chunk = order.slice(from, from + lo), boxes = chunk.map(i => ({ w: i.rect, h: i.rect }));
          const r = potpack(boxes);
          if (r.w > size || r.h > size) throw new Error(`lightmap bake: a ${chunk[0].rect}-texel square does not fit a ${size} page`);
          chunk.forEach((i, k) => { i.x = boxes[k].x; i.y = boxes[k].y; i.page = pageList.length; });
          pageList.push({ file: `p${block.chunk[0]}_${block.chunk[1]}_${n}`, chunk: block.chunk, n, instances: chunk, occupancy: boxes.reduce((a, b) => a + b.w * b.h, 0) / (size * size) });
          from += lo;
        }
      }
      state.pages = pageList.length;

      // ---- 5. the time keys (the clock is set for each and given back at the end) and the lights, in groups: static ones only
      const cal = engine.calendar, clockWas = cal?.timeOfDay, times = bakeKeys(cal, opts.keys ?? 'auto'), K = times.length;
      if (cal) restore.push(() => { cal.timeOfDay = clockWas; });
      const keyRows = [];
      const atKey = async k => { if (cal && times[k] !== null) { cal.timeOfDay = times[k]; await opts.settle?.(); scene.updateMatrixWorld(true); } };
      for (let k = 0; k < K; k++) {
        await atKey(k);
        const sun = lights.find(l => l.isDirectionalLight), lv = lightLevels(engine);
        keyRows.push({ id: `k${k}`, time: times[k], sunDir: sun ? sun.position.clone().sub(sun.target.position).normalize().toArray() : null, sunIlluminance: lv.sun, skyIlluminance: lv.sky ?? 0, day: cal?.day ?? null });
      }
      const lightRow = l => ({ key: lightKey(l, scene), intensity: l.intensity ?? 1, color: l.color ? l.color.getHex() : 0xffffff });
      const lightSig = lightsSignature(scene, K > 1), skySig = skySignature(scene), settingsSig = settingsSignature(q);
      const meshRows = live.map(i => ({ key: meshKey(i.mesh, scene), geometry: i.g.hash, page: i.page, st: [i.rect / size, i.x / size, i.y / size], uv1: i.g.uv1Name, matrix: Array.from(i.mesh.matrixWorld.elements) }));
      const pageRows = pageList.map(p => ({ file: p.file, chunk: p.chunk, n: p.n, occupancy: +p.occupancy.toFixed(4) }));
      const materials = materialsByPage({ pages: pageRows, meshes: meshRows }, new Map(live.map((i, k) => [meshRows[k].key, i.mesh])));
      pageRows.forEach((p, k) => { p.materials = materials[k]; });
      const layerNames = [...keyRows.flatMap(k => [`sun.${k.id}`, `sky.${k.id}`]), ...groups.map(g => `local.${g}`)];
      /** Switch the scene to bake one group: its lights only, and the glow of emissive surfaces in the first group only (they belong to `static`) */
      const emissives = [...new Set(live.flatMap(i => Array.isArray(i.mesh.material) ? i.mesh.material : [i.mesh.material]))].filter(m => m.emissive);
      const showGroup = gi => {
        for (const l of lights) { if (!(l._bakeWas ??= l.visible)) continue; l.visible = groupOf(l) === groups[gi]; }
        for (const m of emissives) { m.userData._bakeEmissive ??= m.emissiveIntensity; m.emissiveIntensity = gi === 0 ? m.userData._bakeEmissive : 0; }
      };
      restore.push(() => {
        for (const l of lights) { if (l._bakeWas !== undefined) { l.visible = l._bakeWas; delete l._bakeWas; } }
        for (const m of emissives) { if (m.userData._bakeEmissive !== undefined) { m.emissiveIntensity = m.userData._bakeEmissive; delete m.userData._bakeEmissive; } }
      });

      // ---- 6. bake the pages
      mkdirSync(opts.dir, { recursive: true });
      const J = Math.min(JITTER_PASSES, q.spp), sppPer = Math.ceil(q.spp / J);
      let rays = 0, traceTotal = 0;
      const spikePage = pageList.reduce((b, p, k) => p.instances.length > pageList[b].instances.length ? k : b, 0);
      for (let pi = 0; pi < pageList.length; pi++) {
        const pg = pageList[pi];
        state.page = pi + 1; state.spp = 0;
        const sig = fnv(JSON.stringify([lightSig, skySig, times, materials[pi], settingsSig, pg.instances.map(i => [meshKey(i.mesh, scene), Array.from(i.mesh.matrixWorld.elements).map(v => +v.toFixed(4)), i.rect, i.x, i.y])]));
        const sigFile = join(opts.dir, `${pg.file}.sig`);
        if (opts.resume && existsSync(sigFile) && readFileSync(sigFile, 'utf8') === sig && layerNames.every(n => existsSync(join(opts.dir, `${pg.file}.${n}.ktx2`)))) { report.pages.push({ file: pg.file, occupancy: pg.occupancy, resumed: true }); continue; }
        if (state.cancelled) break;

        // triangles of this page in texel space (world positions come from the source vertices, so a stretched instance is lit where it really is)
        const tPrep = performance.now(), tris = [];
        for (const i of pg.instances) {
          const g = i.g, uv = g.unwrapped.attributes.uv1, ix = g.unwrapped.index, srcPos = g.geo.attributes.position, m = i.mesh.matrixWorld, n = ix ? ix.count : uv.count;
          const world = new Map(), W = v => { const k = g.from ? g.from[v] : v; let p = world.get(k); if (!p) world.set(k, p = new THREE.Vector3().fromBufferAttribute(srcPos, k).applyMatrix4(m)); return p; };
          const nrm = new THREE.Vector3();
          for (let t = 0; t < n; t += 3) {
            const v = [0, 1, 2].map(k => ix ? ix.getX(t + k) : t + k), a = W(v[0]), b = W(v[1]), c = W(v[2]);
            nrm.subVectors(b, a).cross(c.clone().sub(a)).normalize();
            tris.push({ uv: [0, 1, 2].flatMap(k => [i.x + uv.getX(v[k]) * i.rect, i.y + uv.getY(v[k]) * i.rect]), pos: [a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], normal: [nrm.x, nrm.y, nrm.z], chart: i.id });
          }
        }
        const N = size * size, gbufs = Array.from({ length: J }, (_, k) => rasterTexels(tris, size, halton(k + 1, 2), halton(k + 1, 3)));
        const layers = layerNames.map(() => new Float32Array(N * 3)), back = new Float32Array(N);
        const rasterSeconds = (performance.now() - tPrep) / 1000, tPage = performance.now();
        let pageRays = 0, pageTrace = 0;   // rays and GPU seconds of this page (the clean-up after the passes is not rays)
        // passes: one per light group at key 0 (the first also gives key 0's sun and sky), then one per further key for its sun and sky only
        const passes = [...groups.map((_, gi) => ({ gi, k: 0 })), ...keyRows.slice(1).map((_, i) => ({ gi: 0, k: i + 1 }))];
        // one tracer for the page: each pass and jitter loads its G-buffer into the same two buffers and pass; freed at the page's end (its buffers are page-sized)
        const tr = createTexelTracer(renderer, scene, { gbuffer: gbufs[0], eps, tMax, tile: opts.tile });
        try {
        for (let pass = 0; pass < passes.length; pass++) {
          const { gi, k: key } = passes[pass];
          if (pass === 0 || key !== passes[pass - 1].k) await atKey(key);
          showGroup(gi);
          for (let k = 0; k < J; k++) {
            if (state.cancelled) break;
            tr.load(gbufs[k]);
            const r = await tr.render(sppPer);
            rays += r.rays; pageRays += r.rays; traceTotal += r.seconds; pageTrace += r.seconds;
            const add = (dst, src) => { for (let i = 0; i < src.length; i++) dst[i] += src[i] / J; };
            if (gi === 0) { add(layers[2 * key], r.sun); add(layers[2 * key + 1], r.sky); }
            if (pass === 0) add(back, r.back);
            if (key === 0) add(layers[2 * K + gi], r.local);
            const done = pass * J + k + 1, total = passes.length * J;
            opts.onProgress?.({ page: pi + 1, pages: pageList.length, spp: Math.round(q.spp * done / total), sppTotal: q.spp, graysPerSec: pageRays / 1e9 / Math.max(pageTrace, 1e-3), etaSec: (pageList.length - pi - done / total) * (performance.now() - tPage) / 1000 / Math.max(done / total, 1e-3) });
          }
        }
        } finally { tr.dispose(); }
        showGroup(0);
        if (K > 1) await atKey(0);
        if (state.cancelled) break;   // the page in flight is dropped (design 4.3): nothing of it is written

        // ---- 7. texel clean-up, per layer: solids out, denoise, dilate, stitch
        const g0 = gbufs[0], invalid = dropBackfacing(g0, back), valid = new Uint8Array(N);
        let validCount = 0; for (let i = 0; i < N; i++) { valid[i] = g0[i * 8 + 3] > 0.5 ? 1 : 0; validCount += valid[i]; }
        const texelWorld = 1 / q.density;
        const seamsOf = i => i.g.seams.map(s => s.map((v, k) => (k % 2 ? i.y : i.x) + v * i.rect)), seams = pg.instances.flatMap(seamsOf);   // the cuts of each chart in texels of this page
        const chart = new Float32Array(N); for (let i = 0; i < N; i++) chart[i] = g0[i * 8 + 7];
        // the passes scan only the rectangle of the valid texels (grown by the dilation's reach): a sparse page is mostly empty and nothing changes there
        const inner = validBounds(g0, size), outer = validBounds(g0, size, DILATE_RINGS);
        for (let li = 0; li < layers.length; li++) {
          const rgb = layers[li];
          if (opts.denoise !== false && inner) atrous(rgb, g0, size, { texelWorld, box: inner });
          const v = valid.slice(), c = chart.slice();
          if (outer) dilate(rgb, v, c, size, DILATE_RINGS, outer);
          if (opts.stitch !== false) stitchSeams(rgb, size, seams);
          writePageLayer(opts.dir, pg.file, layerNames[li], rgb, size);
        }
        if (opts.keep) {   // the numbers a check reads back without decoding the files: G-buffer (after the solids were dropped), back-face share, the layers' sum
          const sum = new Float32Array(N * 3); for (const l of layers) for (let k = 0; k < sum.length; k++) sum[k] += l[k];
          report.kept.push({ file: pg.file, g: g0, back, layers, sum, instances: pg.instances.map(i => ({ id: i.id, name: i.mesh.name, rect: i.rect, x: i.x, y: i.y })), seams: Object.fromEntries(pg.instances.map(i => [i.mesh.name, seamsOf(i)])) });
        }
        if (opts.spikeOut && pi === spikePage) {   // the page holding the most meshes (the room, not the ground's page), in the Cycles comparison's file format (lightmapSpike.js); the layers' sum is what Cycles' Diffuse bake is compared with
          const sum = new Float32Array(N * 3); for (const l of layers) for (let k = 0; k < sum.length; k++) sum[k] += l[k];
          writeSpikeRoom(opts.spikeOut, { size, g: g0, back, sum, instances: pg.instances.map(i => ({ name: i.mesh.name, rect: i.rect, x: i.x, y: i.y, geometry: i.g.unwrapped, matrix: i.mesh.matrixWorld })) });
        }
        writeFileSync(sigFile, sig);
        report.pages.push({ file: pg.file, occupancy: pg.occupancy, validTexels: validCount / N, invalidTexels: invalid, meshes: pg.instances.length, rasterSeconds, traceSeconds: pageTrace, cleanSeconds: (performance.now() - tPage) / 1000 - pageTrace });
      }
      report.cancelled = state.cancelled;
      report.raysPerSecond = traceTotal ? rays / traceTotal : 0; report.traceSeconds = traceTotal;

      // ---- 8. the uv1 files and the manifest (a cancelled bake writes neither: its finished pages wait for --resume)
      if (!state.cancelled) {
        for (const g of geoms.values()) {
          if (g.failed || g.uv1Name === 'asset') continue;
          const u = g.unwrapped, count = u.attributes.position.count;
          writeUv1(opts.dir, g.uv1Name, { vertices: g.geo.attributes.position.count, from: g.from, index: u.index ? Uint32Array.from(u.index.array) : Uint32Array.from({ length: count }, (_, k) => k), uv1: new Float32Array(u.attributes.uv1.array) });
        }
        writeManifest(opts.dir, {
          settings: { quality: opts.quality ?? 'low', texelsPerUnit: q.density, spp: q.spp, page: size, padding: PADDING, chunk: q.chunk }, pt: PT_VERSION,
          keys: keyRows,
          lightGroups: groups.map(name => ({ name, lights: lights.filter(l => groupOf(l) === name).map(lightRow) })),
          layers: layerNames,
          pages: pageRows, meshes: meshRows,
          signature: { lights: lightSig, sky: skySig, settings: settingsSig },
        });
      }
      report.keys = times;
      if (!state.cancelled) report.package = JSON.parse(readFileSync(join(opts.dir, 'manifest.json'), 'utf8')).package;   // the sizes the writer measured on disk (total, uv1, one key)
      report.seconds = (performance.now() - t0) / 1000;
      return report;
    } finally {
      for (const f of restore) f();
      for (const o of hidden) o.visible = true;
    }
  }
}
