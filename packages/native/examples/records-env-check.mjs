#!/usr/bin/env node
// 有环境图、贴图的场景也走绘制记录的捷径（src/scene/records.js 的 MATERIAL_SCENE_UNIFORMS、贴图矩阵 uniform），而且环境图强度 / 旋转、贴图 offset 一变画面就跟着变：
// 每次改动后的图与关掉捷径（three 原路径）画出的逐像素相同、与改动前不同；探针逐字节比对捷径写的 uniform 组与 three 写的一致。
// 在 WARP 上跑（不要光追）。
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 96, height: 96, warp: true }).init();
// Debug mode normally single-steps all draws. This test specifically needs replay.
renderer.backend._stream.step = false;
let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// 左红右蓝、上亮下暗的等距柱状环境图：旋转、强度改了，盒子的漫反射 / 反射都会变
const W = 32, H = 16, data = new Float32Array(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = (y * W + x) * 4, up = y / (H - 1);
  data[i] = x < W / 2 ? 2 * up + 0.2 : 0.1; data[i + 1] = 0.3 * up; data[i + 2] = x < W / 2 ? 0.1 : 2 * up + 0.2; data[i + 3] = 1;
}
const env = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.FloatType);
env.mapping = THREE.EquirectangularReflectionMapping;
env.needsUpdate = true;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101010);
scene.environment = env;
// 没有灯（灯节点是 timed node，会让物体因别的原因退回）；四个盒子共用一个材质：第一个是代表，其余三个走捷径
const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.3 });
const boxes = [-2.2, -0.7, 0.7, 2.2].map(x => {
  const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  m.position.set(x, 0, 0); m.rotation.set(0.4, 0.6, 0); scene.add(m); return m;
});
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50); camera.position.set(0, 1.5, 6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

const picture = () => { renderer.beginFrame(); renderer.render(scene, camera); return Uint8Array.from(renderer.readPixels()); };
const settled = () => { picture(); picture(); return picture(); };
const truth = () => { renderer.records.enabled = false; const p = settled(); renderer.records.enabled = true; return p; };
const diff = (x, y) => { let n = 0; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++; return n; };
const fastNow = () => { settled(); return renderer.records.summary(); };
// 探针：本该走捷径的三帧改走 three 原路径，逐字节比较捷径会写的字节
const probeClean = () => {
  renderer.records.probeLog.length = 0; renderer.records.probe = true;
  picture(); picture(); picture();
  renderer.records.probe = false;
  return renderer.records.probeLog.length === 0 ? '' : JSON.stringify(renderer.records.probeLog[0]);
};

const s0 = fastNow();
check(s0.fast === boxes.length - 1, `with scene.environment the non-representative boxes take the fast road (fast ${s0.fast}, js reasons ${JSON.stringify(s0.reasons)})`);

let prev = settled();
const step = (label, change) => {
  change();
  const got = settled(), want = truth(), changed = diff(got, prev);
  check(changed > 0, `${label}: the picture changed (${changed} bytes differ from before)`);
  check(diff(got, want) === 0, `${label}: picture equals the three-road picture (${diff(got, want)} bytes differ)`);
  const p = probeClean();
  check(p === '', `${label}: probe finds the fast road writes the same uniform bytes as three${p ? ` (${p})` : ''}`);
  const s = fastNow();
  check(s.fast === boxes.length - 1, `${label}: still on the fast road afterwards (fast ${s.fast}, js reasons ${JSON.stringify(s.reasons)})`);
  prev = settled();
};

step('scene.environmentIntensity 1 -> 0.3', () => { scene.environmentIntensity = 0.3; });
step('scene.environmentRotation y 0 -> 2', () => { scene.environmentRotation.set(0, 2, 0); });
// 材质自己的 envMap：强度 / 旋转改走 material.envMapIntensity / envMapRotation（不 bump material.version）
step('material.envMap set', () => { mat.envMap = env; mat.needsUpdate = true; });
step('material.envMapIntensity 1 -> 2.5', () => { mat.envMapIntensity = 2.5; });
step('material.envMapRotation y 0 -> -1.5', () => { mat.envMapRotation.set(0, -1.5, 0); });
// 贴图矩阵（TextureNode 的 OBJECT 级 uniform，只看贴图）：改 offset / repeat 不 bump 任何 version，代表重算、捷径拷到新矩阵
const checker = new THREE.DataTexture(Uint8Array.from({ length: 8 * 8 * 4 }, (_, i) => ((((i >> 2) & 7) ^ (i >> 5)) & 1 ? 255 : 40)), 8, 8);
checker.wrapS = checker.wrapT = THREE.RepeatWrapping; checker.magFilter = THREE.NearestFilter; checker.needsUpdate = true;
step('material.map set', () => { mat.map = checker; mat.needsUpdate = true; });
step('map.offset 0 -> 0.3 and repeat 1 -> 2', () => { checker.offset.set(0.3, 0.1); checker.repeat.set(2, 2); });
function refreshMap(label, minimum) {
  const before = settled();
  for (let i = 0; i < checker.image.data.length; i += 4) checker.image.data[i] ^= 255;
  checker.needsUpdate = true;
  const after = picture(), summary = renderer.records.summary();
  check(summary.fast >= minimum, label + ' content update replays after one upload ' + JSON.stringify(summary));
  check(diff(after, before) > 0 && diff(after, truth()) === 0, label + ' new contents visible in the same frame');
}
refreshMap('lit', 3);

// 两个材质同一种着色器（同一个 NodeBuilderState，PMREM 节点共用）、各带一张 envMap，交错着画（z 不同，前后排序 mat、mat2、mat、mat2…），
// 然后不 needsUpdate 直接互换 envMap：捷径必须在本物体的材质把 PMREM 贴图换上之后再比贴图绑定，否则会沿用前一个物体的贴图判断
const dataB = Float32Array.from(data, (v, i) => (i % 4 === 1 ? v * 4 + 0.5 : i % 4 === 3 ? 1 : v * 0.2));
const envB = new THREE.DataTexture(dataB, W, H, THREE.RGBAFormat, THREE.FloatType);
envB.mapping = THREE.EquirectangularReflectionMapping; envB.needsUpdate = true;
const mat2 = mat.clone(); mat2.envMap = envB;
boxes.forEach((m, i) => { m.position.z = -i * 0.8; });
for (let i = 0; i < 4; i++) {
  const m = new THREE.Mesh(boxes[0].geometry, mat2);
  m.position.set(-2.2 + i * 1.5, -1.3, -i * 0.8 - 0.4); m.rotation.set(0.4, 0.6, 0); scene.add(m);
}
settled(); settled();
const before = settled();
const sw = renderer.records.summary();
check(sw.fast >= 6, `two materials sharing one shader, each with its own envMap: both groups on the fast road (fast ${sw.fast}, js reasons ${JSON.stringify(sw.reasons)})`);
mat.envMap = envB; mat2.envMap = env;
const gotSw = settled(), wantSw = truth();
check(diff(gotSw, before) > 0, `envMaps swapped between the two materials: the picture changed (${diff(gotSw, before)} bytes)`);
check(diff(gotSw, wantSw) === 0, `envMaps swapped between the two materials: picture equals the three-road picture (${diff(gotSw, wantSw)} bytes differ)`);

// Force interleaved draws sharing a shader, but with different per-material UVs and maps.
// Start fresh after swapping the environment (the old descriptors can be invalidated).
mat.envMap = mat2.envMap = null;
mat.needsUpdate = mat2.needsUpdate = true;
const second = checker.clone();
second.offset.set(0.02, 0.13);
second.repeat.set(1, 3);
second.needsUpdate = true;
mat2.map = second;
let even = 0, odd = 1;
for (const mesh of scene.children) {
  if (mesh.material === mat) { mesh.renderOrder = even; even += 2; }
  if (mesh.material === mat2) { mesh.renderOrder = odd; odd += 2; }
}
const interleaved = settled();
const maps = renderer.records.summary();
check(maps.fast >= 6, `interleaved maps replay after the first of each material: ${JSON.stringify(maps)}`);
check(diff(interleaved, truth()) === 0, 'interleaved maps match Three');
mat.map = second;
mat2.map = checker;
const swapped = picture();
check(diff(interleaved, swapped) > 0, 'map swap visible on the first frame');
check(diff(swapped, truth()) === 0, 'map swap matches Three');
check(probeClean() === '', 'interleaved texture matrices match Three uniforms');
const unlit = [checker, second].map(map => new THREE.MeshBasicMaterial({ map }));
for (const mesh of scene.children) if (mesh.isMesh) mesh.material = unlit[mesh.renderOrder % 2];
const basic = settled();
check(renderer.records.summary().fast >= 6, 'unlit materials reuse interleaved maps');
check(diff(basic, truth()) === 0, 'unlit interleaved maps match Three');
refreshMap('unlit', 6);
checker.wrapS = THREE.MirroredRepeatWrapping;
checker.magFilter = THREE.LinearFilter;
checker.needsUpdate = true;
const changedSampler = picture(), changedStats = renderer.records.summary();
check(changedStats.reasons.some(s => s.reason === 'texture'), 'sampler changes still refresh affected descriptors');
check(diff(changedSampler, truth()) === 0, 'sampler change matches Three');
checker.dispose();
checker.needsUpdate = true;
check(diff(picture(), truth()) === 0, 'unlit texture reallocation matches Three');

await renderer.dispose();
process.exit(failed ? 1 : 0);
