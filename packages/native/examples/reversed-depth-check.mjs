#!/usr/bin/env node
// 引擎在 native 上的深度缓冲也是反向的（src/engine.js 建 NativeRenderer 时 reversedDepthBuffer: true），和浏览器同一场景同一判据（engine/tests/specs/reversed-depth.mjs）：
// 原点看 10 km 处一面红墙、它后面 1 m 一面绿墙，远平面 20 km，画面中间三分之一（全在红墙里）必须全红。
// 正向深度在那里分不开：native 的 depth24plus 实际是 D32 浮点，但正向时 0-1 的值挤在 1 附近，10 km 处一级浮点间隔就超过 1 m，两面墙落进同一个浮点值，
// 后画的绿墙靠 LessEqual 盖上去；反向浮点深度把精度留给远处（值趋近 0，浮点越密），能分开。
// 对照：不开反向深度的 NativeRenderer 同一场景必须透绿，证明这个判据看得见深度打架（否则全红不说明什么）。
// 用法：node examples/reversed-depth-check.mjs [--warp]
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const warp = process.argv.includes('--warp');
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const N = 48;
const scene = new THREE.Scene();
const wall = (s, z, color) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(s, s), new THREE.MeshBasicMaterial({ color })); m.position.z = z; scene.add(m); };
wall(20000, -10000, 0xff0000); wall(40000, -10001, 0x00ff00);
const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 20000);
cam.position.set(0, 0, 0); cam.lookAt(0, 0, -1); cam.updateMatrixWorld();

// 画进 N x N 的渲染目标，数中间三分之一的红、绿像素
async function fight(R) {
  const rt = new THREE.RenderTarget(N, N);
  R.setRenderTarget(rt); R.render(scene, cam);
  const px = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
  R.setRenderTarget(null); rt.dispose();
  let red = 0, green = 0, n = 0;
  for (let j = N / 3; j < 2 * N / 3; j++) for (let i = N / 3; i < 2 * N / 3; i++) { const k = (j * N + i) * 4; n++; if (px[k] > 128 && px[k + 1] < 64) red++; else if (px[k + 1] > 128) green++; }
  return { reversed: !!R.reversedDepthBuffer, red, green, n };
}

// 带模板的渲染目标：反向深度下 three 用 depth32float-stencil8。左半边一块不出色的板写模板 1，再画一块全屏红板只在模板 = 1 处通过：
// 左半边红、右半边是清屏的黑。数左右两块（避开中缝）各自的红像素
async function stencil(R, samples) {
  const s = new THREE.Scene();
  const mask = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp }));
  mask.position.set(-0.5, 0, 0); mask.renderOrder = 0;
  const fill = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ color: 0xff0000, stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc }));
  fill.position.z = -0.1; fill.renderOrder = 1;
  s.add(mask, fill);
  const c = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10); c.position.z = 1; c.updateMatrixWorld();
  const rt = new THREE.RenderTarget(N, N, { stencilBuffer: true, samples });
  R.setRenderTarget(rt); R.setClearColor(0x000000, 1); R.clear(); R.render(s, c);
  const px = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
  R.setRenderTarget(null); rt.dispose();
  let left = 0, right = 0, n = 0;
  for (let j = 4; j < N - 4; j++) for (let i = 4; i < N / 2 - 4; i++) { n++; const k = (j * N + i) * 4, k2 = (j * N + i + N / 2 + 4) * 4; if (px[k] > 200) left++; if (px[k2] > 200) right++; }
  return { left, right, n, ok: left === n && right === 0 };
}

const engine = createEngine({ title: 'reversed-depth', name: 'reversed-depth', width: N, height: N, headless: true, warp, draw: () => {} });
await engine.start();
try {
  const r = await fight(engine.renderer);
  check(r.reversed && r.green === 0 && r.red === r.n, `engine's native renderer runs reversed depth and the near face wins everywhere (${JSON.stringify(r)})`);
  for (const samples of [1, 4]) {
    const st = await stencil(engine.renderer, samples);
    check(st.ok, `reversed depth with a stencil buffer (three picks depth32float-stencil8${samples > 1 ? ', MSAA resolved' : ''}): the stencil mask shows (${JSON.stringify(st)})`);
  }
} finally { await engine.dispose?.(); }

const plain = await new NativeRenderer({ width: N, height: N, warp }).init();
try {
  const r = await fight(plain);
  check(!r.reversed && r.green > 0, `control: forward depth fights at 10 km, so the check above can see a fight (${JSON.stringify(r)})`);
} finally { plain.dispose(); }

if (failed) { console.error(`reversed-depth-check: ${failed} failed`); process.exit(1); }
console.log('reversed-depth-check ok');
