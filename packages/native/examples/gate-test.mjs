// 渲染图 G4 剪 pass 的回归：frame.gate 关掉一个效果节点 B，替身顶上，只喂 B 的 pre pass 被 C++ 传递剪掉；再打开，画面回到原样。
//   pre = pass(scene)          只被 B 读。three 是拉取式的：只经由 B 的材质拉到的输入，B 不画它自然也不跑；
//                              这里再让一个 driver 节点每帧照常调度它（像被别的东西排进帧里、却没人真读它），C++ 的剪枝要把它剪掉
//   B   = rtt(pre * 0.5)       效果节点（frame.gate 交给图，关掉时替身是白色）
//   out = main * B.r           关掉 B 时 = main（白色替身 = 1），跟只画 main 的参考图逐像素相同
// 检查：B 关掉后 culled 里有 B（原因是 gate 给的）和 pre（「只被关掉的 B 读」），pass 表里没有这两个；画面 = 参考；
// 打开后两个都回来、画面 = 关之前；全程第 5 帧以后着色器编译 0 次。
//   node examples/gate-test.mjs [--warp]
import '../src/register.js';
const THREE = await import('three');
const { default: RenderPipeline } = await import('three/src/renderers/common/RenderPipeline.js');
const { pass, rtt, vec4, float } = await import('three/tsl');
const { default: Node } = await import('three/src/nodes/core/Node.js');
const { NodeUpdateType } = await import('three/src/nodes/core/constants.js');

const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const W = 96, H = 64;
const renderer = await new NativeRenderer({ width: W, height: H, warp: process.argv.includes('--warp') }).init();
const fail = msg => { throw new Error(`gate-test: ${msg}`); };
try {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0.2, 0.3, 0.4);
  for (let k = 0; k < 3; k++) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL(k / 3, 0.7, 0.5) }));
    m.position.set(k - 1, 0, 0);
    m.rotation.set(0.4, 0.6 * k, 0);
    scene.add(m);
  }
  const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 20);
  camera.position.set(0, 0.5, 3.5);
  camera.lookAt(0, 0, 0);

  const pre = pass(scene, camera);
  pre.renderTarget.texture.name = 'pre';
  const B = rtt(pre.getTextureNode().mul(0.5));
  B.renderTarget.texture.name = 'B';
  // 每帧通过 NodeFrame 调度 pre（尊重 updateBeforeType，所以 pre 被剪时它也不跑），自身输出 0
  class Driver extends Node {
    constructor() { super('float'); this.updateBeforeType = NodeUpdateType.FRAME; }
    updateBefore(nodeFrame) { nodeFrame.updateBeforeNode(pre); }
    setup() { return float(0); }
  }
  const driver = new Driver();
  const main = pass(scene, camera);
  main.renderTarget.texture.name = 'main';
  const pipeline = new RenderPipeline(renderer);
  const full = vec4(main.getTextureNode().rgb.mul(B.r.add(0.5)).add(driver), 1);   // B 开着时画面跟只画 main 不一样
  const plain = vec4(main.getTextureNode().rgb.mul(1.5).add(driver), 1);         // 参考：B 换成白色替身后应得的画面

  let compiles = 0;
  const cp = renderer.backend.createProgram.bind(renderer.backend);
  renderer.backend.createProgram = p => { compiles++; return cp(p); };
  const frame = renderer.frame;
  const draw = n => { for (let i = 0; i < n; i++) { renderer.beginFrame(); pipeline.render(); } return Buffer.from(renderer.readPixels()); };
  const meanDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
  const names = () => frame.describe().passes.map(p => p.name);

  pipeline.outputNode = plain;
  const ref = draw(3);
  pipeline.outputNode = full;
  pipeline.needsUpdate = true;
  frame.gate(pre, true);
  frame.gate(B, true, { standIn: 'white' });
  const on = draw(6);
  const c0 = compiles;
  if (!names().includes('pre') || !names().includes('B')) fail(`all on: pass table ${names()}`);
  if (meanDiff(on, ref) === 0) fail('B on should change the picture (test is not testing anything)');

  frame.gate(B, false, { why: 'test: B off', standIn: 'white' });
  const off = draw(6);   // 第 1 帧 B 关、pre 还跑；帧末 C++ 发现 pre 只喂 B；第 2 帧起 pre 也关
  const d = frame.describe();
  const culled = Object.fromEntries((d.culled || []).map(c => [c.name, c.why]));
  console.log(`gate-test: culled ${JSON.stringify(d.culled)}; passes ${names().join(',')}; mean diff vs reference ${meanDiff(off, ref)}`);
  if (culled.B !== 'test: B off') fail(`B not culled with its reason: ${JSON.stringify(d.culled)}`);
  if (!/only read by culled B/.test(culled.pre ?? '')) fail(`pre not pruned transitively: ${JSON.stringify(d.culled)}`);
  if (names().includes('pre') || names().includes('B')) fail(`culled passes still ran: ${names()}`);
  if (meanDiff(off, ref) !== 0) fail(`B off: picture differs from the reference by ${meanDiff(off, ref)}`);

  const other = await new NativeRenderer({ width: W, height: H, warp: process.argv.includes('--warp') }).init();
  try {
    other.beginFrame();
    const empty = other.frame.describe();
    if (empty.standIns !== 0 || empty.culled.length) fail('empty renderer inherited another frame table');
    if (meanDiff(draw(3), ref) !== 0 || !frame.describe().standIns) fail('returning to the gated renderer lost its stand-in');
  } finally { await other.dispose(); }

  frame.gate(B, true, { standIn: 'white' });
  const back = draw(3);
  console.log(`gate-test: back on: culled ${JSON.stringify(frame.describe().culled)}; passes ${names().join(',')}; mean diff vs before ${meanDiff(back, on)}; shader compiles after warm-up ${compiles - c0}`);
  if (frame.describe().culled.length) fail('culled not empty after turning B back on');
  if (meanDiff(back, on) !== 0) fail(`back on: picture differs from before by ${meanDiff(back, on)}`);
  if (compiles !== c0) fail(`${compiles - c0} shader compiles while gating (materials must not recompile)`);
  frame.gate(B, false, { standIn: 'white' });
  draw(4);
  if (!frame.describe().culled.some(c => c.name === 'pre')) fail('release needs an auto-pruned producer');
  frame.release(B);
  if (meanDiff(draw(3), on) !== 0 || frame.describe().culled.length) fail('release left upstream output pruned');
  if (compiles !== c0) fail('release recompiled shaders');
  if (frame.describe().memory.aliasViolations) fail('resource alias violation');
  pipeline.dispose();
} finally {
  await renderer.dispose();
}
