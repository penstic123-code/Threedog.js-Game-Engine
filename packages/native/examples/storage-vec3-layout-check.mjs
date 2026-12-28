#!/usr/bin/env node
// 存储缓冲里 vec3 / mat3 的布局与 three 的 WebGPU 后端一致（WGSL：vec3 步长 16，mat3 三列各 16 字节共 48）：
//   - CPU 填的 vec3 属性建缓冲后补成 itemSize 4、数组按 4 个一组（three 的 WebGPU 后端同样改写属性）；
//   - compute 读 CPU 填的 vec3、整写 vec3、.xyz 赋标量、单分量写、运行时下标写，回读按 16 字节一个元素，补位不被写；
//   - 改 CPU 数组（补齐后的布局）再 needsUpdate，着色器读到新值（不再补第二次）；
//   - mat3：整写一个 mat3、整读后乘向量，回读每列 4 个 float（第 4 个不写）；缓冲按 WGSL 的 48 B 一个自己给（three 不补 mat3）；
//   - 结构体成员里的 mat3：结构体 { mat3 m; float s }（WGSL 每个 64 B：m 48 B + s，对齐 16），CPU 按这个布局填，着色器读 m 与 s 都不错位（不同元素也不串）。
// 用法：node examples/storage-vec3-layout-check.mjs [--warp]
import '../src/register.js';

const warp = process.argv.includes('--warp');
const THREE = await import('three/webgpu');
const { Fn, instancedArray, storage, instanceIndex, vec3, ivec3, mat3, float, int, uint, struct } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 16, height: 16, warp }).init();
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

const N = 4;
// CPU 填的 vec3 源：第 i 个 = (i, 10+i, 20+i)
const srcAttr = new THREE.StorageInstancedBufferAttribute(new Float32Array(N * 3).map((_, k) => (k % 3) * 10 + Math.floor(k / 3)), 3);
const src = storage(srcAttr, 'vec3', N).toReadOnly();
const copy = instancedArray(N, 'vec3');     // 整写：copy[i] = src[i] * 2
const parts = instancedArray(N, 'vec3');    // 单分量写 .y、运行时下标写第 (i % 3) 个
const splat = instancedArray(N, 'vec3');    // 整个 .xyz 赋一个标量（three 的 snow 示例 scale.xyz = ...）
const ints = instancedArray(N, 'ivec3');
// three 的 WebGPU 后端不补 mat3（instancedArray(N, 'mat3') 只有 36 B 一个，WGSL 按 48 B 取）：照 WGSL 布局自己给 12 个 float 一个
const mats = storage(new THREE.StorageInstancedBufferAttribute(new Float32Array(N * 12), 12), 'mat3', N);
const columns = storage(new THREE.StorageInstancedBufferAttribute(new Float32Array(N * 12), 12), 'mat3', N);
const prod = instancedArray(N, 'vec3');     // 整读 mat3 后乘 (1, 2, 3)

// 结构体里的 mat3：元素 i 的 m 三列 (i+1,2,3) (4,5,6) (7,8,9+i) 各占 4 个 float，s = 100+i 在第 13 个，整个元素 16 个 float
const Elem = struct({ m: 'mat3', s: 'float' }, 'Mat3Elem');
const elemData = new Float32Array(N * 16);
for (let i = 0; i < N; i++) elemData.set([i + 1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9 + i, 0, 100 + i], i * 16);
const elems = storage(new THREE.StorageInstancedBufferAttribute(elemData, 16), Elem, N).toReadOnly();
const fromStruct = instancedArray(N, 'vec3');   // m * (1, 2, 3) + s
const kernel = Fn(() => {
  const i = instanceIndex;
  copy.element(i).assign(src.element(i).mul(2));
  parts.element(i).y.assign(float(7));
  parts.element(i).element(i.mod(3)).addAssign(float(100));
  splat.element(i).xyz = float(i).add(0.5);
  ints.element(i).assign(ivec3(int(i), int(i).negate(), 5));
  mats.element(i).assign(mat3(vec3(1, 2, 3), vec3(4, 5, 6), vec3(7, 8, float(i))));
  columns.element(i).element(i.mod(3)).assign(mats.element(i).element(1));
  prod.element(i).assign(mats.element(i).mul(vec3(1, 2, 3)));
  fromStruct.element(i).assign(elems.element(i).get('m').mul(vec3(1, 2, 3)).add(elems.element(i).get('s')));
})().compute(N, [64]);

const read = async (node, Ctor = Float32Array) => new Ctor(await renderer.getArrayBufferAsync(node.value));
const PAD = 0;   // 补位从不被写，保持建缓冲时的 0

try {
  renderer.compute(kernel);
  check(srcAttr.itemSize === 4 && srcAttr.array.length === N * 4, `CPU vec3 attribute padded to itemSize 4 (itemSize ${srcAttr.itemSize}, length ${srcAttr.array.length})`);
  check(same([...srcAttr.array.subarray(4, 8)], [1, 11, 21, 0]), `padded source element 1 = ${[...srcAttr.array.subarray(4, 8)]}`);

  const c = await read(copy);
  check(c.length === N * 4, `vec3 storage reads back 16 B per element (${c.length / N} floats)`);
  check([...Array(N).keys()].every(i => same([...c.subarray(i * 4, i * 4 + 4)], [2 * i, 2 * (10 + i), 2 * (20 + i), PAD])), `whole vec3 write: ${[...c]}`);

  const p = await read(parts);
  check([...Array(N).keys()].every(i => {
    const want = [0, 7, 0, PAD]; want[i % 3] += 100;
    return same([...p.subarray(i * 4, i * 4 + 4)], want);
  }), `component and dynamic-index vec3 writes: ${[...p]}`);

  const sp = await read(splat);
  check([...Array(N).keys()].every(i => same([...sp.subarray(i * 4, i * 4 + 4)], [i + 0.5, i + 0.5, i + 0.5, PAD])), `.xyz = scalar: ${[...sp]}`);

  const it = await read(ints, Int32Array);
  check([...Array(N).keys()].every(i => same([...it.subarray(i * 4, i * 4 + 4)], [i, -i, 5, PAD])), `ivec3 write: ${[...it]}`);

  const m = await read(mats);
  check(m.length === N * 12, `mat3 storage reads back 48 B per element (${m.length / N} floats)`);
  check([...Array(N).keys()].every(i => same([...m.subarray(i * 12, i * 12 + 12)], [1, 2, 3, PAD, 4, 5, 6, PAD, 7, 8, i, PAD])), `mat3 columns padded to 4: ${[...m.subarray(0, 12)]} ...`);

  const indexed = await read(columns);
  check(indexed.every((x, k) => x === (Math.floor(k / 4) % 3 === Math.floor(k / 12) % 3 ? [4, 5, 6, PAD][k % 4] : 0)), 'dynamic column writes preserve adjacent columns and padding');
  const pr = await read(prod);
  // mat3 * (1,2,3) = c0 + 2 c1 + 3 c2
  check([...Array(N).keys()].every(i => same([...pr.subarray(i * 4, i * 4 + 3)], [1 + 8 + 21, 2 + 10 + 24, 3 + 12 + 3 * i])), `mat3 whole read then multiply: ${[...pr]}`);

  const fs = await read(fromStruct);
  // m * (1,2,3) = c0 + 2 c1 + 3 c2，再加 s
  check([...Array(N).keys()].every(i => same([...fs.subarray(i * 4, i * 4 + 3)], [i + 1 + 8 + 21 + 100 + i, 2 + 10 + 24 + 100 + i, 3 + 12 + 3 * (9 + i) + 100 + i])), `mat3 member of a storage struct reads at the WGSL layout: ${[...fs]}`);

  // CPU 改补齐后的数组再上传：着色器读到的是这份，不是再补一次的错位数据
  for (let i = 0; i < N; i++) srcAttr.array.set([100 + i, 200 + i, 300 + i], i * 4);
  srcAttr.needsUpdate = true;
  renderer.compute(kernel);
  const c2 = await read(copy);
  check([...Array(N).keys()].every(i => same([...c2.subarray(i * 4, i * 4 + 3)], [2 * (100 + i), 2 * (200 + i), 2 * (300 + i)])), `update of the padded array reaches the shader: ${[...c2]}`);
  check(srcAttr.array.length === N * 4, 'update does not pad a second time');
} finally {
  await renderer.dispose();
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('storage-vec3-layout-check passed');
