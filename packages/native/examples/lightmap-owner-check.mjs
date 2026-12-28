#!/usr/bin/env node
// 光照贴图的"间接光拥有者"规则（engine/render/fx/patchNodes.tsl.js 的 indirect-owner 补丁，烘焙器设计 §7.1、§8 第 7 项）：
// 有 material.lightMap 的材质，间接漫反射只来自贴图——半球光、环境光、环境图、LightProbe、GI 体积、GTAO、aoMap 都不该再改变它；光追一路贴图不读。
//   node examples/lightmap-owner-check.mjs --path raster   low 档无光追：每种替身 / 遮蔽开关前后，贴图地板像素变化 ≤ 1%，同一材质不带贴图的对照地板必须变（证明开关真起作用）
//   node examples/lightmap-owner-check.mjs --path rays     光追：gateGI 0（不要间接光）时贴图地板 = 0（贴图没漏进来）；gateGI 1 时贴图地板与对照地板同亮（±5%，rtGI 噪点）
// 三块 2 x 2 m 的地板：L = Lambert 0.5 + 贴图（常数 E = 2），R = 同样的 Lambert 不带贴图，S = Standard（粗糙 1）+ 同一贴图。相机正上方往下看，读曝光 1 的线性帧。
import '../src/register.js';
import { runFrames } from '../src/scripted.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { optionReader } from '../src/cliOpt.js';
import { dirname, resolve } from 'node:path';

const opt = optionReader(process.argv.slice(2)), PATH = opt('--path') ?? 'raster';
if (!['raster', 'rays'].includes(PATH)) throw new Error(`lightmap-owner-check: --path ${PATH}`);
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { getRTUniforms } = await import('../src/rtNodes.js');
const [W, H] = [256, 128];
const engine = createEngine({ brickGi: PATH === 'raster', title: `lightmap-owner ${PATH}`, name: 'lightmap-owner-check', width: W, height: H, headless: true, lights: false, quality: { preset: 'low', ddgi: false, upscaler: 'off', rt: PATH === 'rays', exposure: { ev100: exposureToEv100(1) } }, assets: { root: dirname(import.meta.dirname), cacheDir: resolve(import.meta.dirname, '../out/room-cache') } });
engine.gfx.gi.set({ auto: false });   // 自动铺的 brick 会给对照地板加光，变量只留下面一项一项开的
await engine.start();
if (PATH === 'rays' && engine.quality.caps.path !== 'rays') {
  await engine.dispose();
  console.log('SKIP ray path unavailable');
  process.exit(0);
}
const scene = engine.scene, cam = engine.camera;
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };

const E = 2;
const lightMap = new THREE.DataTexture(new Float32Array(4 * 4 * 4).fill(E), 4, 4, THREE.RGBAFormat, THREE.FloatType);
lightMap.channel = 1; lightMap.needsUpdate = true;
const plane = (x, mat) => {
  const g = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  g.setAttribute('uv1', g.attributes.uv.clone());
  const m = new THREE.Mesh(g, mat); m.position.x = x; m.receiveShadow = true; scene.add(m); return m;
};
const L = plane(-2.5, new THREE.MeshLambertMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), lightMap }));
const R = plane(0, new THREE.MeshLambertMaterial({ color: new THREE.Color(0.5, 0.5, 0.5) }));
const S = plane(2.5, new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0, lightMap }));
cam.position.set(0, 5.5, 0); cam.up.set(0, 0, -1); cam.near = 0.1; cam.far = 100; cam.fov = 60; cam.updateProjectionMatrix(); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
const rtu = getRTUniforms();
for (let f = 0; f < 8; f++) await runFrames(engine, 1);   // the quality pipeline is built on the first frames (linearView needs it)

// 一块地板中间 0.6 m 见方的平均亮度（offset：区域中心从地板中心挪开，GTAO 那项量贴着方块的一条）
async function frame() {
  const q = engine.quality;
  q.linearView(true);
  for (let f = 0; f < (PATH === 'rays' ? 64 : 16); f++) await runFrames(engine, 1);
  const img = await q.readLinear();
  q.linearView(false);
  return img;
}
function region(img, mesh, dz = 0) {
  const v = new THREE.Vector3(), lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (const [ox, oz] of [[-0.3, -0.3], [0.3, 0.3]]) {
    v.set(mesh.position.x + ox, 0, oz + dz).project(cam);
    const px = (v.x + 1) / 2 * img.width, py = (1 - v.y) / 2 * img.height;
    lo[0] = Math.min(lo[0], px); lo[1] = Math.min(lo[1], py); hi[0] = Math.max(hi[0], px); hi[1] = Math.max(hi[1], py);
  }
  let sum = 0, n = 0;
  for (let y = Math.ceil(lo[1]); y < hi[1]; y++) for (let x = Math.ceil(lo[0]); x < hi[0]; x++) { const i = (y * img.width + x) * 4; sum += 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]; n++; }
  if (!n || !Number.isFinite(sum)) throw Error('invalid lightmap probe region');
  return sum / n;
}
const read = async (dz = 0) => { const img = await frame(); return { L: region(img, L, dz), R: region(img, R, dz), S: region(img, S, dz) }; };
const uniformEnv = () => { const t = new THREE.DataTexture(new Float32Array(4 * 4 * 2).fill(1), 4, 2, THREE.RGBAFormat, THREE.FloatType); t.mapping = THREE.EquirectangularReflectionMapping; t.needsUpdate = true; return t; };

if (PATH === 'raster') {
  const base = await read();
  // 贴图辐照 E 照一个 Lambert 0.5 面：L = E · ρ / π
  check(Math.abs(base.L / (E * 0.5 / Math.PI) - 1) < 0.02, `base: lightmapped Lambert reads E·ρ/π (${base.L.toFixed(4)} against ${(E * 0.5 / Math.PI).toFixed(4)})`);
  const lm = engine.describe().render.lightmap;
  check(lm?.receivers === 2 && lm.onRayPath === false && lm.content === 'unknown', `describe().render.lightmap: ${JSON.stringify(lm && { receivers: lm.receivers, onRayPath: lm.onRayPath, content: lm.content })}`);
  /** one stand-in: on() adds it, the frame is read, off() takes it away; L and S must not move, R must (the stand-in really lights a plain material) */
  const variant = async (name, on, off, { spec = true, dz = 0, from = base } = {}) => {
    on(); const v = await read(dz); off();
    const dL = v.L / from.L - 1, dS = v.S / from.S - 1, dR = Math.abs(v.R - from.R) / base.L;
    check(Math.abs(dL) <= 0.01, `${name}: lightmapped Lambert ${(100 * dL).toFixed(2)} % (line 1 %)`);
    if (spec) check(Math.abs(dS) <= 0.01, `${name}: lightmapped Standard ${(100 * dS).toFixed(2)} % (line 1 %)`);
    check(dR > 0.02, `${name}: the plain floor changes by ${(100 * dR).toFixed(1)} % of the lightmapped one (the switch really lights a plain material)`);
    return v;
  };
  const hemi = new THREE.HemisphereLight(0xffffff, 0x808080, 0.95);
  await variant('hemisphere 0.95', () => scene.add(hemi), () => hemi.removeFromParent());
  const amb = new THREE.AmbientLight(0xffffff, 1);
  await variant('ambient 1', () => scene.add(amb), () => amb.removeFromParent());
  const { LightProbeGrid } = await import('three/addons/lighting/LightProbeGrid.js');
  const probe = new LightProbeGrid(10, 4, 10, 1, 1, 1);
  const coeffs = new Uint16Array(7 * 3 * 4);
  // Constant SH band, replicated over the atlas padding.
  for (let i = 0; i < 3; i++) coeffs.fill(THREE.DataUtils.toHalfFloat(1), i * 4, i * 4 + 3);
  probe.texture = new THREE.Data3DTexture(coeffs, 1, 1, 21);
  probe.texture.type = THREE.HalfFloatType;
  probe.texture.needsUpdate = true;
  await variant('LightProbeGrid', () => scene.add(probe), () => probe.removeFromParent());
  probe.texture.dispose();
  // 环境图：Standard 的环境高光照规则按 贴图 / 环境漫反射 缩放后仍在（设计 §7.1），只量 Lambert；Standard 的环境高光另量：不比无贴图时的高光大
  const env = uniformEnv();
  const withEnv = await variant('scene.environment', () => { scene.environment = env; }, () => { scene.environment = null; }, { spec: false });
  // aoMap 与 GTAO：都在有环境图时量（对照地板要有间接光才看得出遮蔽）
  scene.environment = env;
  const ao = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(64), 4, 4); ao.needsUpdate = true;
  const aoMats = [L.material, R.material];
  await variant('aoMap 0.25', () => { for (const m of aoMats) { m.aoMap = ao; m.needsUpdate = true; } }, () => { for (const m of aoMats) { m.aoMap = null; m.needsUpdate = true; } }, { spec: false, from: withEnv });
  // GTAO：每块地板边上立一个方块，量贴着方块的一条（low 档无光追有 GTAO）
  const cubes = [L, R].map(p => { const c = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshLambertMaterial({ color: 0x808080 })); c.position.set(p.position.x, 0.3, -0.95); return c; });
  const near = await read(-0.3);
  await variant('GTAO beside a box', () => cubes.forEach(c => scene.add(c)), () => cubes.forEach(c => c.removeFromParent()), { spec: false, dz: -0.3, from: near });
  scene.environment = null;
  // GI 体积：游戏自带的贴图在体积里原先被乘 (1 − c)（设计 §7.1）
  scene.environment = env;
  const envOnly = await read();
  const vol = engine.gfx.gi.add({ kind: 'volume', name: 'floors', box: { min: [-4, -0.5, -1.5], max: [4, 2.5, 1.5] } });
  let info = vol.info();
  for (let f = 0; f < 4000 && info.state !== 'ready' && info.state !== 'failed'; f += 8) {
    await runFrames(engine, 8);
    info = vol.info();
  }
  check(info.state === 'ready' && info.baked > 0 && info.baked === info.bricks, `GI volume baked (${info.state}, ${info.baked}/${info.bricks})`);
  const inVol = await read();
  const dL = inVol.L / envOnly.L - 1;
  check(Math.abs(dL) <= 0.01, `GI volume: lightmapped Lambert ${(100 * dL).toFixed(2)} % against the same frame without the volume (line 1 %; it used to be scaled by 1 - c)`);
  check(Math.abs(envOnly.R - inVol.R) > 1e-5, `GI volume: plain floor ${envOnly.R.toFixed(4)} -> ${inVol.R.toFixed(4)}`);
  vol.remove(); scene.environment = null;
} else {
  scene.background = new THREE.Color(1, 1, 1);   // the sky the rays see
  const lm = engine.describe().render.lightmap;
  check(lm?.onRayPath === true, `describe().render.lightmap.onRayPath on the ray path (${JSON.stringify(lm && { receivers: lm.receivers, onRayPath: lm.onRayPath })})`);
  rtu.gateGI.value = 0;   // no indirect light at all: a lightmap that leaked through would be the only light on L / S
  const off = await read();
  // what is left with gateGI 0 is the same on the plain floor (no lightMap) and far below the map's own light
  const mapL = E * 0.5 / Math.PI;
  check(Math.abs(off.L - off.R) < 1e-3 * mapL && off.S < 1e-3 * mapL, `gateGI 0: lightmapped floors read as the plain one (L ${off.L.toExponential(2)}, R ${off.R.toExponential(2)}, S ${off.S.toExponential(2)}; the map alone would give ${mapL.toFixed(3)})`);
  rtu.gateGI.value = 1;
  const on = await read();
  check(Math.abs(on.L / on.R - 1) <= 0.05, `gateGI 1: lightmapped Lambert ${on.L.toFixed(4)} against the plain one ${on.R.toFixed(4)} (rtGI alone lights both, line 5 % for the ray noise)`);
}
console.log(fails.length ? `${fails.length} failed` : 'all passed');
await engine.dispose();   // 先拆引擎再退出：光追资源（加速结构、贴图）要在进程结束前由 dispose 释放，否则退出时原生终结器会段错误
process.exit(fails.length ? 1 : 0);
