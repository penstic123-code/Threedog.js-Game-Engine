// LightStore invariants under random edits (CPU only, no GPU): after every upload the directional lights fill [0, dirCount) and no directional light sits
// after it (hit shading adds that front one by one and resamples only the local lights behind it, rtNodes.js _rtDirectRadiance), the returned table
// carries the same dirCount, and ids still find their own records (positions move under remove and the front swaps).
// Random add, remove, touch (power changes), directional <-> point turns, and regrows, with a fixed seed so a failure repeats.
import { LightStore } from '../src/lightStore.js';
import assert from 'node:assert/strict';

const fail = (msg) => { console.error('light-store-check FAIL: ' + msg); process.exit(1); };

// stand-in for the native addon: buffers are byte arrays, so the uploaded light records can be compared too
const bufs = new Map();
let nextBuf = 1, failStride = 0, failWrite = 0, writes = 0;
const native = {
  createBuffer(size, kind, stride) {
    if (stride === failStride) throw Error('create failed');
    const id = nextBuf++; bufs.set(id, new Uint8Array(size)); return id;
  },
  release(id) { assert.ok(bufs.delete(id), 'released an unknown buffer'); },
  writeBuffer(id, offset, bytes) {
    if (id === failWrite) throw Error('write failed');
    writes++;
    const b = bufs.get(id);
    if (!b || offset + bytes.byteLength > b.byteLength) fail(`writeBuffer out of range (${offset} + ${bytes.byteLength})`);
    b.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset);
  },
};

let rng = 0x2F6B1D3A;
const rand = () => { rng ^= rng << 13; rng >>>= 0; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng / 4294967296; };

const store = new LightStore();
const gpu = { lightBufId: 0, aliasBufId: 0, cap: 0, store: null };
const live = new Map();   // id -> { dir, power }

// record field 0..2 hold position / direction, field 3 the type; field 4 carries the id so a moved record can be told apart
function write(id, dir, power) {
  const r = store.record(id);
  r[0] = rand(); r[1] = rand(); r[2] = rand(); r[3] = dir ? 0 : 1; r[4] = id;
  store.touch(id, power, dir);
  live.set(id, { dir, power: Math.fround(power) });
}

function check(step) {
  const t = store.upload(native, gpu);
  const n = store.n;
  if (t.count !== n) fail(`step ${step}: table count ${t.count} != ${n}`);
  if (t.dirCount !== store.dirCount) fail(`step ${step}: table dirCount ${t.dirCount} != store ${store.dirCount}`);
  let dirs = 0;
  for (const v of live.values()) dirs += v.dir;
  if (store.dirCount !== dirs) fail(`step ${step}: dirCount ${store.dirCount}, live directional lights ${dirs}`);
  for (let p = 0; p < n; p++) {
    const isDir = store.isDir[p] === 1;
    if (isDir !== p < store.dirCount) fail(`step ${step}: position ${p} directional=${isDir} but dirCount=${store.dirCount}`);
    const id = store.idAt[p];
    if (store.posOf[id] !== p) fail(`step ${step}: posOf[idAt[${p}]] != ${p}`);
    const want = live.get(id);
    if (!want) fail(`step ${step}: position ${p} holds removed id ${id}`);
    if (want.dir !== isDir || want.power !== store.power[p]) fail(`step ${step}: id ${id} lost its type or power`);
    if (store.raw[p * 16 + 4] !== id || store.raw[p * 16 + 3] !== (isDir ? 0 : 1)) fail(`step ${step}: id ${id}'s record did not move with it`);
  }
  // the GPU copy matches the array (only dirty ranges went up)
  const gl = new Float32Array(bufs.get(gpu.lightBufId).buffer, 0, n * 16);
  for (let i = 0; i < n * 16; i++) if (gl[i] !== store.raw[i]) fail(`step ${step}: uploaded record ${i >> 4} differs from the array`);
  // the alias table never picks a directional light
  const al = new Float32Array(bufs.get(gpu.aliasBufId).buffer);
  for (let p = 0; p < store.dirCount; p++) if (al[p * 4 + 2] !== 0) fail(`step ${step}: directional light at ${p} has alias pdf ${al[p * 4 + 2]}`);
}

let steps = 0;
for (let i = 0; i < 40; i++) write(store.add(), rand() < 0.2, rand() * 100);
check(steps++);
// the first full upload sorts: directional lights first, then strongest first
for (let p = store.dirCount + 1; p < store.n; p++) if (store.power[p] > store.power[p - 1]) fail('first upload: local lights not sorted by power');

for (let s = 0; s < 4000; s++) {
  const ops = 1 + Math.floor(rand() * 6);
  for (let k = 0; k < ops; k++) {
    const r = rand(), ids = [...live.keys()];
    if (r < 0.3 || ids.length < 2) write(store.add(), rand() < 0.25, rand() * 100);            // append (a burst of adds also forces regrows)
    else if (r < 0.55) { const id = ids[Math.floor(rand() * ids.length)]; store.remove(id); live.delete(id); }
    else if (r < 0.75) { const id = ids[Math.floor(rand() * ids.length)]; write(id, live.get(id).dir, rand() * 100); }   // power change
    else if (r < 0.95) { const id = ids[Math.floor(rand() * ids.length)]; write(id, !live.get(id).dir, rand() * 100); }  // directional <-> point
    else { const id = ids[Math.floor(rand() * ids.length)]; write(id, live.get(id).dir, live.get(id).power); }        // touch, nothing changed
  }
  check(steps++);
}
// down to none and back
for (const id of [...live.keys()]) { store.remove(id); live.delete(id); }
check(steps++);
write(store.add(), true, 5); write(store.add(), false, 5);
check(steps++);
console.log(`light-store-check: ${steps} uploads, invariant held (final n ${store.n}, dirCount ${store.dirCount})`);

function pair(x, power) {
  const s = new LightStore();
  for (const w of [power, 1]) {
    const id = s.add();
    s.record(id)[0] = x;
    s.touch(id, w);
  }
  return s;
}
function checkPair(g, x, power) {
  assert.equal(new Float32Array(bufs.get(g.lightBufId).buffer)[0], x);
  assert.equal(new Float32Array(bufs.get(g.aliasBufId).buffer)[2], Math.fround(power / (power + 1)));
}
function steady(s, g) {
  const version = s.upload(native, g).version, before = [nextBuf, writes];
  assert.equal(s.upload(native, g).version, version);
  assert.deepEqual([nextBuf, writes], before, 'unchanged lights must not allocate or upload');
}

// A partial allocation must not release either active buffer or leak the new one.
for (const stride of [64, 16]) {
  const s = pair(3, 2), g = {}, heap = new Map();
  const version = s.upload(native, g, heap).version;
  const old = [g.lightBufId, g.aliasBufId];
  for (const id of old) heap.set(id, id);
  const count = bufs.size;
  while (s.n < 17) s.touch(s.add(), 1);
  failStride = stride;
  assert.throws(() => s.upload(native, g, heap), /create failed/);
  failStride = 0;
  assert.equal(bufs.size, count);
  assert.deepEqual([g.lightBufId, g.aliasBufId, g.cap], [...old, 16]);
  assert.ok(old.every(id => bufs.has(id) && heap.has(id)));
  checkPair(g, 3, 2);
  const t = s.upload(native, g, heap);
  assert.ok(t.version !== version && t.count === 17 && t.capacity >= 17);
  assert.equal(bufs.size, count);
  assert.ok(old.every(id => !bufs.has(id) && !heap.has(id)));
  assert.equal(new Float32Array(bufs.get(g.aliasBufId).buffer)[2], Math.fround(2 / 18));
  steady(s, g);
}

// Different scenes can have identical counts and local versions. ReSTIR must
// invalidate its history on a change of owner, even if the buffers fit both.
const a = pair(3, 2), b = pair(8, 4), g = {}, other = {};
let version = a.upload(native, g).version;
const allocated = nextBuf;
for (const s of [b, a, b, a]) {
  const t = s.upload(native, g);
  assert.notEqual(t.version, version);
  version = t.version;
  checkPair(g, s === a ? 3 : 8, s === a ? 2 : 4);
  steady(s, g);
}
const empty = [new LightStore(), new LightStore()];
for (let i = 0; i < 12; i++) {
  const t = empty[i % 2].upload(native, g);
  assert.equal(t.count, 0);
  assert.equal(t.capacity, 16);
}
assert.equal(nextBuf, allocated, 'switching scenes grew the light buffers');

// One scene on two backends: a dirty upload on one cannot mark the other clean.
const first = a.upload(native, g);
assert.notEqual(first, a.upload(native, other));
const beforeEdit = first.version;
a.record(0)[0] = 5; a.touch(0, 7);
a.upload(native, other);
a.upload(native, g);
checkPair(g, 5, 7);
assert.equal(first.version, beforeEdit, 'a value edit invalidated history');
steady(a, g); steady(a, other);

// Either write can fail after the pair has been reused. Retry a dirty edit,
// then abandon a failed switch and draw the previous scene again.
for (const id of [g.lightBufId, g.aliasBufId]) {
  a.record(0)[0]++; a.touch(0, a.power[0] + 1);
  failWrite = id;
  assert.throws(() => a.upload(native, g), /write failed/);
  failWrite = 0;
  a.upload(native, g);
  checkPair(g, a.record(0)[0], a.power[0]);
  failWrite = id;
  assert.throws(() => b.upload(native, g), /write failed/);
  failWrite = 0;
  a.upload(native, g);
  checkPair(g, a.record(0)[0], a.power[0]);
  steady(a, g);
}
console.log('light-store-check: both growth failures, ownership, versions, dirty retries and static uploads passed');
