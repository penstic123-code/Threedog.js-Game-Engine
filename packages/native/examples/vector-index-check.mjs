#!/usr/bin/env node
// 运行时下标取向量/矩阵分量按 WGSL 的规矩夹到最后一个分量（HLSL 里越界是未定义行为，真显卡会读到垃圾）。
// 一个 compute 每线程 i（0..18，同 three DenoiseNode 的 vec4 下标范围）：
//   - 读：out[i] = v[i]，v = (10,20,30,40) 的局部变量；i ≥ 4 时应得 40；
//   - 读矩阵列：m[i].x，m 是 mat3 局部变量，i ≥ 3 时应得第 3 列；
//   - 写：w = 0 向量，w[i] = 1，再存 w 四个分量之和与 w.w：越界写落到最后一个分量；
//   - 对照：存储缓冲本身按 instanceIndex 取元素不受影响（下标 0..18 都写到自己的位置）。
// 用法：node examples/vector-index-check.mjs [--warp]
import '../src/register.js';

const warp = process.argv.includes('--warp');
const { Fn, instancedArray, instanceIndex, vec4, mat3, vec3, float } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 16, height: 16, warp }).init();
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const N = 19;
const out = instancedArray(N, 'vec4');
const kernel = Fn(() => {
  const i = instanceIndex;
  const v = vec4(10, 20, 30, 40).toVar();
  const m = mat3(vec3(1, 0, 0), vec3(2, 0, 0), vec3(3, 0, 0)).toVar();
  const w = vec4(0).toVar();
  w.element(i).assign(float(1));
  out.element(i).assign(vec4(v.element(i), m.element(i).x, w.x.add(w.y).add(w.z).add(w.w), w.w));
})().compute(N, [64]);

try {
  renderer.compute(kernel);
  const got = new Float32Array(await renderer.getArrayBufferAsync(out.value));
  check(got.length === N * 4, 'readback includes exactly four floats per invocation');
  for (let i = 0; i < N; i++) {
    const r = got.subarray(i * 4, i * 4 + 4);
    const want = [10 * (Math.min(i, 3) + 1), Math.min(i, 2) + 1, 1, i >= 3 ? 1 : 0];
    check(r.every((x, k) => x === want[k]), `i=${i}: v[i], m[i].x, sum(w), w.w = ${[...r]} (want ${want})`);
  }
} finally {
  await renderer.dispose();
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('vector-index-check passed');
