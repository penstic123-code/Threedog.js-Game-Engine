// GI indoor / outdoor layering (cover flag): every probe and every shaded point is classified by the same test as "covered" (roof overhead, ground below: indoors, under an eave, under a bridge) or "open air",
// and readers use only probes in the same layer as the shaded point (the same intent as Unity APV's Rendering Layers against indoor / outdoor light leaks, and DDGI's probe classification).
// Why layers: bricks are placed on the world grid, and outside a wall there is often a row of probes only a few centimeters to half a meter from the outer wall face, which take half of the trilinear weight of a point inside; they see the whole sky,
// about 30 times brighter than inside, and Chebyshev can only press the weight down to about 1e-3 when looking obliquely at an outer wall face (large variance of the distance moments), so multiplied in, a wall corner would be 40% brighter. After layering, points inside never read them.
// The test (design §10-1, one definition shared by probe classification, readers and inspect): on one texel of the layering maps (the highest / lowest face of static projected geometry from above / from below, drawn by render/heightField.js, read back and stored in the ring block of the offset pool, CoverRing),
//   covered = bottom < y < top − ε (ε only for probes, see EPS), and top − y ≤ H_GUARD (40 m: only guards against a sky dome / distant mesh wrongly marked static). bottom is the lowest face of the whole column: under a thick foundation, a mountain or the seabed it is far below the ground,
//   so the span top − bottom is not looked at (a minimum / maximum span would both misjudge thick ground).
// Probes: covered only if the covered texel share of the s x s footprint is ≥ 0.5 (a small skylight or a thin crack in a roof does not put the probe outside); deactivated probes are not classified.
//   Plus a reachability test (eaveOpen): a probe covered by the height map but seeing outside horizontally with a wall behind it (the row against the outer wall under an eave) is re-classified as the eave layer (COVER.eave). The height map does not see walls; only the probe's own free distances do.
//   The eave layer counts as an open-air probe for the open-air share; for the covered share it is borrowed where covered probes cannot be seen (probeGridRead.tsl.js): the outer wall face under the eave and the ground under it are covered points by the height map, and the covered probes of the same layer are inside the wall,
//   without borrowing the whole area falls back to L0 x sky-visibility ratio (the ratio under an eave is small, the outer wall face comes out 2–3 times darker than the truth and loses the ground bounce). A point inside a room against a wall sees its own covered probes and does not borrow; an eave probe across a wall has Chebyshev pressed to about 0 and cannot be borrowed either.
// Shaded point: the covered share f of the point pushed one texel along the normal (layerPoint) (coverShare: 1 when its own texel is covered; when open air, the bilinear of the 4 surrounding texel centers),
//   readers blend the two layers linearly by f (the transition inside the one texel outside the house at a doorway, open gallery or eave drip line); the layer is decided only by the pushed point, not by the reader's biasedPoint: that point carries the 0.8·V view term, and a point on the outside of an outer wall viewed obliquely is pushed back into a texel under the roof,
//   so the layer flips with view angle and texel alignment, and the outer wall of a slanted house shows dark vertical stripes with a period of about half a meter (a covered point reads only the probes in the wall). After pushing one texel along the normal, the center of the texel holding an outer wall face point is always outside the wall
//   (error ≤ half a texel when axis-aligned, ≤ 0.71 texel on a slanted wall), the point on an inner wall face is always under the roof, and the xz of floors and ceilings does not move, so the layer does not depend on the view.
// Height-map texel centers align with the probe grid (texel = s/4); an unmoved probe falls exactly on a texel center, and the 5 x 5 footprint samples are all texel centers.
// A point no same-layer probe can see (all 8 probes in the other layer or blocked): confidence c → 0, and a covered point retreats toward dark to L0 x sky-visibility ratio (design §10-5, giPoolNode.tsl.js), not to open-air probes.
import { float, int, ivec2, vec4, floor, select } from 'three/tsl';
import { heightField, solidCount, skyShareOf, latticeTaps, SKY_TAPS, NOTHING, SKY_REACH } from './heightField.js';
import { queueOpen, stepOpen } from './giOpen.js';

/** values stored in the w channel of the offset map: deactivated (written by probeVisibility.js), open air, covered, eave (a probe covered by the height map and re-classified by the eave test eaveOpen: read as an open-air probe for the open-air share, borrowed by the covered share when it cannot see covered probes);
 *  eaveLent appears only in the pool (giLayout.js _poolOffsets writes it for auto-placed bricks): an eave probe is lent only to the covered share and does not enter the open-air accumulation. Why: an auto-placed brick does not sample open-air probes, the eave row is the only "open-air" probe in the cell,
 *  and letting it into the open-air accumulation would make the open-air ground and wall foot within about one spacing beyond the drip line jump from L0 to the dim light under the eave, the edge following the cell and not the house; the game's volume samples open-air probes, and eave probes still count on both sides.
 *  sky also appears only in the pool (giLayout.js _poolOffsets): an open-air probe without sampled SH (in an auto-placed brick, those more than one cell from a covered probe, and those outside a game volume's box). It stands for the same ambient light (L0) readers use outside the brick,
 *  and the reader counts its weight into the open-air accumulation and gives its share to keep, rather than skipping it as deactivated: skipping leaves only the sampled row of open-air probes in the cell, which after normalization extrapolates the light at the house edge unchanged to the brick edge, then jumps back to L0 in one step there.
 *  snapped appears only in the input staging of the visibility pass (probes snapped to a face that must make way from a front face, probeVisibility.js), and is never seen in the pool or by readers. Read and written only through encodeW / decodeW / decodeWNode; nobody else compares these numbers */
export const COVER = { inactive: 1, open: 0, covered: -1, eave: -2, eaveLent: -3, snapped: 2, sky: 3 };
/** encoding of w (CPU): deactivated probes are not layered, so inactive takes priority; lent only matters for eave probes @param {{ inactive?: boolean, covered?: boolean, eave?: boolean, lent?: boolean, snapped?: boolean, sky?: boolean }} s */
export const encodeW = ({ inactive = false, covered = false, eave = false, lent = false, snapped = false, sky = false }) =>
  snapped ? COVER.snapped : inactive ? COVER.inactive : covered ? COVER.covered : eave ? (lent ? COVER.eaveLent : COVER.eave) : sky ? COVER.sky : COVER.open;
/** decoding of w (CPU, the inverse of encodeW): eave is true for both eave values, lent only for eaveLent @param {number} w @returns {{ inactive: boolean, covered: boolean, eave: boolean, lent: boolean, snapped: boolean, sky: boolean }} */
export const decodeW = w => ({ inactive: w > 0.5 && w < 1.5, covered: w < -0.5 && w > -1.5, eave: w < -1.5, lent: w < -2.5, snapped: w > 1.5 && w < 2.5, sky: w > 2.5 });
/** decoding of w (TSL): the same thresholds, nobody else writes `w > 0.5` @param {any} w @returns {{ inactive: any, covered: any, eave: any, lent: any, snapped: any, sky: any }} */
export const decodeWNode = w => ({ inactive: w.greaterThan(0.5).and(w.lessThan(1.5)), covered: w.lessThan(-0.5).and(w.greaterThan(-1.5)), eave: w.lessThan(-1.5), lent: w.lessThan(-2.5), snapped: w.greaterThan(1.5).and(w.lessThan(2.5)), sky: w.greaterThan(2.5) });
/** encoding of w (TSL, used by the visibility pass to write the deactivated mark): deactivated if inactive, otherwise open air (the layering is written later by the CPU) @param {any} inactive */
export const encodeWNode = inactive => select(inactive, float(COVER.inactive), float(COVER.open));
/** how far below the roof (as a share of the level-0 spacing) a probe must be to count as under the roof: a probe embedded in the roof slab or against its top surface counts as open air.
 *  Probes only: shaded points do not need this margin (the normal of a point on the roof's top surface points up, so after pushing it is above top anyway), and giving it would judge the ceiling and wall tops under a single / thin roof as open air */
export const EPS = 0.1;
/** maximum distance from a point to the nearest face overhead (meters, same for every tier): higher counts as open air. Only guards against a sky dome / distant mesh wrongly marked static, not a physical threshold; the ground floor of a building taller than it counts as open air, counted in overGuard */
export const H_GUARD = 40;
/** at which height the sky-visibility ratio is computed: at most this many meters below the top surface of the layer overhead (half the height of one floor). Taking the span middle would fall underground on a thick foundation, hence the cap (meters, same for every tier) */
const SKY_MID = 1.5;
/** two height maps differing by less than this (meters) count as one face (a ground seen from above and from below is one layer, the readback has centimeter noise), not a thing with thickness */
export const SAME_SURFACE = 0.02;
/** height-map texel edge = level-0 spacing / TEXELS_PER_SPACING: the footprint takes 5 x 5 texel centers (half weight at both ends) */
export const TEXELS_PER_SPACING = 4;

/**
 * test on one texel (CPU). top / bottom = world y, NaN when there is no face (all comparisons false, counts as open air). margin = how many meters y must be below top at least: probes pass EPS·s0 (probeCover), shaded points pass 0.
 * guard = upper bound of top − y (default H_GUARD; probeCover passes Infinity to compare once more for counting overGuard).
 * @param {number} top @param {number} bottom @param {number} y @param {number} margin @param {number} [guard]
 */
export function coveredAt(top, bottom, y, margin, guard = H_GUARD) {
  return bottom < y && y < top - margin && top - y <= guard;
}

/** at which height the texel's sky-visibility ratio is computed: with a layer overhead and a face below (a covered candidate), half the span below the top surface, at most SKY_MID; other texels do not need it (only covered points multiply by it), stores 1.
 *  @param {number} top @param {number} bottom @returns {number} world y, or NaN (not needed) */
function skyHeight(top, bottom) {
  const span = top - bottom;
  return span > SAME_SURFACE ? top - Math.min(span / 2, SKY_MID) : NaN;
}

/** the same test (TSL, for shaded points, hence margin 0, see EPS): top / bottom are the values of coverNode (∓NOTHING when no face, comparisons false) */
export function coveredNode(top, bottom, y) {
  return bottom.lessThan(y).and(y.lessThan(top)).and(top.sub(y).lessThanEqual(H_GUARD));
}

/** modulo of the ring address: rel (texel index relative to the window, 0..size-1) plus the ring offset o computed on the CPU (0..size-1), the result falls back into 0..size-1. CPU and TSL (coverNode) use the same formula: only small non-negative integers within [0, 2·size),
 *  no modulo of the world texel index (an integer % of a negative number truncates in WGSL and is undefined in GLSL; floating-point I − S·floor(I/S) rounds across integers when S is not a power of 2 and I is near 2^24) */
const ringAt = (rel, o, size) => { const v = rel + o; return v >= size ? v - size : v; };
/** non-negative remainder of world texel index i modulo size (computed in CPU double precision, used only for the ring offset and landing writes, not in the shader) */
const mod = (i, size) => ((i % size) + size) % size;

/**
 * the same address (TSL): world xz -> vec4(top, bottom, sky-visibility ratio, open-air openness), outside the window (-NOTHING, NOTHING, 1, 1) (no face = open air). The layering map is a size x size block of the offset pool from row base (giPool.js),
 * texel (rel + ring offset) mod size. size, texel and base are fixed with the pool (the light and materials are rebuilt together when the pool changes); the world coordinate of the window origin x0z0 and the ring offset omod are uniforms, switched in the same frame as CoverRing lands.
 * @param {any} tex offset pool texture node @param {any} xz @param {any} x0z0 @param {any} omod vec2 (integer values as floats) @param {{ size: number, texel: number, base: number }} m
 */
export function coverNode(tex, xz, x0z0, omod, m) {
  const S = m.size, i = floor(xz.sub(x0z0).div(m.texel)).toConst(), rx = int(i.x), rz = int(i.y);
  const inside = rx.greaterThanEqual(0).and(rx.lessThan(S)).and(rz.greaterThanEqual(0)).and(rz.lessThan(S));
  const vx = rx.clamp(0, S - 1).add(int(omod.x)).toConst(), vz = rz.clamp(0, S - 1).add(int(omod.y)).toConst();
  const at = ivec2(select(vx.greaterThanEqual(S), vx.sub(S), vx), select(vz.greaterThanEqual(S), vz.sub(S), vz).add(m.base));
  return select(inside, tex.load(at), vec4(-NOTHING, NOTHING, 1, 1));
}

/** how many spacings away from its probes' xz range the texels a brick's layering reads can be: probe footprint ±s/2, plus the horizontal reach of the eave test (1.5 s). Re-layering only touches bricks changed within the footprint extended by this much */
const LAYER_REACH = 1.5;
/** @typedef {import('./giBake.js').Account} Account */
/** The account advance() draws from when none is given (tests, a whole rectangle at once) @type {Account} */
const UNLIMITED = { balance: Infinity, spend() {} };

/**
 * the ring window of the layering maps: the CPU copy (top / bottom / sky / open, four Float32Arrays, size x size, in ring storage order, same order as the GPU block), the window origin, the queue of rectangles to draw.
 * Why a ring: with linear addressing every texel changes position when the window crosses a cell, so the whole map must be redrawn, read back, the sky-visibility ratio recomputed, the whole map re-uploaded (9–16 MB), and all resident bricks re-layered; with a ring world texel I always sits at I mod size,
 * and crossing a cell draws only the newly exposed strip (16 x size texels).
 * Every change goes through one queue (window crossing a cell: moveTo strips; geometry changed, h.refresh(box): invalidate): draw (io.draw, this part of the two height maps) → read back → land in queue order, all driven by advance() once a frame.
 * Scheduling: at most one rectangle is in flight (being drawn or read back), drawn in queue order, pass by pass within the frame's deadline (at least one pass a frame, the same rule as the GI bake);
 *   invalidations of one window merge into that window's one pending (not yet started) rectangle, their union. Why: a streamed town adds static casters every frame for seconds, and drawing each frame's
 *   bounds at once queued dozens of whole-scene redraws of about a second each. A rectangle drawn later sees the scene as it is then, so the merged one covers every change it absorbed.
 *   Strips are not merged (the union of an L of two strips is the whole window); an invalidation inside a strip or window block not started yet is absorbed by it.
 *   The caller may hold invalidations (advance's hold: giFrame.js, before the engine is ready, while the streaming still builds the world): what arrives meanwhile merges into one rectangle drawn once after,
 *   instead of whole-window redraws over a town still arriving (each pass draws every caster in the rectangle: about a second per pass in a 27,000-mesh town). Window strips are not held: the startup's first
 *   window draw spreads its passes over the loading frames rather than becoming one frame of many seconds at ready.
 * Rules: (a) the window origin used by shaders and the CPU advances only to the window where "all rectangles queued before it have been read back", and before that the previous complete window stays in use (on the newly exposed edge, for a frame or two, outside the map = open air);
 *   an invalidation is not part of its window's completeness: what is read back before it lands without waiting for it, so a window streaming changes every frame still lands;
 *   (b) a rectangle whose readback failed is redrawn in place, never dropped or reordered; (c) the CPU arrays, the GPU block (io.upload) and the re-layering of affected bricks (io.relayer) all finish within one landing before the origin advances.
 *   On landing each rectangle is first clipped to the landed window: a strip the window passed through and left is not written, and every texel written belongs to this window, so no other world texel occupies its place in the ring.
 * The sky-visibility ratio (B) reads SKY_REACH meters around: a landed rectangle is extended by this much, B is recomputed, and the whole block is re-uploaded; a brick is re-layered only when its footprint extended by LAYER_REACH·s touches the extended rectangle.
 * The open-air openness of the same extended rectangle (giOpen.js) is not part of the landing: its taps cost tens of times a texel's landing (a town's whole window, a few hundred ms), so it is
 *   queued and stepped on the account after the draw passes, uploaded when done. Meanwhile the newly drawn texels read 1 (open: the ground at a new wall foot reads the whole sky, the look
 *   without openness) and the others keep their values; no layering reads it, and the loading wait (pendingUpTo) holds until it is done.
 * Buried counts (solid, heightField.js solidCount): only at probe grid points (texel centers whose texel index is a multiple of TEXELS_PER_SPACING); each grid point stores the counts of the window's rows probe heights vertically,
 *   used only for auto-placement candidate selection (coveredProbeCounts). Grid point X is stored at X mod (size / TEXELS_PER_SPACING), the same idea as the texel ring. Rows are computed from the window's vertical origin y (world row number of the first probe row),
 *   so when the window crosses a cell vertically, only the counts of the whole window are redrawn (a solidOnly item: no height redraw, no sky-visibility recompute, no re-layering, notified through io.buried after landing); strips from horizontal crossings and invalidate still draw the counts together.
 *   Counts are drawn with the y at the time the item was queued; an item whose y differs from the landed window lands only its heights (the same moveTo already queued the whole-window counts for the new y).
 * The side the window leaves is not recomputed (recomputing would upload one more strip, from 0.5 MB to 0.84 MB per cell crossing on the low tier): in the band within SKY_REACH of the window edge, B depends on the path, but always
 *   truth ≤ ring value ≤ whole-map value: the whole map treats samples outside the window as having no face (lowest horizon, largest B), and the ring keeps values computed when those texels were farther from the edge, seeing only more faces, never fewer;
 *   more faces only raise the horizon and make B smaller, while the truth sees all faces. So in the band it is only darker than the whole map, never darker than the truth (tests assert ring ≤ whole map).
 */
export class CoverRing {
  /**
   * @param {{ size: number, texel: number, lat0: number, rows?: number }} o size = texels per side, texel = texel edge (meters), lat0 = left edge of world texel 0 (same for x and z; texel centers align with the probe grid),
   *   rows = probe rows of the buried counts (window vertical cells x 4 + 1; 0 = no counts)
   * @param {{ draw: (r: Rect, o: { y: number, solidOnly: boolean }) => Iterator<void, Promise<{ top?: Float32Array, bottom?: Float32Array, solid?: SolidRows }>>, upload?: (r: Rect) => number,
   *   relayer?: (rects: { x0: number, z0: number, x1: number, z1: number }[]) => void, buried?: (rects: { x0: number, z0: number, x1: number, z1: number }[]) => void, error?: (err: any) => void }} io
   *   draw: draws the two height maps for rectangle r (not when solidOnly) one pass per next() of the iterator it returns (coverHeights), whose return value is the readback: rows aligned with r (w x h, entry i of row j = world y at the center of texel (r.x0 + i, r.z0 + j), NaN = no face);
   *     with rows it also returns the buried counts of the grid points in r (the first probe row is world row number o.y, see coverHeights);
   *   upload: copies rectangle r of the CPU arrays into the GPU block and returns the bytes actually uploaded; relayer: a rectangle in world meters, bricks it touches are re-layered; buried: a world-meter rectangle where only the buried counts changed (vertical cell crossing)
   */
  constructor(o, io) {
    this.size = o.size; this.texel = o.texel; this.lat0 = o.lat0; this.io = io;
    /** buried counts: rows per grid point (Int8, ordered (ring index of the grid point)·rows + row), 0 where not landed (= not counted as buried). Allocated only when the first counts land (not drawn and no memory while auto placement is off, about 4 MB on the high tier)
     *  @type {Int8Array | null} */
    this.rows = o.rows ?? 0; this.lattice = o.size / TEXELS_PER_SPACING; this.solid = null;
    const n = o.size * o.size;
    this.top = new Float32Array(n).fill(NaN); this.bottom = new Float32Array(n).fill(NaN); this.sky = new Float32Array(n).fill(1);
    /** open-air openness per texel (giOpen.js openRect), 1 where no step is in reach */ this.open = new Float32Array(n).fill(1); this.taps = latticeTaps(o.texel, 0);
    /** the landed window (origin x, z in world texel numbers, and the world row number y of the first probe row) with its world coordinate and ring offset; before anything lands the origin is far away at 1e7 m (the CPU and GPU both read it as outside the window = open air; not NaN: int(NaN) is undefined on the GPU) */
    this.at = null; this.x0 = 1e7; this.z0 = 1e7; this.ox = 0; this.oz = 0;
    /** the window wanted most recently; each queue item records the window at queue time (same object = same window) @type {{ x: number, z: number, y: number } | null} */ this.want = null;
    /** started: drawn or being drawn (a failed readback clears it, the item is drawn again in place); merge: an invalidation, the window's one pending rectangle while not started
     *  seq: queue order number (pendingUpTo) @type {{ rect: Rect, win: { x: number, z: number, y: number }, data: any, started: boolean, tries: number, solidOnly: boolean, merge: boolean, steps: Iterator<void, Promise<any>> | null, seq: number }[]} */ this.queue = [];
    /** seq of the last item queued */ this.seq = 0;
    /** the item in flight: its passes are being drawn (steps) or its readback is pending; null when the next one may start @type {any} */ this.busy = null;
    /** rectangles given up after three failures in a row, queued again after the next successful landing @type {Rect[]} */ this.lost = [];
    /** rectangles whose openness is still to compute (giOpen.js openRect), in landing order; steps: the head's generator once started; seq: of the landed item (pendingUpTo)
     *  @type {{ rect: Rect, seq: number, steps: Generator<void, void> | null }[]} */ this.opens = [];
    /** rectangles to upload at the end of this advance: landed ones (land) and those whose openness finished (an openness rectangle inside a landed one goes up with it) @type {{ rect: Rect, land: boolean }[]} */ this.ups = [];
    /** drawn / uploaded: cumulative texels drawn / re-uploaded; skyTexels: cumulative texels whose sky-visibility ratio was recomputed; openTexels: those whose openness took the taps (giOpen.js); lands: landing count; lastMs: time of the last landing (its upload included, the openness not);
     *  lastUpload: bytes actually uploaded for all rectangles of the last landing (sum of io.upload returns); openMs: CPU time computing openness (budgeted, giOpen.js); openUploads: openness rectangles uploaded on their own; relayered: bricks re-layered after the last landing (filled by the caller);
     *  requests: invalidations asked for, merged: those absorbed into a pending rectangle; redraws: rectangles started (retries included), passes: passes drawn, drawMs: CPU time drawing them */
    this.stats = { drawn: 0, uploaded: 0, skyTexels: 0, openTexels: 0, lands: 0, lastMs: 0, lastUpload: 0, openMs: 0, openUploads: 0, relayered: 0, requests: 0, merged: 0, redraws: 0, passes: 0, drawMs: 0 };
    /** @type {Promise<void>} resolves on the first landing (a new brick whose visibility is done waits for it before layering) */
    this.whenReady = new Promise(res => { this._ready = res; });
    /** waiters of settled(): rectangle (world texel numbers) and the resolve function @type {{ rect: Rect, done: () => void }[]} */ this.waiters = [];
  }
  /** world coordinate -> world texel number @param {number} v */
  texelOf(v) { return Math.floor((v - this.lat0) / this.texel); }
  /** world xz rectangle (meters) -> the texel rectangle covering it @param {{ min: { x: number, z: number }, max: { x: number, z: number } }} box */
  rectOf(box) { return { x0: this.texelOf(box.min.x), z0: this.texelOf(box.min.z), x1: this.texelOf(box.max.x) + 1, z1: this.texelOf(box.max.z) + 1 }; }
  /** texel rectangle -> world xz rectangle (meters) @param {{ x0: number, z0: number, x1: number, z1: number }} r */
  worldRect(r) { const t = this.texel; return { x0: this.lat0 + r.x0 * t, z0: this.lat0 + r.z0 * t, x1: this.lat0 + r.x1 * t, z1: this.lat0 + r.z1 * t }; }

  /**
   * CPU address (same formula as coverNode): world (x, z) -> CPU array index, -1 outside the landed window. @param {number} x @param {number} z
   */
  place(x, z) {
    const S = this.size, rx = Math.floor((x - this.x0) / this.texel), rz = Math.floor((z - this.z0) / this.texel);
    return rx >= 0 && rx < S && rz >= 0 && rz < S ? ringAt(rz, this.oz, S) * S + ringAt(rx, this.ox, S) : -1;
  }
  /** index of world texel (i, j) in the landed window (same as place, by texel numbers) @param {number} i @param {number} j */
  index(i, j) { const S = this.size; return ringAt(j - /** @type {any} */ (this.at).z, this.oz, S) * S + ringAt(i - /** @type {any} */ (this.at).x, this.ox, S); }
  /** CPU reads of the layering maps (for probeCover and coverShareAt): world (x, z) -> world y (sky: sky-visibility ratio, open: open-air openness), NaN when no face or outside the window (open: 1) */
  maps() {
    const read = (/** @type {Float32Array} */ a) => (/** @type {number} */ x, /** @type {number} */ z) => { const k = this.place(x, z); return k < 0 ? NaN : a[k]; };
    // open is 1 outside the window, as coverNode's value there (no face = open air)
    return { top: read(this.top), bottom: read(this.bottom), sky: read(this.sky), open: (/** @type {number} */ x, /** @type {number} */ z) => { const k = this.place(x, z); return k < 0 ? 1 : this.open[k]; } };
  }
  /**
   * CPU read of the buried counts (for coveredProbeCounts): the count at probe grid point (x, y, z) (> 0 = inside solid). Returns 0 (= not counted as buried, as if this test did not exist) when not on a grid point (off by more than half a texel, a moved probe), outside the window,
   * outside the vertical rows, or not landed yet. @param {number} x @param {number} y @param {number} z
   */
  solidAt(x, y, z) {
    const at = this.at, solid = this.solid;
    if (!at || !solid) return 0;
    const t = this.texel, L = TEXELS_PER_SPACING, lat0 = this.lat0;
    const ux = (x - lat0) / t - 0.5, uy = (y - lat0) / t - 0.5, uz = (z - lat0) / t - 0.5;
    const X = Math.round(ux / L), Y = Math.round(uy / L), Z = Math.round(uz / L);
    if (Math.abs(ux - X * L) > 0.5 || Math.abs(uy - Y * L) > 0.5 || Math.abs(uz - Z * L) > 0.5) return 0;
    const k = Y - at.y, S = this.size;
    if (k < 0 || k >= this.rows || X * L < at.x || X * L >= at.x + S || Z * L < at.z || Z * L >= at.z + S) return 0;
    return solid[(mod(Z, this.lattice) * this.lattice + mod(X, this.lattice)) * this.rows + k];
  }

  /**
   * moves the window to origin (x, z) (world texel numbers) with world row number y of the first probe row: queues only the newly exposed part. The first time, or a jump of more than half a window in one step: the whole window as one block,
   * and items not started yet are dropped (the whole block lands after them and overwrites every texel they would write).
   * Otherwise the newly exposed part is two strips of an L: the incoming columns (full height of the new window), plus the incoming rows (only over the columns both windows share, not overlapping the columns); when y changed, add one more item that draws only the buried counts for the whole window.
   * @param {number} x @param {number} z @param {number} [y] the previous one when not given
   */
  moveTo(x, z, y = this.want?.y ?? 0) {
    const w = this.want, S = this.size;
    if (w && w.x === x && w.z === z && w.y === y) return;
    this.want = { x, z, y };
    if (!w || Math.abs(x - w.x) > S / 2 || Math.abs(z - w.z) > S / 2) { this.queue = this.queue.filter(e => e.started); this._queue({ x0: x, z0: z, x1: x + S, z1: z + S }); this._settle(); return; }
    if (y !== w.y && this.rows) this._queue({ x0: x, z0: z, x1: x + S, z1: z + S }, true);
    if (x > w.x) this._queue({ x0: w.x + S, z0: z, x1: x + S, z1: z + S }); else if (x < w.x) this._queue({ x0: x, z0: z, x1: w.x, z1: z + S });
    const xa = Math.max(x, w.x), xb = Math.min(x, w.x) + S;
    if (z > w.z) this._queue({ x0: xa, z0: w.z + S, x1: xb, z1: z + S }); else if (z < w.z) this._queue({ x0: xa, z0: z, x1: xb, z1: w.z });
  }

  /**
   * the only invalidation entry of the layering maps: a world xz rectangle (meters, min.x / min.z / max.x / max.z, a THREE.Box3 also works) is rounded outward to texels, clipped to the current window and merged into
   * the window's pending rectangle (or queued as it). Called when geometry changed, h.refresh(box), or a model arrived late.
   * @param {{ min: { x: number, z: number }, max: { x: number, z: number } }} box
   */
  invalidate(box) {
    this.stats.requests++;
    if (this.want) this._queue(this.rectOf(box), false, true);
  }

  /**
   * resolves when every queue item intersecting world xz rectangle box (meters) has landed (or been given up after repeated failures); resolves at once if there is none now.
   * Why it is needed: after invalidate queues, the readback still waits for a later frame's advance() to write into the CPU layering map, and the visibility loop advances through the readback's microtasks, with no ordering against the landing;
   * snapping after h.refresh() could otherwise run on the layering map from before the invalidation (the snap position is not redone). Only intersecting items are waited for: window strips elsewhere do not hold this brick up.
   * @param {{ min: { x: number, z: number }, max: { x: number, z: number } }} box @returns {Promise<void>}
   */
  settled(box) {
    const rect = this.rectOf(box);
    if (!this._pending(rect)) return Promise.resolve();
    return new Promise(done => { this.waiters.push({ rect, done }); });
  }
  /** redraw only the buried counts of the whole window (when counts go from not needed to needed: auto placement turned on) */
  recount() {
    const w = this.want;
    if (w && this.rows) this._queue({ x0: w.x, z0: w.z, x1: w.x + this.size, z1: w.z + this.size }, true);
  }
  /** whether an item queued up to seq (this.seq at some moment) has not landed yet or its openness is not done: a later invalidation merged into such an item lands with it, so the answer turns false in finite time @param {number} seq */
  pendingUpTo(seq) { return this.queue.some(e => e.seq <= seq) || this.opens.some(o => o.seq <= seq); }
  /** whether the queue has an item intersecting rect @param {Rect} rect */
  _pending(rect) { return this.queue.some(e => e.rect.x0 < rect.x1 && e.rect.x1 > rect.x0 && e.rect.z0 < rect.z1 && e.rect.z1 > rect.z0); }
  /** after the queue lost items (landed, given up): resolves the waits that no longer have intersecting items */
  _settle() { this.waiters = this.waiters.filter(w => this._pending(w.rect) || (w.done(), false)); }

  /** queues rectangle r (clipped to the wanted window); merge: an invalidation, joined to the window's pending one when there is one
   *  @param {Rect} r @param {boolean} [solidOnly] draw only the buried counts (vertical cell crossing) @param {boolean} [merge] */
  _queue(r, solidOnly = false, merge = false) {
    const c = clip(r, /** @type {any} */ (this.want), this.size);
    if (!c) return;
    const waiting = merge ? this.queue.filter(e => !e.started && !e.solidOnly && e.win === this.want) : [];
    if (waiting.some(e => e.rect.x0 <= c.x0 && e.rect.z0 <= c.z0 && e.rect.x1 >= c.x1 && e.rect.z1 >= c.z1)) { this.stats.merged++; return; }
    const pend = waiting.find(e => e.merge);
    if (pend) {
      const p = pend.rect;
      pend.rect = { x0: Math.min(p.x0, c.x0), z0: Math.min(p.z0, c.z0), x1: Math.max(p.x1, c.x1), z1: Math.max(p.z1, c.z1) };
      this.stats.merged++;
      return;
    }
    this.queue.push({ rect: c, win: /** @type {any} */ (this.want), data: null, started: false, tries: 0, solidOnly, merge, steps: null, seq: ++this.seq });
  }
  /**
   * draws while the account is in credit, each pass debited: the item in flight continues its passes, or (none in flight) the first item not started begins.
   * Its readback then holds the slot until it resolves, so the next item starts on a later frame. @param {Account} account @param {boolean} hold no invalidation starts
   */
  _drawNext(account, hold) {
    let e = this.busy;
    if (!e) {
      e = this.queue.find(q => !q.started);
      if (!e || hold && e.merge) return;
      e.started = true; e.tries++; this.busy = e;
      this.stats.redraws++; this.stats.drawn += area(e.rect);
      e.steps = this.io.draw(e.rect, { y: e.win.y, solidOnly: e.solidOnly });
    }
    if (!e.steps) return;   // reading back
    const t0 = performance.now();   // measure
    try {
      while (account.balance > 0) {
        this.stats.passes++;
        const t = performance.now();   // measure
        const s = e.steps.next();
        account.spend(performance.now() - t, { step: true });   // measure
        if (!s.done) continue;
        e.steps = null;
        s.value.then(d => { e.data = d; this.busy = null; }, err => this._failed(e, err));
        break;
      }
    } catch (err) { e.steps = null; this._failed(e, err); }
    this.stats.drawMs += performance.now() - t0;   // measure
  }
  /** a draw or its readback failed: redrawn in place (never dropped, never reordered). After three failures in a row (readback temporarily unusable): removed from the queue, recorded in lost and reported as an error,
   *  so the windows behind it are not held up, and it does not land as "no face" (that would be a hole that errs toward bright); queued again when a readback next lands successfully (the readback works again),
   *  clipped to the window at that time @param {any} e @param {any} err */
  _failed(e, err) {
    this.busy = null;
    if (e.tries < 3) { e.started = false; return; }
    this.queue.splice(this.queue.indexOf(e), 1); this.lost.push(e.rect); this.io.error?.(err); this._settle();
  }

  /**
   * sky-visibility ratio of the covered-candidate texels in rectangle r (an extended band, inside the landed window), computing only those that may have changed: a sample point falls into the newly written rectangle c, and that sample point is either in the previous landed window (its height may have been changed by
   * invalidate), or outside it (read as NaN = flat horizon before) and now has a height above this texel (only higher changes the sum). Heights elsewhere did not change; a sample point outside the window that was read as NaN
   * can only fall inside one rectangle of this landing, and that rectangle computes it itself. A sample point is the texel center + a fixed offset, and which texel it lands in is the same for every texel (a number of texels of offset), so it is taken directly by texel number
   * (the same texel as skyShareAt takes at the texel center, the same skyShareOf sum). @param {Rect} r @param {Rect} c @param {{ x: number, z: number } | null} prev the previous landed window
   */
  _sky(r, c, prev) {
    const S = this.size, at = /** @type {{ x: number, z: number }} */ (this.at), n = SKY_TAPS.length, { di, dj } = this.taps;
    let ti = 0, tj = 0;
    const tapHeight = (/** @type {number} */ q) => {
      const ri = ti + di[q] - at.x, rj = tj + dj[q] - at.z;
      return ri >= 0 && ri < S && rj >= 0 && rj < S ? this.top[ringAt(rj, this.oz, S) * S + ringAt(ri, this.ox, S)] : NaN;
    };
    for (let j = r.z0; j < r.z1; j++) for (let i = r.x0; i < r.x1; i++) {
      const k = this.index(i, j), y = skyHeight(this.top[k], this.bottom[k]);
      if (Number.isNaN(y)) { this.sky[k] = 1; continue; }
      ti = i; tj = j;
      let reach = i >= c.x0 && i < c.x1 && j >= c.z0 && j < c.z1;
      for (let q = 0; q < n && !reach; q++) {
        const a = i + di[q], b = j + dj[q];
        if (!(a >= c.x0 && a < c.x1 && b >= c.z0 && b < c.z1)) continue;
        const known = prev !== null && a >= prev.x && a < prev.x + S && b >= prev.z && b < prev.z + S;
        reach = known || tapHeight(q) > y;
      }
      if (!reach) continue;
      this.stats.skyTexels++;
      this.sky[k] = skyShareOf(y, tapHeight);
    }
  }

  /**
   * buried counts of one item land in the CPU ring: grid points in rectangle r (clipped to the landed window), stored modulo the world grid point number. @param {SolidRows} d @param {Rect} r
   */
  _landSolid(d, r) {
    const L = TEXELS_PER_SPACING, R = this.rows, n = this.lattice, solid = this.solid ??= new Int8Array(n * n * R);
    for (let Z = Math.max(d.z0, Math.ceil(r.z0 / L)); Z < Math.min(d.z0 + d.h, Math.ceil(r.z1 / L)); Z++)
      for (let X = Math.max(d.x0, Math.ceil(r.x0 / L)); X < Math.min(d.x0 + d.w, Math.ceil(r.x1 / L)); X++) {
        const from = ((Z - d.z0) * d.w + (X - d.x0)) * R;
        solid.set(d.counts.subarray(from, from + R), (mod(Z, n) * n + mod(X, n)) * R);
      }
  }

  /**
   * called once per frame: lands what has been read back, then draws on from account (Gi's debt budget, giBake.js Pace; none: unlimited, a whole rectangle), then computes
   * openness on what the account has left, then uploads what landed or finished; hold: no invalidation starts (it waits, merging what comes)
   * @param {Account} [account] @param {boolean} [hold] @returns {boolean} whether anything landed
   */
  advance(account = UNLIMITED, hold = false) {
    const landed = this._land();
    this._drawNext(account, hold);
    stepOpen(this, account);
    this._upload(landed);
    return landed;
  }
  /** uploads the rectangles of this advance (clipped to the window): the landed ones, then finished openness not inside one of them @param {boolean} landed */
  _upload(landed) {
    if (landed) this.stats.lastUpload = 0;
    if (!this.ups.length) return;
    const t0 = performance.now(), S = this.size, at = /** @type {any} */ (this.at), lands = this.ups.filter(u => u.land).map(u => u.rect);
    for (const u of this.ups.splice(0)) {
      if (!u.land && lands.some(l => u.rect.x0 >= l.x0 && u.rect.z0 >= l.z0 && u.rect.x1 <= l.x1 && u.rect.z1 <= l.z1)) continue;
      const r = clip(u.rect, at, S);
      if (!r) continue;
      const bytes = this.io.upload?.(r) ?? 0;
      this.stats.uploaded += area(r);
      if (u.land) this.stats.lastUpload += bytes; else this.stats.openUploads++;
    }
    if (landed) this.stats.lastMs += performance.now() - t0;   // measure
  }
  /** lands the head of the queue that has been read back, up to a window boundary or an invalidation (see a–c in the class comment) */
  _land() {
    let k = -1;
    for (let i = 0; i < this.queue.length && this.queue[i].data; i++) { const next = this.queue[i + 1]; if (next?.win !== this.queue[i].win || next.merge) k = i; }
    if (k < 0) return false;
    const t0 = performance.now(), S = this.size, t = this.texel, done = this.queue.splice(0, k + 1), win = done[k].win, prev = this.at;
    this.at = win; this.x0 = this.lat0 + win.x * t; this.z0 = this.lat0 + win.z * t; this.ox = mod(win.x, S); this.oz = mod(win.z, S);
    // vertical cell crossing: counts of the old row numbers are all void (0 = not counted as buried); the whole-window counts for the new y land in this batch, and where they did not land (repeated failures) 0 stays, never read at the wrong row
    if (prev && prev.y !== win.y) this.solid?.fill(0);
    const buried = [];
    for (const e of done) {
      const r = clip(e.rect, win, S), w = e.rect.x1 - e.rect.x0;
      if (!r) continue;
      // io.draw returns rows aligned with the rectangle (row j = texel number rect.z0 + j), copied row by row
      if (!e.solidOnly) for (let j = r.z0; j < r.z1; j++) for (let i = r.x0, q = (j - e.rect.z0) * w + (r.x0 - e.rect.x0); i < r.x1; i++, q++) {
        const k2 = this.index(i, j);
        this.top[k2] = e.data.top[q]; this.bottom[k2] = e.data.bottom[q]; this.open[k2] = 1;   // open until its openness is computed (giOpen.js stepOpen): the look without the wall-foot cut, for a few frames
      }
      // counts are drawn with the y at queue time: those whose y differs from the landed window do not land (the same moveTo queued the whole-window counts for the new y, landing in the same batch)
      if (e.data.solid && e.win.y === win.y) {
        this._landSolid(e.data.solid, r);
        if (e.solidOnly) buried.push(this.worldRect(r));
      }
    }
    // compute the sky-visibility ratio after all heights are written and the window has advanced: texels in the extended band must read the heights of the new strip (_sky)
    // the openness of the same band is queued (budgeted, giOpen.js stepOpen); the band goes up at the end of this advance (_upload), with its openness when that finished meanwhile (unlimited account)
    const R = Math.ceil(SKY_REACH / t), out = [];
    for (const e of done) {
      if (e.solidOnly) continue;
      const r = clip({ x0: e.rect.x0 - R, z0: e.rect.z0 - R, x1: e.rect.x1 + R, z1: e.rect.z1 + R }, win, S), c = clip(e.rect, win, S);
      if (!r || !c) continue;
      this._sky(r, c, prev); queueOpen(this, r, e.seq);
      this.ups.push({ rect: r, land: true });
      out.push(this.worldRect(r));
    }
    if (done.some(e => !e.solidOnly)) this.io.relayer?.(out);
    if (buried.length) this.io.buried?.(buried);
    this.stats.lands++; this.stats.lastMs = performance.now() - t0;
    this._ready();
    // the readback works again: rectangles given up are queued again (clipped to the current window)
    for (const r of this.lost.splice(0)) this._queue(r, false, true);
    this._settle();
    return true;
  }
}

/** @typedef {{ x0: number, z0: number, x1: number, z1: number }} Rect rectangle in world texel numbers, half-open [x0, x1) x [z0, z1) */
/** @typedef {{ x0: number, z0: number, w: number, h: number, counts: Int8Array }} SolidRows buried counts of a block of grid points: w x h from world grid point number (x0, z0), rows each (solidCount's layout) */
/** @param {Rect} r @param {{ x: number, z: number }} w window origin @param {number} S @returns {Rect | null} */
const clip = (r, w, S) => {
  const c = { x0: Math.max(r.x0, w.x), z0: Math.max(r.z0, w.z), x1: Math.min(r.x1, w.x + S), z1: Math.min(r.z1, w.z + S) };
  return c.x0 < c.x1 && c.z0 < c.z1 ? c : null;
};
/** @param {Rect} r */ const area = r => (r.x1 - r.x0) * (r.z1 - r.z0);

/**
 * whether a brick must be re-layered by the newly landed rectangles: its probe xz range [origin, origin + (n-1)·s] extended by LAYER_REACH·s intersects some rectangle (in world meters).
 * @param {number[]} origin @param {number} s @param {number} n probes per axis @param {{ x0: number, z0: number, x1: number, z1: number }[]} rects
 */
export function brickTouches(origin, s, n, rects) {
  const f = brickFootprint(origin, s, n);
  return rects.some(r => r.x0 < f.max.x && r.x1 > f.min.x && r.z0 < f.max.z && r.z1 > f.min.z);
}
/** xz range (meters) of the layering maps a brick reads: the probe xz range extended by LAYER_REACH·s (re-layering and the wait for landing before snapping both use it) @param {number[]} origin @param {number} s @param {number} n */
export function brickFootprint(origin, s, n) {
  const m = LAYER_REACH * s;
  return { min: { x: origin[0] - m, z: origin[2] - m }, max: { x: origin[0] + (n - 1) * s + m, z: origin[2] + (n - 1) * s + m } };
}

/**
 * the real io.draw for CoverRing: the two height maps from above / from below (heightField.js), drawing only rectangle r each time (the orthographic camera's frustum is exactly this, the top-left w x h texels of the render target), and queueing the readback at once.
 * Texel centers are the same world points as when the whole map is redrawn (the rectangle aligns to the texel grid), so after landing a strip equals the whole map texel by texel (verified by the real readback test).
 * When the ring has rows it also draws the buried counts of the grid points in r (heightField.js solidCount, one texel per grid point: only grid points need it), rows of probe heights from world row number o.y.
 * A generator: each next() draws one pass (count passes, then the top map, then the bottom map), so the ring spreads a large rectangle over frames; its return value is the promise of the rows.
 * @param {any} renderer @param {number} size at most this many texels per side (= the window)
 */
export function coverHeights(renderer, size) {
  // the bottom map draws every static mesh, casting or not: a floor or ground that casts no shadow is still the face below a room (the showcase inn's oak floor and its
  // ground do not cast; with casters only, the lowest face under the lobby was the upper floor's slab, the whole ground floor counted as open air and read the unoccluded sky).
  const top = heightField(renderer, { size }), bottom = heightField(renderer, { size, fromBelow: true, castersOnly: false }), solid = solidCount(renderer, { size: size / TEXELS_PER_SPACING });
  return {
    top, bottom, solid,
    /**
     * @param {any} scene @param {Rect} r @param {{ lat0: number, texel: number, rows?: number }} ring @param {number} y camera center height @param {number} [layers]
     * @param {{ y?: number, solidOnly?: boolean }} [o] y = world row number of the first probe row (counts are not drawn when not given), solidOnly = draw only the counts
     * @returns {Generator<void, Promise<{ top?: Float32Array, bottom?: Float32Array, solid?: SolidRows }>, void>}
     */
    *draw(scene, r, ring, y, layers, o = {}) {
      const t = ring.texel, w = r.x1 - r.x0, h = r.z1 - r.z0, L = TEXELS_PER_SPACING;
      // the grid points X (center of world texel L·X) inside r; the grid spacing s = L texels, so the texel edge of the count map is s and its centers fall exactly on grid points
      const X0 = Math.ceil(r.x0 / L), X1 = Math.ceil(r.x1 / L), Z0 = Math.ceil(r.z0 / L), Z1 = Math.ceil(r.z1 / L), R = ring.rows ?? 0;
      const counted = o.y !== undefined && R > 0 && X1 > X0 && Z1 > Z0;
      const counts = counted
        ? (yield* solid.draw(scene, { x: ring.lat0 + ((X0 + X1 - 1) / 2 * L + 0.5) * t, z: ring.lat0 + ((Z0 + Z1 - 1) / 2 * L + 0.5) * t, half: (X1 - X0) * L * t / 2, texels: [X1 - X0, Z1 - Z0],
          ys: Array.from({ length: R }, (_, k) => ring.lat0 + ((/** @type {number} */ (o.y) + k) * L + 0.5) * t), layers }))
          .then(c => ({ x0: X0, z0: Z0, w: X1 - X0, h: Z1 - Z0, counts: c }))
        : Promise.resolve(undefined);
      if (o.solidOnly) return counts.then(s => ({ solid: s }));
      const at = { x: ring.lat0 + (r.x0 + r.x1) / 2 * t, y, z: ring.lat0 + (r.z0 + r.z1) / 2 * t, half: w * t / 2, texels: [w, h], layers };
      if (counted) yield;
      // each read is queued right after its draw (read() takes the pixels when called)
      top.draw(scene, at); const ta = top.read();
      yield;
      bottom.draw(scene, at); const tb = bottom.read();
      return Promise.all([ta, tb, counts]).then(([ta, tb, sc]) => { const rows = [ta, tb];
        // texel center → column / row in the readback: the orthographic camera aligns with the axes, columns depend only on x and rows only on z, computed once per column and row (the same formula as read().at), then copied row by row
        const [a, b] = rows.map(m => {
          const out = new Float32Array(w * h), col = new Int32Array(w), row = new Int32Array(h);
          for (let i = 0; i < w; i++) col[i] = m.colOf(ring.lat0 + (r.x0 + i + 0.5) * t);
          for (let j = 0; j < h; j++) row[j] = m.rowOf(ring.lat0 + (r.z0 + j + 0.5) * t);
          for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) out[j * w + i] = row[j] < 0 || col[i] < 0 ? NaN : m.data[row[j] * m.w + col[i]];
          return out;
        });
        return { top: a, bottom: b, ...(sc ? { solid: sc } : {}) };
      });
    },
    dispose() { top.dispose(); bottom.dispose(); solid.dispose(); },
  };
}
