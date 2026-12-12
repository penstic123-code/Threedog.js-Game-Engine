// gi-room 盒子房的解析模型（Node 测试 gi-snap 与 native 的 examples/gi-room-check.mjs 共用一份）：
//   房间 4 x 2.5 x 6 m（内部 x −2..2、y 0..2.5、z 0..6），墙 0.2 m，窗 x −1..1、y 0.9..2.1 在 z = 0 的墙上，屋顶板盖到 x ±2.2；
//   第一跳真值 firstHop：均匀天空（亮度 1）经 0.2 m 厚的窗洞到点的 Lambert 多边形闭式；地平线以下经窗看到的方向按落点分开（传 ground 时）：
//   GI 覆盖盒内的地面在第一遍里是暗的（brick 冷，BAKE_DARK），盒外的地面没有 brick、读稳底 L0（反照率 x 天空），比地面平面边更平的方向是背景色（gi-opening 设计 §8.6.1）；
//   窗洞四壁（墙厚里的窗台、过梁、两侧）同一条规则：落在覆盖盒外的部分按 反照率 x 天空 发光，盒内的暗（§8.7.10）；
//   屋里的家具（gi-room-check 的桌面和桌腿，传 furniture 时）挡住经窗的视线：挡住的方向看到的是家具表面，它在第一遍里同样是暗的（所在 brick 冷），按 0 算；
//   理想探针 bake：按每探针自由距离吸附（render/giSnap.js），房里的探针存经窗辐亮度的 L2 投影（windowSH，同 native 的表示，地面与家具口径同 firstHop），屋外的存四面八方的（outdoorSH），读法用 render/probeGridRead.tsl.js 的 CPU 读者 readProbeCell（与着色器同式）。
//   地面与家具合成一个"房间口径" room = { ground?, furniture? }，firstHop / windowSH / bakeIdeal 都吃它；几何由调用者从场景读（gi-room-check 读自己的网格），这里不写死。
// 坐标都是房间坐标（gi-room-check 的 --shift / --yaw 换算到这里）。
import { readFileSync } from 'node:fs';

const T = 0.2;
export const WINDOW = { x: [-1, 1], y: [0.9, 2.1], z: 0 };
/** gi-room-check 的机位（房间坐标），读点的视线项按它算 */
export const CAMS = { high: [-1.6, 1.9, 5.6], low: [-1.7, 0.35, 4.6], up: [-1.6, 0.5, 5.6] };
/** 像素夹具（gi-room-check --dump-pixels 从 pt 的 AOV 写）：{ regions: { name: [[cam, pixel, x, y, z, nx, ny, nz], ...] } } */
export const PIXELS_FILE = new URL('../../../native/examples/fixtures/gi-room-window-pixels.json', import.meta.url);
export const loadPixels = () => JSON.parse(readFileSync(PIXELS_FILE, 'utf8')).regions;

/** 房间的实体盒子 [x0, x1, y0, y1, z0, z1]；partition = 一堵 0.2 m 隔墙的 z（薄隔墙测试） */
export function roomSolids(partition) {
  const B = [];
  B.push([-100, 100, -100, 0, -100, 100]);   // 地面
  B.push([-2 - T, -2, 0, 2.5, -T, 6 + T], [2, 2 + T, 0, 2.5, -T, 6 + T]);   // 侧墙
  B.push([-2 - T, 2 + T, 0, 2.5 + T, 6, 6 + T]);   // 后墙
  B.push([-2 - T, -1, 0, 2.5 + T, -T, 0], [1, 2 + T, 0, 2.5 + T, -T, 0], [-1, 1, 0, 0.9, -T, 0], [-1, 1, 2.1, 2.5 + T, -T, 0]);   // 窗墙
  B.push([-2 - T, 2 + T, 2.5, 2.5 + T, -T, 6 + T]);   // 屋顶
  if (partition !== undefined) B.push([-2, 2, 0, 2.5, partition - T / 2, partition + T / 2]);
  return B;
}
export const inRoom = c => c[0] > -2 && c[0] < 2 && c[1] > 0 && c[1] < 2.5 && c[2] > 0 && c[2] < 6;
const nearest = (B, c) => Math.min(...B.map(b => Math.hypot(...[0, 1, 2].map(a => Math.max(b[a * 2] - c[a], 0, c[a] - b[a * 2 + 1])))));
export const nearestSolid = c => nearest(roomSolids(), c);
/** 分层图（解析）：屋顶下（含墙厚）被遮，地面在 0、底面 −0.2；屋顶外露天 */
export const MAPS = { top: (x, z) => Math.abs(x) <= 2 + T && z >= -T && z <= 6 + T ? 2.5 + T : 0, bottom: () => -0.2, sky: () => 1 };

// ---- 第一跳：Lambert 多边形闭式 E = ½ Σ acos(v̂ᵢ·v̂ᵢ₊₁) · (n · normalize(v̂ᵢ × v̂ᵢ₊₁))，多边形先裁到着色点的上半球
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit = a => { const l = Math.hypot(...a); return a.map(v => v / l); };
function polygonE(p, n, poly) {
  // Sutherland–Hodgman：留 n·(v − p) ≥ 0 的部分
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], da = dot(n, sub(a, p)), db = dot(n, sub(b, p));
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push(a.map((v, k) => v + t * (b[k] - v))); }
  }
  if (out.length < 3) return 0;
  let e = 0;
  for (let i = 0; i < out.length; i++) {
    const a = unit(sub(out[i], p)), b = unit(sub(out[(i + 1) % out.length], p)), c = cross(a, b), l = Math.hypot(...c);
    if (l > 1e-12) e += Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * dot(n, c) / l;
  }
  return Math.abs(e) / 2;
}
/** gi-room-check 的窗外地面（世界坐标）：190 m 见方的平面在 y = −0.1（gi-room-check.mjs 的 ground），背景色亮度 1（同天空） */
export const GROUND_WORLD = { y: -0.1, half: 95 };
/**
 * firstHop / windowSH 的地面口径（房间坐标）：plane = 地面平面、cover = GI 覆盖盒与地面的交，都是 xz 上的凸多边形 [[x, z], ...]。
 * cover 取 volume.info().cover（brick 盒之并，世界坐标），不写死：盒里的地面在 brick 里，第一遍是暗的；盒外的没有 brick，按 gi.js 读稳底 L0。
 * toRoom 把世界点换到房间坐标（--shift-x/-y/-z、--yaw；房间只绕 y 转、沿三轴平移，地面仍是水平面）。地面高度也要换：--shift-y 把房间抬高，
 * 地面在房间坐标里就低下去（y = −0.1 − shift）；写死世界的 −0.1 会把经窗往下看的落点算近，落进覆盖盒（暗）的份额偏大。
 * 覆盖盒与地面相不相交用世界 y 判（cover 是世界坐标）。
 * box = 覆盖盒本身（房间坐标：xz 凸多边形 + y 区间；没给 cover 时 null）：窗洞的四壁（0.2 m 墙厚里的窗台、过梁、两侧）落在盒外的部分同样没有 brick、
 * 读稳底 L0，按 反照率 x 天空 发光（firstHop / windowSH 的"窗洞四壁"）。盒的边正好贴在窗墙内面上时（--shift-z 0.75，盒从 z = 0 起）整条隧道都在盒外，
 * 贴窗墙的探针朝上看见的主要是亮的过梁底面和两侧，不再只是一条天空缝（gi-opening 设计 §8.7.10）。
 * @param {{ albedo: number, cover?: { min: number[], max: number[] } | null, toRoom?: (v: number[]) => number[] }} o
 */
export function roomGround({ albedo, cover, toRoom = v => v }) {
  const { y: wy, half: h } = GROUND_WORLD, rect = (x0, x1, z0, z1) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(([x, z]) => { const r = toRoom([x, wy, z]); return [r[0], r[2]]; });
  const inY = cover && cover.min[1] <= wy && cover.max[1] >= wy;
  const box = cover ? { xz: rect(cover.min[0], cover.max[0], cover.min[2], cover.max[2]), y: [cover.min[1], cover.max[1]].map(v => toRoom([0, v, 0])[1]) } : null;
  return { albedo, y: toRoom([0, wy, 0])[1], plane: rect(-h, h, -h, h), cover: inY ? box.xz : null, box };
}
// xz 上的凸多边形：Sutherland–Hodgman 裁到凸多边形 clip 里（clip 的绕向任意）、点在不在里面
const area2 = P => P.reduce((a, p, i) => { const q = P[(i + 1) % P.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0);
const side = (a, b, p, sg) => sg * ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));
function clip2(P, C) {
  const sg = Math.sign(area2(C));
  for (let i = 0; i < C.length && P.length; i++) {
    const a = C[i], b = C[(i + 1) % C.length], out = [];
    for (let j = 0; j < P.length; j++) {
      const p = P[j], q = P[(j + 1) % P.length], dp = side(a, b, p, sg), dq = side(a, b, q, sg);
      if (dp >= 0) out.push(p);
      if ((dp >= 0) !== (dq >= 0)) { const t = dp / (dp - dq); out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]); }
    }
    P = out;
  }
  return P;
}
const insideConvex = (C, p) => { const sg = Math.sign(area2(C)); return C.every((a, i) => side(a, C[(i + 1) % C.length], p, sg) >= 0); };
/** 地平线以下的视线最远算到这么远（米）：再远的都在地面平面边以外，是背景色 */
const FAR = 1e4;

/**
 * 房间里一点 p、法线 n 经窗得到的辐照度（天空亮度 1）。窗洞是 0.2 m 厚墙上的隧道：看得见的外面 = 内口（z = 0）在外口平面（z = −T）上的中心投影 ∩ 外口
 * （两个口平行、轴对齐，交集仍是轴对齐矩形，用多边形闭式）。地平线以上是天空。地平线以下：不传 room.ground 时是暗的（所有看得到的地面都在 brick 里的口径）；
 * 传 ground（roomGround）时按落点分：覆盖盒内 0（第一遍 brick 冷，BAKE_DARK）、盒外 反照率 x 天空（没有 brick，读稳底 L0，地面无遮挡、无太阳）、
 * 平面边以外 背景色 1。从窗高以上的点经窗往下看，比约 18° 平的视线都落到盒外，所以侧墙和高处的探针看到的地面几乎都是亮的（gi-opening 设计 §8.6.1）。
 * 家具（room.furniture，房间坐标的盒子）挡住的方向是 0：每个盒子从 p 中心投影到外口平面是一块凸多边形（"影子"），看得见的部分 = 外口矩形减去影子之并。
 * 并集不是凸的，用容斥：E(A) − Σ E(A∩Sᵢ) + Σ E(A∩Sᵢ∩Sⱼ) − …，每一项都是凸多边形的交，仍走同一个逐份闭式（apertureE）；空交就剪掉，桌面加四条腿实际只有几项。
 * 窗洞四壁（传 ground 且 ground.box 时）：落在覆盖盒外的部分按 反照率 x 天空 发光（roomGround 的 box），盒内的部分第一遍是暗的。每面墙从 p 中心投影到外口平面，
 * 裁到内口的投影（只有穿过内口的视线看得见隧道壁；各面的投影互不重叠，一条视线只碰到一面），盒内那块（面与盒相交仍是凸的）减掉，家具同样容斥。
 * 窗外的点给 0。
 * @param {number[]} p @param {number[]} n @param {RoomView} [room]
 */
export function firstHop(p, n, room = {}) {
  if (p[2] <= 0) return 0;
  const S = shadows(p, room.furniture), w = aperture(p);
  let e = w ? minusShadows([[w.xa, w.ya], [w.xb, w.ya], [w.xb, w.yb], [w.xa, w.yb]], S, P => apertureE(p, n, P, room.ground)) : 0;
  const box = room.ground?.box;
  if (box) {
    const E3 = Q => Q.length < 3 ? 0 : polygonE(p, n, Q.map(([x, y]) => [x, y, OUTER_Z])), Rin = innerOnOuter(p);
    for (const F of tunnelFaces(p)) {
      const lit = clip2(projectOuter(p, F), Rin), dark = clip2(projectOuter(p, clipToBox(F, box)), Rin);
      e += room.ground.albedo * (minusShadows(lit, S, E3) - minusShadows(dark, S, E3));
    }
  }
  return e;
}
/** 外口平面上的凸多边形 P 减去家具影子之并（容斥）：Σ ± f(P ∩ 影子交)，f 是对一块凸多边形的辐照度 */
function minusShadows(P, S, f) {
  if (P.length < 3 || Math.abs(area2(P)) <= 1e-14) return 0;
  let e = 0;
  const walk = (Q, from, sign) => {
    e += sign * f(Q);
    for (let j = from; j < S.length; j++) { const R = clip2(Q, S[j]); if (R.length >= 3 && Math.abs(area2(R)) > 1e-14) walk(R, j + 1, -sign); }
  };
  walk(P, 0, 1);
  return e;
}
/** 内口矩形从 p 中心投影到外口平面（(x, y)）：穿过内口的视线都在这里面，外口矩形以外的那部分落在隧道壁上 */
function innerOnOuter(p) {
  const [x0, x1] = WINDOW.x, [y0, y1] = WINDOW.y, k = (p[2] - OUTER_Z) / (p[2] - WINDOW.z), u = x => p[0] + (x - p[0]) * k, v = y => p[1] + (y - p[1]) * k;
  return [[u(x0), v(y0)], [u(x1), v(y0)], [u(x1), v(y1)], [u(x0), v(y1)]];
}
/** p 看得见正面的窗洞四壁（3D 矩形，z 在 −T..0）：两侧（x = x0 朝 +x、x = x1 朝 −x）、窗台顶（朝 +y）、过梁底（朝 −y） */
function tunnelFaces(p) {
  const [x0, x1] = WINDOW.x, [y0, y1] = WINDOW.y, z0 = WINDOW.z, z1 = OUTER_Z, F = [];
  if (p[0] > x0) F.push([[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]]);
  if (p[0] < x1) F.push([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]]);
  if (p[1] > y0) F.push([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]);
  if (p[1] < y1) F.push([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]]);
  return F;
}
/** 3D 凸多边形中心投影到外口平面（点都在 p 的 −z 一侧） */
const projectOuter = (p, F) => F.map(X => { const k = (p[2] - OUTER_Z) / (p[2] - X[2]); return [p[0] + (X[0] - p[0]) * k, p[1] + (X[1] - p[1]) * k]; });
/** 3D 凸多边形裁到 f(X) ≥ 0 的半空间（f 线性） */
function clipHalf(P, f) {
  const out = [];
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length], da = f(a), db = f(b);
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push(a.map((v, k) => v + t * (b[k] - v))); }
  }
  return out;
}
/** 3D 凸多边形与覆盖盒（roomGround 的 box：y 区间 x xz 凸多边形）的交 */
function clipToBox(F, box) {
  let P = clipHalf(clipHalf(F, X => X[1] - box.y[0]), X => box.y[1] - X[1]);
  const C = box.xz, sg = Math.sign(area2(C));
  for (let i = 0; i < C.length && P.length; i++) { const a = C[i], b = C[(i + 1) % C.length]; P = clipHalf(P, X => side(a, b, [X[0], X[2]], sg)); }
  return P;
}
const inBox = (box, X) => X[1] >= box.y[0] && X[1] <= box.y[1] && insideConvex(box.xz, [X[0], X[2]]);
/** @typedef {{ ground?: ReturnType<typeof roomGround>, furniture?: number[][] }} RoomView 房间口径：地面（roomGround）与家具盒子 [x0, x1, y0, y1, z0, z1]（房间坐标） */
const OUTER_Z = WINDOW.z - T;
/** 凸多边形 P（(x, y) 坐标）裁到 y ≥ y0（above）或 y ≤ y0 */
function clipY(P, y0, above) {
  const out = [], sg = above ? 1 : -1;
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length], da = sg * (a[1] - y0), db = sg * (b[1] - y0);
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]); }
  }
  return out;
}
/**
 * 外口平面上一块凸多边形 P（(x, y)，z = 外口）里经窗来的辐照度，按 firstHop 的口径逐份：地平线以上天空 1；以下先整片按背景色 1，
 * 再减掉落在地面平面上（反照率）、覆盖盒里（0）的份额。三份都是凸多边形，Lambert 闭式。
 */
function apertureE(p, n, P, ground) {
  const E3 = Q => Q.length < 3 ? 0 : polygonE(p, n, Q.map(([x, y]) => [x, y, OUTER_Z]));
  let e = E3(clipY(P, p[1], true));
  if (!ground) return e;
  const low = clipY(P, p[1], false);
  if (low.length < 3) return e;
  e += E3(low);
  // 中心投影到地面平面（凸多边形映成凸多边形）；离地平线很近的一条视线落得比 FAR 还远，留作背景
  const gy = ground.y, cut = p[1] - (p[1] - gy) * (p[2] - OUTER_Z) / FAR, lowG = clipY(low, Math.min(p[1], cut), false);
  if (lowG.length < 3) return e;
  const onGround = lowG.map(([x, y]) => { const l = (gy - p[1]) / (y - p[1]); return [p[0] + l * (x - p[0]), p[2] + l * (OUTER_Z - p[2])]; });
  const E2 = Q => Q.length < 3 ? 0 : polygonE(p, n, Q.map(([x, z]) => [x, gy, z]));
  const onPlane = clip2(onGround, ground.plane);
  e -= (1 - ground.albedo) * E2(onPlane);
  if (ground.cover) e -= ground.albedo * E2(clip2(onPlane, ground.cover));
  return e;
}
/**
 * 家具盒子从 p 往窗的方向在外口平面上的影子（凸多边形，(x, y)）。只有 z < p.z 的那部分挡得到经窗的视线（窗在 −z），先把盒子裁到 z ≤ p.z − ε 再投影：
 * 半空间 z < p.z 上的中心投影是射影变换，凸的盒子映成凸的影子 = 8 个角投影的凸包。贴近 p.z 的角投得很远，但影子最后要和外口矩形求交，远点只定方向。
 */
function shadows(p, furniture = []) {
  const out = [];
  for (const b of furniture) {
    const z1 = Math.min(b[5], p[2] - 1e-6);
    if (z1 <= b[4]) continue;
    const pts = [];
    for (const x of [b[0], b[1]]) for (const y of [b[2], b[3]]) for (const z of [b[4], z1]) {
      const k = (p[2] - OUTER_Z) / (p[2] - z);
      pts.push([p[0] + (x - p[0]) * k, p[1] + (y - p[1]) * k]);
    }
    const h = hull(pts);
    if (h.length >= 3 && Math.abs(area2(h)) > 1e-14) out.push(h);   // 侧对着 p 的退化盒子没有面积，挡不住什么（退化的裁剪多边形会把什么都放过去）
  }
  return out;
}
/** 2D 凸包（Andrew 单调链，逆时针） */
function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]), lo = [], up = [];
  for (const q of pts) { while (lo.length >= 2 && cr(lo.at(-2), lo.at(-1), q) <= 0) lo.pop(); lo.push(q); }
  for (const q of pts.reverse()) { while (up.length >= 2 && cr(up.at(-2), up.at(-1), q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
/** 线段 p → q 穿不穿盒子 b（slab 法，端点不算） */
function segmentHits(b, p, q) {
  let t0 = 1e-9, t1 = 1 - 1e-9;
  for (let a = 0; a < 3; a++) {
    const d = q[a] - p[a];
    if (Math.abs(d) < 1e-15) { if (p[a] <= b[a * 2] || p[a] >= b[a * 2 + 1]) return false; continue; }
    let u = (b[a * 2] - p[a]) / d, v = (b[a * 2 + 1] - p[a]) / d; if (u > v) [u, v] = [v, u];
    t0 = Math.max(t0, u); t1 = Math.min(t1, v);
    if (t0 > t1) return false;
  }
  return true;
}
/** 点 p 经窗看得见的外面：外口平面 z 上的矩形 x [xa, xb]、y [ya, yb]（firstHop 与 L2 投影共用一份几何），不裁地平线；看不见返回 null */
function aperture(p) {
  if (p[2] <= 0) return null;
  const [x0, x1] = WINDOW.x, [y0, y1] = WINDOW.y, z = WINDOW.z - T, k = (p[2] - z) / (p[2] - WINDOW.z);   // 内口 → 外口平面的放大率
  const xa = Math.max(x0, p[0] + (x0 - p[0]) * k), xb = Math.min(x1, p[0] + (x1 - p[0]) * k);
  const ya = Math.max(y0, p[1] + (y0 - p[1]) * k), yb = Math.min(y1, p[1] + (y1 - p[1]) * k);
  return xb - xa < 1e-9 || yb - ya < 1e-9 ? null : { xa, xb, ya, yb, z };
}
/** 外口平面上一点 (u, v) 方向的辐亮度（firstHop 的口径逐点版，windowSH 用）：外口平面上 y = p.y 是地平线 */
function radianceAt(p, u, v, { ground, furniture } = {}) {
  if (furniture?.some(b => segmentHits(b, p, [u, v, OUTER_Z]))) return 0;   // 家具挡住：看到的是家具表面，第一遍暗
  if (v >= p[1]) return 1;
  if (!ground) return 0;
  const l = (ground.y - p[1]) / (v - p[1]), g = [p[0] + l * (u - p[0]), p[2] + l * (WINDOW.z - T - p[2])];
  return !insideConvex(ground.plane, g) ? 1 : ground.cover && insideConvex(ground.cover, g) ? 0 : ground.albedo;
}

// ---- L2 球谐：理想探针存的是和 native 同一种表示（三阶 SH，9 个系数），在无限采集精度下的值（gi-opening 设计 §8.4：L2 是算法、所有档都存它，不是精度）
// 基与余弦卷积系数同 three SphericalHarmonics3（getIrradianceAt：0.886227 = π·0.282095 等），所以 E 与 native 读池里 SH 的式子逐项相同
const shBasis = d => { const [x, y, z] = d; return [0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.092548 * x * y, 1.092548 * y * z, 0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y)]; };
const SH_CONV = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];
/** 外口平面上每段的细分数：中点积分的相对误差约 1e−4（探针离外口平面至少 0.2 m，被积函数光滑），远低于判据的 1% 量级 */
const SH_M = 96;
/**
 * 点 p 经窗看到的辐亮度投影到 L2：在外口矩形上按立体角 dω = dA·cosθ/r² 数值积分（矩形的立体角投影没有简单的闭式）。地平线上下各分 SH_M x SH_M 格
 * （地平线以下的那条常常很窄，合在一起分会只剩几行），每格中点的辐亮度按 firstHop 的口径（radianceAt，含家具遮挡）；room 同 firstHop。
 * @param {number[]} p @param {RoomView} [room]
 */
export function windowSH(p, room = {}) {
  const c = new Array(9).fill(0);
  if (p[2] <= 0) return c;
  const w = aperture(p);
  const part = (xa, xb, ya, yb, rad) => {
    if (xb - xa < 1e-9 || yb - ya < 1e-9) return;
    const dx = (xb - xa) / SH_M, dy = (yb - ya) / SH_M;
    for (let i = 0; i < SH_M; i++) for (let j = 0; j < SH_M; j++) {
      const u = xa + (i + 0.5) * dx, v = ya + (j + 0.5) * dy, L = rad(u, v);
      if (!L) continue;
      const q = [u - p[0], v - p[1], OUTER_Z - p[2]], r = Math.hypot(...q), d = q.map(t => t / r);
      const dO = L * dx * dy * Math.abs(d[2]) / (r * r), y = shBasis(d);
      for (let m = 0; m < 9; m++) c[m] += y[m] * dO;
    }
  };
  const sky = (u, v) => radianceAt(p, u, v, room);
  if (w) {
    part(w.xa, w.xb, Math.max(w.ya, p[1]), w.yb, sky);
    if (room.ground) part(w.xa, w.xb, w.ya, Math.min(w.yb, p[1]), sky);
  }
  // 窗洞四壁（firstHop 同口径）：内口投影里、外口矩形以外的条带（左右整高、上下夹在窗宽里），每点按碰到的那面墙在不在覆盖盒里
  const box = room.ground?.box;
  if (box) {
    const [x0, x1] = WINDOW.x, [y0, y1] = WINDOW.y, R = innerOnOuter(p), [ua, ub, va, vb] = [R[0][0], R[1][0], R[0][1], R[2][1]];
    const wall = (u, v) => tunnelRadiance(p, u, v, room);
    part(ua, Math.min(ub, x0), va, vb, wall); part(Math.max(ua, x1), ub, va, vb, wall);
    const xa = Math.max(ua, x0), xb = Math.min(ub, x1);
    part(xa, xb, va, Math.min(vb, y0), wall); part(xa, xb, Math.max(va, y1), vb, wall);
  }
  return c;
}
/** 外口平面上一点 (u, v)（在外口矩形以外、内口投影以内）方向碰到的隧道壁的辐亮度：盒外 反照率、盒内 0；家具挡住 0 */
function tunnelRadiance(p, u, v, { ground, furniture } = {}) {
  if (furniture?.some(b => segmentHits(b, p, [u, v, OUTER_Z]))) return 0;
  const d = [u - p[0], v - p[1], OUTER_Z - p[2]], t0 = (WINDOW.z - p[2]) / d[2];
  let th = Infinity;   // 过内口之后第一个碰到的壁面（参数 t 最小的那个）
  for (const [a, b] of [[0, WINDOW.x[0]], [0, WINDOW.x[1]], [1, WINDOW.y[0]], [1, WINDOW.y[1]]]) { if (!d[a]) continue; const t = (b - p[a]) / d[a]; if (t > t0 && t < th) th = t; }
  return th > 1 ? 0 : inBox(ground.box, p.map((x, k) => x + th * d[k])) ? 0 : ground.albedo;
}
/** outdoorSH 的方向数（Fibonacci 球面，等权）：L2 系数的积分误差约 1e−3，远低于判据的 1% 量级 */
const OUT_DIRS = 8192;
/**
 * 屋外（不在房间里、不在实体里）一点 p 看到的辐亮度投影到 L2，口径同 firstHop / windowSH：沿每个方向找第一个碰到的面——没碰到东西且朝上是天空 1；
 * 碰到房子或家具（solids，不含大地那块）按命中点在不在覆盖盒里给 0 / 反照率（第一遍盒里的 brick 冷，盒外读稳底 L0）；朝下没碰到房子落到地面平面上，
 * 按 roomGround 的规则（盒内 0、盒外反照率、平面外背景 1；不传 ground 时 0）。
 * 为什么要它：屋顶边外的露天探针在 windowSH 里（只算经窗的光）给 0，理想读法里 (1 − f) 那份读露天层的像素就少了真实存在的天光，native / 理想 的比值失真。
 * @param {number[]} p @param {RoomView} room @param {number[][]} solids 房子与家具的盒子 [x0, x1, y0, y1, z0, z1]
 */
export function outdoorSH(p, room, solids) {
  const c = new Array(9).fill(0), g = room.ground, box = g?.box, ga = Math.PI * (3 - Math.sqrt(5)), dw = 4 * Math.PI / OUT_DIRS;
  for (let i = 0; i < OUT_DIRS; i++) {
    const y = 1 - (2 * i + 1) / OUT_DIRS, r = Math.sqrt(1 - y * y), d = [r * Math.cos(ga * i), y, r * Math.sin(ga * i)];
    let t = Infinity;
    for (const b of solids) t = Math.min(t, rayBox(b, p, d));
    let L;
    if (t < Infinity) { const X = p.map((v, k) => v + t * d[k]); L = !g ? 0 : box && inBox(box, X) ? 0 : g.albedo; }
    else if (d[1] >= 0) L = 1;
    else if (!g) L = 0;
    else { const l = (g.y - p[1]) / d[1], q = [p[0] + l * d[0], p[2] + l * d[2]]; L = !insideConvex(g.plane, q) ? 1 : g.cover && insideConvex(g.cover, q) ? 0 : g.albedo; }
    if (!L) continue;
    const Y = shBasis(d);
    for (let m = 0; m < 9; m++) c[m] += Y[m] * L * dw;
  }
  return c;
}
/** 射线 p + t·d（t > 0）进盒子 b 的 t，打不到 Infinity */
function rayBox(b, p, d) {
  let t0 = 1e-9, t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) { if (p[a] < b[a * 2] || p[a] > b[a * 2 + 1]) return Infinity; continue; }
    let u = (b[a * 2] - p[a]) / d[a], v = (b[a * 2 + 1] - p[a]) / d[a]; if (u > v) [u, v] = [v, u];
    t0 = Math.max(t0, u); t1 = Math.min(t1, v);
    if (t0 > t1) return Infinity;
  }
  return t0;
}
/** L2 系数 c 在法线 n 方向的辐照度（同 three getIrradianceAt；负值夹到 0，同 native 读池后的 max(·, 0)） */
export const shIrradiance = (c, n) => { const y = shBasis(n); let e = 0; for (let m = 0; m < 9; m++) e += SH_CONV[m] * c[m] * y[m]; return Math.max(e, 0); };

// ---- 理想探针
/** 探针格（房间坐标）：每轴第一个不大于 lo 的格点，格点在 0.5·s + k·s − shift（native 的格原点偏半个间距，giPool.js GIPool.shift） */
export function latticeOrigin(s, shift = [0, 0, 0]) {
  return [-2.2, -0.2, -0.2].map((lo, a) => { const o = 0.5 * s - shift[a]; return o - s * Math.ceil((o - lo) / s - 1e-9); });
}

/**
 * 理想 brick（一块 n^3 探针）：采自由距离、吸附若干轮（含轴向让开的近似）、分层。返回探针位置与层，以及 readProbeCell 用的 probe 访问器。
 * @param {number} s 间距 @param {{ snap?: boolean, origin?: number[], partition?: number, n?: number, room?: RoomView }} [o] room 同 firstHop（探针 SH 的地面与家具口径；家具也进实体，
 *   探针的自由距离、停用和吸附都看得见它，同 native 采场景）
 */
export async function bakeIdeal(s, { snap = true, origin, partition, n: N = 5, room = {} } = {}) {
  const { makeSnapper } = await import('../../render/giSnap.js');
  const { COVER } = await import('../../render/giCover.js'), { classifyBrick, FREE_DIRS, FREE_N } = await import('../../render/giClassify.js');
  const { probeMaxDist } = await import('../../render/probeGridRead.tsl.js');
  const { RELOCATE_MIN_FRONTFACE } = await import('../../render/probeVisibility.js');
  const o = origin ?? latticeOrigin(s), B = [...roomSolids(partition), ...(room.furniture ?? [])], NP = N * N * N, delta = RELOCATE_MIN_FRONTFACE * s;
  const offsets = new Float32Array(NP * 4), free = new Float32Array(NP * FREE_N), maxDist = Math.fround(probeMaxDist(s * Math.sqrt(3)));
  const idx = p => [p % N, Math.floor(p / (N * N)), Math.floor(p / N) % N];
  const pos = p => { const g = idx(p); return [0, 1, 2].map(a => o[a] + g[a] * s + offsets[p * 4 + a]); };
  const hitBox = (b, c, d) => {
    let t0 = 0, t1 = Infinity;
    for (let a = 0; a < 3; a++) {
      if (Math.abs(d[a]) < 1e-12) { if (c[a] < b[a * 2] || c[a] > b[a * 2 + 1]) return Infinity; continue; }
      let u = (b[a * 2] - c[a]) / d[a], v = (b[a * 2 + 1] - c[a]) / d[a]; if (u > v) [u, v] = [v, u];
      t0 = Math.max(t0, u); t1 = Math.min(t1, v);
    }
    return t1 >= t0 && t1 > 0 && t0 > 1e-9 ? t0 : Infinity;
  };
  const inside = (b, c) => c[0] > b[0] && c[0] < b[1] && c[1] > b[2] && c[1] < b[3] && c[2] > b[4] && c[2] < b[5];
  // 采集：每探针 10 条自由距离射线，实体里的探针停用
  const capture = () => {
    for (let p = 0; p < NP; p++) {
      const c = pos(p);
      offsets[p * 4 + 3] = B.some(b => inside(b, c)) ? COVER.inactive : COVER.open;
      for (let d = 0; d < FREE_N; d++) free[p * FREE_N + d] = Math.min(maxDist, ...B.map(b => hitBox(b, c, FREE_DIRS[d])));
    }
  };
  capture();
  // 挪探针（没做）会处理的：格点离实体不到 δ 的探针，不进吸附的离面检查
  const touching = [...Array(NP).keys()].map(p => nearest(B, pos(p)) < delta);
  const snapper = makeSnapper({ origin: o, s, s0: s, delta, maxDist, maps: MAPS, n: N });
  for (let r = 0; snap && r < 3; r++) {
    const fresh = snapper.round(offsets, free);
    if (!fresh.includes(1)) break;
    // 让开（轴向的近似：挪探针的"离正面太近就让开"在 GPU 上做）+ 重采
    // 让开出覆盖盒就拒绝（同 native 的允许盒，probeVisibility.js relocateNode）：留在吸附位置。理想 brick 一块盖住整个覆盖盒，允许盒就是覆盖盒本身（room.ground.box）
    capture();
    const box = room.ground?.box;
    for (let p = 0; p < NP; p++) if (fresh[p]) {
      const was = [0, 1, 2].map(a => offsets[p * 4 + a]);
      for (const d of [0, 4, 2, 6, 8, 9]) {
        const t = free[p * FREE_N + d];
        if (t < delta) for (let a = 0; a < 3; a++) offsets[p * 4 + a] -= FREE_DIRS[d][a] * (delta - t);
      }
      if (box && !inBox(box, pos(p))) for (let a = 0; a < 3; a++) offsets[p * 4 + a] = was[a];
    }
    capture();
  }
  const layers = classifyBrick(offsets, o, s, s, MAPS, N, { dist: free, maxDist }, snap ? snapper.snapped : null);
  const tiedSides = [];
  if (partition !== undefined) for (let p = 0; p < NP; p++) if (snapper.snapped[p] && Math.abs(idx(p)[2] * s + o[2] - partition) < s) tiedSides.push(pos(p)[2]);
  const at = g => g[0] + g[2] * N + g[1] * N * N;
  /** readProbeCell 的探针访问器：实际位置、层、E。E 是探针处经窗辐亮度的 L2 投影（native 存的同一种表示）在法线方向的辐照度，不是精确 E：
   *  L2 截断是表示本身的误差，各档都有，不该算进"机制"（gi-opening 设计 §8.4）。系数按探针缓存（位置在 bake 之后不再变） */
  const sh = new Map();
  // 房里的探针只看得见经窗的光（windowSH 闭式），屋外的（露天层、窗洞里）四面八方都看得见（outdoorSH）
  const houseSolids = B.slice(1), shAt = q => inRoom(q) ? windowSH(q, room) : outdoorSH(q, room, houseSolids);
  const probe = g => { const p = at(g), w = offsets[p * 4 + 3], c = () => sh.get(p) ?? sh.set(p, shAt(pos(p))).get(p);
    return { at: pos(p), covered: w === COVER.covered, eave: w === COVER.eave, inactive: w === COVER.inactive, E: dir => shIrradiance(c(), dir) }; };
  return { s, n: N, origin: o, room, offsets, free, pos, probe, snap: snapper, layers, tiedSides, touching, useSnap: snap, solids: B, delta };
}

/**
 * 理想读法：一个表面点（房间坐标 P0、法线 n）经 readProbeCell 读出的辐照度。f 按解析分层图（纹素 s/4、中心对齐探针格）的 coverShareAt 算。
 * read = 'R'（着色器的读法：选格、三线性用 readPointAt 离面 δ 的点，推开点 P 只给 Chebyshev）| 'surface'（读点在表面上）| 'push'（推开点 P = biasedPoint 同管选格与三线性，视线朝 cam；
 * 旧读法，只作对照）。没吸附过的 brick 探针在格点上，面坐标 alpha 就是格权重。
 * @returns {Promise<{ E: number, r: any }>}
 */
export async function readIdeal(g, P0, n, { read = 'R', cam = CAMS.high } = {}) {
  const { readProbeCell, readPointAt } = await import('../../render/probeGridRead.tsl.js');
  const { coverShareAt } = await import('../../render/giCoverRead.js');
  const s = g.s, vl = Math.hypot(...cam.map((v, a) => v - P0[a])), V = cam.map((v, a) => (v - P0[a]) / vl);
  const push = P0.map((v, a) => v + (0.2 * n[a] + 0.8 * V[a]) * 0.225 * s);
  const P = read === 'surface' ? P0 : push, R = read === 'R' ? readPointAt(P0, n, g.delta) : P;
  const texel = s / 4, share = coverShareAt(MAPS, P0.map((v, a) => v + n[a] * texel), n, texel, [g.origin[0] - texel / 2, g.origin[2] - texel / 2]);
  const r = readProbeCell({ origin: g.origin, s, n: g.n, probe: g.probe }, R, P, P0, n, n, share);
  return { E: r.irr, r };
}

/** 一个区域的像素上 读数之和 / 真值之和（同 gi-room-check 的 L/pt 口径） @param {number[][]} px 像素夹具一个区域的行 */
export async function pixelRatio(g, px, opts) {
  let r = 0, t = 0;
  for (const [cam, , x, y, z, nx, ny, nz] of px) {
    const P0 = [x, y, z], n = [nx, ny, nz], { E } = await readIdeal(g, P0, n, { ...opts, cam: CAMS[cam] });
    if (!Number.isFinite(E)) continue;
    r += E; t += firstHop(P0, n, g.room);
  }
  return t > 0 ? r / t : NaN;
}
