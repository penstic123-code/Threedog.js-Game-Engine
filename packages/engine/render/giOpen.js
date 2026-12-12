// Open-air openness of the GI cover texels: what an open-air surface keeps of three's environment light where no probe sees it, stored in the A channel of the cover
// block (giPool.js writeCover) and read by giCoverRead.js coverShare. Budgeted work: when a rectangle lands, giCover.js CoverRing queues it (queueOpen) and steps it
// (stepOpen) on the GI's frame account (giBake.js Pace) after its cover passes, so a landing never pays the taps (32 per texel near a step: a few hundred ms for a town's whole
// window, 20-30 ms for one cell-crossing strip on the high tier).
import { openShareOf, latticeTaps } from './heightField.js';

/** half-width of the box filter over the openness (texels). The taps sample each direction's horizon at 4 radii, so where a tap crosses an edge (a house corner) that
 *  direction's horizon steps, by up to about 0.15 of the openness between neighbouring texels; a box of 5 texels (about one probe spacing, the scale the probes resolve)
 *  turns the step into a ramp */
export const BLUR = 2;
/** texels of a copy, step or filter pass per generator step (a row of taps is a step of its own; each well under half a millisecond): steps well under the high tier's 2 ms
 *  frame budget, so the frame account is overdrawn by little */
const STEP = 32768;
/** rows of an openness slab (queueOpen): a rectangle larger than this both ways computes and uploads its openness slab by slab, so after a jump the texels nearest
 *  the camera take theirs first and no step pays a whole window's copy; strips (16 texels + the reach) stay whole, one upload each */
const SLAB = 128;
/** @typedef {{ x0: number, z0: number, x1: number, z1: number }} Rect world texel numbers, half-open */

/**
 * queues the openness of rectangle r (landed by ring, with seq), after any queued before; a queued rectangle inside r is dropped (r redoes it, the one in progress too).
 * A rectangle wider and taller than SLAB (the whole window after a jump, a large invalidation) goes as slabs of SLAB rows from the window's middle row outward:
 * each lands its openness on its own, nearest the camera first. @param {import('./giCover.js').CoverRing} ring @param {Rect} r @param {number} seq
 */
export function queueOpen(ring, r, seq) {
  const inside = (/** @type {Rect} */ a, /** @type {Rect} */ b) => a.x0 >= b.x0 && a.z0 >= b.z0 && a.x1 <= b.x1 && a.z1 <= b.z1;
  ring.opens = ring.opens.filter(o => !inside(o.rect, r));
  if (ring.opens.some(o => !o.steps && inside(r, o.rect))) return;
  if (r.x1 - r.x0 <= SLAB || r.z1 - r.z0 <= SLAB) { ring.opens.push({ rect: r, seq, steps: null }); return; }
  const mid = /** @type {{ z: number }} */ (ring.at).z + ring.size / 2, slabs = [];
  for (let z0 = r.z0; z0 < r.z1; z0 += SLAB) slabs.push({ rect: { x0: r.x0, z0, x1: r.x1, z1: Math.min(z0 + SLAB, r.z1) }, seq, steps: null });
  slabs.sort((a, b) => Math.abs((a.rect.z0 + a.rect.z1) / 2 - mid) - Math.abs((b.rect.z0 + b.rect.z1) / 2 - mid));
  ring.opens.push(...slabs);
}

/**
 * steps ring's openness queue while the account is in credit, each step debited (the head's generator, started on first use and clipped to the window then); a
 * finished rectangle goes to ring.ups, uploaded at the end of the advance. @param {import('./giCover.js').CoverRing} ring @param {import('./giBake.js').Account} account
 */
export function stepOpen(ring, account) {
  const t0 = performance.now();   // measure
  while (account.balance > 0 && ring.opens.length) {
    const o = ring.opens[0];
    if (!o.steps) {
      const at = /** @type {{ x: number, z: number }} */ (ring.at), S = ring.size;
      const c = { x0: Math.max(o.rect.x0, at.x), z0: Math.max(o.rect.z0, at.z), x1: Math.min(o.rect.x1, at.x + S), z1: Math.min(o.rect.z1, at.z + S) };
      if (c.x0 >= c.x1 || c.z0 >= c.z1) { ring.opens.shift(); continue; }
      o.rect = c; o.steps = openRect(ring, c);
    }
    const t = performance.now();   // measure
    const done = o.steps.next().done;
    account.spend(performance.now() - t, { step: true });   // measure
    if (done) { ring.opens.shift(); ring.ups.push({ rect: o.rect, land: false }); }
  }
  ring.stats.openMs += performance.now() - t0;   // measure
}

/**
 * open-air openness (heightField.js openShareOf) of the texels in rectangle r (world texel numbers; texels outside the landed window are skipped), one generator step
 * per piece of work (the caller debits each from the frame account; unlimited under stepping): what an upward open-air surface keeps of three's environment light where
 * no probe sees it. Outside a wall the probes of the ground's cell are behind the wall, and without it the ground 0-0.3 m from the wall read the whole roofless sky
 * (1.5 x the view-factor value).
 * y = the texel's surface: its top (casters), else its bottom (a ground that casts no shadow is only in the bottom map; a non-casting slab gives its underside, a few
 * centimetres low). The slope is the minmod of the two one-sided differences per axis (van Leer's limiter): even terrain is open against its tangent plane, and across a
 * step it is 0, so the ground at a wall foot stays level. Taps read the top map, as skyShare does (what blocks the sun blocks the sky).
 * Only texels within the taps' reach of a step pay the 32 taps (a step: a texel whose surface differs from a 4-neighbour's by more than one texel edge, steeper than
 * 45 degrees: a wall, a roof edge, a cliff); elsewhere 1, and the filter runs only where a step is within reach of its box. Where no step is in reach the taps see only
 * ground no steeper than that, which its tangent plane carries, so open ground keeps three's environment light as without GI: the cut leaves out only the curvature
 * of plain terrain.
 * The heights are copied once at the start and the window origin is read again at every write: a window that moved meanwhile (a later landing) only drops the texels
 * that left it, and a later landing that changed heights in reach queues its own rectangle after this one.
 * @param {import('./giCover.js').CoverRing} ring @param {Rect} r
 * @returns {Generator<void, void>}
 */
function* openRect(ring, r) {
  const S = ring.size, t = ring.texel, R = ring.taps.reach, P = R + 1 + BLUR, W = r.x1 - r.x0 + 2 * P, H = r.z1 - r.z0 + 2 * P, n = W * H, per = Math.max(1, Math.floor(STEP / W));
  // the surface and top heights of r extended by the taps' reach (plus one texel for the slope and BLUR for the filter), copied out of the ring (NaN outside the window): a tap is then a flat offset
  const top = new Float32Array(n), surf = new Float32Array(n), step = new Uint8Array(n), W1 = W + 1, sat = new Int32Array(W1 * (H + 1)), taps = latticeTaps(t, W);
  // ring column of each lattice column (-1 outside the window) for the window the ring has now: a row then reads its ring row plus these
  const col = new Int32Array(W), rt = ring.top, rb = ring.bottom, ro = ring.open;
  let ax = NaN, az = NaN;
  const follow = () => {
    const at = /** @type {{ x: number, z: number }} */ (ring.at);
    if (at.x === ax && at.z === az) return;
    ax = at.x; az = at.z;
    for (let i = 0; i < W; i++) { const wi = r.x0 - P + i; col[i] = wi >= ax && wi < ax + S ? ring.index(wi, az) - ring.oz * S : -1; }   // index of the window's first row minus that row
  };
  const rowOf = (/** @type {number} */ wj) => wj >= az && wj < az + S ? ring.index(ax, wj) - ring.ox : -1;
  for (let j = 0, q = 0; j < H; j++) {
    follow();
    const row = rowOf(r.z0 - P + j);
    for (let i = 0; i < W; i++, q++) {
      if (row < 0 || col[i] < 0) { top[q] = surf[q] = NaN; continue; }
      const k = row + col[i], a = rt[k];
      top[q] = a; surf[q] = Number.isNaN(a) ? rb[k] : a;
    }
    if ((j + 1) % per === 0) yield;
  }
  // the steps (NaN, no face, is no step) as a summed-area table: how many lie in any rectangle of the lattice
  for (let j = 0, q = 0; j < H; j++) {
    for (let i = 0; i < W; i++, q++) {
      if (i + 1 < W && Math.abs(surf[q + 1] - surf[q]) > t) step[q] = step[q + 1] = 1;
      if (j + 1 < H && Math.abs(surf[q + W] - surf[q]) > t) step[q] = step[q + W] = 1;
    }
    if (j > 0) for (let i = 0, run = 0, q = (j - 1) * W; i < W; i++, q++) { run += step[q]; sat[j * W1 + i + 1] = sat[(j - 1) * W1 + i + 1] + run; }   // row j - 1 has all its steps now
    if ((j + 1) % per === 0) yield;
  }
  for (let i = 0, run = 0, q = (H - 1) * W; i < W; i++, q++) { run += step[q]; sat[H * W1 + i + 1] = sat[(H - 1) * W1 + i + 1] + run; }
  /** steps within rx columns and rz rows of lattice texel (li, lj) */
  const near = (/** @type {number} */ li, /** @type {number} */ lj, /** @type {number} */ rx, /** @type {number} */ rz) => {
    const a0 = li - rx, b0 = lj - rz, a1 = li + rx + 1, b1 = lj + rz + 1;
    return sat[b1 * W1 + a1] - sat[b0 * W1 + a1] - sat[b1 * W1 + a0] + sat[b0 * W1 + a0];
  };
  /** rows j0..j1 of r into the ring's openness, value(lattice index, lattice column, lattice row) per texel still in the window */
  const write = (/** @type {number} */ j0, /** @type {number} */ j1, /** @type {(q: number, li: number, lj: number) => number} */ value) => {
    follow();
    for (let j = j0; j < j1; j++) {
      const row = rowOf(j), lj = j - r.z0 + P;
      if (row >= 0) for (let i = r.x0, li = P; i < r.x1; i++, li++) if (col[li] >= 0) ro[row + col[li]] = value(lj * W + li, li, lj);
    }
  };
  if (sat[H * W1 + W] === 0) { write(r.z0, r.z1, () => 1); return; }   // no step anywhere in reach (the table's last entry is the total): open everywhere
  // the taps' openness over r grown by BLUR (NaN where there is no face; 1 where no step is within the taps' reach), a row per step
  const raw = new Float32Array(n), pass = new Float32Array(n);
  const minmod = (/** @type {number} */ a, /** @type {number} */ b) => !(a * b > 0) ? 0 : Math.abs(a) < Math.abs(b) ? a : b;   // NaN (a side with no face) gives 0
  for (let lj = P - BLUR; lj < H - P + BLUR; lj++) {
    let paid = 0;
    for (let li = P - BLUR, q = lj * W + li; li < W - P + BLUR; li++, q++) {
      const y = surf[q];
      if (Number.isNaN(y)) { raw[q] = NaN; continue; }
      if (near(li, lj, R, R) === 0) { raw[q] = 1; continue; }
      paid++;
      raw[q] = openShareOf(y, minmod(y - surf[q - 1], surf[q + 1] - y) / t, minmod(y - surf[q - W], surf[q + W] - y) / t, top, q, taps);
    }
    ring.stats.openTexels += paid;
    if (paid) yield;
  }
  // a box of 2·BLUR + 1 texels along x, then along z, over the texels of the same surface (no step between: within one texel edge per texel of distance), so the wall
  // foot never takes the wall top's value. A box whose raw values are all 1 or NaN (no step within the taps' reach of any) gives 1, or NaN on a texel with no face, so
  // it runs only where a step is in reach of the box
  const box = (/** @type {Float32Array} */ src, /** @type {number} */ d, /** @type {number} */ q) => {
    const y = surf[q];
    let sum = 0, cnt = 0;
    for (let o = -BLUR; o <= BLUR; o++) { const v = src[q + o * d]; if (!Number.isNaN(v) && Math.abs(surf[q + o * d] - y) <= t * Math.abs(o)) { sum += v; cnt++; } }
    return cnt ? sum / cnt : NaN;
  };
  for (let lj = P - BLUR; lj < H - P + BLUR; lj++) {
    for (let li = P, q = lj * W + li; li < W - P; li++, q++) pass[q] = near(li, lj, R + BLUR, R) === 0 ? (Number.isNaN(surf[q]) ? NaN : 1) : box(raw, 1, q);
    if ((lj + 1) % per === 0) yield;
  }
  for (let j0 = r.z0; j0 < r.z1; j0 += per) {
    write(j0, Math.min(j0 + per, r.z1), (q, li, lj) => { if (near(li, lj, R + BLUR, R + BLUR) === 0) return 1; const v = box(pass, W, q); return Number.isNaN(v) ? 1 : v; });
    yield;
  }
}
