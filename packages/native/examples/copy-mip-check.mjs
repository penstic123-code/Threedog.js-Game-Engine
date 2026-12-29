// A format-converting copy binds one mip. Its SRV always exposes that mip as level zero.
import assert from 'node:assert/strict';
import { native } from '../src/addon.js';

const handles = [];
function texture(...args) {
  const handle = native.createTexture(...args);
  handles.push(handle);
  return handle;
}
console.log('adapter', native.init(false, false));
try {
  const src = texture(4, 4, 'rgba8unorm', false, 3);
  const converted = texture(4, 4, 'bgra8unorm', true, 1);
  const plain = texture(4, 4, 'rgba8unorm', true, 1);
  for (const srcLevel of [0, 1, 2]) {
    const size = 4 >> srcLevel;
    const pixels = new Uint8Array(size * size * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([17 + srcLevel, 85 + i, 204, 255], i);
    native.writeTexture(src, size, size, pixels, srcLevel, 0);
    for (const dst of [plain, converted]) {
      native.copyTexture({
        src, dst, srcLevel, dstLevel: 0, width: size, height: size, depth: 1,
        srcX: 0, srcY: 0, srcZ: 0, dstX: 0, dstY: 0, dstZ: 0,
      });
      const actual = native.readTexture(dst, size, size, { width: size, height: size });
      console.log(srcLevel, dst === plain ? 'plain' : 'converted', [...actual.subarray(0, 4)]);
      assert.deepEqual([...actual], [...pixels]);
    }
  }
} finally {
  for (const id of handles) native.release(id);
  native.shutdown();
}
const receipt = native.gpuValidationReceipt(false);
console.log(JSON.stringify(receipt));
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.unreleasedAtShutdown.total, 0);
