#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// 一个进程里先后开两个光追引擎（检查脚本、工具、热重载都这样）：光线 uniform 是进程里一份，里面的堆索引却属于上一个引擎的资源。
// 上一个引擎 dispose 后这些槽回到空闲表、分给下一个引擎的别的资源；索引不清零，下一个引擎的头几帧（雾的注入 pass 在 onBeforeDraw 里，
// 早于本帧 updateRaytracingScene 写索引）就拿贴图的描述符当加速结构去追，GPU 挂起（DXGI_ERROR_DEVICE_HUNG）。
// 判据：dispose 后 tlasIdx 等索引回到 0；第二个引擎开局就开 lampRays 的雾灯场景能跑完、画面不黑。不支持光追的适配器上跳过。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { getRTUniforms } = await import('../src/rtNodes.js');
const { pictureStats } = await import('../src/png.js');
const { fog } = await import('@threedog/kits/open-world');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

/** 雾里一盏点光一盏聚光、背后一堵墙（fog-s6-check 的 lamps 场景缩小版）：雾的注入 pass 每个格子都追灯的阴影光线 */
async function boot() {
  const e = createEngine({ headless: true, width: 320, height: 180, lights: false, autoExposure: false, quality: { preset: 'auto', rt: true, log: false }, urlState: false });
  const stone = new THREE.MeshStandardMaterial({ color: 0x9a9184, roughness: 0.9 });
  const add = (geo, x, y, z) => { const m = new THREE.Mesh(geo, stone); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; e.scene.add(m); };
  add(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), 0, 0, 0);
  add(new THREE.BoxGeometry(60, 30, 0.5), 0, 15, -16);
  add(new THREE.BoxGeometry(2, 0.2, 3), 4, 4.5, -7);
  const point = new THREE.PointLight(0xffb070, 30, 0, 2); point.position.set(-4, 2.2, -6);
  const spot = new THREE.SpotLight(0xcfe0ff, 300, 0, 0.45, 0.25, 2); spot.position.set(3, 7, -7); spot.target.position.set(3, 0, -7); spot.castShadow = true;
  e.scene.add(point, spot, spot.target, new THREE.HemisphereLight(0x8ca6d9, 0x4d4538, 0.05));
  Object.assign(e.camera, { fov: 60, near: 0.1, far: 1000 }); e.camera.updateProjectionMatrix();
  e.camera.position.set(0, 2, 6); e.camera.lookAt(1, 3, -7); e.camera.updateMatrixWorld();
  e.use(fog({ density: 0.05, height: 0, falloff: 0, anisotropy: 0.3, end: 400, distance: 96 }));
  try {
    if (await startRays(e)) {
      if (!e.renderer.fogRayVisibility) throw Error('ray visibility missing from the fog');
      return e;
    }
  } catch (error) { await e.dispose(); throw error; }
  await e.dispose();
  return null;
}

const first = await boot();
if (!first) process.exit(77);
let u;
try {
  await runFrames(first, 24);
  u = getRTUniforms();
  check(u.tlasIdx.value > 0 && u.instIdx.value > 0, `the first engine wrote its heap indices (tlas ${u.tlasIdx.value}, instances ${u.instIdx.value})`);
} finally { await first.dispose(); }
const left = Object.entries(u).filter(([k, v]) => k.endsWith('Idx') && v.value !== 0).map(([k, v]) => `${k}=${v.value}`);
check(left.length === 0, `dispose put every heap index back to 0 (left: ${left.join(', ') || 'none'})`);

const second = await boot();
if (!second) throw Error('lost ray support between checks');
try {
  await runFrames(second, 24);   // a lost device stops the run here with native-device-removed
  const st = pictureStats(second.renderer.readPixels());
  check(st.mean > 0.01 && st.std > 0.005, `the second engine draws the lamps in the fog (mean ${st.mean.toFixed(3)}, std ${st.std.toFixed(3)})`);
} finally { await second.dispose(); }
process.exit(failed ? 1 : 0);
