#!/usr/bin/env node
// 存储贴图的 UAV 屏障：compute 里只读的存储贴图（READ_ONLY）走只读 UAV 视图，连续只读之间不放 UAV 屏障，写后读、读后写照样放。
// 一张 16×16 的 float 存储贴图，按顺序各自 dispatch：写 W1 → 只读 R1、R2、R3 → 写 W2 → 只读 R4（只读的把读到的值存进各自的缓冲）。
//   - 回放日志（debugWatchStates，记号见 graph.cpp uavBarrierMode）：U = 屏障开着放、R = 写后第一次只读（放最后一个）、r = 只读接只读（不放）；
//     期望 U R r r U R：只读链里只有第一个放屏障，写的两次和写后的读都放；
//   - 数据：R1–R3 读到 W1 写的值，R4 读到 W2 写的值（写后读的屏障挡住了）。
// Early replay (pending uploads over the threshold, lowered with debugEarlyReplayBytes): W1 R1 replay first and the command list stays open,
//   R2 W2 R4 replay into the same list at the submit. NVRHI's toggle is still off, R2 is a read after a read: want U R r U R
//   (R2 turns into R if the submit forgets the toggles as if the list were new).
// 用法：node examples/storage-texture-barrier-check.mjs [--warp]
import '../src/register.js';

const warp = process.argv.includes('--warp');
const THREE = await import('three/webgpu');
const { Fn, instancedArray, instanceIndex, storageTexture, textureStore, uvec2, vec4, float } = await import('three/tsl');
const { NodeAccess } = await import('three/src/nodes/core/constants.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

const renderer = await new NativeRenderer({ width: 16, height: 16, warp }).init();
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const W = 16, N = W * W;
const tex = new THREE.StorageTexture(W, W);
tex.type = THREE.FloatType;
const writeTex = storageTexture(tex).setAccess(NodeAccess.WRITE_ONLY);
const readTex = storageTexture(tex).setAccess(NodeAccess.READ_ONLY);
const coord = () => uvec2(instanceIndex.mod(W), instanceIndex.div(W));

const write = k => Fn(() => { textureStore(writeTex, coord(), vec4(float(instanceIndex), k, 0, 1)); })().compute(N, [64]);
const outs = [0, 1, 2, 3].map(() => instancedArray(N, 'vec4'));
const read = out => Fn(() => { out.element(instanceIndex).assign(readTex.load(coord())); })().compute(N, [64]);
const [w1, w2] = [write(1), write(2)];
const reads = outs.map(read);

const values = async out => new Float32Array(await renderer.getArrayBufferAsync(out.value));
const holds = (arr, k) => [...Array(N).keys()].every(i => arr[i * 4] === i && arr[i * 4 + 1] === k);

try {
  // 先把管线都建好、贴图的视图都登记了（第一次 dispatch 编译着色器），再录一轮看日志
  for (const c of [w1, ...reads, w2]) renderer.compute(c);
  await values(outs[3]);

  native.debugWatchStates(renderer.backend.get(tex).id);
  renderer.compute(w1);
  renderer.compute(reads[0]); renderer.compute(reads[1]); renderer.compute(reads[2]);
  renderer.compute(w2);
  renderer.compute(reads[3]);
  const got = await Promise.all(outs.map(values));   // 回读会提交并回放
  const log = native.debugWatchStates(0);
  const marks = log.replace(/[^URr]/g, '');
  check(marks === 'URrrUR', `UAV barrier modes for W1 R1 R2 R3 W2 R4: ${marks} (log ${log}; want URrrUR)`);
  for (let k = 0; k < 3; k++) check(holds(got[k], 1), `R${k + 1} reads what W1 wrote`);
  check(holds(got[3], 2), 'R4 reads what W2 wrote (write -> read barrier kept)');

  native.debugWatchStates(renderer.backend.get(tex).id);
  renderer.compute(w1);
  renderer.compute(reads[0]);
  const prev = native.debugEarlyReplayBytes(0);   // the next node with an upload replays everything emitted so far, the command list stays open
  const scratch = native.createBuffer(16, 'vertex');
  native.writeBuffer(scratch, 0, new Uint8Array(16));
  native.debugEarlyReplayBytes(prev);
  renderer.compute(reads[1]);
  renderer.compute(w2);
  renderer.compute(reads[3]);
  const got2 = await Promise.all([outs[0], outs[1], outs[3]].map(values));
  const log2 = native.debugWatchStates(0);
  native.release(scratch);
  const marks2 = log2.replace(/[^URr]/g, '');
  check(marks2 === 'URrUR', `after an early replay, UAV barrier modes for W1 R1 | R2 W2 R4: ${marks2} (log ${log2}; want URrUR)`);
  check(holds(got2[0], 1) && holds(got2[1], 1) && holds(got2[2], 2), 'after an early replay R1 R2 read W1, R4 reads W2');
} finally {
  await renderer.dispose();
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('storage-texture-barrier-check passed');
