// Writes the lightmap directory (format: render/lightmapFormat.js): page layers as KTX2 RGB9E5 + zstd, uv1 files, manifest.json. Used by the
// lightmap baker and by the test fixtures (tests/fixtures/lightmap), so there is one writer. Node only (zlib's zstd); nothing in the browser build imports it.
import { mkdirSync, writeFileSync, renameSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { createDefaultContainer, write, VK_FORMAT_E5B9G9R9_UFLOAT_PACK32, KHR_SUPERCOMPRESSION_ZSTD, KHR_DF_TRANSFER_LINEAR } from 'ktx-parse';
import { encodeRgb9e5 } from '../render/rgb9e5.js';
import { FORMAT, VERSION, CONTENT_INDIRECT, UV1_MAGIC, readManifest, validateUv1 } from '../render/lightmapFormat.js';

/** Box-average a size x size RGB float image (3 floats per texel) to size/2: the mip 1 every layer carries @param {Float32Array} rgb @param {number} size */
function halve(rgb, size) {
  const n = size >> 1, out = new Float32Array(n * n * 3);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) for (let c = 0; c < 3; c++) {
    const at = (/** @type {number} */ dx, /** @type {number} */ dy) => rgb[((y * 2 + dy) * size + x * 2 + dx) * 3 + c];
    out[(y * n + x) * 3 + c] = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4;
  }
  return out;
}
const pack = (/** @type {Float32Array} */ rgb) => { const w = new Uint32Array(rgb.length / 3); for (let i = 0; i < w.length; i++) w[i] = encodeRgb9e5(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]); return w; };

/**
 * One page layer as KTX2 bytes: size x size RGB floats (linear irradiance, 3 floats per texel, row 0 first) -> base level + one mip, RGB9E5, zstd.
 * @param {Float32Array} rgb @param {number} size a power of two, at least 4
 */
export function ktx2Layer(rgb, size) {
  const { zstdCompressSync } = zlib;
  if (typeof zstdCompressSync !== 'function') throw new Error('Writing lightmap layers requires Node with zstdCompressSync (Node 22.15+ on the 22.x line).');
  const k = createDefaultContainer();
  k.vkFormat = VK_FORMAT_E5B9G9R9_UFLOAT_PACK32; k.typeSize = 4; k.pixelWidth = k.pixelHeight = size;
  k.supercompressionScheme = KHR_SUPERCOMPRESSION_ZSTD; k.levelCount = 2;
  k.dataFormatDescriptor[0].transferFunction = KHR_DF_TRANSFER_LINEAR;
  k.levels = [rgb, halve(rgb, size)].map(l => { const raw = new Uint8Array(pack(l).buffer); return { levelData: new Uint8Array(zstdCompressSync(raw)), uncompressedByteLength: raw.byteLength }; });
  return Buffer.from(write(k));
}

/** A uv1/<hash>.bin: see parseUv1 @param {{ vertices: number, from: Uint32Array, index: Uint32Array, uv1: Float32Array }} u */
export function uv1File(u) {
  validateUv1(u);
  const head = new Uint32Array([UV1_MAGIC, VERSION, u.vertices, u.from.length, u.index.length]);
  return Buffer.concat([head, u.from, u.index, u.uv1].map(a => Buffer.from(a.buffer, a.byteOffset, a.byteLength)));
}

/** Write a file so a reader (or a resumed bake) never sees half of it: to a temporary name, then renamed over @param {string} file @param {Buffer | string} bytes */
export function writeAtomic(file, bytes) { const tmp = `${file}.tmp`; writeFileSync(tmp, bytes); renameSync(tmp, file); }

/** One page layer file: <dir>/<page file>.<layer>.ktx2 @param {string} dir @param {string} pageFile @param {string} layer @param {Float32Array} rgb @param {number} size */
export function writePageLayer(dir, pageFile, layer, rgb, size) {
  mkdirSync(dir, { recursive: true });
  const bytes = ktx2Layer(rgb, size);
  writeAtomic(join(dir, `${pageFile}.${layer}.ktx2`), bytes);
  return bytes;
}

/** The manifest, checked with the reader's own check before it is written @param {string} dir @param {any} manifest the table (readManifest's shape) */
export function writeManifest(dir, manifest) {
  const full = { format: FORMAT, version: VERSION, content: CONTENT_INDIRECT, ...manifest, package: packageOf(dir, manifest) };
  readManifest(JSON.parse(JSON.stringify(full)));
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, 'manifest.json'), JSON.stringify(full, null, 1));
}

/** The directory's size from the files already written (the manifest is written last): total, the uv1 files, and one key's sun + sky layers over every page, so a game reads what
 *  one more time key costs (design 5.3) @param {string} dir @param {any} m */
function packageOf(dir, m) {
  const size = (/** @type {string} */ f) => existsSync(join(dir, f)) ? statSync(join(dir, f)).size : 0, mb = (/** @type {number} */ b) => Math.round(b / 1e3) / 1e3;
  let total = 0, uv1 = 0;
  const perLayer = new Map();
  for (const p of m.pages) for (const l of m.layers) { const b = size(`${p.file}.${l}.ktx2`); total += b; perLayer.set(l, (perLayer.get(l) ?? 0) + b); }
  for (const h of new Set(m.meshes.map((/** @type {any} */ x) => x.uv1).filter((/** @type {string} */ h) => h !== 'asset'))) uv1 += size(`uv1/${h}.bin`);
  const keys = m.keys.map((/** @type {any} */ k) => (perLayer.get(`sun.${k.id}`) ?? 0) + (perLayer.get(`sky.${k.id}`) ?? 0));
  return { totalMB: mb(total + uv1), uv1MB: mb(uv1), perKeyMB: mb(keys.reduce((a, b) => a + b, 0) / Math.max(1, keys.length)) };
}

/** One uv1 file: <dir>/uv1/<hash>.bin @param {string} dir @param {string} hash @param {Parameters<typeof uv1File>[0]} u */
export function writeUv1(dir, hash, u) { mkdirSync(join(dir, 'uv1'), { recursive: true }); writeAtomic(join(dir, 'uv1', `${hash}.bin`), uv1File(u)); }

/**
 * Write a whole directory. `pages[i].layers[name]` is that page's RGB floats; `uv1[hash]` are uv1File inputs.
 * @param {string} dir @param {any} manifest the table (readManifest's shape) @param {{ layers: Record<string, Float32Array> }[]} pages @param {Record<string, any>} [uv1]
 */
export function writeLightmapDir(dir, manifest, pages, uv1 = {}) {
  const size = manifest.settings.page;
  readManifest(JSON.parse(JSON.stringify({ format: FORMAT, version: VERSION, content: CONTENT_INDIRECT, ...manifest })));   // refuse a bad table before any page file exists
  manifest.pages.forEach((/** @type {any} */ p, /** @type {number} */ i) => { for (const name of manifest.layers) writePageLayer(dir, p.file, name, pages[i].layers[name], size); });
  for (const [hash, u] of Object.entries(uv1)) writeUv1(dir, hash, u);
  writeManifest(dir, manifest);
}
