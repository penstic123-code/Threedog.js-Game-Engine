// KHR_texture_basisu input (asset1d): a Basis-compressed KTX2 (ETC1S or UASTC) is transcoded to RGBA with three's own transcoder (examples/jsm/libs/basis, the one KTX2Loader
// runs in a worker) and put back as a PNG, so the normal bake encodes it to BC like any other texture. A KTX2 that already holds BC data (our own output) is left alone.
import { createRequire } from 'node:module';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const req = createRequire(import.meta.url);
const RGBA32 = 13;   // transcoder target format, KTX2Loader.TranscoderFormat.RGBA32

let basis;
async function transcoder() {
  if (basis) return basis;
  // the file is an emscripten UMD script inside a "type: module" package, so require() would read it as ESM: run its source with a module object instead
  const mod = { exports: {} };
  const file = req.resolve('three/examples/jsm/libs/basis/basis_transcoder.js');
  new Function('module', 'exports', 'require', '__dirname', '__filename', readFileSync(file, 'utf8'))(mod, mod.exports, req, dirname(file), file);
  const BASIS = mod.exports;
  const wasmBinary = readFileSync(req.resolve('three/examples/jsm/libs/basis/basis_transcoder.wasm'));
  basis = await new Promise(res => { const m = { wasmBinary, onRuntimeInitialized: () => res(m) }; BASIS(m); });
  basis.initializeBasis();
  return basis;
}

/** Is this KTX2 a Basis (ETC1S / UASTC) file: BasisLZ supercompression, or the UASTC color model in its data format descriptor */
function isBasis(c) { return c.supercompressionScheme === 1 || c.dataFormatDescriptor?.[0]?.colorModel === 166; }

/**
 * Every Basis KTX2 texture of `doc` -> RGBA8 PNG (mip 0, layer 0, face 0).
 * @returns {Promise<number>} how many were converted
 */
export async function transcodeBasisu(doc, did, problems) {
  const ktx = req('ktx-parse'), sharp = req('sharp'), todo = [];
  for (const t of doc.getRoot().listTextures()) {
    if (t.getMimeType() !== 'image/ktx2') continue;
    try { if (isBasis(ktx.read(t.getImage()))) todo.push(t); } catch (e) { problems.push({ code: 'texture-not-encoded', msg: `${t.getName() || t.getURI() || '(unnamed texture)'}: not a readable KTX2 (${e.message})` }); }
  }
  if (!todo.length) return 0;
  const B = await transcoder();
  let n = 0;
  for (const t of todo) {
    const label = t.getName() || t.getURI() || '(unnamed texture)', f = new B.KTX2File(new Uint8Array(t.getImage()));
    try {
      if (!f.isValid()) throw new Error('invalid or unsupported KTX2');
      if (f.isHDR?.()) throw new Error('HDR basis is not supported');
      const w = f.getWidth(), h = f.getHeight();
      if (!f.startTranscoding()) throw new Error('startTranscoding failed');
      const dst = new Uint8Array(f.getImageTranscodedSizeInBytes(0, 0, 0, RGBA32));
      if (!f.transcodeImage(dst, 0, 0, 0, RGBA32, 0, -1, -1)) throw new Error('transcodeImage failed');
      t.setImage(new Uint8Array(await sharp(Buffer.from(dst), { raw: { width: w, height: h, channels: 4 } }).png().toBuffer())).setMimeType('image/png');
      n++;
    } catch (e) { throw codedError('asset-basis-failed', `${label}: ${e.message}`); }
    finally { f.close(); f.delete(); }
  }
  // the baked file points its images at BC ktx2 files by uri (see repointImages), like any other bake: it must not claim KHR_texture_basisu, which GLTFLoader would answer with a KTX2Loader it has no GPU for
  for (const x of doc.getRoot().listExtensionsUsed()) if (x.extensionName === 'KHR_texture_basisu') x.dispose();
  did.push({ code: 'basis-transcode', what: `${n} Basis texture(s) transcoded to RGBA`, why: 'KHR_texture_basisu is a GPU-neutral format: it is decoded with three\'s transcoder, then encoded to BC like any other texture (mip 0 only, the BC mips are rebuilt)' });
  return n;
}
