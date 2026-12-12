#!/usr/bin/env node
// 间接 dispatch 里着色器读到的 numWorkgroups 是参数缓冲里的真组数（不是占位），instanceIndex 按它展开多维 dispatch，跟 WebGPU 一样。
// 一个 64 线程的 compute 先直接 dispatch 一次（组数在推常量里），再按参数缓冲 (3, 2, 2) 间接 dispatch 两次（第二次前改成 (2, 3, 1)）：
//   - 每个元素写自己的 instanceIndex：所有 64·x·y·z 个元素都写到、值等于下标（占位 1,1,1 时 y、z 方向的线程会撞到同一批下标，后面一段没人写）；
//   - 再写一份 numWorkgroups，三个分量等于参数缓冲里的组数。
// 用法：node examples/indirect-numworkgroups-check.mjs [--warp]
import '../src/register.js';

const warp = process.argv.includes('--warp');
const THREE = await import('three/webgpu');
const { Fn, instancedArray, instanceIndex, numWorkgroups, If, uint } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 64, height: 64, warp }).init();
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const MAX = 64 * 3 * 3 * 2;
const idx = instancedArray(MAX, 'uint');
const groups = instancedArray(3, 'uint');
const args = new THREE.IndirectStorageBufferAttribute(new Uint32Array([3, 2, 2]), 1);
const kernel = Fn(() => {
  If(instanceIndex.lessThan(uint(MAX)), () => { idx.element(instanceIndex).assign(instanceIndex.add(1)); });   // +1: 0 means "never written"
  If(instanceIndex.equal(uint(0)), () => {
    groups.element(uint(0)).assign(numWorkgroups.x);
    groups.element(uint(1)).assign(numWorkgroups.y);
    groups.element(uint(2)).assign(numWorkgroups.z);
  });
})().computeKernel([64]);
const clear = Fn(() => { idx.element(instanceIndex).assign(uint(0)); })().compute(MAX, [64]);

const read = async node => new Uint32Array(await renderer.getArrayBufferAsync(node.value));

try {
  // direct: counts from the push constants (18 groups in x)
  renderer.compute(clear);
  renderer.compute(kernel, [MAX / 64, 1, 1]);
  let got = await read(idx), g = await read(groups);
  check(got.every((v, i) => v === i + 1), `direct dispatch: all ${MAX} elements written with their index`);
  check(g[0] === MAX / 64 && g[1] === 1 && g[2] === 1, `direct dispatch: numWorkgroups ${[...g]} = ${MAX / 64},1,1`);

  for (const dims of [[3, 2, 2], [2, 3, 1]]) {
    args.array.set(dims); args.needsUpdate = true;
    renderer.compute(clear);
    renderer.compute(kernel, args);
    got = await read(idx); g = await read(groups);
    const n = 64 * dims[0] * dims[1] * dims[2];
    let wrong = -1;
    for (let i = 0; i < MAX; i++) if (got[i] !== (i < n ? i + 1 : 0)) { wrong = i; break; }
    check(wrong < 0, `indirect ${dims}: elements [0, ${n}) hold their index, the rest untouched${wrong >= 0 ? ` (element ${wrong} = ${got[wrong]})` : ''}`);
    check(g[0] === dims[0] && g[1] === dims[1] && g[2] === dims[2], `indirect ${dims}: numWorkgroups ${[...g]}`);
  }
} finally {
  await renderer.dispose();
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('indirect-numworkgroups-check passed');
