#!/usr/bin/env node
// 「绑定写、间接读」的屏障规则（addon graph.cpp rgIndirectRefs）：一块存储缓冲在一个 pass 里通过绑定的 UAV 写，
// 下一个 pass 不绑定它、只按 SRV 视图的堆索引读（光追读灯表、ReGIR 网格的读法）。渲染图推导不出间接读，
// 所以要靠两条规则：本次 UAV 写到的、有间接视图的资源写后置脏（下一次使用前补 UAV -> SRV 屏障）；
// 本次已被 UAV 绑定的资源不补它间接视图的 SRV 状态（同一次调用里先 UAV 后 SRV 是冲突的状态）。
//
// 五个用例，每个连跑 3 帧，每帧换一个模式：
//   compute       compute A 用 UAV 写，compute B 按堆索引读出来写进另一个缓冲（各是一个图节点）
//   compute+dirty 同上，但 A 之前先 writeBuffer 另一块间接资源，让脏标记在 A 之前已为真（建格紧跟灯表上传时的情形）
//   draw / draw+dirty  A 换成一次 draw，片元着色器用 UAV 写
//   one node      C、A、B 三个 dispatch 在同一个节点里：C 先把脏标记用掉，A 时标记为假，B 之前的 SRV 只能来自「写后置脏」
//                 （前面几个用例里，换命令列表或别的置脏也会让 B 补上状态，单靠它们查不出这一条）
// 每帧查三样：
//   - 读回比对：B 读到的是 A 这一帧写的模式；
//   - 回放时这块缓冲被放成的状态（native.debugWatchStates，U = UAV，S = SRV，| = 一次 draw / dispatch）：A 之前只放 U、
//     B 之前放 S，也就是整帧恰好是 "U|S|"（one node 是 "S|U|S|"，C 之前那次是补的间接状态）。这一条是主要的判据：引擎全走堆索引（bindless），GPU 端校验看不到这类状态错
//     （修之前的代码在前四个用例里 A 内部都是先 U 后 S，GBV 一条不报），读回值在显卡上又多半碰巧是对的；
//   - 父进程开 THREEDOG_NATIVE_DEBUG + THREEDOG_NATIVE_GBV 起一个子进程跑全部用例，子进程不能有调试层报错或警告。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.argv.includes('--child')) {
  const env = { ...process.env, THREEDOG_NATIVE_DEBUG: '1', THREEDOG_NATIVE_GBV: '1' };
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child'], { env, encoding: 'utf8', maxBuffer: 1 << 26 });
  process.stdout.write(r.stdout || '');
  // 调试层把 INFO 级的对象创建 / 销毁和启动选项也存进队列（d3d12DumpDebug 不分级别全打），这些不算问题
  const benign = /^\[d3d12\] (Create|Destroy|Live) |^\[d3d12\] Device Debug Layer Startup Options/;
  const lines = (r.stderr || '').split(/\r?\n/);
  const msgs = lines.filter(l => l.startsWith('[d3d12]') && !benign.test(l));
  const other = lines.filter(l => l.trim() && !l.startsWith('[d3d12]'));
  if (other.length) process.stderr.write(other.join('\n') + '\n');
  for (const m of msgs.slice(0, 10)) console.error(m);
  if (r.status !== 0 || /^FAIL/m.test(r.stdout || '')) { console.error(`FAIL child exited with ${r.status}`); process.exit(1); }
  if (msgs.length) { console.error(`FAIL ${msgs.length} D3D12 debug-layer / GPU-validation messages`); process.exit(1); }
  console.log('ok   no D3D12 debug-layer / GPU-validation messages');
  process.exit(0);
}

await import('../src/register.js');
const THREE = await import('three/webgpu');
const { Fn, uniform, instancedArray, instanceIndex, If, screenCoordinate, uint, vec4, atomicStore } = await import('three/tsl');
const { Node, CodeNode } = await import('three/src/nodes/Nodes.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

const SIDE = 64, N = SIDE * SIDE;   // draw 用例：64×64 的目标，一个像素写一个元素
const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
const backend = renderer.backend;
let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.log(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// 按堆索引读一个 StructuredBuffer<uint> 的元素：读的一方不绑定这块缓冲，跟光追读灯表一样
const _readCode = new CodeNode('uint _iwRead( uint h, uint i ) { StructuredBuffer<uint> b = ResourceDescriptorHeap[NonUniformResourceIndex( h )]; return b[i]; }');
class HeapRead extends Node {
  constructor(heapIdx, index) { super('uint'); this.heapIdx = heapIdx; this.index = index; }
  generate(builder) {
    _readCode.build(builder);
    builder.addInclude(_readCode);
    return `_iwRead( ${this.heapIdx.build(builder, 'uint')}, ${this.index.build(builder, 'uint')} )`;
  }
}

const expected = (pattern, i) => (Math.imul(i + 1, 2654435761) ^ pattern) >>> 0;
const value = (pattern, i) => i.add(1).mul(2654435761).bitXor(pattern);   // 同上的 TSL 版（uint 乘法回绕）

// 被「绑定写、间接读」的缓冲，读出来的结果，和让脏标记提前为真用的另一块间接资源。
// target 声明成原子缓冲：WebGPU 规则下片元阶段只有原子存储缓冲可写（HLSLNodeBuilder.getNodeAccess），draw 用例要用 UAV 写它
const target = instancedArray(N, 'uint').toAtomic();
const result = instancedArray(N, 'uint');
const pattern = uniform(0, 'uint'), heapIdx = uniform(0, 'uint');
const other = native.createBuffer(64, 'structured', 4);
native.getHeapIndex(other);   // 登记成间接资源：之后对它 writeBuffer 会置脏

const writeA = Fn(() => { If(instanceIndex.lessThan(N), () => { atomicStore(target.element(instanceIndex), value(pattern, instanceIndex)); }); })().compute(N, [64]);
writeA.name = 'iw.writeA';
const readB = Fn(() => { If(instanceIndex.lessThan(N), () => { result.element(instanceIndex).assign(new HeapRead(heapIdx, instanceIndex)); }); })().compute(N, [64]);
readB.name = 'iw.readB';
const scratch = instancedArray(64, 'uint');
const touchC = Fn(() => { scratch.element(instanceIndex).assign(instanceIndex); })().compute(64, [64]);
touchC.name = 'iw.touchC';

// draw 版的 A：铺满 64×64 目标的一个四边形，每个片元把自己的像素序号对应的元素写进 target
const rt = new THREE.RenderTarget(SIDE, SIDE);
const quadMat = new THREE.MeshBasicNodeMaterial();
quadMat.fragmentNode = Fn(() => {
  const i = uint(screenCoordinate.y).mul(SIDE).add(uint(screenCoordinate.x));
  atomicStore(target.element(i), value(pattern, i));
  return vec4(1, 1, 1, 1);
})();
const quadScene = new THREE.Scene();
quadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMat));
const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
quadCam.position.z = 0.5;

const out = new Uint32Array(N);
const readResult = () => { native.readBuffer(backend.get(result.value).id, 0, out.byteLength, new Uint8Array(out.buffer)); return out; };

let heapReady = false;
function ensureHeapIndex() {
  if (heapReady) return;
  // target 的 SRV 视图（步长 4）登记成间接资源：B 只拿它的堆索引，不绑定它
  const view = backend._storageView(target.value, { readOnly: true, elemStride: 4 });
  heapIdx.value = native.getHeapIndex(view);
  heapReady = true;
}

async function runCase(name, kind, dirtyFirst, want) {
  const useDraw = kind === 'draw';
  let ok = true, bad = '';
  const logs = [];
  for (let f = 0; f < 3; f++) {
    renderer.beginFrame();
    const watching = heapReady;   // 第一次登记堆索引那帧多跑一次 A，不记
    if (watching) native.debugWatchStates(backend.get(target.value).id);
    pattern.value = (0x1234567 * (f + 1) + (useDraw ? 77 : 0) + (dirtyFirst ? 991 : 0)) >>> 0;
    if (!heapReady) {
      // 第一次：先让 target 的缓冲建出来（跑一次 A），再登记堆索引；结果不检查
      renderer.compute(writeA);
      ensureHeapIndex();
    }
    if (dirtyFirst) native.writeBuffer(other, 0, new Uint32Array([f, f + 1, f + 2, f + 3]));
    if (useDraw) { renderer.setRenderTarget(rt); renderer.render(quadScene, quadCam); renderer.setRenderTarget(null); }
    else if (kind === 'oneNode') renderer.compute([touchC, writeA, readB]);   // 一次 beginCompute：三个 dispatch 同在一个节点
    else renderer.compute(writeA);
    if (kind !== 'oneNode') renderer.compute(readB);
    const got = readResult();
    if (watching) logs.push(native.debugWatchStates(0));
    for (let i = 0; i < N; i++) {
      if (got[i] !== expected(pattern.value, i)) { ok = false; bad = `frame ${f}: element ${i} = ${got[i]}, expected ${expected(pattern.value, i)}`; break; }
    }
    if (!ok) break;
  }
  check(ok, `${name}: pass B reads by heap index what pass A wrote through its UAV binding, 3 frames${bad ? ` (${bad})` : ''}`);
  check(logs.length >= 2 && logs.every(l => l === want), `${name}: target is UAV for A only, SRV before B (states per call: ${logs.join(' , ')}; want ${want})`);
}

try {
  await runCase('compute', 'compute', false, 'U|S|');
  await runCase('compute+dirty', 'compute', true, 'U|S|');
  await runCase('draw', 'draw', false, 'U|S|');
  await runCase('draw+dirty', 'draw', true, 'U|S|');
  await runCase('one node', 'oneNode', false, 'S|U|S|');
} finally {
  await renderer.dispose();
}
process.exit(failed ? 1 : 0);
