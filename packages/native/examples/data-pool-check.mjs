// Run in a fresh process. The Data addon owns one pool per Node environment.
import { availableParallelism } from 'node:os';
import assert from 'node:assert/strict';
import { getNativeAddon, nativeTarget } from '../src/data/nativeTarget.js';

assert.equal(nativeTarget.poolStats(), null);
const addon = getNativeAddon();
const capacity = addon.threadCount();
assert.equal(capacity, availableParallelism());
assert.equal(addon.workerCount(), 0, 'loading the addon must not start workers');
const dll = nativeTarget.compileSync(`#include <cstdint>
extern "C" __declspec(dllexport) void run(void** cols, const int32_t* mask, int32_t req, int start, int end,
    float, const double*, uint32_t, uint32_t tick) {
  auto* x = static_cast<float*>(cols[0]);
  if (tick == 5 || tick >= 7) {
    volatile uint32_t v = 0;
    for (int i = start; i < end; ++i) for (int k = 0; k < 128; ++k) v = v * 31 + k;
  }
  for (int i = start; i < end; ++i) if (mask[i] & req) x[i] += tick;
}`);
const handle = addon.load(dll);
try {
  const x = new Float32Array(100004), mask = new Int32Array(x.length);
  const expected = x.slice();
  for (let i = 0; i < mask.length; i++) mask[i] = i % 3;
  // A per-call cap is a count of background workers. The caller always
  // participates. The tenth argument remains the minimum parameter length.
  const limited = (limit, tick) => {
    const n = 100003;
    addon.exec(handle, [x], mask, 1, n, 1, new Float64Array(1), 0, tick, 1, limit);
    for (let i = 0; i < n; i++) if (mask[i] & 1) expected[i] += tick;
    assert.deepEqual(x, expected);
    assert.equal(addon.lastWorkers(), Math.min(limit, capacity - 1));
  };
  limited(0, 7);
  assert.equal(addon.workerCount(), 0);
  limited(1, 8);
  assert.equal(addon.workerCount(), Math.min(1, capacity - 1));
  assert.throws(() => addon.exec(handle, [x], mask, 1, 8192, 1, new Float64Array(1), 0, 0, 2, 0), /params/);
  let tick = 0;
  for (const n of [4095, 1, 4096, 8192, 100003, 8, 8193, 0, 100003]) {
    addon.exec(handle, [x], mask, 1, n, 1, new Float64Array(1), 0, ++tick);
    for (let i = 0; i < n; i++) if (mask[i] & 1) expected[i] += tick;
    assert.deepEqual(x, expected);
    if (tick <= 2) assert.equal(addon.workerCount(), Math.min(1, capacity - 1));
    if (tick >= 5) {
      assert.equal(addon.workerCount(), capacity - 1);
      assert.equal(addon.lastWorkers(), n < 4096 ? 0 : capacity - 1);
    }
  }
  assert.deepEqual(nativeTarget.poolStats(), { capacity, workers: capacity - 1, lastWorkers: capacity - 1 });
  for (let i = 0; i < 16; ++i) limited([0, 1, capacity, 2][i % 4], 10 + i);
  assert.equal(addon.workerCount(), capacity - 1);
  console.log('Data pool checks passed', { capacity, workers: addon.workerCount() });
} finally {
  addon.unload(handle);
}
