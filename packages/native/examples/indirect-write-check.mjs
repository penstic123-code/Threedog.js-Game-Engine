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
  if (/^SKIP /m.test(r.stdout || '')) process.exit(0);
  if (!/^ok   gpuValidationReceipt clean/m.test(r.stdout || '')) throw Error('missing GPU validation receipt');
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
const initial = native.gpuValidationReceipt?.(false);
if (!initial?.observed.debugLayer || !initial.observed.gbv || !initial.observed.enabledBeforeDeviceCreate || !initial.observed.infoQueue) {
  await renderer.dispose();
  console.log('SKIP D3D12 debug layer and GPU validation with info queue required');
  process.exit(0);
}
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

async function runParentMultiViewReleaseCase() {
  // Parent storage buffer has TWO indirect views (v1, v2). Release v1, then writeBuffer(parent).
  // g_indirectParents refcount must stay 1 so writeBuffer(parent) STILL dirties indirect state before v2 heap read!
  const parentId = native.createStorageBuffer(256, false);
  const v1 = native.createStorageView(parentId, false, 4);
  const v2 = native.createStorageView(parentId, false, 4);
  native.getHeapIndex(v1);
  const v2Heap = native.getHeapIndex(v2);
  native.release(v1);

  const outBuf = instancedArray(64, 'uint');
  const hUni = uniform(v2Heap, 'uint');
  const readV2 = Fn(() => {
    If(instanceIndex.lessThan(64), () => {
      outBuf.element(instanceIndex).assign(new HeapRead(hUni, instanceIndex));
    });
  })().compute(64, [64]);
  readV2.name = 'iw.readV2';

  const payload = new Uint32Array(64);
  for (let i = 0; i < 64; i++) payload[i] = 0x55aa0000 + i;

  renderer.beginFrame();
  // Prime once so outBuf exists and g_indirectDirty is cleared by touchC
  renderer.compute(touchC);
  native.debugWatchStates(parentId);
  native.writeBuffer(parentId, 0, payload);
  renderer.compute(readV2);
  const got = new Uint32Array(64);
  native.readBuffer(backend.get(outBuf.value).id, 0, got.byteLength, new Uint8Array(got.buffer));
  const stateLog = native.debugWatchStates(0);

  let dataOk = true;
  for (let i = 0; i < 64; i++) { if (got[i] !== payload[i]) { dataOk = false; break; } }
  // S| (touchC consumed initial dirty flag) -> o (CopyDest from writeBuffer) -> S| (ShaderResource before readV2 dispatch).
  check(dataOk, `p0-3 multi-view release: writeBuffer(parent) visible to surviving indirect view v2`);
  check(stateLog === 'S|oS|', `p0-3 multi-view release: state log expected S|oS|, got ${stateLog}`);

  native.release(v2);
  native.release(parentId);
}

async function runRtvIndirectTextureCase() {
  // Texture T registered via getHeapIndex(T) is rendered to by 2 draws in ONE render pass (with another indirect buffer dirtying g_indirectDirty!),
  // then read by heap index in the next compute dispatch.
  // T MUST stay in RenderTarget ('o') throughout both draws (NEVER transitioned to 'S' mid-pass!), then transition to 'S' before compute!
  const indRt = new THREE.RenderTarget(16, 16, { depthBuffer: false });
  const twoDrawScene = new THREE.Scene();
  const cUniform = uniform(new THREE.Color(0.25, 0.75, 0.5));
  const mat1 = new THREE.MeshBasicNodeMaterial(); mat1.colorNode = cUniform;
  const mat2 = new THREE.MeshBasicNodeMaterial(); mat2.colorNode = cUniform;
  const m1 = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat1);
  const m2 = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat2); m2.position.z = 0.01;
  twoDrawScene.add(m1, m2);

  // Warm once to create native texture handle
  renderer.beginFrame();
  renderer.setRenderTarget(indRt); renderer.render(twoDrawScene, quadCam); renderer.setRenderTarget(null);
  backend._sync();
  const rtTexId = backend.get(indRt.texture).id;
  const rtHeap = native.getHeapIndex(rtTexId);

  const outColor = instancedArray(4, 'uint');
  const texH = uniform(rtHeap, 'uint');
  const _sampleCenterCode = new CodeNode('uint _iwReadTexR8( uint h, uint ch ) { Texture2D<float4> t = ResourceDescriptorHeap[NonUniformResourceIndex( h )]; float4 v = t.Load( int3( 8, 8, 0 ) ); float c = ch == 0u ? v.x : (ch == 1u ? v.y : (ch == 2u ? v.z : v.w)); return uint( clamp( c, 0.0, 1.0 ) * 255.0 + 0.5 ); }');
  class HeapTexChan extends Node {
    constructor(heapIdx, ch) { super('uint'); this.heapIdx = heapIdx; this.ch = ch; }
    generate(builder) {
      _sampleCenterCode.build(builder);
      builder.addInclude(_sampleCenterCode);
      return `_iwReadTexR8( ${this.heapIdx.build(builder, 'uint')}, ${this.ch.build(builder, 'uint')} )`;
    }
  }
  const readTexClean = Fn(() => {
    If(instanceIndex.lessThan(4), () => {
      outColor.element(instanceIndex).assign(new HeapTexChan(texH, instanceIndex));
    });
  })().compute(4, [4]);
  readTexClean.name = 'iw.readIndirectRtv';

  // Prime outColor buffer
  renderer.beginFrame();
  renderer.compute(readTexClean);
  backend._sync();

  // Real test frame: dirty another indirect buffer so g_indirectDirty=true entering the render pass,
  // render 2 draws to indRt, then compute reads indRt by heap index.
  cUniform.value.setRGB(0.2, 0.8, 0.4);
  renderer.beginFrame();
  native.debugWatchStates(rtTexId);
  native.writeBuffer(other, 0, new Uint32Array([9, 8, 7, 6]));
  renderer.setRenderTarget(indRt);
  renderer.render(twoDrawScene, quadCam);
  renderer.setRenderTarget(null);
  renderer.compute(readTexClean);
  const rgba = new Uint32Array(4);
  native.readBuffer(backend.get(outColor.value).id, 0, rgba.byteLength, new Uint8Array(rgba.buffer));
  const stateLog = native.debugWatchStates(0);

  // Expect 'o' (RenderTarget) before the 2 draws ('||'), NEVER 'S' between draws, then 'S' before compute ('|') -> 'o||S|'
  check(stateLog === 'o||S|', `p0-3 rtv indirect texture: stays RT across 2 draws then SRV before compute (got ${stateLog}, want o||S|)`);
  check(Math.abs(rgba[0] - 51) <= 3 && Math.abs(rgba[1] - 204) <= 3 && Math.abs(rgba[2] - 102) <= 3,
    `p0-3 rtv indirect texture: compute readback matches rendered color (got [${[...rgba]}], want ~[51,204,102,255])`);
  indRt.dispose();
}

async function runMsaaDepthResolveIndirectCase() {
  // MSAA depth resolved to resolveDepth texture registered via getHeapIndex -> compute reads resolved depth by heap index.
  const msaaDepth = native.createTexture(16, 16, 'depth32float', true, 1, { sampleCount: 4 });
  const resolvedDepth = native.createTexture(16, 16, 'depth32float', true, 1, {});
  const depthHeap = native.getHeapIndex(resolvedDepth);

  const _readDepthCode = new CodeNode('uint _iwReadDepth( uint h ) { Texture2D<float> t = ResourceDescriptorHeap[NonUniformResourceIndex( h )]; return asuint( t.Load( int3( 8, 8, 0 ) ) ); }');
  class HeapDepthRead extends Node {
    constructor(heapIdx) { super('uint'); this.heapIdx = heapIdx; }
    generate(builder) {
      _readDepthCode.build(builder);
      builder.addInclude(_readDepthCode);
      return `_iwReadDepth( ${this.heapIdx.build(builder, 'uint')} )`;
    }
  }
  const outDepth = instancedArray(4, 'uint');
  const dH = uniform(depthHeap, 'uint');
  const readDepth = Fn(() => {
    If(instanceIndex.equal(0), () => {
      outDepth.element(0).assign(new HeapDepthRead(dH));
    });
  })().compute(1, [1]);
  readDepth.name = 'iw.readMsaaResolvedDepth';

  // Prime outDepth
  renderer.beginFrame();
  renderer.compute(readDepth);
  backend._sync();

  // Frame: clear MSAA depth to 0.375 and resolveDepth in EndPass, then compute reads resolvedDepth by heap index.
  renderer.beginFrame();
  renderer.compute(touchC); // consumes any initial dirty flag!
  native.debugWatchStates(resolvedDepth);
  native.beginPass({
    colors: [],
    depth: msaaDepth,
    resolveDepth: resolvedDepth,
    clearDepth: 0.375,
    viewport: [0, 0, 16, 16],
  });
  native.endPass();
  renderer.compute(readDepth);
  const raw = new Uint32Array(1);
  native.readBuffer(backend.get(outDepth.value).id, 0, 4, new Uint8Array(raw.buffer));
  const f32 = new Float32Array(raw.buffer)[0];
  const stateLog = native.debugWatchStates(0);

  check(stateLog.endsWith('S|') && !stateLog.includes('SS'), `p0-3 msaa depth resolve indirect: transitions to SRV before compute (got ${stateLog})`);
  check(Math.abs(f32 - 0.375) < 1e-4, `p0-3 msaa depth resolve indirect: compute readback depth expected 0.375, got ${f32}`);

  native.release(msaaDepth);
  native.release(resolvedDepth);
}

async function runNestedHoistedComputeAndConflictCase() {
  // 1. Nested compute node recorded while an outer render pass is open is hoisted BEFORE the render pass:
  //    must emit CopyDest -> ShaderResource ('S') before outer pass transitions to RenderTarget ('o'), with 0 GBV errors!
  const tex = native.createTexture(16, 16, 'rgba8unorm', true, 1, {});
  const hUni = uniform(native.getHeapIndex(tex), 'uint');
  const out = instancedArray(4, 'uint');
  const cNode = new CodeNode('uint _iwHoistRd(uint h){ Texture2D<float4> t=ResourceDescriptorHeap[NonUniformResourceIndex(h)]; return uint(round(t.Load(int3(0,0,0)).x*255.0)); }');
  class HoistRd extends Node {
    constructor(h) { super('uint'); this.h = h; }
    generate(b) { cNode.build(b); b.addInclude(cNode); return `_iwHoistRd(${this.h.build(b, 'uint')})`; }
  }
  const job = Fn(() => {
    If(instanceIndex.equal(0), () => { out.element(0).assign(new HoistRd(hUni)); });
  })().compute(1, [1]);
  job.name = 'iw.hoistedNestedCompute';

  renderer.beginFrame();
  renderer.compute(job);
  backend._sync();

  renderer.beginFrame();
  native.debugWatchStates(tex);
  native.writeTexture(tex, 16, 16, new Uint8Array(16 * 16 * 4).fill(200), 0, 0);
  native.beginPass({ colors: [tex], viewport: [0, 0, 16, 16] });
  renderer.compute(job); // hoisted ahead of outer render pass!
  native.endPass();
  const val = new Uint32Array(1);
  native.readBuffer(backend.get(out.value).id, 0, 4, new Uint8Array(val.buffer));
  const watch = native.debugWatchStates(0);
  check(watch.includes('S') && watch.indexOf('S') < watch.lastIndexOf('o'),
    `p0-3 nested hoisted compute in open pass: SRV transition emitted before outer RT pass (got ${watch})`);
  check(val[0] === 200, `p0-3 nested hoisted compute readback expected 200, got ${val[0]}`);
  native.release(tex);

  // 2. Illegal simultaneous same-subresource read + write in the same draw call must be rejected explicitly!
  const selfRt = new THREE.RenderTarget(16, 16, { depthBuffer: false });
  const selfScene = new THREE.Scene();
  const selfCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  selfCam.position.z = 0.5;
  selfScene.add(new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshBasicNodeMaterial({ map: selfRt.texture }),
  ));
  let rejectedConflict = false;
  renderer.beginFrame();
  renderer.setRenderTarget(selfRt);
  try {
    renderer.render(selfScene, selfCam);
    backend._sync();
  } catch (err) {
    rejectedConflict = /simultaneous read\/write/i.test(String(err?.message ?? err));
  } finally {
    renderer.setRenderTarget(null);
    selfRt.dispose();
  }
  check(rejectedConflict, 'p0-3 simultaneous same-subresource RTV + SRV draw binding rejected explicitly');
  check(renderer.backend._passDepth === 0, `p0-3 _passDepth restored to 0 immediately after rejected draw (got ${renderer.backend._passDepth})`);
  // Verify subsequent frame still renders cleanly with _passDepth === 0
  renderer.beginFrame();
  renderer.toneMapping = THREE.NoToneMapping;   // Compare the submitted color without the display transform.
  const recovery = new THREE.Scene();
  const green = new THREE.MeshBasicNodeMaterial({ color: 0x00ff00, toneMapped: false });
  recovery.add(new THREE.Mesh(selfScene.children[0].geometry, green));
  renderer.render(recovery, selfCam);
  backend._sync();
  const px = renderer.readPixels();
  const center = (32 * SIDE + 32) * 4;
  check(px[center + 1] > 200 && px[center] < 10 && px[center + 2] < 10 && backend._passDepth === 0,
    'p0-3 subsequent frame reads green with clean pass depth: ' + Array.from(px.subarray(center, center + 4)));
  green.dispose();
}

try {
  await runCase('compute', 'compute', false, 'U|S|');
  await runCase('compute+dirty', 'compute', true, 'U|S|');
  await runCase('draw', 'draw', false, 'U|S|');
  await runCase('draw+dirty', 'draw', true, 'U|S|');
  await runCase('one node', 'oneNode', false, 'S|U|S|');
  await runParentMultiViewReleaseCase();
  await runRtvIndirectTextureCase();
  await runMsaaDepthResolveIndirectCase();
  await runNestedHoistedComputeAndConflictCase();
  const receipt = native.gpuValidationReceipt(true);
  check(receipt.deviceGen === initial.deviceGen && !receipt.observed.deviceLost &&
    receipt.counts.corruption === 0 && receipt.counts.error === 0,
    `gpuValidationReceipt clean (corruption=${receipt.counts.corruption}, error=${receipt.counts.error})`);
} finally {
  await renderer.dispose();
}
process.exit(failed ? 1 : 0);
