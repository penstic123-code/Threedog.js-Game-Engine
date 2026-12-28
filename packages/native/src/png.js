// PNG file writer (RGBA8 buffer -> file; the encoder is tools/lib/pngBuild.mjs) and picture stats; decoding is tools/lib/image.mjs.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { lookNumbers, assertNotBlank } from '../../tools/picture/look.mjs';
import { pngFromPixels } from '../../tools/lib/pngBuild.mjs';

export function writePng(outPath, rgba, width, height) {
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(outPath, pngFromPixels(width, height, rgba));
}

export function saveFrame(path, rgba, width, height, allowBlank) {
  if (rgba.byteLength !== 4 * width * height) throw Error('Inconsistent RGBA frame size');
  writePng(path, rgba, width, height);
  if (!allowBlank) assertNotBlank(lookNumbers(rgba, { channels: 4 }), path);
}

/** Luminance mean / standard deviation and the opaque pixel count of an RGBA8 picture: for the checks that print or assert the numbers themselves. The blank-picture check of a shot is lookNumbers / assertNotBlank (tools/picture/look.mjs). */
export function pictureStats(rgba) {
  const n = rgba.length / 4;
  let sum = 0, sq = 0, opaque = 0;
  for (let p = 0; p < rgba.length; p += 4) {
    if (rgba[p + 3] > 0) opaque++;
    const l = (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255;
    sum += l; sq += l * l;
  }
  const mean = sum / n;
  return { mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)), opaque };
}
