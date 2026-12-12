// Showcase inn surfaces (examples/showcase-inn, design section 5 step S2): the KTX2 texture sets are in the size budget, each has a CC0 entry in CREDITS.md,
// and each set's mean albedo (the shipped KTX2, decoded here, in linear light) is within 20% of a published reflectance of the real material.
// Why on the shipped files: the check must catch a bad re-encode (wrong colour space, wrong source), not only a bad source image.
// Why a range: the references in textures.json are tabulated as ranges (a kind of oak, a kind of plaster); the band is the range widened by 20% each side.
// The same measure gives the stand-in colour a surface shows until its scan arrives (textures.json `mean`, read by materials.js): the linear mean albedo per channel and the mean roughness,
// so the swap from stand-in to scan does not jump in brightness. `node packages/tools/tests/showcase-inn-textures.mjs --write` rewrites those numbers after a re-bake; the run below fails when they differ from the files.
// A set with `ref: null` has no published value: it is not checked and CREDITS.md says so. Nothing here rescales a texture to pass.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../paths.mjs';

export const name = 'showcase-inn textures: size budget, CC0 credits, mean albedo within 20% of the measured reflectance';

const DIR = resolve(ROOT, 'packages/engine/examples/showcase-inn') + '/';
const BUDGET = 15 * 1048576;
const req = createRequire(resolve(ROOT, 'package.json'));

/** three's Basis transcoder (the one the browser loads), run in Node: returns { width, height, rgba } of mip 0 */
async function transcoder() {
  const root = resolve(ROOT, 'node_modules/three/examples/jsm/libs/basis') + '/';
  const ctx = { console, WebAssembly, process, require: req, module: {}, exports: {}, TextDecoder, setTimeout, URL, __dirname: root, __filename: root + 'basis_transcoder.js' };
  Object.assign(ctx, { global: ctx, self: ctx });
  vm.createContext(ctx);
  vm.runInContext(readFileSync(root + 'basis_transcoder.js', 'utf8') + '\n;globalThis.__B = typeof BASIS !== "undefined" ? BASIS : module.exports;', ctx);
  const B = await ctx.__B({ wasmBinary: readFileSync(root + 'basis_transcoder.wasm') });
  B.initializeBasis();
  return (/** @type {string} */ file) => {
    const f = new B.KTX2File(new Uint8Array(readFileSync(file)));
    if (!f.isValid()) throw new Error(`${file}: not a valid KTX2 file`);
    const srgb = f.getDFDTransferFunc() === 2;
    f.startTranscoding();
    const RGBA32 = 13, rgba = new Uint8Array(f.getImageTranscodedSizeInBytes(0, 0, 0, RGBA32));
    if (!f.transcodeImage(rgba, 0, 0, 0, RGBA32, 0, -1, -1)) throw new Error(`${file}: transcode failed`);
    const out = { width: f.getWidth(), height: f.getHeight(), levels: f.getLevels(), srgb, rgba }; f.close(); f.delete();
    return out;
  };
}
const toLinear = (/** @type {number} */ v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** Mean linear albedo (r, g, b) of a decoded albedo map and mean of a decoded roughness map (0..1, linear data), on mip 0 */
function measure(diff, rough) {
  const lut = new Float64Array(256).map((_, i) => toLinear(i / 255)), sum = [0, 0, 0], n = diff.width * diff.height;
  for (let i = 0; i < diff.rgba.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += lut[diff.rgba[i + c]];
  let r = 0; for (let i = 0; i < rough.rgba.length; i += 4) r += rough.rgba[i] / 255;
  return { albedo: sum.map(v => +(v / n).toFixed(4)), roughness: +(r / (rough.width * rough.height)).toFixed(4) };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  const file = DIR + 'textures.json', json = JSON.parse(readFileSync(file, 'utf8')), decode = await transcoder();
  for (const set of Object.keys(json.sets)) json.sets[set].mean = measure(decode(`${DIR}textures/${set}_diff.ktx2`), decode(`${DIR}textures/${set}_rough.ktx2`));
  // one set per line, as the file is read by people
  const rows = Object.entries(json.sets).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  writeFileSync(file, `{\n  "_doc": ${JSON.stringify(json._doc)},\n  "sets": {\n${rows.join(',\n')}\n  }\n}\n`);
  console.log('textures.json: mean written');
}


export async function run({ check }) {
  const { sets } = JSON.parse(readFileSync(DIR + 'textures.json', 'utf8'));
  const credits = readFileSync(DIR + 'CREDITS.md', 'utf8');
  const decode = await transcoder();
  const lut = new Float64Array(256).map((_, i) => toLinear(i / 255));
  let bytes = 0;
  const rows = [];
  for (const [set, s] of Object.entries(sets)) {
    const files = ['diff', 'nor', 'rough'].map(slot => `${DIR}textures/${set}_${slot}.ktx2`);
    check(`${set}: the three KTX2 files exist`, files.every(existsSync));
    if (!files.every(existsSync)) continue;
    bytes += files.reduce((n, f) => n + statSync(f).size, 0);
    check(`${set}: CREDITS.md names ${s.id}, its author and CC0`, credits.includes(s.id) && credits.includes(s.author) && /CC0/.test(credits));
    const [diff, nor, rough] = files.map(decode);
    check(`${set}: albedo is 1k sRGB with mips, normal and roughness are linear`, diff.width === 1024 && diff.height === 1024 && diff.levels > 1 && diff.srgb && !nor.srgb && !rough.srgb, `${diff.width}x${diff.height} levels ${diff.levels} srgb ${diff.srgb}/${nor.srgb}/${rough.srgb}`);
    let sum = 0; const n = diff.width * diff.height;
    for (let i = 0; i < diff.rgba.length; i += 4) sum += lut[diff.rgba[i]] + lut[diff.rgba[i + 1]] + lut[diff.rgba[i + 2]];
    const mean = sum / (3 * n), got = measure(diff, rough);
    check(`${set}: textures.json mean (the stand-in colour and roughness) matches the shipped files, node showcase-inn-textures.mjs --write fixes it`,
      !!s.mean && got.albedo.every((v, c) => Math.abs(v - s.mean.albedo[c]) < 0.002) && Math.abs(got.roughness - s.mean.roughness) < 0.002, JSON.stringify({ json: s.mean, files: got }));
    if (!s.ref) { rows.push(`${set.padEnd(8)} ${mean.toFixed(3)}  (no published reference)`); continue; }
    const { min, max } = s.ref, mid = (min + max) / 2;
    rows.push(`${set.padEnd(8)} ${mean.toFixed(3)}  ref ${min}-${max} (${s.ref.name})  ${((mean / mid - 1) * 100).toFixed(0)}% from the middle`);
    check(`${set}: mean albedo ${mean.toFixed(3)} within 20% of ${s.ref.name} ${min}-${max}`, mean >= min * 0.8 && mean <= max * 1.2, `${mean.toFixed(3)}`);
  }
  console.log(rows.join('\n'));
  check(`textures total ${(bytes / 1048576).toFixed(2)} MiB, budget 15 MiB`, bytes <= BUDGET);
  check('12 texture sets', Object.keys(sets).length === 12, String(Object.keys(sets).length));
}
