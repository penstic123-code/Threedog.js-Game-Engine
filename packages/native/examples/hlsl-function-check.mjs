// A shared TSL function survives a failed compilation. Zero counts use all 32 input bits.
import assert from 'node:assert/strict';
import '../src/register.js';
const { default: HLSLNodeBuilder } = await import('../src/HLSLNodeBuilder.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Fn, uint, instancedArray, instanceIndex, countLeadingZeros, countTrailingZeros, getCurrentStack, setCurrentStack } = await import('three/tsl');

const renderer = await new NativeRenderer({ width: 16, height: 16 }).init();
try {
  const compile = node => {
    const builder = new HLSLNodeBuilder(null, renderer);
    builder.setShaderStage('compute');
    return builder.buildFunctionCode(node);
  };
  const stack = getCurrentStack();
  let fail = true;
  const node = Fn(([x]) => {
    if (fail) throw new Error('injected function failure');
    return x.add(uint(1));
  }).setLayout({ name: 'retryFunction', type: 'uint', inputs: [{ name: 'x', type: 'uint' }] }).shaderNode;
  const layout = node.layout;
  try { assert.throws(() => compile(node), /injected function failure/); }
  finally { setCurrentStack(stack); }
  assert.equal(node.layout, layout);
  fail = false;
  assert.match(compile(node), /retryFunction/);

  const data = Uint32Array.of(0, 1, 2, 8, 0x80000000, 0xffffffff, 0xfffffffe, 0x00ff0000);
  const src = instancedArray(data, 'uint'), leading = instancedArray(data.length, 'uint'), trailing = instancedArray(data.length, 'uint');
  const kernel = Fn(() => {
    const x = src.element(instanceIndex);
    leading.element(instanceIndex).assign(countLeadingZeros(x));
    trailing.element(instanceIndex).assign(countTrailingZeros(x));
  })().compute(data.length, [64]);
  renderer.compute(kernel);
  assert.deepEqual(renderer.backend.shaderFaults, []);
  const read = async a => new Uint32Array(await renderer.getArrayBufferAsync(a.value));
  assert.deepEqual(await read(leading), data.map(Math.clz32));
  assert.deepEqual(await read(trailing), data.map(x => x ? 31 - Math.clz32(x & -x) : 32));
  kernel.dispose();
  for (const a of [src, leading, trailing]) a.value.dispose();
  console.log('PASS HLSL layout recovery and 32-bit leading/trailing zero counts');
} finally {
  await renderer.dispose();
}
