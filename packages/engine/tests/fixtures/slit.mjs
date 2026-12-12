// 窄缝的 CPU 采集模型（gi-opening 设计 §8.2 的误差模型、§8.7.7 第 1 条）：立方体每面 S x S 个纹素、按纹素中心点采样、按精确立体角加权（同 three projectSHNode
// 与 render/probeCapture.js 的投影），量一条比纹素窄的缝被采到的面积。缝 = 单位球上 { |x| < a, y > 0, |z| < c }：宽 2a、沿 x = 0 的大圆，
// 它的边与 +y 面的纹素格平行，对齐时整条缝的相位相同（盒子房、真实建筑里的常态）。不依赖 three，tests/specs/probe-capture.mjs 用。
import { FACE_FORWARD, FACE_RIGHT, FACE_UP } from '../../render/probeCapture.js';

/** 缝的精确面积：绕 x 轴的柱坐标里面积元是 dx dφ（阿基米德），所以 = ∫_{-a}^{a} 2 asin(c / √(1 − x²)) dx（Simpson，2000 段） */
export function slitArea(a, c) {
  const n = 2000, h = 2 * a / n, f = x => 2 * Math.asin(Math.min(1, c / Math.sqrt(1 - x * x)));
  let s = f(-a) + f(a);
  for (let i = 1; i < n; i++) s += f(-a + i * h) * (i % 2 ? 4 : 2);
  return s * h / 3;
}

/** 一个 S px 立方体的全部纹素：中心方向（单位向量）与精确立体角，面基同 probeCapture.js @param {number} S */
export function cubeTexels(S) {
  const dirs = new Float64Array(6 * S * S * 3), sa = new Float64Array(6 * S * S), area = (x, y) => Math.atan(x * y / Math.sqrt(x * x + y * y + 1)), t = 2 / S;
  let k = 0;
  for (let f = 0; f < 6; f++) for (let j = 0; j < S; j++) for (let i = 0; i < S; i++, k++) {
    const x0 = -1 + i * t, y0 = 1 - j * t, x1 = x0 + t, y1 = y0 - t, x = x0 + t / 2, y = y0 - t / 2;
    sa[k] = Math.abs(area(x0, y0) - area(x0, y1) - area(x1, y0) + area(x1, y1));
    const F = FACE_FORWARD[f], R = FACE_RIGHT[f], U = FACE_UP[f], d = [0, 1, 2].map(c => F[c] + R[c] * x + U[c] * y), l = Math.hypot(...d);
    for (let c = 0; c < 3; c++) dirs[k * 3 + c] = d[c] / l;
  }
  return { dirs, sa, n: k };
}

/**
 * 一次采集采到的缝面积：Σ_t Ω_t [R d_t 在缝里]。@param {{ dirs: Float64Array, sa: Float64Array, n: number }} T cubeTexels
 * @param {ArrayLike<number> | null} R 9 个数列主序（captureRotation 的输出），null = 不转 @param {number} a @param {number} c
 */
export function captureSlit(T, R, a, c) {
  let sum = 0;
  const m = R ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let t = 0; t < T.n; t++) {
    const dx = T.dirs[t * 3], dy = T.dirs[t * 3 + 1], dz = T.dirs[t * 3 + 2];
    const x = m[0] * dx + m[3] * dy + m[6] * dz, y = m[1] * dx + m[4] * dy + m[7] * dz, z = m[2] * dx + m[5] * dy + m[8] * dz;
    if (y > 0 && Math.abs(x) < a && Math.abs(z) < c) sum += T.sa[t];
  }
  return sum;
}
