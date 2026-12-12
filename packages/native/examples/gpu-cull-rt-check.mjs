#!/usr/bin/env node
// 光追下的 gpuCull 网格（engine/render/gpuCull.js）：TLAS 要用 gpuCull 之前的完整实例矩阵，不能读被换成 GPU 压实缓冲的 instanceMatrix。
// 为什么要原生单独查：光追（raytracing.js）逐实例读 CPU 数组建 TLAS，gpuCull 之后那份数组是全 0，网格会悄悄不投光追影子。
// 两个场景，每个都和「同一网格不挂 gpuCull」的画面比地面上那块影子的亮度：
//   A 方块在画面里、太阳在正上方；B 方块在相机身后（gpuCull 按相机一个都不留），太阳在身后高处，影子朝前落进画面（光追需要屏幕外物体）。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { updateRaytracingScene } = await import('../src/raytracing.js');
const { gpuCull } = await import('../../engine/render/gpuCull.js');

const W = 128, H = 128;
const renderer = await new NativeRenderer({ width: W, height: H }).init();
if (!renderer.backend.raytracingSupported) {
  console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`);
  await renderer.dispose?.();
  process.exit(0);
}
renderer.shadowMap.enabled = true;
renderer.raytracing = { shadows: true, sunAngularSize: 0 };

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.log(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

/** 画一帧，返回地面点 target 周围 9×9 像素的平均亮度。mode: 'none' 不放方块 | 'plain' 普通 InstancedMesh | 'cull' 挂 gpuCull */
function shadowMean(mode, { casterPos, sunPos, target }) {
  const sc = new THREE.Scene();
  sc.background = new THREE.Color(0x203040);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), new THREE.MeshStandardNodeMaterial({ color: 0xcccccc, roughness: 1 }));
  ground.receiveShadow = true; sc.add(ground);
  const sun = new THREE.DirectionalLight(0xffffff, 3); sun.castShadow = true; sun.position.copy(sunPos);
  sc.add(sun, sun.target, new THREE.AmbientLight(0xffffff, 0.2));
  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
  cam.position.set(0, 6, 6); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
  let cull = null;
  if (mode !== 'none') {
    const posts = new THREE.InstancedMesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardNodeMaterial({ color: 0x886644 }), 2);
    posts.castShadow = true;
    const m = new THREE.Matrix4();
    posts.setMatrixAt(0, m.makeTranslation(casterPos.x, casterPos.y, casterPos.z));
    posts.setMatrixAt(1, m.makeTranslation(casterPos.x + 50, casterPos.y, casterPos.z)); // 远处第二个：画面外也要是正确的实例
    sc.add(posts);
    if (mode === 'cull') cull = gpuCull(posts, cam, { shadowLights: [] });
  }
  for (let f = 0; f < 3; f++) {
    renderer.beginFrame();
    cull?.update(renderer);
    updateRaytracingScene(renderer, sc, { camera: cam });
    renderer.render(sc, cam);
  }
  const px = renderer.readPixels();
  cull?.dispose();
  const v = target.clone().project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * (W - 1)), cy = Math.round((0.5 - v.y * 0.5) * (H - 1));
  let sum = 0, n = 0;
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const o = ((cy + dy) * W + cx + dx) * 4; sum += px[o] + px[o + 1] + px[o + 2]; n += 3;
  }
  return sum / n;
}

const cases = {
  'A 方块在画面里': { casterPos: new THREE.Vector3(0, 3, 0), sunPos: new THREE.Vector3(0, 10, 0), target: new THREE.Vector3(0, 0, 0) },
  'B 方块在相机身后（gpuCull 一个不留）': { casterPos: new THREE.Vector3(0, 4, 8), sunPos: new THREE.Vector3(0, 12, 20), target: new THREE.Vector3(0, 0, 8 - 4 * (20 / 12)) },
};
for (const [name, c] of Object.entries(cases)) {
  const lit = shadowMean('none', c), plain = shadowMean('plain', c), culled = shadowMean('cull', c);
  check(plain < lit * 0.6, `${name}：普通网格光追影子落在地面（${plain.toFixed(1)} < 无方块 ${lit.toFixed(1)} 的 0.6 倍）`);
  check(Math.abs(culled - plain) < plain * 0.1 + 2, `${name}：gpuCull 网格的光追影子与普通网格相同（${culled.toFixed(1)} 对 ${plain.toFixed(1)}）`);
}

renderer.dispose?.();
if (failed) { console.log('FAIL gpu-cull-rt-check'); process.exit(1); }
console.log('ok   gpu-cull-rt-check');
