// Baked lightmaps, read side (loaded on demand by render/lightmapEntry.js, so a game without a bake never downloads it): a directory written by a lightmap bake (format: render/lightmapFormat.js) is mounted on the scene's static meshes.
// What the scene gets is plain three.js plus one rule: every baked mesh's material.lightMap is the SAME array texture (the page pool, one layer per page), a
// baked mesh's uv1 is the unwrapped layout, and where the mesh sits in the pool is its ST (render/lightmapPlace.js), read by the lightmap-uv patch
// (render/fx/patchNodes.tsl.js) and, inside a batch, copied like instanceColor (core/stream/batchGroups.js). Materials are never cloned per page, so a
// material shared by meshes on two pages stays one material and one batch.
// Mounting is two steps on purpose: the meshes (geometry swap, material.lightMap, ST with page -1 = "not there yet") are set BEFORE the first draw and before
// batching groups anything (load runs ahead of the first compile, see core/engine/startup.js), so nothing is rebuilt or split later; the pages then arrive on
// their own, and a mesh whose page has not arrived is lit by the probes (the indirect-owner patch's second branch), so a slow page never shows a black surface.
// Pages are streamed: the manifest's pages belong to blocks (ChunkStream, the same table kind as terrain and vegetation, around engine.stream's sources); a page in a block near
// a source is read and takes a slot of the pool, a page that left the radius gives its slot back, and when the pool is full the farthest pages stay out (ST page -1, probes;
// describe says which). On the ray path no page is held at all (the rays give the indirect light); back on the raster path the pages come again.
// A page in the pool is not a file but a sum drawn on the GPU (render/lightmapComposite.js): the two time keys around the time of day x (sun, sky), each scaled by the
// weather (sun / sky level now over the key's, render/lightmapSign.js lightLevels), plus one layer per light group x its lights' strength now over the bake's, tinted by their
// colour now over the bake's (an RGB factor per layer). A coefficient or tint that moves by more than 1 % redraws the page, one page at a time and a band of rows per frame, into a spare layer swapped in when whole. The source layers live on the GPU
// only while their page is drawn; the CPU keeps the compressed files of the layers the coefficients use and of the keys the clock is about to need (the pair around it
// and the key after them: keysHeld, read ahead, so a redraw as the clock moves on does not wait on a file). The quality point gfx.lightmap sets the precision: mip and slots.
// The checks are here because the runtime is where it goes wrong without a word: a mesh that moved keeps light from where it was, a mesh that is not the one
// baked gets its UVs scrambled (what still counts twice comes from litTwice in render/probes.js; fill lights no longer reach a lightmapped material).
import * as THREE from 'three/webgpu';
import { readParams } from '../core/base/params.js';
import { codedError, coded } from '../core/base/errorHints.js';
import { warnOnce, fmt } from '../core/base/validate.js';
import { hold } from '../core/assets/assetLoad.js';
import { litTwice } from './probes.js';
import { receiverSurfaces } from './surfaceRanges.js';
import { mats, raysOwnIndirect } from './lit.js';
import { ChunkStream, ringsFor } from '../core/stream/chunkStream.js';
import { readManifest, parseUv1, geometryHash, sameMatrix, registerHash, lightKey } from './lightmapFormat.js';
import { sceneMeshes, staleReasons, groupLights, lightLevels, sunLights, visibleInScene } from './lightmapSign.js';
import { LightmapPool, poolFormat } from './lightmapComposite.js';
import { place, unplace } from './lightmapPlace.js';
import { timeOfDayOf } from './daylight.js';
import { sceneVisitor } from '../core/scene/sceneDelta.js';

const LOAD = {
  owner: { type: 'string', default: 'game', desc: 'who loaded it (describe().render.lightmap)' },
  slots: { type: 'number', optional: true, desc: 'pages the pool holds at once (default: the gfx.lightmap quality level, 9 on low, 16 on high, fewer where the pool would pass 320 MB: 8 for 2048 pages on a device without RG11B10 targets); fewer than the pages makes the farthest blocks use the probes' },
};
/** A baked mesh the game moved is found within this many frames: the check walks the meshes in turns, a few per frame, never all at once (design 5.6) */
const MOVE_ROUND = 180;
/** Frames between the slow chores that walk the whole scene (the list of suns the weather coefficient reads): a sun added later counts within about a second */
const SLOW_TURN = 60;   // also the most often describe() compares the scene with the bake (stale)
const STRINGS = {
  fetch: 'engine.gfx.lightmap.load({file}): the file could not be read ({why}). Check the directory',
  json: 'engine.gfx.lightmap.load({file}): the file is not JSON (it starts with "{head}")',
  arg: 'engine.gfx.lightmap.load(dir): dir must be a string path; got {got}',
  page: 'lightmap: page {file} could not be prepared ({why}). Its {n} mesh(es) keep the last complete page or use probes',
  missing: 'lightmap: {n} baked mesh(es) not in the scene or changed since the bake ({names}): they keep their old look. Load after the level is built, or bake again',
  moved: 'lightmap: {n} baked mesh(es) moved since the bake ({names}): baked light stays where it was, so they are lit by the probes. Moving things use a probe grid, not a lightmap',
  movedLive: 'lightmap: "{name}" moved after the bake was mounted: baked light stays where it was, so it is lit by the probes now (and gets its page back if it returns). Moving things use a probe grid, not a lightmap',
  shared: 'lightmap: {n} unbaked mesh(es) draw a material that carries the baked pool ({names}): they have no page, so they are lit by the probes, and they were given an empty uv1 because the pool needs one to be drawn at all. Give them their own material',
  stale: 'lightmap: the scene differs from the bake ({what}): the baked light is used as it is, but it may not match. Bake again with threedog bake lightmap (threedog bake lightmap --check lists the differences)',
  groupApart: 'lightmap: the lights of group "{group}" did not change together: its baked layer is scaled by the group\'s total strength only. Give a light that changes on its own a group of its own (light.userData.bakeGroup)',
  slotsFull: 'lightmap: {n} page(s) of the blocks near the sources found no free slot of the pool ({slots}): the farthest blocks are lit by the probes. A larger pool is load(dir, { slots })',
};

/** Unwrapped geometry -> { vertices: the source's count, place: source vertex -> a vertex holding it now, or -1 }. A second file's list speaks of the source, not of the layout the first file left */
const layouts = new WeakMap();

/** The source vertex list in terms of the geometry as it stands; null when a vertex the file names did not survive the earlier layout @param {any} g @param {Uint32Array} from */
function gatherList(g, from) {
  const was = layouts.get(g);
  if (!was) return from;
  const list = from.map(v => was.place[v]);   // Uint32Array: a -1 reads back as the maximum
  return list.some(v => v >= g.attributes.position.count) ? null : list;
}

/** Remember where each source vertex went @param {any} g the new geometry @param {number} vertices the source's count @param {Uint32Array} from the file's list */
function noteLayout(g, vertices, from) {
  const place = new Int32Array(vertices).fill(-1);
  from.forEach((v, i) => { place[v] = i; });
  layouts.set(g, { vertices, place });
}

/** The mesh with the unwrapped layout: every attribute gathered through the source vertex list, the new index, and uv1 */
function relayout(src, from, index, uv1) {
  const g = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(src.attributes)) {
    if (name === 'uv1') continue;
    const n = a.itemSize, out = new /** @type {any} */ (a.array.constructor)(from.length * n);
    // Copy encoded components directly. Reading through getComponent would normalize them twice.
    const stride = a.data?.stride ?? n, offset = a.offset ?? 0, raw = a.array;
    for (let i = 0; i < from.length; i++) for (let c = 0; c < n; c++) out[i * n + c] = raw[from[i] * stride + offset + c];
    const Attribute = a.isFloat16BufferAttribute ? THREE.Float16BufferAttribute : THREE.BufferAttribute;
    const copy = new Attribute(out, n, a.normalized);
    if (a.gpuType !== undefined) copy.gpuType = a.gpuType;
    g.setAttribute(name, copy);
  }
  g.setIndex(new THREE.BufferAttribute(index, 1));
  g.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
  g.setDrawRange(src.drawRange.start, src.drawRange.count);
  for (const x of src.groups) g.addGroup(x.start, x.count, x.materialIndex);
  g.name = src.name;
  return g;
}


// ---- the page pool ----

/** Decode one KTX2 layer (RGB9E5 + zstd) through the engine's own KTX2 decoder (the Assets one: same thread budget, same worker rules). `mip` 1 is the half-size level every
 * layer carries (the low quality level reads it); a file without it gives its base level, which the pool's draw samples down. Returns { data, side } @param {any} e @param {ArrayBuffer} buf @param {number} size @param {number} mip */
async function decodeLayer(e, buf, size, mip, signal) {
  signal.throwIfAborted();
  const d = await hold(e.assets, 'ktx2');
  let tex;
  try {
    signal.throwIfAborted();
    tex = await new Promise((ok, no) => d.loader.parse(buf.slice(0), ok, no));   // a copy: the decoder may take the buffer, and the compressed bytes stay in the CPU cache
    const levels = tex.mipmaps?.length ? tex.mipmaps : [{ data: tex.image?.data, width: tex.image?.width, height: tex.image?.height }];
    const base = levels[Math.min(mip, levels.length - 1)];
    if (!(base.data instanceof Uint32Array) || base.width !== base.height || levels[0].width !== size) throw codedError('lightmap-data', `engine.gfx.lightmap.load(): a page layer is ${levels[0].width}x${levels[0].height}, the manifest says pages are ${size}x${size} RGB9E5`);
    return { data: /** @type {Uint32Array} */ (base.data), side: base.width };
  } finally { try { tex?.dispose(); } finally { d.release(); } }
}

/** Precision of the pool by the quality point gfx.lightmap: low reads mip 1 (half the texels each way) and holds 9 pages; high reads the base level and holds 16. Both store
 *  RG11B10 where the device renders it (the resolve rounds to the nearest value it holds, render/lightmapComposite.js), else RGBA16F. Same algorithm on both */
export const LIGHTMAP_LEVELS = { low: { mip: 1, slots: 9, compact: true }, high: { mip: 0, slots: 16, compact: true } };
/** The most a level's default pool may take (slots + the spare layer), in MB: the slot count above is lowered until it fits. Why: the slots are counted in pages, and a page's
 *  bytes grow with its side and format: 2048^2 in RG11B10 is 16.8 MB a layer, so 16 + 1 is 285 MB; where the device falls back to RGBA16F (WebGL2) it is 33.6 MB a layer and
 *  16 + 1 would be 570 MB, so that pool gets 8. 320 MB is the budget design 5.3 set for the pool. A game that wants more asks for it: load(dir, { slots }) is taken as given */
export const POOL_CEILING_MB = 320;

/**
 * The pool a level gives a bake: mip, layer side, format and slots. Slots: what the game asked, else the level's count capped by POOL_CEILING_MB; never more than the bake has pages
 * @param {any} renderer @param {string} levelName 'low' | 'high' @param {number} pageSize the bake's page side @param {number} pages the bake's page count @param {number} [slotsAsked]
 */
export function poolShape(renderer, levelName, pageSize, pages, slotsAsked) {
  const lv = LIGHTMAP_LEVELS[/** @type {'low'} */ (levelName)] ?? LIGHTMAP_LEVELS.high, size = pageSize >> lv.mip, f = poolFormat(renderer, lv.compact);
  const fit = Math.floor(POOL_CEILING_MB * 1e6 / (size * size * f.bytes)) - 1;
  const slots = Math.max(1, Math.min(pages || 1, Math.floor(slotsAsked ?? Math.min(lv.slots, fit))));
  return { mip: lv.mip, size, slots, compact: lv.compact, format: f.name };
}
/** A page is drawn again when a coefficient moved by more than this share of the largest (design 5.4: 1 %) */
const REDRAW = 0.01;
// scratch for _coefficients: one group's per-channel sums and spread, reused so the per-frame pass allocates nothing
const cNow = [0, 0, 0], cThen = [0, 0, 0], lo = [0, 0, 0], hi = [0, 0, 0];

/** The two keys around time t (0-1, cyclic) and the weight of the second; keys without a time (a bake of one fixed time) are one key at weight 1.
 *  A caller that asks every frame passes the same `out` to get its entries refilled in place instead of new ones @param {any[]} keys @param {number | null} t @param {{ i: number, w: number }[]} [out] */
export function keyBlend(keys, t, out = []) {
  const p = keyPair(keys, t), n = p ? 2 : 1;
  while (out.length < n) out.push({ i: 0, w: 0 });
  out.length = n;
  if (!p) { out[0].i = sortedKeys(keys)[0]?.i ?? 0; out[0].w = 1; return out; }
  const { timed, a, b } = p, span = ((timed[b].t - timed[a].t) % 1 + 1) % 1 || 1, w = (((/** @type {number} */ (t) - timed[a].t) % 1 + 1) % 1) / span;
  out[0].i = timed[a].i; out[0].w = 1 - w; out[1].i = timed[b].i; out[1].w = w;
  return out;
}
/** The keys whose files the CPU keeps at time t: the two around it (also one at weight 0, the clock is about to need it) and the key the clock reaches after them,
 *  so a page redrawn as the clock moves on finds its files already read @param {any[]} keys @param {number | null} t @returns {number[]} */
function keysHeld(keys, t) {
  const p = keyPair(keys, t);
  if (!p) return keyBlend(keys, t).map(b => b.i);
  return [...new Set([p.a, p.b, (p.b + 1) % p.timed.length].map(j => p.timed[j].i))];
}
/** @param {any[]} keys */
const sortedKeys = keys => keys.map((k, i) => ({ i, t: k.time })).filter(k => typeof k.t === 'number').sort((a, b) => a.t - b.t);
/** The timed keys in clock order and the indices (in that order) of the two around t; null for fewer than two timed keys or no clock @param {any[]} keys @param {number | null} t */
function keyPair(keys, t) {
  const timed = sortedKeys(keys);
  if (timed.length < 2 || t === null) return null;
  let a = timed.length - 1;
  for (let j = 0; j < timed.length; j++) if (timed[j].t <= t) a = j;
  return { timed, a, b: (a + 1) % timed.length };
}

const names = (/** @type {any[]} */ l) => l.slice(0, 3).map(x => x.name ?? x.key ?? x).join(', ');

/** One mounted directory: the handle load() returns. Made by load() only. It is also a chunk table (core/stream/chunkStream.js): its chunks are the blocks the manifest has pages for */
class LightmapSet {
  /** @param {any} e @param {any} manifest @param {string} dir @param {string} owner @param {number | undefined} slotsAsked @param {any} level the gfx.lightmap point handle */
  constructor(e, manifest, dir, owner, slotsAsked, level) {
    /** @type {any} */ this.engine = e; this.manifest = manifest; this.dir = dir; this.owner = owner;
    this.pageSize = manifest.settings.page; this._slotsAsked = slotsAsked; this._level = level; this.failed = [];
    this.skipped = []; this.missing = []; this.stale = []; this.removed = false;
    /** mesh -> { st, page (manifest index), key, matrix, moved } for every mesh mounted @type {Map<any, { st: Float32Array, page: number, key: string, matrix: number[], moved: boolean }>} */ this._entries = new Map();
    /** the entries as a ring the move check walks, and the meshes of each page @type {any[]} */ this._ring = []; this._cursor = 0;
    /** @type {any[][]} */ this._onPage = manifest.pages.map(() => []);
    // the chunk table: block key "cx,cz" -> the pages baked there (the stream follows the sources and keeps the blocks near them)
    /** @type {Map<string, number[]>} */ this._blocks = new Map();
    manifest.pages.forEach((/** @type {any} */ p, /** @type {number} */ i) => { const k = p.chunk.join(','); this._blocks.set(k, [...(this._blocks.get(k) ?? []), i]); });
    this.chunks = new Map(); this._want = []; this.chunkMeters = manifest.settings.chunk;
    this._stream = new ChunkStream(this, { inArea: (/** @type {number} */ cx, /** @type {number} */ cz) => this._blocks.has(cx + ',' + cz) });
    /** page -> { slot (pool layer, -1 before its first draw), ready, coef and tint (what it was drawn with) } for the pages that hold a place @type {Map<number, { slot: number, ready: boolean, stop: AbortController, coef: number[] | null, tint?: number[][] }>} */ this._resident = new Map();
    /** compressed layer files of the resident pages, "page|layer" -> bytes: the layers the current coefficients use (two keys + the groups) and the next key's @type {Map<string, ArrayBuffer>} */ this._bytes = new Map();
    /** reads in flight, "page|layer" -> promise of the bytes (a draw and a read-ahead of the same file share one fetch) @type {Map<string, Promise<ArrayBuffer>>} */ this._reading = new Map();
    /** the page being drawn { p, r, coef, job }, and the preparation in flight @type {any} */ this._job = null; /** @type {Promise<void> | null} */ this._preparing = null;
    this.degraded = []; this._rays = false; this._coef = manifest.layers.map(() => 1); this._tint = manifest.layers.map(() => [1, 1, 1]); this._top = 1; this._blend = []; this._layerAt = new Map(manifest.layers.map((/** @type {string} */ n, /** @type {number} */ i) => [n, i])); this._groupWarned = false;
    this._refreshLights();
    this._tick = 0;
    this._makePool();
    this.whenReady = Promise.resolve();
  }
  _refreshLights() {
    const e = this.engine, manifest = this.manifest;
    /** the static lights of each group as they are now, matched to the bake by key (a directional light is the sun: its layers, not a group's) */
    const segments = new Map(), byKey = new Map(groupLights(e.scene).map(l => [lightKey(l, e.scene, segments), l]));
    // the baked colour is the light's hex (sRGB, as the baker wrote it), read into the working space as three reads light.color
    this._groups = manifest.lightGroups.map((/** @type {any} */ g) => ({ name: g.name, lights: g.lights.map((/** @type {any} */ r) => ({ light: byKey.get(r.key), baked: r.intensity, color: new THREE.Color().setHex(r.color ?? 0xffffff) })).filter((/** @type {any} */ x) => x.light && !x.light.isDirectionalLight) }));
    /** the static directional lights the weather coefficient reads, kept so a frame does not walk the scene; refreshed every SLOW_TURN frames */
    this._suns = sunLights(e.scene);
  }
  /** The quality level's precision: mip, pool side, slots, format */
  _precision() {
    const lv = poolShape(this.engine.renderer, this._level?.point.value?.() ?? 'high', this.pageSize, this.manifest.pages.length, this._slotsAsked);
    this.mip = lv.mip; this.size = lv.size; this.slots = lv.slots;
    return lv;
  }
  _makePool() {
    const lv = this._precision();
    this.pool = new LightmapPool(this.engine.renderer, this.size, this.slots, lv.compact);
    this.texture = this.pool.texture;
    // A material can outlive its slot or mesh. Do not pin detached materials until pool teardown.
    /** @type {WeakRef<any>[]} */ this._bound = [];
    this._previous = new WeakMap();
  }
  /** The quality level moved: every page leaves, the pool takes the new precision (same texture object, so no material changes), the pages come back over the next frames */
  _rebuild() {
    for (const p of [...this._resident.keys()]) this._evict(p);
    const lv = this._precision();
    this.pool.reshape(this.size, this.slots, lv.compact);
    this._plan();
  }

  // ---- chunk table (what ChunkStream asks of a table) ----
  /** @internal a block comes in range: record it with its pages (loading is _plan's, which also knows the slots) */
  _queue(/** @type {number} */ cx, /** @type {number} */ cz, /** @type {string} */ key) {
    const c = { cx, cz, key, state: 'ready', pages: this._blocks.get(key) ?? [] };
    this.chunks.set(key, c);
    return c;
  }
  /** @internal nothing of a block is held but its pages' slots, which _plan frees */
  _dispose() {}

  /** Mapped materials drawn by meshes that are not baked. Runs at mount and on describe(), never per frame */
  _unbaked() {
    const out = [];
    this.engine.scene.traverse((/** @type {any} */ o) => { if (o.isMesh && !this._entries.has(o) && !o.instanceLightmapST && mats(o).some((/** @type {any} */ m) => m?.lightMap === this.texture)) out.push(o); });
    return out;
  }
  /** A mesh that draws the pool but has no uv1 (not baked: a baked one has its own) gets an all-zero uv1; true when it was given one @param {any} o */
  _fillUv1(o) {
    const g = o.geometry;
    if (!o.isMesh || !g?.attributes?.position || g.attributes.uv1 || !mats(o).some((/** @type {any} */ m) => m?.lightMap === this.texture)) return false;
    g.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
    return true;
  }
  /** What changed since the bake (lights, sky, materials, pt code), by the signature the baker wrote; says so once @returns {string[]} */
  _refreshStale() {
    this._staleAt = this._tick;
    this.stale = staleReasons(this.manifest, this.engine.scene, sceneMeshes(this.engine.scene));
    if (this.stale.length) warnOnce(coded('lightmap-check', fmt(STRINGS.stale, { what: this.stale.join(', ') })));
    return this.stale;
  }
  /** describe().render.lightmap row (the engine part, render/probes.js litTwice and core/inspect/describeRender.js add the rest) */
  info() {
    const mb = (/** @type {number} */ b) => Math.round(b) / 1e6;
    // the comparison walks the scene, updates its matrices and hashes every baked material: a tool that polls describe() gets it at most once per SLOW_TURN frames
    if (!(this._tick - this._staleAt < SLOW_TURN)) this._refreshStale();
    let loaded = 0; for (const r of this._resident.values()) if (r.ready) loaded++;
    let cpu = 0; for (const b of this._bytes.values()) cpu += b.byteLength;
    const m = this.manifest, blend = keyBlend(m.keys, timeOfDayOf(this.engine));
    return {
      dir: this.dir, owner: this.owner, content: m.content, size: this.size, meshes: this._entries.size, pages: m.pages.length, slots: this.slots,
      loaded, keys: m.keys.length, blend: blend.map(b => ({ key: m.keys[b.i].id, w: +b.w.toFixed(4) })), coefficients: Object.fromEntries(m.layers.map((/** @type {string} */ n, /** @type {number} */ i) => [n, +this._coef[i].toFixed(4)])),
      tints: Object.fromEntries(m.layers.flatMap((/** @type {string} */ n, /** @type {number} */ i) => n.startsWith('local.') ? [[n, this._tint[i].map(v => +v.toFixed(4))]] : [])),
      format: this.pool.format, mip: this.mip, stale: this.stale, skipped: this.skipped, missing: this.missing, failed: this.failed, degraded: this.degraded,
      shared: this._unbaked().map(o => o.name || `${o.type} ${o.id}`), chunks: this.chunks.size, fallback: [...this._entries.values()].filter(x => x.st[1] < 0).length,
      memoryMB: { gpu: mb(this.pool.poolBytes + this.pool.sourceBytes), cpu: mb(cpu) }, packageMB: m.package?.totalMB ?? null,
    };
  }
  /** Take the pool off the meshes and free it (the unwrapped geometry stays: it draws the same). Safe to call twice */
  remove() {
    if (this.removed) return;
    this.removed = true; this._hook?.remove(); this._watch?.remove(); this._fill?.remove(); this._fillDraw?.remove();
    this._job?.job.cancel(); this._job = null; this._bytes.clear(); this._reading.clear();
    for (const ref of this._bound) {
      const m = ref.deref();
      if (m?.lightMap === this.texture) { m.lightMap = this._previous.get(m); m.needsUpdate = true; }
    }
    this._bound.length = 0; this._previous = new WeakMap();
    for (const [o] of this._entries) this._unplace(o);
    this._entries.clear(); this._ring.length = 0; this._onPage.length = 0;
    for (const r of this._resident.values()) r.stop.abort();
    this._resident.clear(); this._groups.length = 0; this._suns.length = 0;
    this.pool.dispose();
    if (this.engine._lightmap === this) this.engine._lightmap = null;
  }

  // ---- coefficients (design 2.2, 2.3) ----
  /** One coefficient per manifest layer: the two keys around the time of day, each scaled by the weather (sun / sky level now over the key's), and each group by its lights' strength
   *  now over the bake's. Sets this._tint as well: per layer the RGB factor of the group's colour (1 on the time and weather layers). Strength x tint per channel is
   *  Σ intensity x colour now over the same sum at the bake, so a group of one lamp follows any change of it exactly */
  _coefficients() {
    const m = this.manifest, lv = lightLevels(this.engine, this._suns), coef = this._coef, tint = this._tint, at = this._layerAt;
    // written in place every frame (nothing allocated): a layer nobody sets stays at its rest value, 1 for a group's layer, 0 for a time or weather layer
    for (let i = 0; i < coef.length; i++) { coef[i] = m.layers[i].startsWith('local.') ? 1 : 0; tint[i][0] = tint[i][1] = tint[i][2] = 1; }
    for (const { i, w } of keyBlend(m.keys, timeOfDayOf(this.engine), this._blend)) {
      const key = m.keys[i], sun = at.get(`sun.${key.id}`), sky = at.get(`sky.${key.id}`);
      if (sun !== undefined) coef[sun] = w * (key.sunIlluminance > 0 ? lv.sun / key.sunIlluminance : 1);
      if (sky !== undefined) coef[sky] = w * (key.skyIlluminance > 0 && lv.sky !== null ? lv.sky / key.skyIlluminance : 1);
    }
    for (const g of this._groups) {
      // per channel: the coloured sums now and at the bake, and how far apart the lights' own ratios are (a group can only scale and tint its one layer)
      let now = 0, then = 0, apart = false;
      cNow.fill(0); cThen.fill(0); lo.fill(Infinity); hi.fill(0);
      for (const x of g.lights) {
        const on = visibleInScene(x.light, this.engine.scene) ? x.light.intensity : 0, c = x.light.color, b = x.color;   // a hidden lamp is a lamp at 0
        now += on; then += x.baked;
        for (let ch = 0; ch < 3; ch++) {
          const v = ch === 0 ? c.r : ch === 1 ? c.g : c.b, was = x.baked * (ch === 0 ? b.r : ch === 1 ? b.g : b.b);
          cNow[ch] += on * v; cThen[ch] += was;
          const q = was > 0 ? on * v / was : 1; lo[ch] = Math.min(lo[ch], q); hi[ch] = Math.max(hi[ch], q);
        }
      }
      for (let ch = 0; ch < 3; ch++) if (hi[ch] - lo[ch] > REDRAW * Math.max(hi[ch], 1e-6)) apart = true;
      const layer = at.get(`local.${g.name}`);
      if (layer !== undefined) {
        coef[layer] = then > 0 ? now / then : 1;
        // the group's mean colour now over its mean colour at the bake; a channel the bake had none of has nothing to tint
        for (let ch = 0; ch < 3; ch++) tint[layer][ch] = cThen[ch] > 0 && now > 0 ? (cNow[ch] / now) / (cThen[ch] / then) : 1;
      }
      if (apart && !this._groupWarned) { this._groupWarned = true; warnOnce(coded('lightmap-check', fmt(STRINGS.groupApart, { group: g.name }))); }
    }
    // the largest coefficient, what a page's drift is measured against (_behind runs per page per frame)
    let top = 1e-6; for (let i = 0; i < coef.length; i++) top = Math.max(top, Math.abs(coef[i]));
    this._top = top;
  }

  // ---- streaming ----
  /** Per frame: follow the sources (blocks come and go), keep the pages of the blocks near them, draw a band of the page in hand, and walk a few meshes for the move check */
  _frame() {
    if (this.removed) return;
    const e = this.engine, sources = e.stream?.sources({ detail: 'full' }), rays = raysOwnIndirect(e.renderer);
    let planned;
    if (sources?.length) planned = this._stream.follow(sources, this.chunkMeters, ringsFor(e.stream.activeRadius, this.chunkMeters));
    else {   // no streaming service or no player or camera source: every block counts, up to the pool
      planned = false;
      for (const [key, pages] of this._blocks) if (!this.chunks.has(key)) { const [cx, cz] = this.manifest.pages[pages[0]].chunk; this._queue(cx, cz, key); planned = true; }
      if (this._stream.centers.length) { this._stream.centers.length = 0; planned = true; }
    }
    if (planned || rays !== this._rays) { this._rays = rays; this._plan(); }
    if (++this._tick % SLOW_TURN === 0) this._refreshLights();
    this._coefficients();
    this._pump();
    this._checkMoved();
  }
  /** The pages that should hold a slot: those of the blocks near the sources, nearest first, as many as there are slots; none on the ray path. Frees what no longer qualifies, then admits what is missing */
  _plan() {
    const c = this._stream.centers, d2 = (/** @type {any} */ k) => c.length ? this._stream._d2(k) : 0;
    // a block the stream keeps only for its one ring of lag (past every source's load radius, the same test as ChunkStream.follow) comes after every block in a load radius,
    // whatever the distance: with sources of different radii a lag block of a small one can be nearer than a loaded block of a big one, and it must not take that block's slot
    const lag = (/** @type {any} */ k) => c.length > 0 && !c.some(s => (k.cx - s.cx) ** 2 + (k.cz - s.cz) ** 2 <= s.R * s.R + s.R);
    const order = [...this.chunks.values()].map(k => ({ k, lag: lag(k), d: d2(k) })).sort((a, b) => (+a.lag - +b.lag) || a.d - b.d);
    const wanted = order.flatMap(x => x.k.pages), needed = new Set(order.filter(x => !x.lag).flatMap(x => x.k.pages));
    const keep = this._rays ? [] : wanted.slice(0, this.slots), set = new Set(keep);
    // only a page of a load radius left out is a loss worth naming; a lag block's page without a slot is just not kept
    this.degraded = this._rays ? [] : wanted.slice(this.slots).filter(i => needed.has(i)).map(i => this.manifest.pages[i].file);
    for (const p of [...this._resident.keys()]) if (!set.has(p)) this._evict(p);
    for (const p of keep) if (!this._resident.has(p)) this._resident.set(p, { slot: -1, ready: false, stop: new AbortController(), coef: null });
    this._order = keep;
    if (this.degraded.length) warnOnce(coded('lightmap-check', fmt(STRINGS.slotsFull, { n: this.degraded.length, slots: this.slots })));
  }
  /** A page gives its layer back, its meshes go to the probes, its compressed files are dropped @param {number} p */
  _evict(p) {
    const r = this._resident.get(p);
    if (!r) return;
    this._resident.delete(p); r.stop.abort(); this.pool.release(r.slot);
    if (this._job?.p === p) { this._job.job.cancel(); this._job = null; }
    for (const k of [...this._bytes.keys()]) if (k.startsWith(`${p}|`)) this._bytes.delete(k);
    for (const k of [...this._reading.keys()]) if (k.startsWith(`${p}|`)) this._reading.delete(k);   // a read still in flight keeps nothing for a page that left
    for (const o of this._onPage[p]) { this._entries.get(o).st[1] = -1; this.engine.gfx.batching?.refreshLightmap?.(o); }
  }
  /** A page whose light no longer matches the coefficients or the tints (or was never drawn) @param {{ coef: number[] | null, tint?: number[][] }} r */
  _behind(r) {
    if (!r.coef) return true;
    const top = this._top, was = r.tint, coef = this._coef, tint = this._tint;
    for (let i = 0; i < coef.length; i++) {
      const c = coef[i];
      if (Math.abs(c - /** @type {number[]} */ (r.coef)[i]) > REDRAW * top) return true;
      for (let ch = 0; ch < 3; ch++) if (Math.abs(tint[i][ch] * c - (was?.[i][ch] ?? 1) * c) > REDRAW * top) return true;
    }
    return false;
  }
  /** One page at a time: the page in hand gets its next band; else the next one behind (nearest undrawn first, then oldest completed) is prepared (files read, layers decoded and uploaded) */
  _pump() {
    if (this._job) { this._step(); return; }
    if (!this._preparing) this._startNext();
  }
  _step() {
    const current = this._job;
    let complete;
    try { complete = current.job.step(); }
    catch (err) {
      if (this._job !== current) return;
      this._job = null;
      current.job.cancel();
      this._fail(current.p, current.r, err);
      return;
    }
    if (complete && this._job === current) this._finish();
  }
  /** Publish a complete page only. A partial redraw never replaces the previous layer. */
  _finish() {
    const { p, r, coef, tint } = this._job;
    this._job = null;
    r.slot = this.pool.swap(r.slot); r.ready = true; r.coef = coef; r.tint = tint;
    // Refresh in completion order even if the distance order changes every frame.
    this._resident.delete(p);
    this._resident.set(p, r);
    for (const o of this._onPage[p]) { const x = this._entries.get(o); if (!x.moved) { x.st[1] = r.slot; this.engine.gfx.batching?.refreshLightmap?.(o); } }
  }
  /** Start preparing the next page that is behind; false when none is */
  _startNext() {
    const order = this._order ?? [], failed = (/** @type {number} */ p) => this.failed.includes(this.manifest.pages[p].file);
    let next = order.find(p => !this._resident.get(p)?.coef && !failed(p));
    if (next === undefined) {
      for (const [p, page] of this._resident) {
        if (page.ready && !failed(p) && this._behind(page)) { next = p; break; }
      }
    }
    if (next === undefined) return false;
    // A host may ignore abort. Release the queue while outstanding decoders finish under their own leases.
    const r = this._resident.get(next);
    const signal = r.stop.signal;
    let wake;
    const cancelled = new Promise(resolve => { wake = () => resolve(undefined); signal.addEventListener('abort', wake, { once: true }); });
    const work = this._prepare(next, r, this._coef.slice(), this._tint.map(t => t.slice()));
    this._preparing = Promise.race([work, cancelled]).finally(() => {
      signal.removeEventListener('abort', wake);
      this._preparing = null;
    });
    return true;
  }
  /** Every page the plan holds now, drawn whole without waiting for frames: what load() resolves `ready` with (at mount, before the first draw; later the frames draw a band at a time) */
  async _drain() {
    for (let guard = 0; guard < 4096 && !this.removed; guard++) {
      if (this._job) { while (this._job) this._step(); continue; }
      if (this._preparing) { await this._preparing; continue; }
      if (!this._startNext()) return;
    }
  }
  /** The time layers kept on the CPU (and read ahead) though their coefficient may be 0 now: those of keysHeld */
  _ahead() {
    const m = this.manifest;
    return new Set(keysHeld(m.keys, timeOfDayOf(this.engine)).flatMap(i => [`sun.${m.keys[i].id}`, `sky.${m.keys[i].id}`]));
  }
  /** One compressed layer file of page p, from the CPU cache, a read in flight or the host; kept while the page still holds its place
   *  @param {number} p @param {any} r @param {string} name @returns {Promise<ArrayBuffer>} */
  _read(p, r, name) {
    const key = `${p}|${name}`, have = this._bytes.get(key) ?? this._reading.get(key);
    if (have) return Promise.resolve(have);
    const file = `${this.manifest.pages[p].file}.${name}.ktx2`;
    const signal = r.stop.signal;
    const reading = this.engine.host.fetch(this.dir + file, { signal }).then(async (/** @type {any} */ res) => {
      signal.throwIfAborted();
      if (!res.ok) throw codedError('lightmap-data', `${file}: ${res.statusText || res.status}`);
      const buf = await res.arrayBuffer();
      if (this._resident.get(p) === r && !this.removed) this._bytes.set(key, buf);
      return buf;
    }).finally(() => { if (this._reading.get(key) === reading) this._reading.delete(key); });
    this._reading.set(key, reading);
    return reading;
  }
  /** Read the layers the coefficients use, decode them and start the draw; the files of layers no longer used are dropped, those of the next key read ahead and kept
   *  @param {number} p @param {any} r @param {number[]} coef @param {number[][]} tint */
  async _prepare(p, r, coef, tint) {
    const m = this.manifest, e = this.engine, ahead = this._ahead();
    try {
      const layers = await Promise.all(m.layers.map(async (/** @type {string} */ name, /** @type {number} */ i) => {
        if (!(coef[i] > 0)) { if (!ahead.has(name)) this._bytes.delete(`${p}|${name}`); return null; }
        return { ...(await decodeLayer(e, await this._read(p, r, name), this.pageSize, this.mip, r.stop.signal)), k: tint[i].map(t => t * coef[i]) };
      }));
      if (this.removed || this._resident.get(p) !== r) return;   // the page left (or the set went) while it was being read
      this._job = { p, r, coef, tint, job: this.pool.begin(/** @type {any[]} */ (layers.filter(Boolean))) };
      // read-ahead: not waited on, the draw goes on meanwhile; a failure is reported by the draw that needs the file
      for (const name of ahead) if (m.layers.includes(name)) this._read(p, r, name).catch(() => {});   // silent-ok: read-ahead, the draw that needs the file reports a failed read
    } catch (err) { this._fail(p, r, err); }
  }
  _fail(p, r, err) {
    if (this.removed || this._resident.get(p) !== r) return;
    const file = this.manifest.pages[p].file;
    this.failed.push(file);
    warnOnce(coded('lightmap-check', fmt(STRINGS.page, { file, why: err?.message ?? String(err), n: this._onPage[p].length })));
  }
  _unplace(o) {
    unplace(o);
    this.engine.gfx.batching?.refreshLightmap?.(o);
  }

  // ---- the move check (design 5.6) ----
  /** A few meshes per frame, in turns: one that left its baked matrix goes to the probes, one that came back gets its page again. Not every mesh every frame.
   *  A mesh taken out of the scene is let go (the set held it in three lists, so it would never be freed): its page index goes to -1, so put back it is lit by the probes */
  _checkMoved() {
    const list = this._ring, n = Math.min(list.length, Math.max(4, Math.ceil(list.length / MOVE_ROUND))), gone = [];
    for (let i = 0; i < n; i++) {
      const o = list[this._cursor = (this._cursor + 1) % list.length], x = this._entries.get(o);
      let root = o; while (root.parent) root = root.parent;
      if (root !== this.engine.scene) { gone.push(o); continue; }
      o.updateWorldMatrix(true, false);
      const same = sameMatrix(o.matrixWorld.elements, x.matrix);
      if (same === !x.moved) continue;
      x.moved = !same;
      const r = this._resident.get(x.page);
      x.st[1] = x.moved || !r?.ready ? -1 : r.slot;
      this.engine.gfx.batching?.refreshLightmap?.(o);
      if (x.moved) {
        this.skipped.push({ name: x.key, why: 'moved at runtime' });
        warnOnce(coded('lightmap-check', fmt(STRINGS.movedLive, { name: x.key })));
      } else this.skipped = this.skipped.filter(s => s.name !== x.key || s.why !== 'moved at runtime');
    }
    for (const o of new Set(gone)) {
      const x = /** @type {any} */ (this._entries.get(o));
      x.st[1] = -1; this._entries.delete(o); this._unplace(o);
      this._ring.splice(this._ring.indexOf(o), 1);
      this._onPage[x.page] = this._onPage[x.page].filter(m => m !== o);
    }
    if (gone.length) this._cursor = this._ring.length ? this._cursor % this._ring.length : 0;
  }
}

/** fetch + parse; every problem is a coded refusal @param {any} e @param {string} file @param {'json' | 'buffer'} how */
async function read(e, file, how) {
  const res = await e.host.fetch(file).catch((/** @type {any} */ err) => ({ ok: false, statusText: String(err) }));
  if (!res.ok) throw codedError('lightmap-data', fmt(STRINGS.fetch, { file, why: res.statusText || res.status }));
  if (how === 'buffer') return res.arrayBuffer();
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw codedError('lightmap-data', fmt(STRINGS.json, { file, head: text.slice(0, 30) })); }
}

/**
 * Mount a baked directory on the scene: manifest and uv1 files are read, every manifest mesh found in the scene by its key gets the unwrapped geometry, the pool as
 * material.lightMap and its ST (page -1), then the page files are read in the background (`handle.whenReady`).
 * @param {any} e the engine @param {string} dir @param {{ owner?: string, slots?: number }} [opts] @param {any} [level] the gfx.lightmap point
 */
export async function load(e, dir, opts, level, assertCurrent) {
  const o = readParams('engine.gfx.lightmap.load()', LOAD, opts);
  if (typeof dir !== 'string' || !dir) throw codedError('lightmap-data', fmt(STRINGS.arg, { got: String(dir) }));
  const base = dir.endsWith('/') ? dir : dir + '/';
  const data = await read(e, base + 'manifest.json', 'json');
  assertCurrent();
  const manifest = readManifest(data);
  // every uv1 file first: a bad one refuses the whole load before the scene is touched
  const files = new Map();
  for (const hash of new Set(manifest.meshes.map((/** @type {any} */ x) => x.uv1).filter((/** @type {string} */ h) => h !== 'asset'))) {
    const bytes = await read(e, `${base}uv1/${hash}.bin`, 'buffer');
    assertCurrent();
    files.set(hash, parseUv1(bytes));
  }
  const set = new LightmapSet(e, manifest, base, o.owner, o.slots, level), byKey = sceneMeshes(e.scene);
  // two steps, so a failure leaves the scene as it was: every new geometry is made first, nothing in the scene touched; only then the old map goes and all swap at once
  const made = new Map(), swaps = [];
  try {
    for (const m of manifest.meshes) {
      const mesh = byKey.get(m.key);
      if (!mesh || (m.slots && (!Array.isArray(mesh.material) || m.slots.some((/** @type {number} */ i) => !mesh.material[i])))) { set.missing.push(m.key); continue; }
      mesh.updateWorldMatrix(true, false);
      if (!sameMatrix(mesh.matrixWorld.elements, m.matrix)) { set.skipped.push({ name: m.key, why: 'moved' }); continue; }
      if (m.uv1 === 'asset') {
        if (!mesh.geometry.attributes.uv1) { set.skipped.push({ name: m.key, why: 'no uv1 on the geometry' }); continue; }
        swaps.push({ mesh, m, geometry: null }); continue;
      }
      const u = files.get(m.uv1), src = mesh.geometry;
      // the vertex count is what the bake's list was made from: another count means another mesh, and its UVs would be noise
      if ((layouts.get(src)?.vertices ?? src.attributes.position.count) !== u.vertices) { set.missing.push(m.key); continue; }
      // keyed by the source and its uv1 file: one geometry drawn at a non-uniform scale is unwrapped per scale (its own uv1 file), so the copies share a relaid geometry only per file
      const mk = `${src.uuid}|${m.uv1}`;
      let g = made.get(mk);
      if (!g) {
        const list = gatherList(src, u.from);
        if (!list) { set.missing.push(m.key); continue; }
        g = { geometry: relayout(src, list, u.index, u.uv1), from: u.from, vertices: u.vertices, hash: geometryHash(src), src };
        made.set(mk, g);
      }
      swaps.push({ mesh, m, geometry: g });
    }
  } catch (err) { for (const g of made.values()) g.geometry.dispose(); set.pool.dispose(); throw err; }
  e._lightmap?.remove();
  for (const g of made.values()) { registerHash(g.geometry, g.hash); noteLayout(g.geometry, g.vertices, g.from); }
  for (const { mesh, m, geometry } of swaps) {
    if (geometry) mesh.geometry = geometry.geometry;
    const materials = mats(mesh);
    // Older manifests lack a receiver list. Use the same selection as the baker.
    for (const slot of m.slots ?? receiverSurfaces(mesh).slots) {
      const x = materials[slot];
      if (!x || x.lightMap === set.texture) continue;
      set._bound.push(new WeakRef(x));
      set._previous.set(x, x.lightMap);
      x.lightMap = set.texture; x.needsUpdate = true;
    }
    set._entries.set(mesh, { st: place(mesh, m.st[0], m.st[1], m.st[2]), page: m.page, key: m.key, matrix: m.matrix, moved: false });
    set._onPage[m.page].push(mesh); set._ring.push(mesh);
  }
  // a mesh batching already holds drew from the old geometry: let it go round again, so its batch is built from the baked layout (and never evicted for "geometry changed")
  for (const { mesh, geometry } of swaps) if (geometry) e.gfx.batching?.refresh(mesh);
  for (const g of made.values()) g.src.dispose();   // nothing else frees its GPU buffers; a mesh that shares it just uploads it again
  e._lightmap = set;
  // a mesh outside the bake that draws a baked material is read through the pool too, and three throws at every draw of a mesh without the uv1 the pool is read with:
  // such a mesh gets an empty one (it has no page, so the probes light it) and is named. One visitor on the engine's "entered the scene" mechanism does it for the meshes
  // there now and for every one added later or given such a material later (a material swap counts as an add); it is brought up to date before every draw
  const shared = [];
  set._fill = sceneVisitor(e.scene, { enter: (/** @type {any} */ o) => { if (set._fillUv1(o)) shared.push(o); } });
  set._fill.sync();
  set._fillDraw = e.onBeforeDraw(() => {
    if (set.removed) return;
    set._fill.sync();
    if (shared.length) warnOnce(coded('lightmap-check', fmt(STRINGS.shared, { n: shared.length, names: names(shared.splice(0).map(o => o.name || `${o.type} ${o.id}`)) })));
  });
  const twice = litTwice(e);
  if (set.missing.length) warnOnce(coded('lightmap-check', fmt(STRINGS.missing, { n: set.missing.length, names: names(set.missing) })));
  if (set.skipped.length) warnOnce(coded('lightmap-check', fmt(STRINGS.moved, { n: set.skipped.length, names: names(set.skipped) })));
  if (twice) warnOnce(coded('lightmap-check', twice));
  if (shared.length) warnOnce(coded('lightmap-check', fmt(STRINGS.shared, { n: shared.length, names: names(shared.splice(0).map(o => o.name || `${o.type} ${o.id}`)) })));
  set._refreshStale();
  set._hook = e.onFrame(() => set._frame());
  set._frame();   // the first plan now, before the first draw: the pages of the blocks around the sources start to be read at once
  set._watch = level?.point.watch(() => { if (!set.removed) set._rebuild(); });
  set.whenReady = set._drain();
  return set;
}
