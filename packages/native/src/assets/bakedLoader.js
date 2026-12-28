// GLTFLoader plugin for baked models: a texture whose image is a raw-BC KTX2 file (tex/<hash>.ktx2, written by bake.mjs) is read by byte range, not whole.
// Only the smallest levels (longest side <= FIRST_MAX) are read here, so the model shows at once; stream.js reads the higher levels later and
// updates the SAME CompressedTexture object in place (materials and game references never change).
// KTX2 layout used here: 80-byte header, then one 24-byte index entry per level (level 0 = largest first in the index), level data stored smallest first.
import { open } from 'node:fs/promises';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { CompressedTexture, UnsignedByteType, RGBA_BPTC_Format, RED_GREEN_RGTC2_Format, RED_RGTC1_Format, SRGBColorSpace, NoColorSpace } from 'three';

export const FIRST_MAX = 128;   // px, longest side of the first level that is read (design: low mip first read <= 128)
// VkFormat -> three format (bake.mjs writes only these): BC7 unorm / srgb, BC5 unorm, BC4 unorm
const FORMATS = { 145: RGBA_BPTC_Format, 146: RGBA_BPTC_Format, 141: RED_GREEN_RGTC2_Format, 139: RED_RGTC1_Format };

/** Reads the header and level index of a KTX2 file: { format, srgb, width, height, levels: [{ offset, length, width, height }] (index 0 = largest) } */
export async function readKtx2Header(path) {
  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(80 + 24 * 16);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (bytesRead < 80 || head.readUInt32LE(0) !== 0x58544BAB) throw codedError('asset-load-failed', `${path}: not a KTX2 file`);
    const vk = head.readUInt32LE(12), width = head.readUInt32LE(20), height = head.readUInt32LE(24), count = head.readUInt32LE(40);
    if (!(vk in FORMATS) || head.readUInt32LE(44) !== 0) throw codedError('asset-load-failed', `${path}: unsupported KTX2 (vkFormat ${vk}, supercompression ${head.readUInt32LE(44)}): only raw BC4/BC5/BC7 from the bake`);
    const invalid = msg => codedError('asset-load-failed', path + ': invalid KTX2 ' + msg);
    if (!width || !height || width > 16384 || height > 16384 || !count || count > 1 + Math.floor(Math.log2(Math.max(width, height)))
        || bytesRead < 80 + 24 * count) throw invalid('dimensions or level index');
    let end = (await fh.stat()).size;
    const levels = [];
    for (let i = 0; i < count; i++) levels.push({ offset: Number(head.readBigUInt64LE(80 + i * 24)), length: Number(head.readBigUInt64LE(88 + i * 24)), width: Math.max(1, width >> i), height: Math.max(1, height >> i) });
    for (const level of levels) {
      const bytes = Math.ceil(level.width / 4) * Math.ceil(level.height / 4) * (vk === 139 ? 8 : 16);
      if (level.length !== bytes || level.offset < 80 + 24 * count || level.offset + bytes > end) throw invalid('level extent');
      end = level.offset;
    }
    return { format: FORMATS[vk], srgb: vk === 146, width, height, levels };
  } finally { await fh.close(); }
}

/** The smallest level index (= biggest size) whose longest side is <= `maxSide` (the last level when even that is bigger) */
export const levelFor = (info, maxSide) => { for (let i = 0; i < info.levels.length; i++) if (Math.max(info.levels[i].width, info.levels[i].height) <= maxSide) return i; return info.levels.length - 1; };

/** Bytes of levels [top .. last], i.e. what a texture resident from `top` down takes */
export const residentBytes = (info, top) => { let n = 0; for (let i = top; i < info.levels.length; i++) n += info.levels[i].length; return n; };

/** Reads levels [top .. last] with one contiguous read (they are adjacent in the file) -> mipmaps array for CompressedTexture (largest first) */
export async function readLevels(path, info, top) {
  const last = info.levels.length - 1, lo = info.levels[last].offset, hi = info.levels[top].offset + info.levels[top].length;
  const buf = new Uint8Array(hi - lo), fh = await open(path, 'r');
  try {
    for (let read = 0; read < buf.length;) {
      const { bytesRead } = await fh.read(buf, read, buf.length - read, lo + read);
      if (!bytesRead) throw codedError('asset-load-failed', path + ': truncated KTX2 mip data');
      read += bytesRead;
    }
  } finally { await fh.close(); }
  const out = [];
  for (let i = top; i <= last; i++) { const l = info.levels[i]; out.push({ data: buf.subarray(l.offset - lo, l.offset - lo + l.length), width: l.width, height: l.height }); }
  return out;
}

/** Plugin: `loader.register(p => new BakedTextures(p, { onTexture }))`; onTexture(texture, { path, info, top }) lets the streamer track every texture it creates */
export class BakedTextures {
  constructor(parser, { onTexture } = {}) {
    this.parser = parser;
    this.name = 'THREEDOG_baked_ktx2';
    this._loader = {
      load: (url, onLoad, _progress, onError) => this._read(url).then(onLoad, onError),
    };
    this._onTexture = onTexture;
  }
  loadTexture(index) {
    const json = this.parser.json, source = json.textures[index].source, def = json.images[source];
    if (typeof def?.uri !== 'string' || !def.uri.endsWith('.ktx2')) return null;
    return this.parser.loadTextureImage(index, source, this._loader);
  }
  async _read(path) {
    const info = await readKtx2Header(path), top = levelFor(info, FIRST_MAX);
    const mips = await readLevels(path, info, top);
    const tex = new CompressedTexture(mips, mips[0].width, mips[0].height, info.format, UnsignedByteType);
    tex.colorSpace = info.srgb ? SRGBColorSpace : NoColorSpace;   // the glTF material slot sets it again; it is the same answer for color slots
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this._onTexture?.(tex, { path, info, top });
    return tex;
  }
}
