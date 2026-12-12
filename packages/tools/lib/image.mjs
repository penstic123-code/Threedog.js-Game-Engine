// The one picture decoder of the repo (tools, picture ruler, native): the engine's PNG decoder ('threedog/grid'), sharp for JPEG / WebP and the PNGs it refuses (palette, interlaced).
// Tools must not reach into engine or native by relative path (rule R24), so the engine decoder comes in through the package name.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decodePng } from 'threedog/grid';

/** Samples of the engine's PNG decoder (gray, gray+alpha, RGB, RGBA; 8 or 16 bits) -> RGBA8; 16 bits keep the high byte */
function toRgba8({ samples, width, height, channels, bitDepth }) {
  const shift = bitDepth === 16 ? 8 : 0, out = new Uint8Array(width * height * 4);
  for (let i = 0, o = 0; i < width * height; i++, o += 4) {
    const s = i * channels, hasColor = channels >= 3;
    out[o] = samples[s] >> shift;
    out[o + 1] = samples[hasColor ? s + 1 : s] >> shift;
    out[o + 2] = samples[hasColor ? s + 2 : s] >> shift;
    out[o + 3] = channels === 4 ? samples[s + 3] >> shift : channels === 2 ? samples[s + 1] >> shift : 255;
  }
  return { width, height, data: out };
}

/** Decode PNG / JPEG / WebP bytes -> { width, height, data: RGBA8 Uint8Array }. */
export async function decodeImage(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
    try { return toRgba8(await decodePng(u8)); } catch {}
  }
  const sharp = createRequire(import.meta.url)('sharp');
  const { data, info } = await sharp(u8).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Read a picture file -> { width, height, data: interleaved RGB8 Buffer } (alpha dropped; the FLIP ruler and compare tools take RGB). */
export async function readRgb(file) {
  const { width, height, data: rgba } = await decodeImage(readFileSync(file));
  const data = Buffer.alloc(width * height * 3);
  for (let p = 0, i = 0, j = 0; p < width * height; p++, i += 4, j += 3) { data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2]; }
  return { data, width, height };
}
