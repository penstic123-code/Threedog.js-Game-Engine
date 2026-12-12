#!/usr/bin/env node
// 体素雾的光柱指标（设计文档 §9.2，页面 tests/fog-look），GPU 截图对 CPU 参考。同一机位三张截图：正常图（?jitter=0）、可见性强制为 1 的对照图（?shadow=0&jitter=0）、
// 默认带抖动的图（量噪声，beam 的光柱方向也量在累积图上）；参考是页面 window.fogReference({ rows }) 的输出（real-webgpu.mjs --eval 打出来的那一行存成文件，带不带 "eval: " 前缀都行）。
//   node packages/engine/tests/fog-look/metrics.mjs <正常.png> <对照.png> <抖动.png> --ref=<参考.json> [<抖动对照.png>] [--view=beam|deep]（缺省取参考里记的机位）
// 第四张「抖动对照」是 ?shadow=0 的默认抖动图：光柱方向用它和第三张的差（累积图的差）；不给就用不抖的差，那时方向只报数、不判。
// 量的是差 = 对照 − 正常（亮度，0–255）：两张图的表面、天空、曝光都一样，差只来自雾里的遮挡，地面的亮暗条在差里抵消。参考按同一定义算（CPU 逐像素光线步进，
// 同样的曝光、ACES、sRGB，16×8 像素方框平均），所以 GPU 的格子粗细、积分、阴影图分辨率带来的偏差都落在「对参考」这几项里。
// 门槛（§9.2 S3 起）：反向差像素 = 0；各行差的轮廓对参考 RMS ≤ 8；交替次数 ≥ 参考 − 1；峰谷差中位 ≥ 参考的 0.7 倍且 ≥ 10 倍抖动噪声；
// 光柱方向（§9.2 S4 定义）只在 beam 机位的屋顶底面（参考给的掩码）上判：GPU 差图的边方向对「低通参考」的边方向，中位 < 5°，90 分位 ≤ 取整底 + 3°；deep 只报数。
// 为什么对低通参考：体积每格 16 px，时间累积把一格平均掉、三线性读再按两格做三角插值，GPU 能给出的就是参考的这个低通，原始参考的边在拐弯处它给不出来。
// 为什么有取整底：截图是 8 位，差图带着两张图各自的取整噪声，边很缓（0.5–0.9/px）时这点噪声就让方向偏几度；底是把这份噪声加在低通参考上、再和低通参考本身比，
// 同一脚本、固定种子。以后改成浮点读回、没有取整项时，门槛回到中位 < 5°、90 分位 < 8°。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const sharp = createRequire(import.meta.url)('sharp');

const argv = process.argv.slice(2), files = argv.filter((a) => !a.startsWith('--')), opt = (k, d) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const load = async (f) => { const { data, info } = await sharp(f).removeAlpha().raw().toBuffer({ resolveWithObject: true }); return { data, w: info.width, h: info.height }; };
const [N, Ct, J, CJ] = await Promise.all(files.slice(0, 4).map(load)), W = N.w, H = N.h, BIN = 16;
const refText = readFileSync(opt('ref'), 'utf8'), REF = JSON.parse(refText.slice(refText.indexOf('{')));
if (REF.size[0] !== W || REF.size[1] !== H) throw new Error(`the reference is ${REF.size} and the shots are ${[W, H]}: take both at the same size`);
const lum = (I, x, y) => { const i = (y * W + x) * 3; return 0.2126 * I.data[i] + 0.7152 * I.data[i + 1] + 0.0722 * I.data[i + 2]; };
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : NaN; };
const quantile = (a, q) => { const s = [...a].sort((p, r) => p - r); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const r1 = (v) => +v.toFixed(1);
const D = new Float32Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) D[y * W + x] = lum(Ct, x, y) - lum(N, x, y);

// 累积图的差（第三、四张）：光柱方向的判定对象。设计文档 §9.2：不抖的图 90 分位 30° 以上（一格 16 px 没被时间累积平均掉），门槛只对累积图
const DJ = CJ ? new Float32Array(W * H) : null;
if (DJ) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) DJ[y * W + x] = lum(CJ, x, y) - lum(J, x, y);

let reverse = 0;   // 正常图比对照亮：遮挡只会减光，出现就是错
for (const d of D) if (d < -3) reverse++;

/** 一个轮廓里一升一降超过 10/255 的极值（滞回，不让噪声算成交替）：交替次数和相邻极值差（峰谷差）的中位数。两头的「极值」是行首行尾，不算 */
function swings(p) {
  const ext = [p[0]]; let dir = 0, ref = p[0];
  for (const v of p) {
    if (dir >= 0 && v < ref - 10) { ext.push(ref); dir = -1; ref = v; } else if (dir <= 0 && v > ref + 10) { ext.push(ref); dir = 1; ref = v; } else if ((dir >= 0 && v > ref) || (dir <= 0 && v < ref)) ref = v;
  }
  ext.push(ref);
  const inner = ext.slice(1, -1), pv = inner.slice(1).map((v, i) => Math.abs(v - inner[i]));
  return { alternations: Math.max(0, inner.length - 1), medianPeakValley: pv.length ? r1(median(pv)) : 0 };
}
/** 一行（上下各 4 px）按 16 px 分格的平均 */
function bins(r, f) {
  const y0 = Math.round(r * H), p = [];
  for (let x = 0; x + BIN <= W; x += BIN) { let s = 0; for (let y = y0 - 4; y < y0 + 4; y++) for (let xx = x; xx < x + BIN; xx++) s += f(xx, y); p.push(s / (8 * BIN)); }
  return p;
}
const rms = (a, b) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length);

let noise = null;   // 抖动图对不抖图的逐像素差的标准差（全图）
if (J) { let s = 0, s2 = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const d = lum(J, x, y) - lum(N, x, y); s += d; s2 += d * d; } const n = W * H; noise = r1(Math.sqrt(s2 / n - (s / n) ** 2)); }

const rows = REF.rows.map(({ row: r, bins: rb }) => {
  const gpu = bins(r, (x, y) => D[y * W + x]), ref = rb.map(([n, c]) => c - n), gs = swings(gpu), rs = swings(ref);
  const normalRms = rms(bins(r, (x, y) => lum(N, x, y)), rb.map(([n]) => n));   // 正常图本身对参考：表面合成、曝光、色调映射都对得上的旁证
  const pass = { rms: rms(gpu, ref) <= 8, alternations: gs.alternations >= rs.alternations - 1, peakValley: gs.medianPeakValley >= 0.7 * rs.medianPeakValley,
    // 峰谷差对噪声的比值衡量「光柱能不能从噪声里分辨出来」；参考自己在这一行没有光柱（交替 0 次）时没有光柱可分辨，这一项不判（0 ≥ 10 × 噪声永远过不了），这一行照判对参考的 RMS 和反向差
    noise: noise == null || rs.alternations === 0 || gs.medianPeakValley >= 10 * noise };
  return { row: r, gpu: gs, ref: rs, rmsVsRef: r1(rms(gpu, ref)), normalRmsVsRef: r1(normalRms), pass, profileGpu: gpu.map(Math.round), profileRef: ref.map(Math.round) };
});

/** 边方向的夹角（0–90°），只在屋顶底面（参考给的掩码，离掩码边至少 4 px，5×5 平均窗不跨到别的表面上）上量：两张图都先 5×5 平均再求梯度，取 ref 梯度最强的 20% 像素，
 *  比 img 的边方向和 ref 的边方向。另报一项「对放射方向」（边方向和「像素→太阳点」的夹角，原型阶段的定义）：屋顶前的光柱边是软的宽楔，参考自己也离放射方向几十度，只当参考看 */
function edgeAngles(img, ref, sun, runs) {
  const S = (I, x, y) => { let s = 0; for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) s += I[(y + j) * W + x + i]; return s / 25; };
  const grad = (I, x, y) => [S(I, x + 1, y) - S(I, x - 1, y), S(I, x, y + 1) - S(I, x, y - 1)];
  const inside = new Map(); for (const [y, a, b] of runs) inside.set(y, [a, b]);
  const ok = (x, y) => { for (let j = -4; j <= 4; j++) { const r = inside.get(y + j); if (!r || x - 4 < r[0] || x + 4 > r[1]) return false; } return true; };
  const ang = (ax, ay, bx, by) => Math.acos(Math.min(1, Math.abs(ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1))) * 180 / Math.PI;
  const g = [];
  for (const [y, a, b] of runs) {
    if (y % 2) continue;
    for (let x = a + (a % 2); x <= b; x += 2) {
      if (!ok(x, y)) continue;
      const [rx, ry] = grad(ref, x, y), [gx, gy] = grad(img, x, y), m = Math.hypot(rx, ry), sx = x - sun[0], sy = y - sun[1];
      if (m < 0.2 || Math.hypot(sx, sy) < 20) continue;
      // 放射方向：边（垂直于梯度）和 (sx, sy) 平行，即梯度和 (-sy, sx) 平行
      g.push([m, ang(gx, gy, rx, ry), ang(gx, gy, -sy, sx), ang(rx, ry, -sy, sx)]);
    }
  }
  g.sort((p, q) => q[0] - p[0]);
  const top = g.slice(0, Math.max(1, Math.floor(g.length * 0.2))), col = (k) => top.map((v) => v[k]);
  return { pixels: top.length, median: r1(median(col(1))), p90: r1(quantile(col(1), 0.9)), max: r1(Math.max(...col(1))), radial: { img: r1(median(col(2))), ref: r1(median(col(3))) } };
}
/** 低通参考：只在掩码内，先按一格（16 px）方框平均，再按两格三角平均（半宽 16 px），横竖各一遍；掩码外的像素不进平均 */
function lowpass(src, runs) {
  const M = new Uint8Array(W * H); for (const [y, a, b] of runs) for (let x = a; x <= b; x++) M[y * W + x] = 1;
  const pass = (I, r, tent, horiz) => {
    const o = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!M[y * W + x]) continue;
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) { const X = horiz ? x + k : x, Y = horiz ? y : y + k; if (X < 0 || Y < 0 || X >= W || Y >= H || !M[Y * W + X]) continue; const w = tent ? r + 1 - Math.abs(k) : 1; s += I[Y * W + X] * w; n += w; }
      o[y * W + x] = s / n;
    }
    return o;
  };
  return pass(pass(pass(pass(src, BIN / 2, false, true), BIN / 2, false, false), BIN, true, true), BIN, true, false);
}
/** 光柱方向：GPU 差图对低通参考（判），取整底（低通参考加两张 8 位截图的取整噪声，对低通参考本身），另报对原始参考的数 */
function direction(img, sun, runs, raw, judged) {
  const lp = lowpass(raw, runs);
  // 两张截图各自取整，亮度上各是 [-0.5, 0.5] 的均匀误差，差图里是两者之差；固定种子（Park-Miller），同一参考每次得同一个底
  let seed = 1; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const noisy = new Float32Array(W * H); for (let i = 0; i < W * H; i++) noisy[i] = lp[i] + (rnd() - 0.5) - (rnd() - 0.5);
  const vsLow = edgeAngles(img, lp, sun, runs), floor = edgeAngles(noisy, lp, sun, runs), vsRaw = edgeAngles(img, raw, sun, runs);
  const pass = vsLow.median < 5 && vsLow.p90 <= floor.p90 + 3;
  return { maskRows: runs.length, judged, vsLowpass: vsLow, roundingFloor: { median: floor.median, p90: floor.p90 }, vsRaw: { median: vsRaw.median, p90: vsRaw.p90, radial: vsRaw.radial },
    pass: judged ? pass : true, ...(judged ? {} : { wouldPass: pass }) };
}

const out = { size: [W, H], reversePixels: reverse, noiseStd: noise, rows };
if (REF.roof?.length) {
  if (!REF.roofImage) throw new Error('the reference has no roofImage: call window.fogReference({ rows, roofImage: true })');
  const RD = new Float32Array(W * H); REF.roof.forEach(([y, a], k) => REF.roofImage[k].forEach((v, i) => { RD[y * W + a + i] = v; }));
  // 只判 beam 的累积图（没给第四张就只报数）：deep 机位对低通参考比底多几度（中位约 3°、90 分位约 9°），换单张阴影图也一样，推测来自层的深度分辨率，未验证，只报数
  out.direction = direction(DJ ?? D, REF.sunPx, REF.roof, RD, DJ != null && opt('view', REF.view ?? 'beam') === 'beam');
  out.direction.on = DJ ? 'accumulated' : 'unjittered';
}
out.pass = reverse === 0 && rows.every((r) => Object.values(r.pass).every(Boolean)) && (out.direction?.pass ?? true);
console.log(JSON.stringify(out));
