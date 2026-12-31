// CPU-only protocol and rollback checks. Actual recording needs a GPU pass.
import assert from 'node:assert/strict';
import { native as n } from '../src/addon.js';

const h = n.sceneCreate();
const U = (...words) => Uint32Array.of(...words), D = len => new Float64Array(len);
const reset = () => {
  n.sceneWalk(h, false, 1, Int32Array.of(1, 0, 4), U(), 0, new Int32Array(2), true);
  n.sceneSync(h, 1, U(0), 1, Int32Array.of(0, 1, -1, 9), D(1), D(8), Int32Array.of(-1), D(16), 0, U(), 0, D(0));
};
const cam = D(48);
function project(layer, keep = true) {
  cam[40] = layer;
  const count = n.sceneCull(h, cam, new Int32Array(1), D(1), D(1), D(0), 0, false, keep);
  assert.equal(count, layer & 1);
  return cam[47];
}
const install = (id, ...words) => n.sceneViewInstall(h, id, U(...words));
const select = (id, version) => n.sceneViewSelect(h, id, version);
try {
  reset();
  // Both the new view selector and ordinary draws use this predicate.
  const clip = D(21), matrices = new Float32Array(16 * 5);
  clip[0] = clip[5] = clip[10] = clip[15] = 1;
  clip[19] = .1;
  for (const [k, x] of [-3, 0, 3, 0, 3].entries()) {
    const at = k * 16;
    matrices[at] = matrices[at+5] = matrices[at+10] = matrices[at+15] = 1;
    matrices[at+12] = x;
    matrices[at+14] = .5;
  }
  assert.equal(n.instanceEdges(matrices, clip, 5), 1 | (1 << 16));
  const spans = new Uint32Array(8);
  assert.equal(n.instanceRanges(matrices, clip, 5, 1, spans), 2);
  assert.deepEqual([...spans.slice(0, 4)], [1, 1, 3, 1]);
  clip[12] = 3;
  assert.equal(n.instanceEdges(matrices, clip, 5), 4 << 16);
  clip[12] = 9;
  assert.equal(n.instanceEdges(matrices, clip, 5), 5);
  assert.equal(typeof n.sceneViewInstall, 'function');
  assert.equal(n.sceneViewStamp(h, 0), -1);
  assert.equal(n.sceneViewStamp(h, 100), -1);
  assert.throws(() => install(1.5, 1, 0), /view id/);
  assert.throws(() => install(0, 1, 0), /view id/);
  assert.throws(() => install(1, 3, 0), /header/);
  assert.throws(() => install(1, 1, 0, 0), /trailing/);
  assert.throws(() => install(1, 1, 1, 0, 0xffffffff), /entry/);
  const draw = [5, 0, 999, 3, 1, 0, 0, 0, 0, 0, 0];
  const packets = U(1, 1, 0, draw.length, ...draw);
  const motion = (...words) => n.sceneViewInstall(h, 4, packets, undefined, undefined, U(...words));
  assert.throws(() => motion(0, 1), /short scene motion/);
  assert.throws(() => motion(0, 9, 0), /motion layout/);
  assert.throws(() => motion(0, 0, 0xffffffff), /motion layout/);
  assert.throws(() => motion(0, 0, 0, 0, 0, 0), /motion slot/);
  assert.throws(() => motion(1, 0, 0), /motion slot/);
  assert.throws(() => motion(), /missing scene motion/);
  assert.throws(() => motion(0, 1, 0, 999), /motion binding/);
  assert.throws(() => motion(0, 0, 1, 0, 4, 0), /motion patch/);
  const bound = U(1, 1, 0, draw.length + 1, ...draw.slice(0, -1), 1, 55);
  const patch = (kind, offset) => n.sceneViewInstall(h, 4, bound, undefined, undefined, U(0, 1, 1, 55, 0, kind, offset));
  assert.throws(() => patch(5, 0), /motion patch/);
  assert.throws(() => patch(1, 3), /motion patch/);
  assert.equal(patch(4, 0), false, 'valid patch cannot authorize a dead draw');
  assert.equal(n.residentMotionSlots, true);
  const delta = slots => n.sceneViewInstall(h, 4, U(1, 0), undefined, undefined, U(), slots);
  assert.ok(delta(U()));
  assert.throws(() => install(4, 1, 0), /mixed scene view protocols/);
  const stale = project(2);
  const resetHistory = flag => n.sceneViewSelect(h, 4, stale, undefined, undefined, undefined, flag);
  assert.throws(() => resetHistory(1), /history reset/);
  assert.equal(resetHistory(true), true, 'empty dynamic view needs no history');
  assert.equal(resetHistory(false), true);
  // Legacy callers see a boolean. Negotiated callers can distinguish
  // no view, a legitimate gap, and an obsolete projection.
  const ordered = (id, version) => n.sceneViewSelect(h, id, version, undefined, undefined,
    undefined, false, false, undefined, true);
  assert.equal(ordered(99, stale), -7, 'missing view is not new visibility');
  assert.equal(ordered(4, project(1)), -15, 'all slots absent, no prefix to retain');
  assert.equal(ordered(4, stale), -1);
  assert.equal(select(4, project(1)), false);
  assert.equal(select(4, stale), -1);
  assert.ok(select(4, project(2)));
  assert.throws(() => delta(U(1)), /removal slot/);
  assert.throws(() => delta(U(0, 0)), /removal slot/);
  assert.throws(() => n.sceneViewDraw(h, 4), /outside render pass/, 'invalid delta preserves selection');
  assert.ok(select(4, project(2)));
  assert.ok(delta(U(0)));
  assert.throws(() => n.sceneViewDraw(h, 4), /selection/);
  const rule = (...values) => n.sceneViewInstall(h, 1, packets, Float64Array.of(0, ...values));
  assert.throws(() => rule(0, 13, 0, 0, 0, 1, 1, 1), /coverage faces/);
  assert.throws(() => rule(0, 1, 0, 0, 0, 1, 1, 1), /short coverage/);
  assert.throws(() => rule(0, 0, 1, 0, 0, 0, 1, 1), /coverage bounds/);
  assert.throws(() => rule(0, 1, 0, 0, 0, 1, 1, 1, ...D(11), NaN), /coverage vertex/);
  assert.throws(() => n.sceneViewInstall(h, 1, packets, undefined, U(2, 0, 0)), /run draw/);
  assert.throws(() => n.sceneViewInstall(h, 1, packets, undefined, U(3, 0)), /run size/);
  const entry = (slot, d) => install(1, 1, 1, slot, d.length, ...d);
  assert.throws(() => entry(1, draw), /slot/);
  for (const [index, word] of [[0, 6], [1, 4], [1, 8], [3, 0], [4, 0], [9, 0xffffffff], [10, 0xffffffff]]) {
    const invalid = draw.slice();
    invalid[index] = word;
    assert.throws(() => entry(0, invalid), /DRAW/);
  }
  assert.equal(entry(0, draw), false, 'no live pipeline');
  const edge = draw.slice();
  edge[4] = 2;
  const v2 = (...metadata) => install(1, 2, 1, 0, edge.length, ...edge, ...metadata);
  const support = new Uint32Array(48);
  assert.throws(() => v2(), /metadata/);
  assert.throws(() => v2(47, ...support), /instances/);
  assert.throws(() => v2(48), /instances/);
  assert.equal(v2(48, ...support), false, 'valid edge payload, no live pipeline');
  new Float64Array(support.buffer)[3] = NaN;
  assert.throws(() => v2(48, ...support), /support/);
  assert.ok(install(1, 2, 0));
  assert.throws(() => n.sceneViewSelect(h, 1, project(2), D(32)), /projection/);
  assert.ok(install(1, 1, 0));
  assert.ok(install(2, 1, 0));
  assert.equal(select(1, project(1)), false, 'missing visible slot');
  const outer = project(2);
  assert.ok(select(1, outer));
  const inner = project(2);
  assert.ok(select(2, inner));
  assert.throws(() => n.sceneViewDraw(h, 1), /outside render pass/);
  assert.throws(() => n.sceneViewDraw(h, 1), /selection/);
  assert.equal(n.sceneViewStamp(h, 0), -1);
  assert.equal(select(2, outer), false);
  assert.throws(() => n.sceneViewDraw(h, 2), /selection/);
  project(2, false);
  assert.equal(select(1, inner), false, 'a projection without an order invalidates the token');
  n.sceneViewDrop(h, 1);
  assert.equal(select(1, project(2)), false);
  assert.ok(select(2, project(2)));
  reset();
  assert.equal(select(2, project(2)), false, 'same-sized replacement hierarchy');
  assert.ok(install(3, 1, 0));
  n.sceneViewDrop(h, 0);
  assert.equal(select(3, project(2)), false);

  // Only resident raster registrations can retain views. A missing pair
  // means identity, including when a moved source targets a stationary slot.
  const I = (...words) => Int32Array.of(...words);
  const walk = (links, moves, fresh = true) => n.sceneWalk(h, false, links.length / 3, links,
    U(), 0, new Int32Array(links.length / 3 * 2), fresh, moves);
  const one = I(1, 0, 4), two = I(1, 1, 6, 2, 0, 4);
  const sync = size => n.sceneSync(h, 1, U(0), 1, I(0, 1, -1, 9, 0, 1, -1, 9), D(size),
    D(size * 8), new Int32Array(size).fill(-1), D(size * 16), 0, U(), 0, D(0));
  assert.ok(delta(U()));
  assert.ok(install(3, 1, 0));
  const mixed = (version, mask) => n.sceneViewSelect(h, 4, version, undefined, undefined, undefined, false, false, mask);
  assert.equal(mixed(project(1), U(0)), false, 'an unregistered opaque slot is a miss');
  assert.deepEqual(mixed(project(1), U(1)), { transparent: U(0) });
  assert.deepEqual(mixed(project(2), U(1)), { transparent: U() });
  assert.throws(() => mixed(project(2), I(0)), /transparent/);
  assert.equal(typeof n.sceneViewRemove, 'function');
  assert.equal(n.sceneViewRemove(h, 99, U(0)), false, 'already retired');
  assert.ok(select(4, project(2)));
  assert.throws(() => n.sceneViewRemove(h, 4, I(0)), /removals/);
  assert.throws(() => n.sceneViewRemove(h, 4, U(1)), /removal slot/);
  assert.throws(() => n.sceneViewRemove(h, 4, U(0, 0)), /removal slot/);
  assert.throws(() => n.sceneViewDraw(h, 4), /outside render pass/, 'failed removal is atomic');
  assert.ok(select(4, project(2)));
  assert.equal(n.sceneViewRemove(h, 4, U(0)), true);
  assert.throws(() => n.sceneViewDraw(h, 4), /selection/);
  const runs = flag => n.sceneViewSelect(h, 4, project(2), undefined, undefined, undefined, false, flag);
  assert.throws(() => runs(1), /run motion/);
  assert.equal(runs(false), true);
  assert.equal(runs(true), true, 'no changes keep the allocation-free result');
  assert.ok(select(4, project(2)));
  for (const moves of [I(0), I(-1, 0), I(1, 0), I(0, -2), I(0, 1), I(0, -1, 0, 0)])
    assert.throws(() => walk(one, moves), /remap/);
  assert.throws(() => walk(one, I(), false), /remap/);
  assert.throws(() => n.sceneViewDraw(h, 4), /outside render pass/, 'rejected remaps preserve selection');
  assert.ok(select(4, project(2)));
  walk(two, I(0, 1));
  assert.throws(() => n.sceneViewDraw(h, 4), /selection/, 'accepted remap invalidates queued selection');
  assert.equal(n.sceneViewRemove(h, 4, U(1)), true, 'release before the next sceneSync');
  sync(2);
  assert.equal(select(3, project(2)), false, 'legacy views do not opt in');
  assert.ok(select(4, project(2)), 'dynamic view survives growth');
  for (const moves of [I(0, 1), I(0, 1, 1, 1), I(1, 0, 0, 1)])
    assert.throws(() => walk(two, moves), /remap/);
  assert.throws(() => walk(one, I()), /remap/, 'shrink requires explicit deletion');
  walk(two, I(0, 1, 1, 0));
  sync(2);
  assert.ok(select(4, project(2)), 'simultaneous slot swap');
  walk(one, I(0, -1, 1, 0));
  sync(1);
  assert.ok(select(4, project(2)), 'dynamic view survives shrink');
  walk(one, I(0, -1));
  sync(1);
  assert.ok(select(4, project(2)), 'same-sized replacement keeps view owner');
  reset();
  assert.equal(select(4, project(2)), false, 'unspecified remap discards even dynamic views');
  // Coverage starts at 16 opaque draws. One transparent draw drops the
  // request below that threshold, so a missing opaque packet wins over
  // rejection for a missing projection.
  const slots = Array.from({ length: 16 }, (_, i) => i);
  walk(I(1, 15, 4, ...slots.slice(1).flatMap(() => [16, 0, 4])));
  n.sceneSync(h, 16, U(...slots), 16, I(...slots.flatMap(i => [0, 1, -1, 16 - i])),
    D(16), D(128), I(...slots.map(() => -1)), D(256), 0, U(), 0, D(0));
  assert.ok(n.sceneViewInstall(h, 4, U(1, 0), Float64Array.of(0, 0, 0, 0, 0, 0, 1, 1, 1), undefined, U()));
  cam[40] = 1;
  assert.equal(n.sceneCull(h, cam, new Int32Array(16), D(16), D(16), D(0), 0, false, true), 16);
  assert.equal(mixed(cam[47], U(0)), -1);
  assert.equal(mixed(cam[47], U(1)), false);
  assert.deepEqual(mixed(cam[47], U(0xffff)), { transparent: U(...slots) });
  assert.equal(n.residentLocalSlots, true);
} finally { n.sceneRelease(h); }
assert.throws(() => select(1, 1), /released/);
console.log('scene view protocol OK');
