// LightStore invariants under random edits (CPU only, no GPU): after every upload the directional lights fill [0, dirCount) and no directional light sits
// after it (hit shading adds that front one by one and resamples only the local lights behind it, rtNodes.js _rtDirectRadiance), the returned table
// carries the same dirCount, and ids still find their own records (positions move under remove and the front swaps).
// Random add, remove, touch (power changes), directional <-> point turns, and regrows, with a fixed seed so a failure repeats.
import { LightStore } from '../src/lightStore.js';

const fail = (msg) => { console.error('light-store-check FAIL: ' + msg); process.exit(1); };

// stand-in for the native addon: buffers are byte arrays, so the uploaded light records can be compared too
const bufs = new Map();
let nextBuf = 1;
const native = {
  createBuffer(size) { const id = nextBuf++; bufs.set(id, new Uint8Array(size)); return id; },
  release(id) { bufs.delete(id); },
  writeBuffer(id, offset, bytes) {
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
