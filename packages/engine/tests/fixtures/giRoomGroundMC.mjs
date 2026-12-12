// gi-room 解析模型（giRoomAnalytic.mjs firstHop 的地面口径）的蒙特卡罗对照：从点 p 按 cosθ 关于 n 抽方向，穿过窗洞隧道（内口 z = 0、外口 z = −0.2，
// 两个口都要落在窗 x −1..1、y 0.9..2.1 里）的方向按落点记辐亮度：地平线以上天空 1；以下落到地面平面 y = −0.1：平面边（|x| 或 |z| > half）以外背景 1，
// 覆盖盒（xz 矩形）内 0，盒外 albedo；穿窗之前先碰到家具盒子（furniture）的方向是 0。与闭式完全独立（不用多边形、不用中心投影、不用容斥，逐条射线判盒子），
// 只共享房间几何的数字。gi-opening 设计 §8.6.1 的数值核对就是这份。穿过内口、没穿过外口的方向碰到窗洞的四壁：碰点在覆盖盒（三维）外按 albedo 发光（读稳底 L0），盒内 0。gy = 地面在房间坐标里的高度（--shift-y 抬高房间时地面相对低下去）。
/**
 * @param {number[]} p @param {number[]} n
 * @param {{ albedo: number, cover: { min: number[], max: number[] }, half?: number, gy?: number, N?: number, seed?: number, furniture?: number[][] }} o 家具盒子 [x0, x1, y0, y1, z0, z1]
 * @returns {{ E: number, se: number, sky: number, ground: number, wall: number }} E/π 的估计与标准误（cos 加权抽样下每条样本的权就是 π，所以样本均值 = E/π）
 */
export function groundMC(p, n, { albedo, cover, half = 95, gy = -0.1, N = 400000, seed = 1, furniture = [] }) {
  let s = seed >>> 0;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const t = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  let b1 = cr(t, n); const l = Math.hypot(...b1); b1 = b1.map(x => x / l); const b2 = cr(n, b1);
  let sum = 0, sum2 = 0, sky = 0, grd = 0, wall = 0;
  const inCover = q => q.every((v, a) => v >= cover.min[a] && v <= cover.max[a]), crosses = (zz, d) => { const tt = (zz - p[2]) / d[2], x = p[0] + tt * d[0], y = p[1] + tt * d[1]; return x >= -1 && x <= 1 && y >= 0.9 && y <= 2.1; };
  for (let i = 0; i < N; i++) {
    const u = rnd(), v = rnd(), r = Math.sqrt(u), ph = 2 * Math.PI * v, lx = r * Math.cos(ph), ly = r * Math.sin(ph), lz = Math.sqrt(1 - u);
    const d = [0, 1, 2].map(k => lx * b1[k] + ly * b2[k] + lz * n[k]);
    if (d[2] >= 0) continue;
    if (furniture.some(b => blocks(b, p, d, (-0.2 - p[2]) / d[2]))) continue;
    if (!crosses(0, d)) continue;
    let L;
    if (!crosses(-0.2, d)) {
      // 隧道壁：过内口之后第一个碰到的壁面
      let th = Infinity; const t0 = -p[2] / d[2];
      for (const [a, b] of [[0, -1], [0, 1], [1, 0.9], [1, 2.1]]) { if (d[a] === 0) continue; const tt = (b - p[a]) / d[a]; if (tt > t0 && tt < th) th = tt; }
      L = inCover(p.map((v, k) => v + th * d[k])) ? 0 : albedo; wall += L;
    }
    else if (d[1] >= 0) { L = 1; sky++; }
    else {
      const tg = (gy - p[1]) / d[1], x = p[0] + tg * d[0], z = p[2] + tg * d[2];
      if (Math.abs(x) > half || Math.abs(z) > half) L = 1;
      else { L = x >= cover.min[0] && x <= cover.max[0] && z >= cover.min[2] && z <= cover.max[2] ? 0 : albedo; grd += L; }
    }
    sum += L; sum2 += L * L;
  }
  const m = sum / N;
  return { E: m, se: Math.sqrt(Math.max(sum2 / N - m * m, 0) / N), sky: sky / N, ground: grd / N, wall: wall / N };
}

/** 射线 p + t·d（0 < t < tMax）碰不碰盒子 b（slab 法） */
function blocks(b, p, d, tMax) {
  let t0 = 0, t1 = tMax;
  for (let a = 0; a < 3; a++) {
    if (d[a] === 0) { if (p[a] < b[a * 2] || p[a] > b[a * 2 + 1]) return false; continue; }
    const u = (b[a * 2] - p[a]) / d[a], v = (b[a * 2 + 1] - p[a]) / d[a];
    t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v));
  }
  return t0 < t1;
}
