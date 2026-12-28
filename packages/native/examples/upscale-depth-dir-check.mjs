#!/usr/bin/env node
// 超分读深度的方向跟渲染器走（UpscaleNode / slCamera.js 传 depthInverted）：FSR3 和 DLSS 拿深度做最近深度膨胀和遮挡判断。
// 场景：近处一块红板挡在远处棋盘前，相机匀速横移（视差大），比较最后一帧红板轮廓两侧的边缘带（平均绝对差 / 255）：
//   反向渲染器和正向渲染器（标志各自填对）的输出统计相同：差不到"标志填反"那一组差别的四分之一；
//   对照：反向渲染器上故意把标志填反，边缘带明显变了，证明判据看得见方向填错。
// 另打印各组与同一位姿不超分画面的差，供参考（不超分画面本身有锯齿，不作判据）。
// 用法：node examples/upscale-depth-dir-check.mjs [fsr3|dlss ...] [--frames 24] [--speed 0.05] [--warp]
import '../src/register.js';

const argv = process.argv.slice(2);
const warp = argv.includes('--warp');
const fi = argv.indexOf('--frames');
const N = fi >= 0 ? parseInt(argv[fi + 1], 10) : 24;
const modes = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--frames' && argv[i - 1] !== '--speed');
if (!modes.length) modes.push('fsr3', 'dlss');

const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { RenderPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');

const W = 640, H = 360, BAND = 4;
const si = argv.indexOf('--speed'), SPEED = si >= 0 ? +argv[si + 1] : 0.05;   // 相机每帧横移的米数   // 边缘带：遮挡物轮廓两侧各 BAND 像素

function build() {
  const scene = new THREE.Scene();
  const checker = new THREE.DataTexture(new Uint8Array([230, 230, 230, 255, 30, 90, 30, 255, 30, 90, 30, 255, 230, 230, 230, 255]), 2, 2);
  checker.magFilter = checker.minFilter = THREE.NearestFilter; checker.wrapS = checker.wrapT = THREE.RepeatWrapping; checker.repeat.set(40, 24); checker.needsUpdate = true;
  const back = new THREE.Mesh(new THREE.PlaneGeometry(80, 48), new THREE.MeshBasicMaterial({ map: checker }));
  back.position.z = -30; scene.add(back);
  const board = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.6), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
  board.position.z = -3; scene.add(board);
  const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 200);
  // 匀速横移（朝向不变），最后一帧仍在动、落在原点：红板 3 m 处每帧约 6 px，棋盘 30 m 处不到 1 px，边缘两侧运动矢量差很多
  const step = f => { camera.position.set(SPEED * (N - 1 - f), 0, 0); camera.updateMatrixWorld(); };
  return { scene, camera, step };
}

// 同一位姿不超分的画面（正向裸渲染器，深度方向对颜色无影响）和红板轮廓的边缘带
const ref = await (async () => {
  const renderer = await new NativeRenderer({ width: W, height: H, warp, toneMapping: THREE.NoToneMapping }).init();
  const { scene, camera, step } = build();
  step(N - 1); renderer.beginFrame(); renderer.render(scene, camera);
  const px = Buffer.from(renderer.readPixels());
  await renderer.dispose();
  return px;
})();
const red = new Uint8Array(W * H);
for (let i = 0; i < W * H; i++) red[i] = ref[i * 4] > 200 && ref[i * 4 + 1] < 40 ? 1 : 0;
const band = [];
for (let y = BAND; y < H - BAND; y++) for (let x = BAND; x < W - BAND; x++) {
  let a = 0, b = 0;
  for (let dy = -BAND; dy <= BAND; dy++) for (let dx = -BAND; dx <= BAND; dx++) (red[(y + dy) * W + x + dx] ? a++ : b++);
  if (a && b) band.push(y * W + x);
}
// 边缘带里两张图的平均绝对差 / 255
const bandDiff = (a, b) => { let s = 0; for (const i of band) for (let c = 0; c < 3; c++) s += Math.abs(a[i * 4 + c] - b[i * 4 + c]); return s / (band.length * 3) / 255; };

const run = async (mode, reversedDepthBuffer, flip) => {
  const renderer = await new NativeRenderer({ width: W, height: H, warp, reversedDepthBuffer }).init();
  const supported = renderer.backend.probeUpscale({ [mode]: true })[mode];
  if (supported !== true) {
    await renderer.dispose();
    if (supported === false) return null;
    throw new Error('Unresolved upscaler capability: ' + mode);
  }
  if (flip) {
    // 对照：送进 addon 的深度方向标志故意填反（其余照常），只影响这台渲染器的超分调用
    const native = renderer.backend.native, fn = mode === 'fsr3' ? 'upscaleFsr3' : 'upscaleDlss';
    renderer.backend.native = Object.assign(Object.create(native), { [fn]: o => native[fn]({ ...o, depthInverted: !o.depthInverted }) });
  }
  const { scene, camera, step } = build();
  const pipeline = new RenderPipeline(renderer);
  const scenePass = pass(scene, camera);
  scenePass.setMRT(upscaleMRT(mode));
  pipeline.outputNode = upscale(scenePass, { mode, quality: 'quality' });
  for (let f = 0; f < N; f++) { step(f); renderer.beginFrame(); pipeline.render(); }
  const px = Buffer.from(renderer.readPixels());
  pipeline.dispose(); await renderer.dispose();
  return px;
};

let failed = 0, ran = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
console.log(`edge band ${band.length} px`);
for (const mode of modes) {
  const rev = await run(mode, true, false);
  if (rev === null) { console.log(`skip ${mode}: unsupported`); continue; }
  ran++;
  const fwd = await run(mode, false, false), flipped = await run(mode, true, true);
  const f = v => v.toFixed(4);
  const same = bandDiff(rev, fwd), wrong = bandDiff(rev, flipped), err = px => bandDiff(px, ref);
  console.log(`${mode}: edge band reversed vs forward ${f(same)}, reversed vs flag flipped ${f(wrong)}; vs the plain frame: reversed ${f(err(rev))}, forward ${f(err(fwd))}, flipped ${f(err(flipped))}`);
  check(same < 0.25 * wrong, `${mode}: reversed and forward renderers give the same edge (${f(same)}, under a quarter of the flipped flag's ${f(wrong)})`);
  check(wrong > 0.005, `${mode}: control, the flag flipped changes the edge (${f(wrong)} > 0.005), so the check sees a wrong direction`);
}
if (failed) { console.error(`upscale-depth-dir-check: ${failed} failed`); process.exit(1); }
console.log(ran ? 'upscale-depth-dir-check ok' : 'upscale-depth-dir-check skipped (no upscaler on this adapter)');
