#!/usr/bin/env node
// gpuCull（engine/render/gpuCull.js）在原生后端的阴影剔除：和浏览器那页（engine/tests/gpu-cull）同一套场景和数字。
// 为什么要原生单独查：剔除是同一个 TSL compute，但要经原生的 HLSL 翻译；光的 or/and 分支翻错了，主相机那半照样对，只有阴影这半会错。
// 场景：正交相机看 -z，20×20 个盒子全在相机身后（z 2..21），相机自己一个也看不到。
//   太阳在身后低处：影子朝前落进画面，400 个都要留；太阳在前面：影子朝后，一个不留；
//   点光在 (0,0,10)、范围 3.2：只留它照得到的那几个（和 CPU 算的个数逐个相同）；renderer.shadowMap 关着：只按相机。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { gpuCull } = await import('../../engine/render/gpuCull.js');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.log(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const renderer = await new NativeRenderer({ width: 128, height: 72 }).init();

const SH = 20, COUNT = SH * SH;
const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicNodeMaterial(), COUNT);
mesh.castShadow = true;
const m = new THREE.Matrix4();
for (let i = 0; i < COUNT; i++) { m.makeTranslation((i % SH) - SH / 2, 0, 2 + Math.floor(i / SH)); mesh.setMatrixAt(i, m); }
const camera = new THREE.OrthographicCamera(-25, 25, 25, -25, 0.1, 1000);
camera.position.set(0, 0, 0.5);
camera.updateProjectionMatrix();
const sun = new THREE.DirectionalLight(0xffffff, 1); sun.castShadow = true;
const lamp = new THREE.PointLight(0xffffff, 1, 3.2); lamp.castShadow = false; lamp.position.set(0, 0, 10);
// distance 0 的聚光：阴影相机 far 3 是沿轴的平面深度，偏轴的盒子直线距离会超过 3（如 (3,0,8)：深 2、偏 56°、距 3.6）
const spot = new THREE.SpotLight(0xffffff, 1, 0, Math.PI / 3); spot.castShadow = false; spot.position.set(0, 0, 10); spot.target.position.set(0, 0, 0);
spot.shadow.camera.far = 3;

let threw = null;
const single = new THREE.InstancedMesh(mesh.geometry.toNonIndexed(), mesh.material, 1);
single.geometry.setDrawRange(30, Infinity);
let singleCull;
try { singleCull = gpuCull(single, camera); } catch (e) { threw = e.code ?? e.message; }
// 上面那个没设 castShadow：不该报错
check(threw === null, `castShadow 为 false 的网格不用给 shadowLights（${threw}）`);

if (singleCull) {
  singleCull.update(renderer);
  const args = new Uint32Array(await renderer.getArrayBufferAsync(single.geometry.indirect));
  check(args[0] === 6 && args[2] === 30, `非索引绘制范围 ${args[2]} + ${args[0]}`);
  singleCull.dispose();
}
single.dispose();
single.geometry.dispose();

const cull = gpuCull(mesh, camera, { shadowLights: [sun, lamp, spot] });
const kept = async () => { cull.update(renderer); return cull.readVisibleCount(renderer); };

sun.position.set(0, 3, 10); sun.target.position.set(0, 0, 0);
renderer.shadowMap.enabled = false;
const mapOff = await kept();
check(mapOff === 0, `shadowMap 关着：只按相机，留 ${mapOff}（0）`);
renderer.shadowMap.enabled = true;
const behind = await kept();
check(behind === COUNT, `太阳在相机身后：影子落进画面，留 ${behind}（${COUNT}）`);
for (const count of [17, 0, COUNT]) {
  mesh.count = count;
  check(await kept() === count, `更新 mesh.count 后只保留前 ${count} 个投影实例`);
}
sun.position.set(0, 3, -10);
const ahead = await kept();
check(ahead === 0, `太阳在相机前面：影子落向身后，留 ${ahead}（0）`);
// 扫柱只到阴影相机 far：太阳正沿 -z、far 10，只有 z <= 0.4 + r + 10 的几排能投进画面（近平面 z = 0.4）
sun.position.set(0, 0, 10); sun.shadow.camera.far = 10;
const shortWant = SH * [...Array(SH).keys()].filter(row => 2 + row <= 0.4 + Math.sqrt(3) * 0.25 + 10).length, short = await kept();
check(short === shortWant && shortWant < COUNT, `太阳沿 -z、far 10：留 ${short}（${shortWant}）`);
sun.shadow.camera.far = 500;

sun.castShadow = false; lamp.castShadow = true;
const r = Math.sqrt(3) * 0.25;
const reach = range => { let n = 0; for (let i = 0; i < COUNT; i++) if (Math.hypot((i % SH) - SH / 2, 2 + Math.floor(i / SH) - 10) - r <= range) n++; return n; };
const want = reach(3.2);
const lampKept = await kept();
check(lampKept === want && want > 0, `点光范围 3.2：留 ${lampKept}（CPU 算 ${want}）`);

lamp.castShadow = false; spot.castShadow = true;
const spotWant = reach(3 / Math.cos(Math.PI / 3)), spotKept = await kept();
check(spotKept === spotWant && spotWant > reach(3), `distance 0 的聚光、far 3：按 far/cos(角) 留 ${spotKept}（CPU 算 ${spotWant}，只按 far 是 ${reach(3)}）`);
spot.castShadow = false;

cull.dispose();

// Non-uniform mesh scale after instance rotation. Check HLSL plane and light projections.
{
  const cam = new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 30);
  cam.position.z = 10;
  const edge = new THREE.InstancedMesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial(), 1);
  edge.setMatrixAt(0, new THREE.Matrix4().makeRotationZ(Math.PI / 4));
  edge.scale.set(4, 1, 1);
  edge.castShadow = true;
  const light = new THREE.SpotLight(0xffffff, 1, 1);
  light.position.x = 3.9;
  const handle = gpuCull(edge, cam, { shadowLights: [light] });
  for (const [x, shadow, expected] of [[7.4, false, 1], [8.5, false, 0], [8.5, true, 1], [10, true, 0]]) {
    edge.position.x = x;
    light.castShadow = shadow;
    handle.update(renderer);
    check(await handle.readVisibleCount(renderer) === expected, `scaled rim x=${x} spot=${shadow} expected=${expected}`);
  }
  handle.dispose(); edge.geometry.dispose(); edge.material.dispose(); edge.dispose();
}

// 真画一帧（T12 验收原话「影子还在画面里」）：相机朝 -z 看地面，一排 4 m 高的柱子全在相机身后，太阳在更后面低处，影子朝前落到画面里的地面上。
// 同一场景画两次：shadowLights: [sun] 与 []（只按相机剔，柱子一根不留），比画面下半（地面）的平均亮度。
const W = 128, H = 72;
function pictureMean(withLights) {
  const sc = new THREE.Scene();
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardNodeMaterial({ color: 0xcccccc, roughness: 1 }));
  ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; sc.add(ground);
  const cols = 11, rows = 10, posts = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 4, 0.8), new THREE.MeshStandardNodeMaterial({ color: 0x886644 }), cols * rows);
  posts.castShadow = true;
  for (let i = 0; i < cols * rows; i++) { m.makeTranslation((i % cols) - (cols - 1) / 2, 2, 2 + Math.floor(i / cols)); posts.setMatrixAt(i, m); }
  sc.add(posts);
  const light = new THREE.DirectionalLight(0xffffff, 3); light.castShadow = true;
  light.position.set(0, 6, 30); light.target.position.set(0, 0, -10);
  Object.assign(light.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 0.5, far: 100 }); light.shadow.camera.updateProjectionMatrix();
  light.shadow.mapSize.set(1024, 1024);
  sc.add(light, light.target, new THREE.AmbientLight(0xffffff, 0.3));
  const cam = new THREE.PerspectiveCamera(60, W / H, 0.1, 200);
  cam.position.set(0, 1.5, 0); cam.lookAt(0, 0, -10); cam.updateMatrixWorld();
  const c = gpuCull(posts, cam, { shadowLights: withLights ? [light] : [] });
  let rgba;
  for (let f = 0; f < 3; f++) { renderer.beginFrame(); c.update(renderer); renderer.render(sc, cam); }
  rgba = renderer.readPixels();
  c.dispose();
  let sum = 0, n = 0;
  for (let y = Math.floor(H * 0.6); y < H; y++) for (let x = Math.floor(W * 0.3); x < Math.floor(W * 0.7); x++) { const o = (y * W + x) * 4; sum += rgba[o] + rgba[o + 1] + rgba[o + 2]; n += 3; }
  return sum / n;
}
const lit = pictureMean(false), shaded = pictureMean(true);
check(shaded < lit * 0.8, `身后柱子的影子画进了地面：留阴影的平均亮度 ${shaded.toFixed(1)}，只按相机 ${lit.toFixed(1)}（要求 < 0.8 倍）`);

renderer.dispose?.();
if (failed) { console.log('FAIL gpu-cull-shadow-check'); process.exit(1); }
console.log('ok   gpu-cull-shadow-check');
