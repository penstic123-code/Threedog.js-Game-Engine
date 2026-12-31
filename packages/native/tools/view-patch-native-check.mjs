// CPU shadows only. No device, graph or window is opened by this check.
import assert from 'node:assert/strict';
import { native } from '../src/addon.js';

const U = (...values) => Uint32Array.of(...values);
const input = Float32Array.of(1, 2, 3, 4);
const a = native.createBuffer(256, 'uniform');
const b = native.createBuffer(512, 'uniform');
const patch = (ranges, data = input) => native.scenePatchViewGroups(ranges, data);
try {
  const rows = U(a, 2, 0, 0, 2, 2, 62, 2, b, 1, 0, 124, 4);
  patch(rows);
  patch(rows, input.slice().reverse());
  assert.throws(() => patch(input), /Uint32Array/);
  assert.throws(() => patch(rows, rows), /Float32Array/);
  assert.throws(() => patch(U(a)), /header/);
  assert.throws(() => patch(U(a, 0)), /count/);
  assert.throws(() => patch(U(a, 0xffffffff, 0, 0, 1)), /count/);
  for (const field of [[0, 0, 0], [1, 0, 4], [0, 61, 4], [0xffffffff, 0, 2], [0, 0, 0xffffffff]])
    assert.throws(() => patch(U(b, 1, 0, 0, 1, a, 1, ...field)), /bounds/);
  native.release(b);
  const c = native.createBuffer(512, 'uniform');
  try {
    assert.notEqual(b, c);
    assert.throws(() => patch(rows), /non-uniform/);
    patch(U(a, 1, 2, 1, 2, c, 1, 0, 124, 4));
  } finally { native.release(c); }
} finally {
  native.release(a);
  native.release(b);
}
assert.equal(native.resourceStats().uniforms, 0);
console.log('view patch CPU checks passed');
