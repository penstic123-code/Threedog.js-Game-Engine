// Linear HDR frames as a plain file (shared: the native lighting gate / lucent-view write them with --hdr, `threedog shot --hdr` writes the browser's): one JSON header line {"width","height","channels":4,"note"} then width*height*4 float32 (row 0 = top). This reads them back. No image library: a float EXR writer is a format of its own; the gate needs the numbers, not a viewer.
//   node packages/tools/lib/hdrFile.mjs <file.f32> [out.png]   prints the size and the mean / max of each channel; with out.png also writes an exposure-1 sRGB clamp preview
import { readFileSync, writeFileSync } from 'node:fs';
import { pngFromPixels } from './pngBuild.mjs';

/** @param {string} file @param {{ width: number, height: number, data: Float32Array }} img RGBA float, row 0 = top */
export function writeHdr(file, { width, height, data }) {
  const head = Buffer.from(JSON.stringify({ width, height, channels: 4 }) + '\n');
  writeFileSync(file, Buffer.concat([head, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]));
}

/** @returns {{ width: number, height: number, data: Float32Array }} */
export function readHdr(file) {
  const buf = readFileSync(file), nl = buf.indexOf(10), { width, height, channels } = JSON.parse(buf.subarray(0, nl).toString());
  if (channels !== 4 || buf.length - nl - 1 !== width * height * 16) throw new Error(`hdrFile: ${file} is not a ${width}x${height} RGBA float file`);
  return { width, height, data: new Float32Array(buf.buffer.slice(buf.byteOffset + nl + 1, buf.byteOffset + buf.length)) };
}

/**
 * Faults that make a frame unfit as a measuring standard: non-finite values, and isolated black pixels. A converged reference has no exactly-black pixel inside lit
 * surroundings (a pixel only reads rgb 0 when none of its samples found any light: an under-sampled frame whose other pixels carry the energy of the missing ones, so
 * the means look right and the structure is wrong). A genuinely black area is a block, so its pixels have black neighbours; the speckle is what is counted.
 * @returns {{ nonFinite: number, isolatedBlack: number }} pixel counts
 */
export function frameFaults({ width: w, height: h, data }) {
  const black = i => data[i * 4] === 0 && data[i * 4 + 1] === 0 && data[i * 4 + 2] === 0;
  let nonFinite = 0, isolatedBlack = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!(Number.isFinite(data[i * 4]) && Number.isFinite(data[i * 4 + 1]) && Number.isFinite(data[i * 4 + 2]))) { nonFinite++; continue; }
    if (!black(i)) continue;
    let lit = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if ((dx || dy) && xx >= 0 && xx < w && yy >= 0 && yy < h) { n++; if (!black(yy * w + xx)) lit++; }
    }
    if (lit === n) isolatedBlack++;   // every neighbour is lit (a block corner still has black neighbours)
  }
  return { nonFinite, isolatedBlack };
}

/** Throws (naming the file) when a reference frame has non-finite values or more than 0.1 % isolated black pixels (a converged frame has none; 0.1 % leaves room for a few real specks). */
export function assertSoundReference(file) {
  const img = readHdr(file), { nonFinite, isolatedBlack } = frameFaults(img), n = img.width * img.height;
  if (nonFinite || isolatedBlack > n * 0.001) throw new Error(`hdrFile: reference ${file} is not usable as a standard (${nonFinite} non-finite pixels, ${(100 * isolatedBlack / n).toFixed(2)} % isolated black pixels): delete it or run with --no-cache to render it again`);
}

if (process.argv[1]?.endsWith('hdrFile.mjs')) {
  const [file, png] = process.argv.slice(2), { width, height, data } = readHdr(file), n = width * height;
  const mean = [0, 0, 0], max = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { mean[c] += data[i * 4 + c] / n; max[c] = Math.max(max[c], data[i * 4 + c]); }
  console.log(`${width}x${height} mean rgb ${mean.map(v => v.toPrecision(4))} max ${max.map(v => v.toPrecision(4))}`);
  if (png) {
    const px = new Uint8Array(n * 4), enc = v => Math.round(255 * Math.min(1, v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(v, 0) ** (1 / 2.4) - 0.055));
    for (let i = 0; i < n; i++) { for (let c = 0; c < 3; c++) px[i * 4 + c] = enc(data[i * 4 + c]); px[i * 4 + 3] = 255; }
    writeFileSync(png, pngFromPixels(width, height, Buffer.from(px.buffer)));
  }
}
