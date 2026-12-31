// A draw list owns immutable templates until flush, even if a nested pass
// re-captures the same RenderObject. The stream snapshots every dynamic input.
import assert from 'node:assert/strict';
import { CommandStream } from '../src/CommandStream.js';
const packets = [];
const sink = (w, n, t, used) => packets.push({ w: w.slice(0, n), t: t?.slice(0, used) });
const s = new CommandStream({ executeStream: sink, endPass: sink }, 8);
const rec = {
  draw: Uint32Array.of(5, 0, 23, 3, 5, 0, 0, 0, 0, 0, 0),
  ids: Uint32Array.of(17, 21),
  cls: { patches: Int32Array.of(0, 1, 0, 1, 4, 64) },
};
const src = Uint32Array.of(19, 31);
const world = [1.2345678901234567, 0, -0, 0, 0, 2, 0, 0, 0, 0, -3, 0, 4, 5, 6, 1];
const prev = world.slice().reverse();
const snap = new Uint32Array(Float64Array.from([...world, ...prev]).buffer);
s.submit(rec, src, world, prev, 2, 3);
s.submit(rec, src, world, prev, 0, 5);
s.uniform(7, Float32Array.of(1));
s.submit(rec, null, null, null, 0, 1);
src[0] = 100;
world[0] = 37;
rec.draw[2] = 47;
rec.templateEpoch = -1;
s.submit(rec, null, null, null, 0, 3);
assert.ok(s.pendingGpu);
s.flush(true);
const { w, t } = packets[0];
const template = [2, 2, 17, 21, ...rec.cls.patches, ...rec.draw];
const old = template.slice();
old[12] = 23;
assert.deepEqual([...t], [...old, ...template]);
assert.deepEqual([...w], [10, 2, 0, 2, 3, 2, 19, 31, ...snap, 0, 0, 5, 2, 19, 31, ...snap,
  7, 7, 4, 0x3f800000, 10, 2, 0, 0, 1, 0, template.length, 0, 3, 0]);
assert.equal(s.pos, 0);
assert.ok(!s.pendingGpu);
s.submit(rec, null, null, null, 3, 1);
s.flush();
assert.deepEqual([...packets[1].w], [10, 1, template.length, 3, 1, 0]);
assert.equal(s.batchStats.uploads, 2);
const parts = { surface: true, spans: 2, ranges: Uint32Array.of(0, 1, 0, 3, 2, 1, 0, 3) };
s.submit(rec, null, null, null, 0, 1, parts);
parts.ranges.fill(1000);
s.submit(rec, null, null, null, 3, 1);
s.flush();
assert.deepEqual([...packets[2].w], [10, 2, template.length, 0, 1, 2 << 16, 0, 3, 2, 1, 0, 3,
  template.length, 3, 1, 0], 'sections are snapshotted and the next draw is aligned');
// A large but stable working set must survive a pass boundary without
// rebuilding every packet. A subsequent small scene can reclaim it.
const big = new CommandStream({ endPass() {} });
const draw = new Uint32Array(64);
draw[0] = 5; draw[3] = 3; draw[9] = 53;
const many = Array.from({ length: 16500 }, () => ({ draw, ids: rec.ids, cls: rec.cls }));
for (let frame = 0; frame < 4; frame++) {
  big.beginFrame();
  for (const packet of many) big.submit(packet, null, null, null, 0, 1);
  big.flush(true);
}
assert.equal(big.batchStats.uploads, many.length, 'no churn past four MiB');
big.beginFrame();
big.submit(many[0], null, null, null, 0, 1);
big.flush(true);
big.beginFrame();
assert.equal(big.templateWords, 0, 'large retired working set is released');
const bank = {}, scene = {}, staged = [];
let reject = false, releases = 0;
const q = new CommandStream({
  drawStoreCreate: () => bank,
  drawStoreRelease: v => { assert.equal(v, bank); releases++; },
  executeStream(w, n, t, used, data, base, handle) {
    assert.equal(data, bank);
    if (reject) throw Error('dropped');
    staged.push({ words: [...w.slice(0, n)], suffix: t ? [...t.slice(0, used - base)] : null, base, handle });
  },
}, 4);
const gather = { db: { handle: scene }, matrixSlot: () => 37 };
const one = { draw: rec.draw, cls: rec.cls, ids: rec.ids };
const two = { ...one };
q.submit(one, src, world, world, 0, 3, null, gather, {});
q.flush();
assert.deepEqual(staged[0].words, [10, 1, 0, 0, 3, 0x302, ...src, 37]);
assert.equal(staged[0].handle, scene);
q.submit(one, src, world, null, 0, 3, null, gather, {});
q.flush();
assert.equal(staged[1].suffix, null, 'no repeat of a published template');
assert.deepEqual(staged[1].words, [10, 1, 0, 0, 3, 0x101, ...src, 37]);
q.submit(two, src, world, prev, 1, 3, null, gather, {});
q.flush();
assert.equal(staged[2].base, template.length);
assert.deepEqual(staged[2].suffix, template);
assert.deepEqual(staged[2].words, [10, 1, template.length, 1, 3, 0x102, ...src, 37, ...snap.slice(32)]);
reject = true;
q.submit(two, null, null, null, 0, 1);
assert.throws(() => q.flush(), /dropped/);
reject = false;
q.submit(one, null, null, null, 0, 1);
q.flush();
assert.equal(staged[3].base, 0);
assert.deepEqual(staged[3].suffix, template);
q.dispose(); q.dispose();
assert.equal(releases, 1);
console.log('draw-list-check: ordering, immutable descriptors and snapshots OK');
