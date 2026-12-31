#!/usr/bin/env node
// 植被 LOD（engine/render/fx/lodFade.tsl.js，植被与 world 替身共用）靠 uniform().onObjectUpdate 读 object.userData.lod / lodCamera，draw.js updateLod 每帧改这两个值。
// 核实：native 上这类 OBJECT 级自定义 uniform 的回调每帧每个物体都被调到（绘制记录对它们退回 three 原路径，classify 的 "object node uniform"），
// 相机移动后画出的值跟着变，且与关掉捷径画出的图逐像素相同。用两个共用材质的 InstancedMesh（植被的形态）：同材质 = 捷径的候选。在 WARP 上跑。
import '../src/register.js';
const THREE = await import('three/webgpu');
const { uniform, vec3 } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

// Isolate the two measured channels. The default AgX transform mixes
// different green values into red, even with replay disabled.
const renderer = await new NativeRenderer({ width: 96, height: 96, warp: true, toneMapping: THREE.NoToneMapping }).init();
let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// 与 lodFade.tsl.js 同一个写法：PARAMS 读 userData.lod（每物体），CAMERA 读 userData.lodCamera（模块共享的一个 Vector3）
let calls = 0;
const OFF = new THREE.Vector3(1e9, 1, 0);
const PARAMS = uniform(new THREE.Vector3()).onObjectUpdate(({ object }, self) => { calls++; self.value.copy(object.userData.lod ?? OFF); });
const CAMERA = uniform(new THREE.Vector3()).onObjectUpdate(({ object }, self) => { if (object.userData.lodCamera) self.value.copy(object.userData.lodCamera); });
const material = new THREE.MeshBasicMaterial();
material.colorNode = vec3(CAMERA.x.mul(0.1), PARAMS.x.mul(0.1), 0);   // 红 = 相机 x / 10，绿 = 切换距离 / 10：直接读得出回调写进去的值

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const lodCamera = new THREE.Vector3();   // 模块的「主相机位置」
const mk = (x, lod) => {
  const m = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, 1);
  m.setMatrixAt(0, new THREE.Matrix4().makeTranslation(x, 0, 0)); m.frustumCulled = false;
  m.userData.lod = new THREE.Vector3(lod, 1, 0); m.userData.lodCamera = lodCamera; scene.add(m); return m;
};
const a = mk(-1.5, 3), b = mk(1.5, 5);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50); camera.position.set(0, 0, 6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

const draw = () => { renderer.beginFrame(); renderer.render(scene, camera); };
const at = (px, x) => { const o = (48 * 96 + Math.round(48 + x * 14)) * 4; return [px[o], px[o + 1]]; };   // 物体中心的 [红, 绿]（x 约 14 像素每单位）
for (let i = 0; i < 4; i++) draw();   // 管线热身、捷径登记
const steady = () => { draw(); return renderer.records.summary(); };
const s0 = steady();
check(s0.js >= 2 && s0.reasons.some(r => /object node/.test(r.reason)), `the two meshes stay on the three road (${JSON.stringify(s0)})`);

// 相机「移动」（lodCamera 每帧改）和 lod 带改：每帧每物体回调都被调到，画出的值跟着变
const seen = [];
for (const cx of [0, 2, 4, 6, 8]) {
  lodCamera.set(cx, 0, 0);
  const n0 = calls; draw(); const px = Uint8Array.from(renderer.readPixels());
  seen.push([cx, calls - n0, at(px, -1.5)[0], at(px, 1.5)[0]]);
}
check(seen.every(s => s[1] === 2), `onObjectUpdate is called once per mesh every frame (${seen.map(s => s[1])})`);
const reds = seen.map(s => s[2]);
check(reds.every((v, i) => i === 0 || v > reds[i - 1]), `the picture follows the camera value each frame (red ${reds})`);
check(seen.every(s => s[2] === s[3]), 'both meshes read the one shared camera value');
a.userData.lod.set(8, 1, 0);   // 另一个物体的 lod 改了：绿通道只变这个物体
draw(); const px = Uint8Array.from(renderer.readPixels());
const ga = at(px, -1.5)[1], gb = at(px, 1.5)[1];
check(ga > gb, `a per-object value changes only that object (green ${ga} vs ${gb})`);
// 与关掉捷径画出的图逐像素相同
draw(); const withRecords = Uint8Array.from(renderer.readPixels());
renderer.records.enabled = false; draw(); draw(); const without = Uint8Array.from(renderer.readPixels()); renderer.records.enabled = true;
check(withRecords.every((v, i) => v === without[i]), 'the picture equals the one drawn with the fast road off');

await renderer.dispose();
process.exit(failed ? 1 : 0);
