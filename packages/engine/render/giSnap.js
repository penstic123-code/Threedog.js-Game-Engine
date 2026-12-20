// GI face snapping (design §11.5): when the grid neighbor q of a probe (grid point g) along an axis is indoor (covered layer, valid) and there is a face at distance t < Δ (the axial gap between the two) in the direction from q toward it, the probe is on the other side of the face (outside the wall, underground),
// and the reader's trilinear read in this cell leaves the floor near a window with just one constant-extrapolated probe. Snapping places it on q's side at distance δ from the face: p.a = q.a ∓ (t − δ), other coordinates taken from q, layer follows q.
// The tangential coordinates (axes not snapped) come from q: the offset the probe move gave on the other side of the face is void once it is inside the room. The reader computes weights from the snapped coordinates (probeGridRead.tsl.js snappedAlpha), and the read point R also sits at distance δ from the face (readPoint); the two definitions are the same number. A covered probe lying on the face or within δ in front of it is also moved to δ by the same formula.
// t is q's per-probe free distance (probeVisibility.js free pass, direction table giClassify.js FREE_DIRS), not the distance moments (the mean of the cos^50 lobe is too large at window openings and along slanted walls).
// Order (probeVisibility.js bakeProbeVisibility): probe move 3 passes → snap (here, CPU, one round) → make way (a snapped probe runs the probe move's "too close to a front face, make way" at its new position, re-sampling free distances in the same capture)
// → next snapping round (edges, corners: a usable q exists only after the neighbors snapped) … at most SNAP_ROUNDS rounds → sample distance moments and free distances at the final positions. Each round reads free distances sampled at the current positions: before a snapped probe is out of the solid (underground), its horizontal free distances mean nothing.
import { COVER, decodeW } from './giCover.js';
import { probeCover, FREE_N } from './giClassify.js';

// free-distance direction numbers (FREE_DIRS: 0 +x, 4 −x, 2 +z, 6 −z, 8 +y, 9 −y) for q looking toward +a / −a on axis a (0 x, 1 y, 2 z)
const AXIS_DIR = [[0, 4], [8, 9], [2, 6]];
/** no snapping when the distance to the face is below this multiple of δ (q is less than 3δ from the face): q itself is already against the face and the reader's face-coordinate denominator would be too small */
const NEAR_FACE = 3;
/** maximum snapping rounds (edge: underground + outside the wall, two axes; corner: three axes; each round takes the probes already snapped and re-sampled in the previous round as q) */
export const SNAP_ROUNDS = 3;

/**
 * face snapper of one brick's probes. Each round round(offsets, free) rewrites xyz of offsets (w of a snapped probe is cleared to open air so the make-way pass recomputes deactivation) and returns the probes newly snapped in this round.
 * Conditions (Δ = |p.a − q.a| is the actual axial gap of the two at the start of this round, not s: after the probe move the offset can reach 0.45 s, so using s as the window would misalign):
 *   q is valid and in the covered layer (a snapped probe counts as covered), and q's free distance toward p satisfies NEAR_FACE·δ < t < Δ + δ;
 *   p was deactivated or not in the covered layer (a same-layer probe behind a thin table top inside the room does not snap), or t ≥ Δ (the face is on p or beyond p: p lies on the face or within δ in front of it, and is moved to δ from the face, only toward q's side and by at most δ).
 *   Why the second needs t ≥ Δ and not t ≥ Δ − δ: for a thin partition between two covered rooms, a B-side probe less than δ from the wall has Δ − δ ≤ t < Δ toward an A-side q, would be pulled through the wall into A, and would also tie with B's own q;
 *   tightened, it is only a candidate of the B-side q (t ≥ Δ). This is the same rule (same δ) as the probe move's "too close to a front face, make way"; here is the axial special case (not limited by the 0.45 s cap along the axis), the GPU make-way pass does the general case.
 * Thin wall, both sides: when q has both −a and +a candidates on one axis, the one on the same side as p (t ≥ Δ, no face between) wins; only when both are across a face (p is inside the wall) is it a tie, resolved fixed toward the −a side (independent of traversal order),
 * and ties counts the tie (the room on the +a side gets no correction).
 * The q read in one round are all the state at the start of the round, so the result does not depend on the probe traversal order. An axis already snapped is not snapped again.
 * @param {{ origin: number[], s: number, s0: number, delta: number, maxDist: number,
 *   maps: { top: (x: number, z: number) => number, bottom: (x: number, z: number) => number }, n?: number }} o
 *   origin = world position of probe (0,0,0); s = spacing; s0 = level-0 spacing; delta = distance from the face (meters, RELOCATE_MIN_FRONTFACE · s); maxDist = upper bound of free distances; maps = CPU reads of the layering maps
 * @returns {{ round: (offsets: Float32Array, free: Float32Array) => Uint8Array, snapped: Uint8Array, count: number, ties: number }}
 *   offsets = per probe (x, y, z, w), ix + iz·n + iy·n²; free = FREE_N free distances per probe, same order; snapped = probes snapped over all rounds (1 = snapped, count of them), ties = accumulated tie count
 */
export function makeSnapper({ origin, s, s0, delta, maxDist, maps, n = 5 }) {
  const NP = n * n * n, axes = new Uint8Array(NP), needs = new Uint8Array(NP);
  const self = { snapped: new Uint8Array(NP), count: 0, ties: 0, rounds: 0, round };
  const idx = p => [p % n, Math.floor(p / (n * n)), Math.floor(p / n) % n];   // (ix, iy, iz)
  const at = (g, a, d) => { const h = g.slice(); h[a] += d; return h[a] < 0 || h[a] >= n ? -1 : h[0] + h[2] * n + h[1] * n * n; };
  function round(offsets, free) {
    const pos = new Float64Array(NP * 3), valid = new Uint8Array(NP), covered = new Uint8Array(NP), fresh = new Uint8Array(NP);
    for (let p = 0; p < NP; p++) {
      const g = idx(p), k = p * 4;
      for (let a = 0; a < 3; a++) pos[p * 3 + a] = origin[a] + g[a] * s + offsets[k + a];
      valid[p] = decodeW(offsets[k + 3]).inactive ? 0 : 1;
      covered[p] = self.snapped[p] || (valid[p] && probeCover(maps, pos[p * 3], pos[p * 3 + 1], pos[p * 3 + 2], s, s0, { d: free.subarray(p * FREE_N, (p + 1) * FREE_N), maxDist }) === COVER.covered) ? 1 : 0;
      if (!self.rounds) needs[p] = covered[p] ? 0 : 1;   // the original layer: after snapping it "belongs to q's layer", and the condition must not follow it (the on-face case is decided per p, q pair in this round, it is not in needs)
    }
    self.rounds++;
    const was = pos.slice(), tied = new Set();
    for (let p = 0; p < NP; p++) {
      if (axes[p] === 7) continue;
      const g = idx(p);
      let from = -1;   // the first q that snaps it in this round (its tangential coordinates are taken)
      for (let a = 0; a < 3; a++) {
        if (axes[p] & (1 << a)) continue;
        let pick = null;
        for (const d of [-1, 1]) {   // q = g + d·e_a; the −a side goes first and wins a tie
          const q = at(g, a, d);
          if (q < 0 || !valid[q] || !covered[q]) continue;
          const t = free[q * FREE_N + AXIS_DIR[a][d < 0 ? 0 : 1]];   // q is on the d side of p, looking from q toward p = −d direction
          const gap = Math.abs(was[p * 3 + a] - was[q * 3 + a]);
          if (!(t > NEAR_FACE * delta && t < gap + delta)) continue;
          // Once inside, a later round must not pull this copy across another obstacle.
          // Adjacent bricks can see different neighbours along their shared face.
          if ((!needs[p] || self.snapped[p]) && !(t >= gap * (1 - 1e-6))) continue;   // p already covered and valid: makes way only when on the face or within δ in front of it
          // same side first: a q with t ≥ Δ has no face between it and p (same room) and beats a q across a face (t < Δ), not a tie. Otherwise, after one axis was snapped, an edge probe on the B side of the partition
          // less than δ from the wall (originally deactivated, needs is still 1) would tie with the A-side q and be pulled through the wall by the −a rule
          const same = t >= gap * (1 - 1e-6);
          if (!pick) pick = { q, d, t, same };
          else if (same !== pick.same) { if (same) pick = { q, d, t, same }; }
          else tied.add(p * 3 + a);
        }
        if (!pick) continue;
        pos[p * 3 + a] = was[pick.q * 3 + a] - pick.d * (pick.t - delta);   // walk t − δ from q toward p (toward p = −d)
        axes[p] |= 1 << a;
        if (!fresh[p]) fresh[p] = 1;
        if (from < 0) from = pick.q;
      }
      // tangential coordinates follow q: when p is on the other side of the face, the offset the probe move gave it was computed for that side (a probe outside the outer wall less than δ from the face makes way along the "farthest direction", the first of the directions that hit nothing,
      // so a low-tier side-wall probe measured to enter the room with (0, +0.12, −0.12)); after snapping that means nothing, and it would move the probe off its ideal position and make the reading change with the cube texel traversal order.
      // axes already snapped (including those just snapped in this round) stay; the other axes take q's coordinates, i.e. grid point + q's own offset (the same meaning as "layer follows q")
      if (from >= 0) for (let b = 0; b < 3; b++) if (!(axes[p] & (1 << b))) pos[p * 3 + b] = was[from * 3 + b];
    }
    for (let p = 0; p < NP; p++) {
      if (!fresh[p]) continue;
      const g = idx(p), k = p * 4;
      for (let a = 0; a < 3; a++) offsets[k + a] = pos[p * 3 + a] - (origin[a] + g[a] * s);
      offsets[k + 3] = COVER.open;
      if (!self.snapped[p]) { self.snapped[p] = 1; self.count++; }
    }
    self.ties += tied.size;
    return fresh;
  }
  return self;
}
