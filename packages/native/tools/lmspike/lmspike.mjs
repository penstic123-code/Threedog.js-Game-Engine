#!/usr/bin/env node
// 光照贴图烘焙器第 0 步测量 spike（docs/plans/native/2026-12-09-lightmap-baker-design.md §9 第 0 条）：不是引擎 API，只为量出
// 纹素模式路径追踪的速度（Gray/s、一页耗时）和准确度（白炉解析值、对 Cycles bake），把设计里的"耗时：待测"换成实测数字。
//   node tools/lmspike/lmspike.mjs --scene furnace|room [--res 1024] [--spp 64] [--out dir]
//     furnace：封闭盒（内 4 x 2.5 x 6 m），墙反照率 0.8、均匀自发光 Le = 1、只漫反射：内表面辐照 = π·Le/(1−ρ) = 15.708（设计 §8 第 1a 项）
//     room：gi-room 夹具的盒子房（反照率 0.5、只漫反射、天空辐亮度 1、无太阳），写 uv 几何给 Cycles（tools/ptcheck/room_cycles.py bake）
//   node tools/lmspike/lmspike.mjs --compare <cyclesDir> [--out dir]   读 room 的结果与 Cycles bake，打印 20 个纹素与区域的比值
// 做法照设计：房间每块的几何在单位矩阵临时网格上用 three unwrapUVs 展开（这里为了一页量满，所有块装进同一张图集），G-buffer 用 CPU 光栅
// （纹素中心在三角形内取该点；中心在三角形外但纹素压到三角形的，取最近的三角形内点——设计 §3.4 的"最近三角形内点"），
// 积分走 src/pathtrace.js 的 tsl_ptTexel（与参考图同一个 _ptRadianceParts）。
// shortcut: G-buffer 只取纹素中心、不每遍抖动（设计 §3.4 的 Halton 抖动），量的是均值与速度，边缘纹素的抗锯齿到第 4 步按设计做
import '../../src/register.js';
import { exposureToEv100 } from '../../../engine/render/units.js';
import { optionReader } from '../../src/cliOpt.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const args = process.argv.slice(2), opt = optionReader(args);
const OUT = resolve(opt('--out') ?? resolve(import.meta.dirname, '../../out/lmspike'));
mkdirSync(OUT, { recursive: true });
const f32 = f => { const b = readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };

// 房间坐标的区域（与 gi-room-check 的区域同义）：设计 §8 第 3 项要先量墙角 / 桌下 / 后墙
function regionOf(p, n) {
  const floor = n[1] > 0.9 && Math.abs(p[1]) < 0.02 && Math.abs(p[0]) < 2 && p[2] > 0 && p[2] < 6;
  if (floor && p[0] > 1.85 && p[2] > 5.85) return 'floor corner (0.15 m)';
  if (floor && Math.abs(p[0]) < 0.45 && p[2] > 2.75 && p[2] < 3.25) return 'floor under table';
  if (floor && p[0] > 0.8 && p[0] < 1.3 && p[2] > 2.75 && p[2] < 3.25) return 'floor beside table';
  if (floor && p[0] > 0.8 && p[0] < 1.7) return `floor z${Math.floor(p[2])}-${Math.floor(p[2]) + 1}`;
  if (n[2] < -0.9 && p[2] > 5.95 && p[2] < 6.05 && p[1] > 0.5 && p[1] < 2 && Math.abs(p[0]) < 2) return 'back wall';
  if (n[1] < -0.9 && Math.abs(p[1] - 2.5) < 0.02 && Math.abs(p[0]) < 2 && p[2] > 0 && p[2] < 6) return `ceiling z${Math.floor(p[2] / 2) * 2}-${Math.floor(p[2] / 2) * 2 + 2}`;
  return null;
}
const inside = p => Math.abs(p[0]) < 1.99 && p[1] > 0.01 - 0.02 && p[1] < 2.51 && p[2] > -0.01 && p[2] < 6.01;
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

if (opt('--compare')) { compare(resolve(opt('--compare'))); process.exit(0); }

const SCENE = opt('--scene') ?? 'room', RES = Number(opt('--res') ?? 1024), SPP = Number(opt('--spp') ?? 64);
if (!['furnace', 'room'].includes(SCENE)) throw new Error(`lmspike: --scene ${SCENE}`);

const THREE = await import('three/webgpu');
const { unwrapUVs } = await import('three/addons/utils/unwrapUVs.js');
const { createEngine } = await import('../../src/engine.js');
const { createTexelTracer } = await import('../../src/pathtrace.js');
const engine = createEngine({ title: `lmspike ${SCENE}`, name: 'lmspike', width: 64, height: 64, headless: true, lights: false, quality: { preset: 'low', rt: true, exposure: { ev100: exposureToEv100(1) } }, assets: { root: dirname(dirname(import.meta.dirname)), cacheDir: resolve(import.meta.dirname, '../../out/lucent-cache') } });
engine.gfx.gi.set({ auto: false });
await engine.start();
const scene = engine.scene;
scene.userData.ptDiffuseOnly = true;   // 只漫反射：解析值与 Cycles Diffuse BSDF 都没有镜面瓣

// ---- 场景：与 gi-room-check / room_cycles.py 同一组盒子
const ALBEDO = SCENE === 'furnace' ? 0.8 : 0.5;
const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO), roughness: 1, metalness: 0 });
if (SCENE === 'furnace') mat.emissive = new THREE.Color(1, 1, 1);
const room = new THREE.Group();
const boxes = [];
const box = (x0, x1, y0, y1, z0, z1) => { const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat); m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2); m.castShadow = m.receiveShadow = true; m.name = `box${boxes.length}`; room.add(m); boxes.push({ mesh: m, dims: [x0, x1, y0, y1, z0, z1] }); return m; };
const T = 0.2;
box(-2 - T, 2 + T, -T, 0, -T, 6 + T); box(-2 - T, 2 + T, 2.5, 2.5 + T, -T, 6 + T);
box(-2 - T, -2, 0, 2.5, -T, 6 + T); box(2, 2 + T, 0, 2.5, -T, 6 + T); box(-2, 2, 0, 2.5, 6, 6 + T);
if (SCENE === 'furnace') box(-2, 2, 0, 2.5, -T, 0);   // 封闭：前墙不开窗
else {
  box(-2, -1, 0, 2.5, -T, 0); box(1, 2, 0, 2.5, -T, 0); box(-1, 1, 0, 0.9, -T, 0); box(-1, 1, 2.1, 2.5, -T, 0);
  box(-0.6, 0.6, 0.70, 0.75, 2.6, 3.4);
  for (const [x, z] of [[-0.55, 2.65], [0.55, 2.65], [-0.55, 3.35], [0.55, 3.35]]) box(x - 0.03, x + 0.03, 0, 0.70, z - 0.03, z + 0.03);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(190, 190).rotateX(-Math.PI / 2), mat);
  ground.position.y = -0.1; ground.receiveShadow = true;
  scene.add(ground);
}
scene.add(room);
scene.background = new THREE.Color(SCENE === 'furnace' ? 0 : 1, SCENE === 'furnace' ? 0 : 1, SCENE === 'furnace' ? 0 : 1);
room.updateMatrixWorld(true);

// ---- 展开：每块的几何挂在单位矩阵的临时网格上（不进场景），一起装进一张 RES 的图集，展开后的新几何换回真网格
const tmpRoot = new THREE.Group();
const temps = boxes.map(b => { const t = new THREE.Mesh(b.mesh.geometry); tmpRoot.add(t); return t; });
const t0 = performance.now();
const atlas = unwrapUVs(tmpRoot, { attribute: 'uv1', mode: 'lightmap', resolution: RES, padding: 4 });
if (!atlas) throw new Error('lmspike: unwrapUVs could not fit the charts');
const unwrapMs = performance.now() - t0;
boxes.forEach((b, i) => { b.mesh.geometry = temps[i].geometry; });
console.log(`unwrap ${unwrapMs.toFixed(0)} ms, ${atlas.charts.length} charts, ${atlas.texelsPerUnit.toFixed(1)} texels/m, warnings ${JSON.stringify(atlas.warnings)}`);

// ---- G-buffer（CPU 光栅）：每纹素 [位置, 有效], [几何法线, 网格号]；row 0 = v 0（与 Blender 图像的行序相同）
const N = RES * RES, gbuf = new Float32Array(N * 8), dist = new Float32Array(N).fill(Infinity);
const va = new THREE.Vector3(), vb = new THREE.Vector3(), vc = new THREE.Vector3(), nrm = new THREE.Vector3();
function writeTexel(i, w0, w1, w2, d, meshId) {
  if (d >= dist[i]) return;
  dist[i] = d;
  gbuf[i * 8] = va.x * w0 + vb.x * w1 + vc.x * w2; gbuf[i * 8 + 1] = va.y * w0 + vb.y * w1 + vc.y * w2; gbuf[i * 8 + 2] = va.z * w0 + vb.z * w1 + vc.z * w2; gbuf[i * 8 + 3] = 1;
  gbuf[i * 8 + 4] = nrm.x; gbuf[i * 8 + 5] = nrm.y; gbuf[i * 8 + 6] = nrm.z; gbuf[i * 8 + 7] = meshId;
}
// 2D 点到三角形的最近点（重心坐标）：中心在三角形外的边缘纹素用它
function closestBary(px, py, ax, ay, bx, by, cx, cy) {
  const bary = (qx, qy) => { const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy); const w0 = ((by - cy) * (qx - cx) + (cx - bx) * (qy - cy)) / d; const w1 = ((cy - ay) * (qx - cx) + (ax - cx) * (qy - cy)) / d; return [w0, w1, 1 - w0 - w1]; };
  const w = bary(px, py);
  if (w[0] >= 0 && w[1] >= 0 && w[2] >= 0) return { w, d: 0 };
  let best = null;
  for (const [sx, sy, ex, ey] of [[ax, ay, bx, by], [bx, by, cx, cy], [cx, cy, ax, ay]]) {
    const dx = ex - sx, dy = ey - sy, t = Math.max(0, Math.min(1, ((px - sx) * dx + (py - sy) * dy) / (dx * dx + dy * dy || 1)));
    const qx = sx + dx * t, qy = sy + dy * t, d = Math.hypot(px - qx, py - qy);
    if (!best || d < best.d) best = { w: bary(qx, qy), d };
  }
  return best;
}
boxes.forEach((b, meshId) => {
  const g = b.mesh.geometry, pos = g.attributes.position, uv = g.attributes.uv1, idx = g.index, mw = b.mesh.matrixWorld;
  const tri = idx ? idx.count / 3 : pos.count / 3;
  for (let t = 0; t < tri; t++) {
    const [i0, i1, i2] = [0, 1, 2].map(k => idx ? idx.getX(t * 3 + k) : t * 3 + k);
    va.fromBufferAttribute(pos, i0).applyMatrix4(mw); vb.fromBufferAttribute(pos, i1).applyMatrix4(mw); vc.fromBufferAttribute(pos, i2).applyMatrix4(mw);
    nrm.subVectors(vb, va).cross(vc.clone().sub(va)).normalize();
    const ax = uv.getX(i0) * RES, ay = uv.getY(i0) * RES, bx = uv.getX(i1) * RES, by = uv.getY(i1) * RES, cx = uv.getX(i2) * RES, cy = uv.getY(i2) * RES;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)) - 1), x1 = Math.min(RES - 1, Math.ceil(Math.max(ax, bx, cx)) + 1);
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)) - 1), y1 = Math.min(RES - 1, Math.ceil(Math.max(ay, by, cy)) + 1);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const c = closestBary(x + 0.5, y + 0.5, ax, ay, bx, by, cx, cy);
      if (c.d <= Math.SQRT1_2) writeTexel(y * RES + x, c.w[0], c.w[1], c.w[2], c.d, meshId);   // 纹素方块压到三角形（中心距 ≤ 半对角线）才算这个三角形的
    }
  }
});
let valid = 0; for (let i = 0; i < N; i++) valid += gbuf[i * 8 + 3] > 0.5;
console.log(`gbuffer ${RES}^2: ${valid} valid texels (${(100 * valid / N).toFixed(1)} %)`);

// ---- 积分：先 1 遍编译管线，再计时 SPP 遍（含回读）
await createTexelTracer(engine.renderer, scene, { gbuffer: gbuf }).render(1);
const tracer = createTexelTracer(engine.renderer, scene, { gbuffer: gbuf });
const t1 = performance.now();
const r = await tracer.render(SPP);
const sec = (performance.now() - t1) / 1000;
const paths = valid * SPP;
const timing = { res: RES, spp: SPP, validTexels: valid, seconds: sec, grays: r.rays / sec / 1e9, raysPerPath: r.rays / paths, mpathsPerSec: paths / sec / 1e6 };
// 一页的耗时按"路径数 / 实测路径速度"外推（同一场景、同一占用率；路径长度随场景反照率变，写明是这间房的）
for (const s of [128, 512, 2048]) timing[`page1024_spp${s}_s`] = (1024 * 1024 * valid / N) * s / (paths / sec);
console.log('timing', JSON.stringify(timing));

// ---- 结果：总辐照（三层之和）、背面份额、区域均值
const E = new Float32Array(N * 3);
for (let i = 0; i < N * 3; i++) E[i] = r.sun[i] + r.sky[i] + r.local[i];
const res = { scene: SCENE, timing, regions: {}, layers: {} };
const inner = [];
for (let i = 0; i < N; i++) {
  if (gbuf[i * 8 + 3] < 0.5 || r.back[i] > 0.1) continue;   // 背面份额 > 10%：纹素在实体里面（设计 §3.4），不算
  const p = [gbuf[i * 8], gbuf[i * 8 + 1], gbuf[i * 8 + 2]], n = [gbuf[i * 8 + 4], gbuf[i * 8 + 5], gbuf[i * 8 + 6]];
  if (inside(p)) inner.push(i);
  const reg = regionOf(p, n);
  if (reg) { (res.regions[reg] ||= { n: 0, sum: 0 }); res.regions[reg].n++; res.regions[reg].sum += lum(E, i * 3); }
}
for (const k in res.regions) res.regions[k] = { n: res.regions[k].n, E: res.regions[k].sum / res.regions[k].n };
const meanOf = (arr, ids) => ids.reduce((a, i) => a + lum(arr, i * 3), 0) / ids.length;
res.layers = { sun: meanOf(r.sun, inner), sky: meanOf(r.sky, inner), local: meanOf(r.local, inner), total: meanOf(E, inner), innerTexels: inner.length };
let backTexels = 0; for (let i = 0; i < N; i++) if (gbuf[i * 8 + 3] > 0.5 && r.back[i] > 0.1) backTexels++;
res.invalidTexels = backTexels;
if (SCENE === 'furnace') {
  const want = Math.PI * 1 / (1 - ALBEDO);
  const vals = inner.map(i => lum(E, i * 3));
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
  res.furnace = { want, mean, bias: mean / want - 1, texelSd: sd / mean };
  console.log(`furnace: mean E ${mean.toFixed(4)} want ${want.toFixed(4)} (bias ${(100 * res.furnace.bias).toFixed(2)} %), per-texel sd ${(100 * sd / mean).toFixed(1)} % at ${SPP} spp`);
}
console.log('layers (inside the room)', JSON.stringify(res.layers), 'invalid (back-face) texels', backTexels);
console.log('regions', JSON.stringify(res.regions));
writeFileSync(resolve(OUT, `${SCENE}.json`), JSON.stringify(res, null, 1));
writeFileSync(resolve(OUT, `${SCENE}-E.bin`), Buffer.from(E.buffer));
writeFileSync(resolve(OUT, `${SCENE}-gbuf.bin`), Buffer.from(gbuf.buffer));
writeFileSync(resolve(OUT, `${SCENE}-back.bin`), Buffer.from(r.back.buffer));
// Cycles 用的几何：每块世界坐标顶点 + uv1 + 索引（room_cycles.py bake 读它，烘到同一张 RES 图集上）
if (SCENE === 'room') {
  const meshes = boxes.map(b => {
    const g = b.mesh.geometry, p = g.attributes.position, uv = g.attributes.uv1, v = new THREE.Vector3(), P = [], U = [];
    for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(b.mesh.matrixWorld); P.push(+v.x.toFixed(6), +v.y.toFixed(6), +v.z.toFixed(6)); U.push(uv.getX(i), uv.getY(i)); }
    return { name: b.mesh.name, position: P, uv1: U, index: g.index ? Array.from(g.index.array) : null };
  });
  writeFileSync(resolve(OUT, 'room-uv.json'), JSON.stringify({ res: RES, meshes }));
}
await engine.stop?.();
process.exit(0);

// ---- 对 Cycles：20 个房内纹素（5x5 邻域全有效、不在实体里，按固定种子挑）与区域均值
function compare(cdir) {
  const room = JSON.parse(readFileSync(resolve(OUT, 'room.json'), 'utf8'));
  const RES = room.timing.res, N = RES * RES;
  const E = f32(resolve(OUT, 'room-E.bin')), g = f32(resolve(OUT, 'room-gbuf.bin')), back = f32(resolve(OUT, 'room-back.bin'));
  const cyc = f32(resolve(cdir, 'bake.bin'));   // RGBA float，Diffuse 光（不含颜色）= E / π
  const C = i => Math.PI * (0.2126 * cyc[i * 4] + 0.7152 * cyc[i * 4 + 1] + 0.0722 * cyc[i * 4 + 2]);
  const ok = i => g[i * 8 + 3] > 0.5 && back[i] <= 0.1;
  const core = i => { const x = i % RES, y = (i / RES) | 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const j = (y + dy) * RES + x + dx; if (x + dx < 0 || x + dx >= RES || y + dy < 0 || y + dy >= RES || !ok(j) || g[j * 8 + 7] !== g[i * 8 + 7]) return false; } return true; };
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
  const picks = [];
  for (let tries = 0; picks.length < 20 && tries < 1e6; tries++) {
    const i = Math.floor(rnd() * N);
    if (!core(i) || !inside([g[i * 8], g[i * 8 + 1], g[i * 8 + 2]])) continue;
    picks.push(i);
  }
  // 单纹素的比值里有两边的噪点（天空只从一扇窗进来，余弦采样方差大）；5x5 同块均值把噪点压到 1/5，留下的是偏差
  const box5 = (f, i) => { let a = 0; const x = i % RES, y = (i / RES) | 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) a += f((y + dy) * RES + x + dx); return a / 25; };
  console.log('texel           position              normal        E(pt)    E(Cycles)  ratio   5x5 ratio');
  let lo = Infinity, hi = 0, lo5 = Infinity, hi5 = 0;
  for (const i of picks) {
    const ratio = lum(E, i * 3) / C(i), r5 = box5(j => lum(E, j * 3), i) / box5(C, i);
    lo = Math.min(lo, ratio); hi = Math.max(hi, ratio); lo5 = Math.min(lo5, r5); hi5 = Math.max(hi5, r5);
    console.log(`${String(i).padStart(8)}  ${[0, 1, 2].map(k => g[i * 8 + k].toFixed(2).padStart(6)).join(' ')}  ${[4, 5, 6].map(k => g[i * 8 + k].toFixed(0).padStart(3)).join(' ')}  ${lum(E, i * 3).toFixed(4).padStart(8)}  ${C(i).toFixed(4).padStart(8)}  ${ratio.toFixed(3)}   ${r5.toFixed(3)}`);
  }
  console.log(`20 texels: ratio ${lo.toFixed(3)} .. ${hi.toFixed(3)}, 5x5 means ${lo5.toFixed(3)} .. ${hi5.toFixed(3)} (design 8.2 line 0.97-1.03)`);
  const reg = {};
  for (let i = 0; i < N; i++) {
    if (!ok(i)) continue;
    const name = regionOf([g[i * 8], g[i * 8 + 1], g[i * 8 + 2]], [g[i * 8 + 4], g[i * 8 + 5], g[i * 8 + 6]]);
    if (!name) continue;
    (reg[name] ||= { n: 0, pt: 0, cy: 0 }); reg[name].n++; reg[name].pt += lum(E, i * 3); reg[name].cy += C(i);
  }
  for (const [k, v] of Object.entries(reg).sort()) console.log(`${k.padEnd(24)} n ${String(v.n).padStart(6)}  E(pt) ${(v.pt / v.n).toFixed(4)}  E(Cycles) ${(v.cy / v.n).toFixed(4)}  ratio ${(v.pt / v.cy).toFixed(3)}`);
}
