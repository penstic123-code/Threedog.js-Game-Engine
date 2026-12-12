// LightStore.steps (CPU only, no GPU): Quality starts its temporal caches over when a lamp is switched, dimmed or recoloured at once, and must not when lights
// change every frame. One upload = one frame. Each case runs on a fresh store of ten steady lamps and counts the steps it adds:
//   a lamp switched off, switched on, dimmed to a third, recoloured red -> green at the same brightness: exactly 1 each (confirmed one frame after the change);
//   flicker (±40 % every frame), a fade-in from 0 over 18 frames, a slow dimmer (1 % a frame), moving lamps, a 10 % dim, a lamp added, a lamp removed: 0.
import { LightStore } from '../src/lightStore.js';

const native = { createBuffer: () => 1, release() {}, writeBuffer() {} };
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

let rng = 0x1D2C3B4A;
const rand = () => { rng ^= rng << 13; rng >>>= 0; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng / 4294967296; };

// a lamp record: position x y z, type 1 (point), colour x intensity r g b
function put(store, id, [x, y, z], [r, g, b]) {
  const rec = store.record(id);
  rec[0] = x; rec[1] = y; rec[2] = z; rec[3] = 1; rec[4] = r; rec[5] = g; rec[6] = b; rec[7] = 10;
  store.touch(id, 0.2126 * r + 0.7152 * g + 0.0722 * b);
}

/** Ten steady lamps for 5 frames, then `edit(store, ids, frame)` before each of `frames` uploads, then 5 quiet frames. Returns the steps added after the warm-up. */
function run(frames, edit) {
  const store = new LightStore(), gpu = { lightBufId: 0, aliasBufId: 0, cap: 0, store: null }, ids = [];
  for (let i = 0; i < 10; i++) { const id = store.add(); put(store, id, [i, 2, 0], [1, 0.8, 0.6]); ids.push(id); }
  for (let f = 0; f < 5; f++) store.upload(native, gpu);
  const before = store.steps;
  for (let f = 0; f < frames; f++) { edit(store, ids, f); store.upload(native, gpu); }
  for (let f = 0; f < 5; f++) store.upload(native, gpu);
  return store.steps - before;
}
const once = fn => (store, ids, f) => { if (f === 0) fn(store, ids); };

check(run(1, once((s, ids) => put(s, ids[3], [3, 2, 0], [0, 0, 0]))) === 1, 'switched off: 1 step');
{
  const store = new LightStore(), gpu = { lightBufId: 0, aliasBufId: 0, cap: 0, store: null };
  const id = store.add(); put(store, id, [0, 2, 0], [0, 0, 0]);
  for (let f = 0; f < 5; f++) store.upload(native, gpu);
  put(store, id, [0, 2, 0], [1, 1, 1]); store.upload(native, gpu);
  const atChange = store.steps;
  store.upload(native, gpu);
  check(atChange === 0 && store.steps === 1, `switched on: confirmed one frame later (${atChange} then ${store.steps})`);
}
check(run(1, once((s, ids) => put(s, ids[3], [3, 2, 0], [1 / 3, 0.8 / 3, 0.6 / 3]))) === 1, 'dimmed to a third: 1 step');
check(run(1, once((s, ids) => put(s, ids[3], [3, 2, 0], [0, 0.297, 0]))) === 1, 'recoloured red-ish -> green at about the same luminance: 1 step');
check(run(60, (s, ids) => { for (let i = 0; i < 4; i++) { const k = 1 + (rand() - 0.5) * 0.8; put(s, ids[i], [i, 2, 0], [k, 0.8 * k, 0.6 * k]); } }) === 0, 'flicker every frame: 0 steps');
check(run(18, (s, ids, f) => { const k = (f + 1) / 18; put(s, ids[5], [5, 2, 0], [k, 0.8 * k, 0.6 * k]); }) === 0, 'fade-in 0 -> 1 over 18 frames: 0 steps');
check(run(60, (s, ids, f) => { const k = 1 - 0.01 * (f + 1); put(s, ids[6], [6, 2, 0], [k, 0.8 * k, 0.6 * k]); }) === 0, 'slow dimmer 1 % a frame: 0 steps');
check(run(60, (s, ids, f) => { for (let i = 0; i < 10; i++) put(s, ids[i], [i + f * 0.1, 2, 0], [1, 0.8, 0.6]); }) === 0, 'moving lamps: 0 steps');
check(run(1, once((s, ids) => put(s, ids[3], [3, 2, 0], [0.9, 0.72, 0.54]))) === 0, '10 % dim: 0 steps');
check(run(1, once(s => { const id = s.add(); put(s, id, [20, 2, 0], [1, 1, 1]); })) === 0, 'lamp added: 0 steps (the light count says it)');
check(run(1, once((s, ids) => s.remove(ids[2]))) === 0, 'lamp removed: 0 steps (the light count says it)');
// a freed id reused by a new lamp of another colour is a new light, not a step
check(run(2, (s, ids, f) => { if (f === 0) s.remove(ids[2]); else { const id = s.add(); put(s, id, [2, 2, 0], [0, 0, 5]); } }) === 0, 'removed then a new lamp on the freed id: 0 steps');

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('light-step-check passed');
