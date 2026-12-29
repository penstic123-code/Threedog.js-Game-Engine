// The addon reads PATCH matrix words as unaligned little-endian doubles.
// Check a growing stream, both alignments and velocity, down to signed zero.
import assert from 'node:assert/strict';
import { CommandStream } from '../src/CommandStream.js';

const dst = Uint32Array.of(17, 21), src = Uint32Array.of(19, 31);
const draw = Uint32Array.of(5, 0, 23, 3, 1, 0, 0, 0, 0, 0, 0);
const world = [1.2345678901234567, 0, -0, 0, 0, 2, 0, 0, 0, 0, -3, 0, 4, 5, 6, 1];
const stream = new CommandStream(null, 8), expected = [];
for (const previous of [null, world.slice().reverse(), null, world]) {
  const patches = previous ? Int32Array.of(0, 1, 0, 1, 4, 64) : Int32Array.of(0, 1, 0);
  const mats = Float64Array.from(previous ? [...world, ...previous] : world);
  expected.push(9, 2, patches.length / 3, mats.length / 16, 17, 19, 21, 31,
    ...patches, ...new Uint32Array(mats.buffer), ...draw);
  stream.recordDraw(dst, src, patches, world, previous, draw);
  assert.equal(stream.pos, expected.length);
  assert.deepEqual([...stream.u32.subarray(0, stream.pos)], expected);
  assert.equal(stream.pendingGpu, true);
}
console.log('Native record stream OK');
