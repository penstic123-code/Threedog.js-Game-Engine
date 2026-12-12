#!/usr/bin/env node
// LDR-FLIP (Andersson et al., "FLIP: A Difference Evaluator for Alternating Images", HPG 2020): perceptual difference of two sRGB images, 0 = identical, 1 = worst.
// A JS port of the reference algorithm in github.com/NVlabs/flip (src/pytorch/flip_loss.py, LDRFLIPLoss), same constants and steps, CPU float32.
// License of the original: BSD 3-Clause, (c) 2020-2025 NVIDIA CORPORATION & AFFILIATES. This port keeps that notice; redistribution must keep it too.
//   node packages/tools/lib/flip.mjs a.png b.png [--heatmap out.png] [--ppd 67.02]     prints the mean FLIP
// ppd = pixels per degree of the viewer; the default is FLIP's: a 0.7 m wide 4K monitor seen from 0.7 m (about 67 pixels per degree).
// Also exported: flipError(a, b, width, height, ppd) for other tools (the picture ruler spec, native bin/lookcheck.mjs and bin/compare.mjs --flip); picture decoding is image.mjs. It lives in tools/lib because 3.x tests and native both read it: one copy.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readRgb } from './image.mjs';
import { parseOptions } from './cli-args.mjs';

const DEFAULT_PPD = (0.7 * 3840 / 0.7) * Math.PI / 180;
const QC = 0.7, QF = 0.5, PC = 0.4, PT = 0.95, EPS = 1e-15;
const PI2 = Math.PI * Math.PI;
// D65, as in the reference
const WHITE = [0.950428545, 1.0, 1.088900371], INV_WHITE = [1.052156925, 1.0, 0.918357670];
const RGB2XYZ = [
  [10135552 / 24577794, 8788810 / 24577794, 4435075 / 24577794],
  [2613072 / 12288897, 8788810 / 12288897, 887015 / 12288897],
  [1425312 / 73733382, 8788810 / 73733382, 70074185 / 73733382],
];
const XYZ2RGB = [[3.241003275, -1.537398934, -0.498615861], [-0.969224334, 1.875930071, 0.041554224], [0.055639423, -0.204011202, 1.057148933]];

const srgb2lin = v => (v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92);

// ---- 1D building blocks: every FLIP filter is a sum of separable Gaussians or an (x-)derivative of one, so each runs as two 1D passes with clamped edges ----
function conv1d(src, w, h, kernel, horizontal) {
  const r = (kernel.length - 1) >> 1, dst = new Float32Array(src.length);
  // the pass runs along x or along y: the clamped coordinate moves, the other one stays; stride is the index step of that axis
  const len = horizontal ? w : h, stride = horizontal ? 1 : w;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = horizontal ? x : y, line = horizontal ? y * w : x;
    let s = 0;
    for (let k = -r; k <= r; k++) s += kernel[k + r] * src[line + Math.min(len - 1, Math.max(0, at + k)) * stride];
    dst[y * w + x] = s;
  }
  return dst;
}
const sepConv = (src, w, h, kx, ky) => conv1d(conv1d(src, w, h, kx, true), w, h, ky, false);

// Contrast sensitivity filters (reference generate_spatial_filter): g = a1 sqrt(pi/b1) exp(-pi^2 d^2 / b1) + a2 sqrt(pi/b2) exp(-pi^2 d^2 / b2), normalised to sum 1.
const CSF = {
  A: [[1, 0.0047], [0, 1e-5]],
  RG: [[1, 0.0053], [0, 1e-5]],
  BY: [[34.1, 0.04], [13.5, 0.025]],
};
function spatialFilter(plane, w, h, channel, ppd) {
  const maxB = 0.04;
  const r = Math.ceil(3 * Math.sqrt(maxB / (2 * PI2)) * ppd), dx = 1 / ppd;
  // each term separable: a sqrt(pi/b) * e(x) * e(y); the 2D sum of the whole kernel is the normaliser
  const terms = CSF[channel].filter(([a]) => a > 0).map(([a, b]) => {
    const e = new Float64Array(2 * r + 1);
    for (let k = -r; k <= r; k++) e[k + r] = Math.exp(-PI2 * (k * dx) * (k * dx) / b);
    let sum1 = 0; for (const v of e) sum1 += v;
    return { c: a * Math.sqrt(Math.PI / b), e, sum1 };
  });
  let total = 0;
  for (const t of terms) total += t.c * t.sum1 * t.sum1;
  const out = new Float32Array(plane.length);
  for (const t of terms) {
    const k = Float32Array.from(t.e);
    const f = sepConv(plane, w, h, k, k), scale = t.c / total;
    for (let i = 0; i < out.length; i++) out[i] += f[i] * scale;
  }
  return out;
}

// Feature detection (reference feature_detection): Gaussian edge ( -x g ) and point ( (x^2/sd^2 - 1) g ) filters, positive weights summing to 1, negative to -1.
function featureKernels(ppd, type) {
  const sd = 0.5 * 0.082 * ppd, r = Math.ceil(3 * sd);
  const fx = new Float64Array(2 * r + 1), gy = new Float64Array(2 * r + 1);
  for (let k = -r; k <= r; k++) {
    const g = Math.exp(-(k * k) / (2 * sd * sd));
    gy[k + r] = g;
    fx[k + r] = type === 'edge' ? -k * g : (k * k / (sd * sd) - 1) * g;   // along x the 2D weight is fx(x) * gy(y)
  }
  // 2D positive / negative sums are (sum of positive / negative fx) * sum(gy); gy > 0, so the normalisation splits per factor
  let pos = 0, neg = 0, G = 0;
  for (const v of fx) if (v > 0) pos += v; else neg -= v;
  for (const v of gy) G += v;
  const kx = Float32Array.from(fx, v => (v < 0 ? v / neg : v / pos)), ky = Float32Array.from(gy, v => v / G);
  return { kx, ky };
}
function features(y, w, h, ppd, type) {
  const { kx, ky } = featureKernels(ppd, type);
  return { x: sepConv(y, w, h, kx, ky), y: sepConv(y, w, h, ky, kx) };   // derivative along x, and the transposed kernel for y
}

// ---- colour ----
function toYCxCz(rgbLin, n) {
  const Y = new Float32Array(n), Cx = new Float32Array(n), Cz = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgbLin[i * 3], g = rgbLin[i * 3 + 1], b = rgbLin[i * 3 + 2];
    const x = (RGB2XYZ[0][0] * r + RGB2XYZ[0][1] * g + RGB2XYZ[0][2] * b) * INV_WHITE[0];
    const yy = RGB2XYZ[1][0] * r + RGB2XYZ[1][1] * g + RGB2XYZ[1][2] * b;
    const z = (RGB2XYZ[2][0] * r + RGB2XYZ[2][1] * g + RGB2XYZ[2][2] * b) * INV_WHITE[2];
    Y[i] = 116 * yy - 16; Cx[i] = 500 * (x - yy); Cz[i] = 200 * (yy - z);
  }
  return [Y, Cx, Cz];
}
const labF = v => { const d = 6 / 29; return v > d * d * d ? Math.cbrt(v) : v / (3 * d * d) + 4 / 29; };
// filtered YCxCz -> linear RGB (clamped to the unit cube) -> L*a*b* -> Hunt adjusted ( a, b scaled by 0.01 L ); returns [L, a, b] planes
function filteredToHuntLab(Y, Cx, Cz, n) {
  const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const y = (Y[i] + 16) / 116, x = (y + Cx[i] / 500) * WHITE[0], z = (y - Cz[i] / 200) * WHITE[2];
    const rgb = XYZ2RGB.map(row => Math.min(1, Math.max(0, row[0] * x + row[1] * y + row[2] * z)));
    labOfLinear(rgb, L, A, B, i);
  }
  return [L, A, B];
}
function labOfLinear(rgb, L, A, B, i) {
  const x = (RGB2XYZ[0][0] * rgb[0] + RGB2XYZ[0][1] * rgb[1] + RGB2XYZ[0][2] * rgb[2]) * INV_WHITE[0];
  const y = RGB2XYZ[1][0] * rgb[0] + RGB2XYZ[1][1] * rgb[1] + RGB2XYZ[1][2] * rgb[2];
  const z = (RGB2XYZ[2][0] * rgb[0] + RGB2XYZ[2][1] * rgb[1] + RGB2XYZ[2][2] * rgb[2]) * INV_WHITE[2];
  const fx = labF(x), fy = labF(y), fz = labF(z);
  const l = 116 * fy - 16;
  L[i] = l; A[i] = 0.01 * l * 500 * (fx - fy); B[i] = 0.01 * l * 200 * (fy - fz);
}
const hyab = (L1, A1, B1, i, L2, A2, B2, j) => Math.sqrt(Math.max((L1[i] - L2[j]) ** 2, EPS)) + Math.hypot(A1[i] - A2[j], B1[i] - B2[j]);

/** Per-pixel LDR-FLIP error map (Float32Array width*height) of two 8-bit sRGB images given as interleaved RGB bytes (3 channels). */
export function flipMap(refRgb, testRgb, width, height, ppd = DEFAULT_PPD) {
  const n = width * height;
  const lin = rgb => { const o = new Float32Array(n * 3); for (let i = 0; i < n * 3; i++) o[i] = srgb2lin(rgb[i] / 255); return o; };
  const ref = toYCxCz(lin(refRgb), n), test = toYCxCz(lin(testRgb), n);

  // colour pipeline: CSF filtering in YCxCz, back to RGB, Hunt-adjusted L*a*b*, HyAB distance, redistributed to [0, 1]
  const prep = img => filteredToHuntLab(
    spatialFilter(img[0], width, height, 'A', ppd), spatialFilter(img[1], width, height, 'RG', ppd), spatialFilter(img[2], width, height, 'BY', ppd), n);
  const [rL, rA, rB] = prep(ref), [tL, tA, tB] = prep(test);
  const gL = new Float32Array(1), gA = new Float32Array(1), gB = new Float32Array(1), bL = new Float32Array(1), bA = new Float32Array(1), bB = new Float32Array(1);
  labOfLinear([0, 1, 0], gL, gA, gB, 0); labOfLinear([0, 0, 1], bL, bA, bB, 0);
  const cmax = Math.pow(hyab(gL, gA, gB, 0, bL, bA, bB, 0), QC), pcmax = PC * cmax;

  // feature pipeline on the unfiltered luminance
  const normY = y => Float32Array.from(y, v => (v + 16) / 116);
  const rY = normY(ref[0]), tY = normY(test[0]);
  const rEdge = features(rY, width, height, ppd, 'edge'), tEdge = features(tY, width, height, ppd, 'edge');
  const rPoint = features(rY, width, height, ppd, 'point'), tPoint = features(tY, width, height, ppd, 'point');

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = Math.pow(hyab(rL, rA, rB, i, tL, tA, tB, i), QC);
    const dc = p < pcmax ? (PT / pcmax) * p : PT + ((p - pcmax) / (cmax - pcmax)) * (1 - PT);
    const de = Math.abs(Math.hypot(rEdge.x[i], rEdge.y[i]) - Math.hypot(tEdge.x[i], tEdge.y[i]));
    const dp = Math.abs(Math.hypot(tPoint.x[i], tPoint.y[i]) - Math.hypot(rPoint.x[i], rPoint.y[i]));
    const df = Math.pow(Math.max(Math.max(de, dp), EPS) / Math.SQRT2, QF);
    out[i] = Math.pow(dc, 1 - df);
  }
  return out;
}

/** Mean LDR-FLIP of two same-size 8-bit RGB images. */
export function flipError(refRgb, testRgb, width, height, ppd = DEFAULT_PPD) {
  const m = flipMap(refRgb, testRgb, width, height, ppd);
  let s = 0; for (const v of m) s += v;
  return { mean: s / m.length, map: m };
}

// magma 色表 256 项（matplotlib `_cm_listed.py` 的 _magma_data，CC0），每项 3 字节十六进制；FLIP 参考工具的误差图用的就是这张表
const MAGMA_HEX = [
  '00000401000501010601010802010902020b02020d03030f03031204041405041606051806051a07061c08071e090720',
  '0a08220b09240c09260d0a290e0b2b100b2d110c2f120d31130d34140e36150e38160f3b180f3d19103f1a10421c1044',
  '1d11471e114920114b21114e22115024125325125527125829115a2a115c2c115f2d11612f1163311165331067341069',
  '36106b38106c390f6e3b0f703d0f713f0f72400f74420f75440f764510774710784910784a10794c117a4e117b4f127b',
  '51127c52137c54137d56147d57157e59157e5a167e5c167f5d177f5f187f601880621980641a80651a80671b80681c81',
  '6a1c816b1d816d1d816e1e81701f81721f817320817521817621817822817922827b23827c23827e2482802582812581',
  '8326818426818627818827818928818b29818c29818e2a81902a81912b81932b80942c80962c80982d80992d809b2e7f',
  '9c2e7f9e2f7fa02f7fa1307ea3307ea5317ea6317da8327daa337dab337cad347cae347bb0357bb2357bb3367ab5367a',
  'b73779b83779ba3878bc3978bd3977bf3a77c03a76c23b75c43c75c53c74c73d73c83e73ca3e72cc3f71cd4071cf4070',
  'd0416fd2426fd3436ed5446dd6456cd8456cd9466bdb476adc4869de4968df4a68e04c67e24d66e34e65e44f64e55064',
  'e75263e85362e95462ea5661eb5760ec5860ed5a5fee5b5eef5d5ef05f5ef1605df2625df2645cf3655cf4675cf4695c',
  'f56b5cf66c5cf66e5cf7705cf7725cf8745cf8765cf9785df9795df97b5dfa7d5efa7f5efa815ffb835ffb8560fb8761',
  'fc8961fc8a62fc8c63fc8e64fc9065fd9266fd9467fd9668fd9869fd9a6afd9b6bfe9d6cfe9f6dfea16efea36ffea571',
  'fea772fea973feaa74feac76feae77feb078feb27afeb47bfeb67cfeb77efeb97ffebb81febd82febf84fec185fec287',
  'fec488fec68afec88cfeca8dfecc8ffecd90fecf92fed194fed395fed597fed799fed89afdda9cfddc9efddea0fde0a1',
  'fde2a3fde3a5fde5a7fde7a9fde9aafdebacfcecaefceeb0fcf0b2fcf2b4fcf4b6fcf6b8fcf7b9fcf9bbfcfbbdfcfdbf'
].join('');
const MAGMA = Uint8Array.from(Buffer.from(MAGMA_HEX, 'hex'));
export function heatmapRgb(map) {
  const out = Buffer.alloc(map.length * 3);
  for (let i = 0; i < map.length; i++) {
    const k = Math.round(Math.min(1, Math.max(0, map[i])) * 255) * 3;
    out[i * 3] = MAGMA[k]; out[i * 3 + 1] = MAGMA[k + 1]; out[i * 3 + 2] = MAGMA[k + 2];
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opt, files;
  try { ({ opt, rest: files } = parseOptions(process.argv.slice(2), { values: ['heatmap', 'ppd'], positional: true })); } catch (e) { console.error('✗ ' + e.message); process.exit(2); }
  if (files.length !== 2) { console.error('usage: node packages/tools/lib/flip.mjs a.png b.png [--heatmap out.png] [--ppd N]'); process.exit(2); }
  const [a, b] = await Promise.all(files.map(readRgb));
  if (a.width !== b.width || a.height !== b.height) throw new Error(`sizes differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const { mean, map } = flipError(a.data, b.data, a.width, a.height, opt.ppd ? parseFloat(opt.ppd) : DEFAULT_PPD);
  console.log(`mean FLIP ${mean.toFixed(4)}`);
  if (opt.heatmap) {
    const sharp = createRequire(import.meta.url)('sharp');
    await sharp(heatmapRgb(map), { raw: { width: a.width, height: a.height, channels: 3 } }).png().toFile(opt.heatmap);
    console.log(`heat map ${opt.heatmap}`);
  }
}
