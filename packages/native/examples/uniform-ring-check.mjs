import assert from 'node:assert/strict';
import { native } from '../src/addon.js';

// Exercise the real upload ring, including args SRV allocations and deferred graph replay.
for (let device = 0; device < 2; device++) {
  console.log('adapter', native.init(false, false));
  const handles = new Set();
  const own = id => { handles.add(id); return id; };
  const drop = id => { native.release(id); handles.delete(id); };
  const uniform = (bytes = 16) => own(native.createBuffer(bytes, 'uniform'));
  const stream = (...words) => native.executeStream(Uint32Array.from(words), words.length);
  try {
    const shader = own(native.createShader(`
      cbuffer P : register(b0) { uint4 a; uint4 b; };
      struct Data { uint value; };
      [numthreads(1,1,1)] void main() {
        StructuredBuffer<uint> ids = ResourceDescriptorHeap[a.x];
        ConstantBuffer<Data> src = ResourceDescriptorHeap[ids[a.y]];
        ConstantBuffer<Data> index = ResourceDescriptorHeap[ids[a.y + 1]];
        RWByteAddressBuffer dst = ResourceDescriptorHeap[ids[a.y + 2]];
        dst.Store(index.value * 4, src.value);
      }`, 'main', 'compute'));
    const pipeline = own(native.createComputePipeline(shader));
    const output = own(native.createStorageBuffer(64, false));
    const dst = own(native.createStorageView(output, true, 0));
    const index = uniform();
    let src = uniform();
    const expected = [];
    function dispatch(value) {
      stream(7, src, 4, value, 7, index, 4, expected.length, 8, pipeline, 1, 1, 1, 0, 3, src, index, dst);
      expected.push(value);
    }
    const before = native.resourceStats();
    for (let i = 0; i < 6; i++) {
      dispatch(13 + device);
      native.beginFrame();
    }
    const after = native.resourceStats();
    console.log({ before, after });
    drop(src);
    src = uniform();
    dispatch(71);
    const first = native.getHeapIndex(src);
    native.writeBuffer(src, 0, Uint32Array.of(71));
    const identical = native.getHeapIndex(src);
    stream(7, src, 4, 71);
    const streamIdentical = native.getHeapIndex(src);
    native.writeBuffer(src, 0, Uint32Array.of(72));
    const changed = native.getHeapIndex(src);
    dispatch(72);
    native.beginFrame();
    for (let i = 0; i < 7; i++) {
      if (i % 2) native.getHeapIndex(uniform(512));
      dispatch(72);
      native.beginFrame();
    }
    const actual = new Uint32Array(expected.length);
    native.readBuffer(output, 0, actual.byteLength, new Uint8Array(actual.buffer));
    assert.deepEqual([...actual], expected, 'in-flight writes, resource replacement and shifted layouts');
    assert.notEqual(first, changed);
    assert.equal(first, identical, 'same bytes via writeBuffer must keep the current CBV');
    assert.equal(first, streamIdentical, 'same bytes via stream must keep the current CBV');
    assert.equal(after.uniformUploadBytes - before.uniformUploadBytes, 9 * 256);
    assert.equal(after.uniformReuseBytes - before.uniformReuseBytes, 3 * 256);
    assert.equal(after.uniformDescriptorReuses - before.uniformDescriptorReuses, 6);
    // The representative's matrix can differ even when the fully patched
    // destination stays byte-identical. Compare the final bytes, not the copy.
    const leader = uniform(80), member = uniform(80);
    const matrix = new Float64Array(16), words = new Uint32Array(matrix.buffer);
    matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
    const patch = () => {
      stream(9, 1, 1, 1, member, leader, 0, 1, 0, ...words);
      return native.getHeapIndex(member);
    };
    const stable = patch();
    stream(7, leader, 4, 37);
    assert.equal(patch(), stable, 'same final PATCH must keep the CBV');
    matrix[12] = .5;
    const moved = patch();
    assert.notEqual(moved, stable);
    native.writeBuffer(leader, 64, Uint32Array.of(37));
    assert.notEqual(patch(), moved, 'unpatched material bytes remain significant');
  } finally {
    for (const id of [...handles].reverse()) drop(id);
    native.shutdown();
    const receipt = native.gpuValidationReceipt(false);
    console.log(JSON.stringify(receipt));
    assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
    assert.equal(receipt.unreleasedAtShutdown.total, 0);
  }
}
