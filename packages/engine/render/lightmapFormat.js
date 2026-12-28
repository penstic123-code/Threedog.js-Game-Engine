// The lightmap directory format, read side (the writer is packages/engine/bin/lightmapFiles.mjs; both take their constants from here). Pure data checks, no three.js:
// every problem is a coded refusal before anything in the scene is touched, because a wrong table scrambles meshes without a word.
//
//   <dir>/manifest.json            this file's table (below)
//   <dir>/<page>.<layer>.ktx2      one KTX2 per page and layer: RGB9E5 (VK_FORMAT_E5B9G9R9_UFLOAT_PACK32), zstd, base level then one mip
//   <dir>/uv1/<geometryHash>.bin   an unwrapped geometry: the source vertex of every new vertex, the new index, uv1 (see parseUv1)
//
// manifest: { format, version, content: 'indirect', settings: { quality, texelsPerUnit, spp, page, padding, chunk }, pt, keys, lightGroups, layers, pages, meshes, signature }
//   settings    chunk = the block edge in metres the pages are split by (the same grid as a ChunkStream table: block (cx, cz) covers x in [cx * chunk, (cx + 1) * chunk))
//   keys        one row per time of day the light was baked for { id, time, sunDir, sunIlluminance, skyIlluminance, day }; a bake without a day has one row
//   lightGroups the static lights, by group { name, lights: [{ key, intensity, color }] }; the lights that share a group are one layer
//   layers      layer names, in the order the page files are written: sun.<key id>, sky.<key id>, local.<group name>
//   pages       { file, chunk: [cx, cz], n, occupancy, materials }: file is the page's name, its layers are <file>.<layer>.ktx2, n counts the pages of one block,
//               materials = the signature of the materials of this page's meshes and those of the blocks around it (render/lightmapSign.js)
//   meshes      { key, geometry, page, st: [s, ox, oy], uv1, matrix, slots? }: slots are the baked material indices for an array, key = scene path + geometry hash (meshKey in render/lightmap.js), page = index into pages,
//               uv1 = 'asset' (the geometry already carries a good uv1) or the hash of a uv1/<hash>.bin, matrix = the 16 numbers of the mesh's world matrix at the bake
//   signature   { lights, sky, settings }: strings the loader (and `bake lightmap --check`) compares with the scene to say what changed since the bake; the materials are per page
// Why every field is here from the first writer on: later bakes (more keys, more pages, light groups) only fill more rows; a reader that knows this table never changes.
import { codedError } from '../core/base/errorHints.js';

export const FORMAT = 'threedog-lightmap', VERSION = 1, CONTENT_INDIRECT = 'indirect', UV1_MAGIC = 0x31553454;   // 'T4U1' read as a little-endian word
/** Changes whenever the baker's integrator changes its output: a directory baked by another version still loads but is reported stale */
export const PT_VERSION = 'pt-texel-2';
export { DEFAULT_SCENE, DEFAULT_DIR } from './lightmapEntry.js';

const bad = (/** @type {string} */ why) => codedError('lightmap-data', `engine.gfx.lightmap.load(): ${why}. The directory must be one a lightmap bake wrote (manifest.json, page .ktx2 files, uv1/*.bin)`);
const whole = (/** @type {any} */ v) => Number.isInteger(v) && v >= 0;
const text = (/** @type {any} */ v) => typeof v === 'string' && v.length > 0;
const nums = (/** @type {any} */ a, /** @type {number} */ n) => Array.isArray(a) && a.length === n && a.every(Number.isFinite);

/**
 * Check a parsed manifest.json and return it; throws code lightmap-data naming the first wrong field.
 * @param {any} m
 * @returns {import('../types/core').LightmapManifest}
 */
export function readManifest(m) {
  if (!m || typeof m !== 'object') throw bad('manifest.json is not an object');
  if (m.format !== FORMAT) throw bad(`format is ${JSON.stringify(m.format)}, not ${FORMAT}`);
  if (m.version !== VERSION) throw bad(`version ${JSON.stringify(m.version)} is not supported (this engine reads ${VERSION})`);
  if (m.content !== CONTENT_INDIRECT) throw bad(`content is ${JSON.stringify(m.content)}: the engine bakes only indirect light (direct light stays realtime)`);
  const s = m.settings;
  if (!s || !whole(s.page) || s.page < 4 || !whole(s.padding) || !Number.isFinite(s.chunk) || !(s.chunk > 0)) throw bad('settings needs page (texels), padding and chunk (metres)');
  if (!text(m.pt)) throw bad('pt (the path tracer version) is missing');
  if (!Array.isArray(m.keys) || !m.keys.length || !m.keys.every((/** @type {any} */ k) => text(k?.id))) throw bad('keys needs at least one row with an id');
  if (!Array.isArray(m.lightGroups) || !m.lightGroups.every((/** @type {any} */ g) => text(g?.name) && Array.isArray(g.lights)
    && g.lights.every((/** @type {any} */ l) => text(l?.key) && Number.isFinite(l.intensity) && (l.color === undefined || (whole(l.color) && l.color <= 0xffffff))))) throw bad('lightGroups is a list of { name, lights }');
  if (!Array.isArray(m.layers) || !m.layers.length || !m.layers.every(text) || new Set(m.layers).size !== m.layers.length) throw bad('layers is a list of distinct names');
  if (!Array.isArray(m.pages) || !m.pages.every((/** @type {any} */ p) => text(p?.file) && nums(p.chunk, 2) && whole(p.n) && Number.isFinite(p.occupancy) && text(p.materials))) throw bad('pages is a list of { file, chunk: [cx, cz], n, occupancy, materials }');
  if (new Set(m.pages.map((/** @type {any} */ p) => p.file)).size !== m.pages.length) throw bad('two pages have the same file name');
  if (!Array.isArray(m.meshes)) throw bad('meshes is not a list');
  const seen = new Set();
  m.meshes.forEach((/** @type {any} */ x, /** @type {number} */ i) => {
    const at = `meshes[${i}]`;
    if (!text(x?.key) || seen.has(x.key)) throw bad(`${at} has no key of its own`);
    seen.add(x.key);
    if (!whole(x.page) || x.page >= m.pages.length) throw bad(`${at} (${x.key}) names a page that is not in pages`);
    if (!nums(x.st, 3) || !(x.st[0] > 0)) throw bad(`${at} (${x.key}) st must be [s, ox, oy] with s > 0`);
    if (!text(x.geometry) || !text(x.uv1)) throw bad(`${at} (${x.key}) needs geometry and uv1 ('asset' or a hash)`);
    if (x.slots !== undefined && (!Array.isArray(x.slots) || !x.slots.length || !x.slots.every(whole) || new Set(x.slots).size !== x.slots.length)) throw bad(`${at} (${x.key}) slots must be material indices`);
    if (!nums(x.matrix, 16)) throw bad(`${at} (${x.key}) matrix must be 16 numbers`);
  });
  const g = m.signature;
  if (!g || !['lights', 'sky', 'settings'].every(k => typeof g[k] === 'string')) throw bad('signature needs lights, sky and settings strings');
  return m;
}

/**
 * Read a uv1/<hash>.bin: five 32-bit words (magic, version, source vertex count, new vertex count, index count), then `from` (the source vertex of every new vertex),
 * `index`, and uv1 (two floats per new vertex). Every value is checked against the lists so a bad file cannot scramble a mesh half-way through the swaps.
 * @param {ArrayBuffer} buf
 */
export function parseUv1(buf) {
  if (buf.byteLength < 20) throw bad('a uv1 file is cut short');
  const h = new Uint32Array(buf, 0, 5);
  if (h[0] !== UV1_MAGIC || h[1] !== VERSION) throw bad('a uv1 file has the wrong magic or version');
  const [vertices, count, indices] = [h[2], h[3], h[4]];
  const size = 20 + (count + indices + count * 2) * 4;
  if (size !== buf.byteLength) throw bad(size > buf.byteLength ? 'a uv1 file is cut short' : 'a uv1 file has trailing data');
  const from = new Uint32Array(buf, 20, count), index = new Uint32Array(buf, 20 + count * 4, indices), uv1 = new Float32Array(buf, 20 + (count + indices) * 4, count * 2);
  return validateUv1({ vertices, from, index, uv1 });
}

/** @param {{ vertices: number, from: Uint32Array, index: Uint32Array, uv1: Float32Array }} layout */
export function validateUv1(layout) {
  const { vertices, from, index, uv1 } = layout;
  if (!whole(vertices) || vertices > 0xffffffff || from.length < 3 || index.length < 3) throw bad('a uv1 layout needs at least one triangle');
  if (from.some(v => v >= vertices) || index.some(v => v >= from.length)) throw bad('a uv1 file names a vertex past its own list');
  if (uv1.length !== 2 * from.length || !uv1.every(Number.isFinite)) throw bad('a uv1 layout needs two finite coordinates per vertex');
  return layout;
}

// ---- naming a mesh: scene path + geometry hash, and the "has it moved" test (design 6.2) ----
/** A mesh whose matrix differs from the bake's by more than this is "moved": a millimetre of translation, 1e-4 relative on the rotation / scale part */
const MOVE_POS = 1e-3, MOVE_REL = 1e-4;

/** FNV-1a over the bytes of an array, folded into h */
function fnv(h, /** @type {ArrayLike<number> & { buffer: ArrayBuffer, byteOffset: number, byteLength: number }} */ a) {
  const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619) >>> 0; }
  return h;
}
const hashes = new WeakMap();
/** An unwrapped geometry is another BufferGeometry with the same source: it answers with the source's hash @param {any} g @param {string} hash */
export const registerHash = (g, hash) => { hashes.set(g, { source: hash }); };
/** The geometry's hash: positions + index, as 8 hex digits. An unwrapped geometry keeps its source's hash, so the key survives a reload @param {any} g */
export function geometryHash(g) {
  const cached = hashes.get(g);
  if (cached?.source !== undefined) return cached.source;
  const p = g.attributes.position, i = g.index, pv = (p.data ?? p).version, iv = i?.version;
  if (cached && cached.p === p.array && cached.i === i?.array && cached.pv === pv && cached.iv === iv) return cached.hash;
  let x = fnv(2166136261, p.array);
  if (i) x = fnv(x, i.array);
  const hash = x.toString(16).padStart(8, '0');
  hashes.set(g, { p: p.array, i: i?.array, pv, iv, hash });
  return hash;
}
// The index belongs to one synchronous traversal. Include non-mesh siblings in duplicate numbering.
function segment(o, segments) {
  if (!o.parent) return o.name || o.type;
  if (!segments.has(o)) {
    const groups = new Map();
    for (const c of o.parent.children) {
      const name = c.name || c.type, group = groups.get(name);
      if (group) {
        if (group.count === 1) segments.set(group.first, name + '#0');
        segments.set(c, name + '#' + group.count++);
      } else {
        groups.set(name, { first: c, count: 1 });
        segments.set(c, name);
      }
    }
  }
  return segments.get(o);
}
function pathOf(obj, scene, segments) {
  const path = [];
  for (let o = obj; o && o !== scene; o = o.parent) path.push(segment(o, segments));
  return path.reverse().join('/');
}
/** Mesh path and geometry hash in the manifest. */
export function meshKey(mesh, scene, segments = new Map()) {
  return `${pathOf(mesh, scene, segments)}@${geometryHash(mesh.geometry)}`;
}
/** Light paths remain stable across runs, unlike UUIDs. */
export const lightKey = (light, scene, segments = new Map()) => pathOf(light, scene, segments);
/** True when the mesh's world matrix elements match the baked ones within the move tolerance */
export const sameMatrix = (/** @type {ArrayLike<number>} */ a, /** @type {number[]} */ b) => {
  for (let i = 0; i < 16; i++) { const lim = (i >= 12 && i < 15) ? MOVE_POS : MOVE_REL * Math.max(1, Math.abs(b[i])); if (Math.abs(a[i] - b[i]) > lim) return false; }
  return true;
};

