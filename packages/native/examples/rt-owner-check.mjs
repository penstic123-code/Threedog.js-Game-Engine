#!/usr/bin/env node
// 光追场景（TLAS、实例表、灯表）只有一个主人：每帧显式调一次 updateRaytracingScene(renderer, 主场景)（engine 的 renderFrame 就是这样做的），
// renderer.render() 自己不再触发。五条：
//  1. 同一帧先把另一个场景画进 RT（小地图、头像、PMREM 的环境场景），主场景的光追场景不能被它顶掉；
//  2. 不调 beginFrame、只调 render() 的循环（three 示例的"按需 render"）自动开帧，帧号照走，不静默冻住；
//  3. 第二个开光追的 renderer 报带 code 的错，不静默共用模块级的光追 uniform；
//  4. Streamline 帧常量的缓存按（renderer, 帧号）区分：两个 renderer 帧号相同也不串；
//  5. 材质没编进光追代码（low 档）时每帧那次调用什么也不做，但追踪光追探针的调用（{ probes: true }）照样同步：否则探针对着空 TLAS 只看到天空，画面整片偏蓝。
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { updateRaytracingScene, describeRaytracingScene } = await import('../src/raytracing.js');
const { slFrameConstants } = await import('../src/slCamera.js');

const fails = [];
const renderer = await new NativeRenderer({ width: 64, height: 64, headless: true }).init();
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
camera.position.set(0, 3, 6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
const sceneOf = n => {
  const s = new THREE.Scene();
  s.add(new THREE.DirectionalLight(0xffffff, 2));
  for (let i = 0; i < n; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); m.position.x = i * 2 - n; s.add(m); }
  return s;
};

// 2. 不调 beginFrame：每次画到屏幕的 render() 自己开一帧
const plain = sceneOf(1);
renderer.render(plain, camera);   // the first frame number is three's (its node frame starts ahead of info.frame): count from here
const f0 = renderer.info.frame;
for (let i = 0; i < 3; i++) renderer.render(plain, camera);
if (renderer.info.frame - f0 !== 3) fails.push(`render() without beginFrame: frame moved ${renderer.info.frame - f0}, expected 3 (one per screen render)`);
// 调了 beginFrame 的程序自己管帧：同一帧里多次画到屏幕（分屏、叠 UI）不再另开
renderer.beginFrame();
const f1 = renderer.info.frame;
renderer.render(plain, camera); renderer.render(plain, camera);
if (renderer.info.frame !== f1) fails.push(`two screen renders after beginFrame opened ${renderer.info.frame - f1} extra frame(s)`);

if (renderer.backend.raytracingSupported) {
  renderer.raytracing = { shadows: true, reflections: false };
  // 1. 同一帧：先画副场景进 RT，再显式更新主场景，再画主场景
  const main = sceneOf(3), side = sceneOf(7);
  const rtTarget = new THREE.RenderTarget(32, 32);
  for (let f = 0; f < 3; f++) {
    renderer.beginFrame();
    renderer.setRenderTarget(rtTarget); renderer.render(side, camera); renderer.setRenderTarget(null);
    updateRaytracingScene(renderer, main);
    renderer.render(main, camera);
  }
  const n = describeRaytracingScene(renderer.backend)?.instCount;
  if (n !== 3) fails.push(`main scene's ray-traced scene holds ${n} instances after a side scene was drawn first in the frame, expected 3`);
  rtTarget.dispose();

  // 3. 第二个开光追的 renderer（不 init：只看 setter 的检查，不建第二台设备）
  const second = new NativeRenderer({ width: 16, height: 16, headless: true });
  try {
    second.raytracing = { shadows: true };
    fails.push('a second renderer turned ray tracing on without an error');
  } catch (e) {
    if (e.code !== 'native-raytracing-second-renderer') fails.push(`second ray-traced renderer: expected code native-raytracing-second-renderer, got ${e.code} (${e.message})`);
  }

  // 5. 材质无光追代码（renderer.raytracing 为空）：每帧的调用不动 TLAS（没有别的光线用户）
  renderer.raytracing = null;
  const probed = sceneOf(5);
  renderer.beginFrame();
  updateRaytracingScene(renderer, probed);
  if (describeRaytracingScene(renderer.backend)?.instCount !== 3) fails.push("updateRaytracingScene without ray code changed the ray-traced scene");
  renderer.raytracing = { probes: true };
  updateRaytracingScene(renderer, probed);
  const probes = describeRaytracingScene(renderer.backend);
  if (!probes?.tlasId || probes.instCount !== 5) fails.push('probe-only rays did not refresh TLAS');
} else console.log('ray tracing unavailable: checks 1, 3 and 5 skipped');

// 4. 两个"renderer"同一帧号：各拿各的相机
const camA = camera, camB = camera.clone();
camB.position.set(5, 0, 0); camB.updateMatrixWorld();
const rA = { info: { frame: 7 } }, rB = { info: { frame: 7 } };
const a = slFrameConstants(rA, camA, camA.projectionMatrix, [0, 0], false);
const b = slFrameConstants(rB, camB, camB.projectionMatrix, [0, 0], false);
if (a.cameraPos[0] === b.cameraPos[0]) fails.push('slFrameConstants handed renderer B the cached constants of renderer A (same frame number)');

await renderer.dispose();
if (fails.length) { for (const f of fails) console.error('FAIL: ' + f); process.exit(1); }
console.log('ok');
