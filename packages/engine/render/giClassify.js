// The cover layer's CPU-side probe classification: the free-distance directions, the eave criterion, per-probe / per-brick classification,
// the covered-probe counts the auto-lay picks from, and the keep order. The criterion itself (coveredAt) and the w encoding live in giCover.js.
import { COVER, decodeW, coveredAt, EPS, H_GUARD, SAME_SURFACE, TEXELS_PER_SPACING } from './giCover.js';

/** directions of the per-probe free distances (written by the visibility pass, read by the eave test, one definition): 0..7 horizontal (k·45°, x = cos, z = sin, the opposite of k is (k + 4) % 8, neighbors = k ± 1), 8 = +y, 9 = −y.
 *  Snapping (design §11.5) shares the same table */
export const FREE_DIRS = [[1, 0, 0], [Math.SQRT1_2, 0, Math.SQRT1_2], [0, 0, 1], [-Math.SQRT1_2, 0, Math.SQRT1_2], [-1, 0, 0], [-Math.SQRT1_2, 0, -Math.SQRT1_2], [0, 0, -1], [Math.SQRT1_2, 0, -Math.SQRT1_2], [0, 1, 0], [0, -1, 0]];
/** number of free distances per probe (FREE_DIRS.length) */
export const FREE_N = FREE_DIRS.length;

/**
 * Eave test: a probe covered by the height map is re-classified as eave layer (COVER.eave, no longer counted covered) if and only if at least 3 neighboring horizontal directions all satisfy (i) the end point (probe + free distance x direction) lies on an open-air texel (it sees outside horizontally without crossing a wall),
 * (ii) there is a wall behind: the opposite free distance < maxDist (a probe under the eave has the outer wall behind it; an indoor probe behind a window / doorway has a room behind it and hits nothing). An indoor probe walking horizontally hits a wall first, so its end point is still under the roof.
 * The end point is the texel before the hit point (when something is hit), not the hit point itself: the hit point is on a wall face, and wall faces often sit on the boundary texel of the height map (a probe embedded in a thin floor or wall hits the side of the slab, the hit point sits exactly on the roof edge and would count as outside).
 * @param {{ top: (x: number, z: number) => number, bottom: (x: number, z: number) => number }} maps @param {ArrayLike<number>} d the FREE_N free distances of this probe
 * @param {number} maxDist upper bound of free distances (the value when nothing was hit) @param {number} texel layering map texel edge (meters) @param {number} x @param {number} y @param {number} z
 */
export function eaveOpen(maps, d, maxDist, texel, x, y, z) {
  const md = Math.fround(maxDist);   // free distances are stored as float32; when nothing was hit it is exactly this value
  const ok = k => {
    if (!(d[(k + 4) % 8] < md)) return false;
    const reach = Math.max(d[k] - texel, 0), px = x + FREE_DIRS[k][0] * reach, pz = z + FREE_DIRS[k][2] * reach;
    return !coveredAt(maps.top(px, pz), maps.bottom(px, pz), y, 0);
  };
  for (let k = 0; k < 8; k++) if (ok(k) && ok((k + 1) % 8) && ok((k + 2) % 8)) return true;
  return false;
}

/**
 * layer of a probe (world position x, y, z): covered if the covered share of the 5 x 5 texel centers inside the s x s footprint (spacing s/4, half weight at both ends, equal to the trapezoid integral of a box footprint) is ≥ 0.5;
 * with free distances, eaveOpen then re-classifies probes under an eave as the eave layer (COVER.eave). If tally is given, it counts eaveFlips (re-classified by the eave test) and overGuard (treated as open air because farther than H_GUARD from the head).
 * When maps carries solid (buried counts, CoverRing.solidAt) it is checked first: > 0 = the probe is inside solid (thick floor slab, foundation), returns COVER.inactive and counts into tally.buried. Only auto-placement candidate selection
 * (coveredProbeCounts, probes all on grid points) passes it; brick layering (classifyBrick) does not: moved probes are off grid points, and buried ones are deactivated by visibility.
 * @param {{ top: (x: number, z: number) => number, bottom: (x: number, z: number) => number, solid?: (x: number, y: number, z: number) => number }} maps CPU reads of the layering maps (CoverRing.maps)
 * @param {number} x @param {number} y @param {number} z @param {number} s spacing of this probe (meters) @param {number} s0 level-0 spacing
 * @param {{ d: ArrayLike<number>, maxDist: number } | null} [free] free distances of this probe @param {{ eaveFlips: number, overGuard: number, buried?: number }} [tally]
 */
export function probeCover(maps, x, y, z, s, s0, free = null, tally = undefined) {
  if (maps.solid && maps.solid(x, y, z) > 0) { if (tally) tally.buried = (tally.buried ?? 0) + 1; return COVER.inactive; }
  const t = s / TEXELS_PER_SPACING;
  let hit = 0, any = 0, all = 0;
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    const w = (Math.abs(i) === 2 ? 0.5 : 1) * (Math.abs(j) === 2 ? 0.5 : 1), px = x + i * t, pz = z + j * t, top = maps.top(px, pz), bottom = maps.bottom(px, pz);
    all += w;
    if (coveredAt(top, bottom, y, EPS * s0)) hit += w;
    if (coveredAt(top, bottom, y, EPS * s0, Infinity)) any += w;
  }
  if (hit < 0.5 * all) {
    if (tally && any >= 0.5 * all) tally.overGuard++;
    return COVER.open;
  }
  if (free && eaveOpen(maps, free.d, free.maxDist, t, x, y, z)) { if (tally) tally.eaveFlips++; return COVER.eave; }
  return COVER.covered;
}

/**
 * layers the 125 probes of a brick, written into w of offsets (deactivated ones untouched). Probes are at their moved positions (grid point + offset), offsets is in three's bake order (ix + iz·5 + iy·25).
 * @param {Float32Array} offsets per probe (x, y, z, w) @param {number[]} origin world position of probe (0,0,0) @param {number} s spacing @param {number} s0 level-0 spacing
 * @param {{ top: (x: number, z: number) => number, bottom: (x: number, z: number) => number }} maps
 * @param {number} [n] probes per axis @param {{ dist: Float32Array, maxDist: number } | null} [free] FREE_N free distances per probe (same order as offsets) and their upper bound; null = not sampled, no eave test
 * @param {Uint8Array | null} [snapped] probes that were snapped onto a face (giSnap.js, same order as offsets): the layer follows the q (covered) at snap time and is not re-decided by footprint (a probe placed against a wall has half its footprint outside the wall, a wall corner keeps only 1/3)
 * @returns {{ covered: number, open: number, eaveFlips: number, overGuard: number }}
 */
export function classifyBrick(offsets, origin, s, s0, maps, n = 5, free = null, snapped = null) {
  const tally = { covered: 0, open: 0, eaveFlips: 0, overGuard: 0 };
  for (let iy = 0; iy < n; iy++) for (let iz = 0; iz < n; iz++) for (let ix = 0; ix < n; ix++) {
    const p = ix + iz * n + iy * n * n, k = p * 4;
    if (decodeW(offsets[k + 3]).inactive) continue;
    if (snapped?.[p]) { offsets[k + 3] = COVER.covered; tally.covered++; continue; }
    const mine = free ? { d: free.dist.subarray(p * FREE_N, (p + 1) * FREE_N), maxDist: free.maxDist } : null;
    const w = probeCover(maps, origin[0] + ix * s + offsets[k], origin[1] + iy * s + offsets[k + 1], origin[2] + iz * s + offsets[k + 2], s, s0, mine, tally);
    offsets[k + 3] = w;
    if (decodeW(w).covered) tally.covered++; else tally.open++;
  }
  return tally;
}

/**
 * auto placement (design §10-1, §11.4-2): for a column of level-0 cells (world cell cx, cz, vertical y0..y1), how many covered probes each cell has. Probes are on grid points (before moving), the test is the same as probeCover (footprint s x s, without the eave test:
 * free distances need the visibility capture, and the brick placement is decided before the capture); one covered probe is enough to place (returned count > 0), and when the pool is full the caller drops by count from least to most.
 * When maps carries solid, probes buried in solid do not count (probeCover says inactive): the top and bottom faces of thick floor slabs and foundations look like indoor ones, and the height maps alone would count them as wholly covered and fill the pool before visibility deactivates them.
 * Coarse filtering per column first: among the texels the footprint covers, those with "a face overhead, a face below, and not the same face" give [lowest bottom, highest top], and only cells whose vertical range intersects it are computed (open terrain and whole columns of forest are skipped).
 * @param {{ top: (x: number, z: number) => number, bottom: (x: number, z: number) => number, solid?: (x: number, y: number, z: number) => number }} maps CoverRing.maps() plus solid (CoverRing.solidAt)
 * @param {number} cx @param {number} cz level-0 cell coordinates of the column @param {number} y0 @param {number} y1 vertical cell range (closed interval)
 * @param {{ s: number, shift: number, n: number }} g level-0 spacing, grid origin offset (GIPool.shift), probes per axis
 * @param {{ eaveFlips: number, overGuard: number, buried: number }} [tally] if given, counts the buried probes that were not counted (buried)
 * @returns {Map<number, number>} y cell -> number of covered probes (only those > 0)
 */
export function coveredProbeCounts(maps, cx, cz, y0, y1, g, tally = undefined) {
  const { s, shift, n } = g, B = s * (n - 1), t = s / TEXELS_PER_SPACING, x0 = cx * B + shift, z0 = cz * B + shift, out = new Map();
  // Pre-read the column's (n-1)*4+5 texel height patch once: top/bottom do not depend on y,
  // avoiding redundant closure lookups across vertical layers and overlapping 5x5 probe footprints.
  const M = (n - 1) * TEXELS_PER_SPACING + 5;
  const topBuf = new Float64Array(M * M), botBuf = new Float64Array(M * M);
  let lo = Infinity, hi = -Infinity;
  for (let v = 0; v < M; v++) {
    const pz = z0 + (v - 2) * t, row = v * M;
    for (let u = 0; u < M; u++) {
      const px = x0 + (u - 2) * t, top = maps.top(px, pz), bottom = maps.bottom(px, pz);
      topBuf[row + u] = top; botBuf[row + u] = bottom;
      if (top - bottom > SAME_SURFACE) { if (bottom < lo) lo = bottom; if (top > hi) hi = top; }
    }
  }
  if (!(lo < hi)) return out;
  const eps = EPS * s, solid = maps.solid;
  // Per-(ix, iz) vertical span of its 5x5 footprint: skips the 25-texel sum for layers outside [pLo, pHi].
  const nn = n * n, pLo = new Float64Array(nn), pHi = new Float64Array(nn);
  for (let iz = 0; iz < n; iz++) {
    const vz = iz * TEXELS_PER_SPACING;
    for (let ix = 0; ix < n; ix++) {
      const ux = ix * TEXELS_PER_SPACING;
      let a = Infinity, b = -Infinity;
      for (let j = 0; j < 5; j++) {
        const row = (vz + j) * M + ux;
        for (let i = 0; i < 5; i++) {
          const top = topBuf[row + i] - eps, bottom = botBuf[row + i];
          if (bottom < top) { if (bottom < a) a = bottom; if (top > b) b = top; }
        }
      }
      const p = iz * n + ix;
      pLo[p] = a; pHi[p] = b;
    }
  }
  for (let cy = y0; cy <= y1; cy++) {
    const ya = cy * B + shift;
    if (ya + B <= lo || ya >= hi) continue;
    let count = 0;
    for (let iy = 0; iy < n; iy++) {
      const y = ya + iy * s;
      if (y <= lo || y >= hi) continue;
      for (let iz = 0; iz < n; iz++) {
        const z = z0 + iz * s, vz = iz * TEXELS_PER_SPACING, pRow = iz * n;
        for (let ix = 0; ix < n; ix++) {
          if (solid && solid(x0 + ix * s, y, z) > 0) { if (tally) tally.buried = (tally.buried ?? 0) + 1; continue; }
          const p = pRow + ix;
          if (y <= pLo[p] || y >= pHi[p]) continue;
          const ux = ix * TEXELS_PER_SPACING;
          let hit = 0, any = 0, all = 0;
          for (let j = 0; j < 5; j++) {
            const wy = j === 0 || j === 4 ? 0.5 : 1, row = (vz + j) * M + ux;
            for (let i = 0; i < 5; i++) {
              const w = (i === 0 || i === 4 ? 0.5 : 1) * wy, top = topBuf[row + i], bottom = botBuf[row + i];
              all += w;
              if (coveredAt(top, bottom, y, eps)) hit += w;
              if (tally && coveredAt(top, bottom, y, eps, Infinity)) any += w;
            }
          }
          if (hit >= 0.5 * all) count++;
          else if (tally && any >= 0.5 * all) tally.overGuard++;
        }
      }
    }
    if (count) out.set(cy, count);
  }
  return out;
}

/**
 * who stays when the pool is full (design §11.4-2): game volume bricks first (the game asked for that block), nearby auto-placed ones next, then covered probe count from most to least, nearer the camera first on a tie; the first capacity ones get a slot.
 * @template T @param {{ b: T, game: boolean, near?: boolean, covered: number, dist: number }[]} want @param {number} capacity @returns {Set<T>} those kept
 */
export function keepBricks(want, capacity) {
  const order = [...want].sort((a, b) => (+b.game - +a.game) || (+!!b.near - +!!a.near) || (b.covered - a.covered) || (a.dist - b.dist));
  return new Set(order.slice(0, capacity).map(w => w.b));
}
