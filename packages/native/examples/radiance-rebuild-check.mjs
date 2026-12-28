import assert from 'node:assert/strict';
import { PerspectiveCamera } from 'three';
import { createRadianceCache } from '../src/radianceCache.js';
import { getRTUniforms } from '../src/rtNodes.js';

const camera = new PerspectiveCamera(), cache = createRadianceCache(), rt = getRTUniforms();
let index = 0, failAt = 0;
const passes = [];
const renderer = {
  getDrawingBufferSize: v => v.set(96, 48),
  compute(pass) { passes.push(pass.name); },
  backend: {
    native: { queryAdapter: () => ({ vramMB: 4096 }) },
    _storageReadIndex() {
      if (++index === failAt) throw new Error('injected view failure');
      return index;
    },
  },
};
const update = down => cache.update(renderer, camera, { down, scale: 50 }, down);
update(32);
const before = rt.rcCap.value;
assert.ok(before > 0);
update(32);
assert.equal(index, 2);
failAt = index + 2;
assert.throws(() => update(16), /injected view failure/);
assert.equal(rt.rcCap.value, 0);
update(16);
assert.ok(rt.rcCap.value > before);
const clears = cache.describe().clears;
passes.length = 0;
cache.update(renderer, camera, { down: 16, scale: 25 }, 16);
assert.equal(cache.describe().clears, clears + 1);
cache.update(renderer, camera, { down: 16, scale: 25 }, 16);
assert.equal(cache.describe().clears, clears + 1);
assert.deepEqual(passes, ['rc.clear', 'rc.update', 'rc.resolve', 'rc.update', 'rc.resolve']);
passes.length = 0;
cache.clear();
update(16);
assert.equal(cache.describe().clears, clears + 2);
assert.deepEqual(passes, ['rc.clear', 'rc.update', 'rc.resolve']);
cache.dispose();
assert.equal(rt.rcCap.value, 0);
