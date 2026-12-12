// The one PNG writer of the tests (and of the fixture script engine/tests/tilemap/makeFixtures.mjs): real chunks with real CRCs, so any decoder reads them.
import { deflateSync, crc32 } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'latin1');
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}

/**
 * A PNG file from raw scanlines (each row starts with its filter byte). Odd files for decoder tests: `idat` replaces the compressed data (e.g. a
 * stub for tools that only read the header), `before` is extra chunks [type, Buffer] placed between IHDR and IDAT (e.g. sRGB).
 * @returns {Buffer}
 */
export function pngFile({ width, height, bitDepth = 8, colorType = 6, raw, idat = deflateSync(raw), before = [] }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), ...before.map(([t, d]) => chunk(t, d)), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/** An 8-bit PNG from tightly packed pixels (RGBA, or RGB with colorType 2), every row unfiltered */
export function pngFromPixels(width, height, pixels, colorType = 6) {
  const row = width * (colorType === 6 ? 4 : 3), src = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) src.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  return pngFile({ width, height, colorType, raw });
}
