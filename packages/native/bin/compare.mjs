#!/usr/bin/env node
// Statistical comparison of two same-size PNGs (reference vs native): per-channel mean abs diff over all pixels, share of pixels differing by more than 8/255
// in any channel, and the repo's picture compare (brightness / contrast / detail) from packages/tools. Pixel-exact equality is not required.
//   node bin/compare.mjs <reference.png> <native.png> [--flip]     --flip also prints the mean LDR-FLIP (tools/lib/flip.mjs), informational only
import { compareImages } from '../../tools/picture/compare.mjs';
import { flipError } from '../../tools/lib/flip.mjs';
import { readRgb } from '../../tools/lib/image.mjs';

const [a, b] = await Promise.all(process.argv.slice(2, 4).map(readRgb));
if (a.width !== b.width || a.height !== b.height) throw new Error('sizes differ');
const n = a.width * a.height, sum = [0, 0, 0];
let far = 0;
for (let i = 0; i < n; i++) {
  let worst = 0;
  for (let c = 0; c < 3; c++) { const d = Math.abs(a.data[i * 3 + c] - b.data[i * 3 + c]); sum[c] += d; worst = Math.max(worst, d); }
  if (worst > 8) far++;
}
const mad = sum.map(s => s / n / 255);
const r = await compareImages(process.argv[2], process.argv[3]);
const row = { meanAbsDiff: { r: +mad[0].toFixed(4), g: +mad[1].toFixed(4), b: +mad[2].toFixed(4) }, pixelsOver8of255: +(far / n).toFixed(4),
  brightness: r.diff.brightness, contrast: r.diff.contrast, detailRatio: r.diff.detail.ratio };
if (process.argv.includes('--flip')) row.meanFlip = +flipError(a.data, b.data, a.width, a.height).mean.toFixed(4);   // a.data / b.data are RGB (alpha removed above)
console.log(JSON.stringify(row, null, 1));
// Threshold, chosen once before measuring and not tuned: both sides run the same three.js shaders, so only rasterization / float rounding differences are expected.
// 1% of full scale on every channel's mean, and under 1% of pixels off by more than 8/255 (~3%) cover edge pixels and driver rounding, not a wrong light or material.
if (Math.max(...mad) > 0.01 || far / n > 0.01) { console.error('FAIL: native picture differs from the reference beyond the threshold'); process.exit(1); }
console.log('PASS');
