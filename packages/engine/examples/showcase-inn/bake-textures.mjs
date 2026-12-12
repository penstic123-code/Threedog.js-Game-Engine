// Offline step: turns downloaded Poly Haven 1k jpgs into the KTX2 files in textures/. Run by hand, never at game load:
//   node bake-textures.mjs <dir with <id>/diff.jpg, nor.jpg, rough.jpg per set of textures.json>
// Encoder: the engine's own wasm path (packages/tools/assets-ktx.mjs, ktx2-encoder). All three maps are ETC1S (about 0.65 MB a set at 1k with mips): the
// albedo as sRGB, roughness and the OpenGL-convention normal map as linear data. UASTC would make the normal map 1.4 MB, which breaks the 15 MB budget for 12 sets.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadWasmEncoder } from '../../../tools/assets-ktx.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const src = process.argv[2];
if (!src) { console.error('usage: node bake-textures.mjs <download dir>'); process.exit(1); }
const enc = await loadWasmEncoder();
if (!enc) { console.error('ktx2-encoder / sharp are not installed (npm i)'); process.exit(1); }
// every map is made 1024 x 1024: a block-compressed GPU texture needs sizes that are a multiple of 4, and a few fabric scans are 1024 x 985 (the scan is about 4% off square, which a weave does not show)
const imageDecoder = async (/** @type {Buffer} */ buf) => { const { data, info } = await enc.sharp(buf).resize(1024, 1024, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); return { data: new Uint8Array(data), width: info.width, height: info.height }; };
const SLOTS = { diff: { isSetKTX2SRGBTransferFunc: true, isPerceptual: true }, rough: { isSetKTX2SRGBTransferFunc: false, isPerceptual: false }, nor: { isSetKTX2SRGBTransferFunc: false, isPerceptual: false, isNormalMap: true } };
mkdirSync(here + 'textures', { recursive: true });
const { sets } = JSON.parse(readFileSync(here + 'textures.json', 'utf8'));
const log = console.log; console.log = () => {};   // the wasm encoder prints a dozen lines per image
let total = 0;
for (const [name, s] of Object.entries(sets)) {
  for (const [slot, o] of Object.entries(SLOTS)) {
    const out = await enc.encodeToKTX2(new Uint8Array(readFileSync(`${src}/${s.id}/${slot}.jpg`)), { isUASTC: false, ...o, generateMipmap: true, imageDecoder });
    writeFileSync(`${here}textures/${name}_${slot}.ktx2`, out); total += out.length;
    log(`${name}_${slot}.ktx2`, out.length);
  }
}
log('total', (total / 1048576).toFixed(2), 'MiB');
