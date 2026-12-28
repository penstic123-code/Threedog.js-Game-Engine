#!/usr/bin/env node
// 光照贴图目录（engine/render/lightmap.js）在 native 上读同一份夹具（engine/public/fixtures/lightmap/quads，CPU 解析值生成，网页端 tests/specs/lightmap.mjs 读同一份）：
// 页池合成后按页读、批合并后每件读自己的页。逐像素对夹具自己的算式：均值 ≤ 1/255、99 分位 ≤ 3/255（设计 §8 第 8 项），带符号均值（读数 − 解析值，
// 各像素三通道平均）绝对值 ≤ 0.3/255：池格式（high 档在能渲染 RG11B10 的设备上就是 RG11B10）若向一边舍入，会在这里显出来，绝对值均值看不出；
// 合批数与烘前一致（第 11 项）。没有默认灯（picture: false），画面只剩贴图光。
//   node examples/lightmap-fixture-check.mjs
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { QUADS, quadGeometry, ALBEDO, pixel } = await import('../../engine/tests/fixtures/lightmap/scene.mjs');
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../engine/public/fixtures/lightmap/quads/');
const [W, H] = [288, 144];
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };

async function run(withMap) {
  const engine = createEngine({ tools: true, title: 'lightmap-fixture', name: 'lightmap-fixture-check', width: W, height: H, headless: true, picture: false, batching: { minCount: 4 },
    lightmap: withMap ? DIR : false, quality: { preset: 'low', rt: false, exposure: { ev100: exposureToEv100(1) } } });
  const geometry = quadGeometry(THREE), material = new THREE.MeshLambertMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO) });
  for (const q of QUADS) {
    const m = new THREE.Mesh(geometry, material); m.name = q.name; m.position.set(q.x, 0, q.z); m.userData.static = true; m.userData.batch = true; engine.add(m);
  }
  const cam = engine.camera;
  cam.position.set(0, 7, 1.25); cam.up.set(0, 0, -1); cam.near = 0.1; cam.far = 100; cam.fov = 45; cam.aspect = W / H; cam.updateProjectionMatrix(); cam.lookAt(0, 0, 1.25); cam.updateMatrixWorld();
  await engine.start();
  await engine._lightmap?.whenReady;
  // 逐像素线比的是读 mip 0 的 high 档；low 预设会把这个精度点带到 low（mip 1），那一档的夹具 chart 只有 1 纹素外圈、读 mip 1 时边上混进空纹素，
  // 本来就过不了这条线（设计第 6 步限制 ⑦），low 档由 lightmap-day-check 与浏览器 lightmap 项验
  if (withMap) { engine.mod.get('gfx.lightmap').setBase('high'); await engine._lightmap._drain(); }
  const q = engine.quality; q.linearView(true);
  for (let f = 0; f < 16; f++) await engine.dev.step(1 / 60);
  const img = await q.readLinear(); q.linearView(false);
  const stats = engine.gfx.batching.stats, lm = engine.describe().render.lightmap;
  const out = { img, batches: stats.batches, instances: stats.instances, lm };
  await engine.dispose?.();
  return out;
}

const plain = await run(false), baked = await run(true);
// 每个像素中心射线与 y = 0 的交点，落在某块 quad 内（离边 8 cm 以上（边上一两个像素被抗锯齿混了背景））才比
const cam = new THREE.PerspectiveCamera(45, W / H, 0.1, 100); cam.position.set(0, 7, 1.25); cam.up.set(0, 0, -1); cam.lookAt(0, 0, 1.25); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
let signedSum = 0;
const d = [], ray = new THREE.Ray(), p = new THREE.Vector3(), plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  p.set((i + 0.5) / W * 2 - 1, 1 - (j + 0.5) / H * 2, 0.5).unproject(cam);
  ray.origin.copy(cam.position); ray.direction.copy(p).sub(cam.position).normalize();
  const hit = ray.intersectPlane(plane, new THREE.Vector3()); if (!hit) continue;
  const q = QUADS.find(q => Math.abs(hit.x - q.x) < 0.42 && Math.abs(hit.z - q.z) < 0.42); if (!q) continue;
  const e = pixel(hit.x, hit.z, q.page), o = (j * W + i) * 4;
  d.push(Math.max(...[0, 1, 2].map(c => Math.abs(baked.img.data[o + c] - e[c]))) * 255);
  for (let c = 0; c < 3; c++) signedSum += (baked.img.data[o + c] - e[c]) * 255 / 3;
}
d.sort((a, b) => a - b);
const mean = d.reduce((s, v) => s + v, 0) / d.length, p99 = d[Math.floor(d.length * 0.99)], signed = signedSum / d.length;
console.log(`pixels ${d.length}, mean ${mean.toFixed(3)}/255, p99 ${p99.toFixed(3)}/255, max ${d[d.length - 1].toFixed(3)}/255, signed mean ${signed.toFixed(3)}/255, pool ${baked.lm?.format}`);
check(d.length > 1000, `covered pixels: ${d.length}`);
check(mean <= 1 && p99 <= 3, `against the analytic light: mean ${mean.toFixed(2)} (line 1), p99 ${p99.toFixed(2)} (line 3), in 1/255`);
check(baked.lm?.format === 'rg11b10' && Math.abs(signed) <= 0.3, `no bias to one side on the high level's pool (${baked.lm?.format}, RG11B10 on this device): signed mean ${signed.toFixed(3)}/255 (line +-0.3)`);
check(baked.lm?.loaded === 2 && baked.lm.meshes === 11 && baked.lm.fallback === 0, `describe().render.lightmap: ${JSON.stringify(baked.lm && { loaded: baked.lm.loaded, meshes: baked.lm.meshes, fallback: baked.lm.fallback, content: baked.lm.content, format: baked.lm.format, mip: baked.lm.mip })}`);
check(baked.batches === plain.batches && baked.instances === plain.instances && baked.instances === 11, `batches ${baked.batches} / instances ${baked.instances} with the bake, ${plain.batches} / ${plain.instances} without`);
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
