// How the probe grid is read (the only reader of the non-ray-tracing path): three's LightProbeGrid L2 SH atlas + the engine's distance-moment atlas, weighted DDGI-style (trilinear x backface x Chebyshev), giving
// the indirect diffuse irradiance at a surface point and its confidence. The reader is the GI pool light (render/giPoolNode.tsl.js, one brick per read); the ray-traced path does not read the probe grid.
// Why not three's LightProbeGridNode: it shifts half a cell along the normal and does plain trilinear over the 8 probes of a cell, ignoring what lies between them, so light leaks across thin walls,
// and probes inside solids (a single-sided mesh is transparent seen from inside; the probe sees the sky) paint the whole wall sky-colored. The distance moments give each probe the mean and mean square of "how far until something is hit in this direction",
// and the Chebyshev inequality estimates from them "the probability this probe sees this point": a probe inside a solid has distance about 0 in every direction, so its weight toward outside points is pushed to almost 0.
// Source: Majercik et al. 2019 "Dynamic Diffuse Global Illumination with Ray-Traced Irradiance Fields"; weight details follow RTXGI DDGIGetVolumeIrradiance.
import { decodeWNode } from './giCover.js';
import { Fn, Loop, If, Continue, ivec2, vec2, vec3, vec4, ivec3, float, int, abs, max, min, clamp, floor, normalize, length, dot, mix, select, getShIrradianceAt, array } from 'three/tsl';

/** Distance-moment block per probe: DEPTH_N x DEPTH_N octahedral texels + a 1-texel border (copied from the opposite edge so bilinear filtering never reads a neighboring block).
 *  14 = the block size of the DDGI paper and RTXGI: about 0.06 sr per texel. At 6x6 the whole sphere has only 36 texels, and the Chebyshev step falls along texel edges onto the surface as diamond-shaped blotches */
export const DEPTH_N = 14;
export const DEPTH_TILE = DEPTH_N + 2;
/** Texel weight cos^DEPTH_SHARPNESS for distance moments: the DDGI value for 14x14 texels (Majercik 2019 §4) */
export const DEPTH_SHARPNESS = 50;
/** Upper bound of the captured distance (a miss counts as this far): enough to cover the 8 probes of a cell, yet short enough for the variance to be meaningful. Same formula as HLSL _rtProbeMaxDist */
export const probeMaxDist = spacingLength => 1.5 * spacingLength;

// Octahedral mapping (unit vector <-> [-1,1]^2), same as HLSL _rtOctEncode / _rtOctDecode
const signNotZero = v => select(v.greaterThanEqual(0), float(1), float(-1));
const octEncode = Fn(/** @param {[import('three/webgpu').Node<'vec3'>]} a */ ([v0]) => {
  const v = v0.div(max(abs(v0.x).add(abs(v0.y)).add(abs(v0.z)), 1e-9));
  const folded = vec2(abs(v.y).oneMinus(), abs(v.x).oneMinus()).mul(vec2(signNotZero(v.x), signNotZero(v.y)));
  return select(v.z.lessThan(0), folded, v.xy);
});
export const octDecode = Fn(/** @param {[import('three/webgpu').Node<'vec2'>]} a */ ([e]) => {
  const z = float(1).sub(abs(e.x)).sub(abs(e.y));
  const folded = vec2(abs(e.y).oneMinus(), abs(e.x).oneMinus()).mul(vec2(signNotZero(e.x), signNotZero(e.y)));
  const xy = select(z.lessThan(0), folded, e);
  return normalize(vec3(xy, z));
});

// SH irradiance E(n) of one probe (Ramamoorthi & Hanrahan 2001 cosine convolution, three's getShIrradianceAt), plus its band-0/band-1 net flux vector for directional AO.
// Fetched with textureLoad (no padding between bricks in the pool, a float error from sampling at texel centers would mix in a neighboring slot):
// the pool's 7 sub-volumes are stacked along z, sub-volume t starts at layer t x zSub, probe p sits p above the brick slot's start base
const LUMA = vec3(0.2126, 0.7152, 0.0722);
function probeSH(sh, base, zSub, p, n, reflDir = null) {
  const s = t => sh.load(ivec3(base.x.add(p.x), base.y.add(p.y), base.z.add(p.z).add(zSub.mul(t))));
  const s0 = s(0), s1 = s(1), s2 = s(2), s3 = s(3), s4 = s(4), s5 = s(5), s6 = s(6);
  const b1y = vec3(s0.w, s1.xy), b1z = vec3(s1.zw, s2.x), b1x = s2.yzw;
  const arr = array([s0.xyz, b1y, b1z, b1x, s3.xyz, vec3(s3.w, s4.xy), vec3(s4.zw, s5.x), s5.yzw, s6.xyz]);
  return {
    val: getShIrradianceAt(n, arr).max(vec3(0)),
    specVal: reflDir ? getShIrradianceAt(reflDir, arr).max(vec3(0)) : null,
    c0: max(dot(s0.xyz, LUMA), 0),
    flux: vec3(dot(b1x, LUMA), dot(b1y, LUMA), dot(b1z, LUMA)),
  };
}

/** One loop pass per corner of a probe cell: body(off), off = the corner's 0 / 1 offset on each axis */
const eachCorner = body => Loop({ start: int(0), end: int(8), type: 'int', condition: '<' }, ({ i }) => body(ivec3(i.bitAnd(1), i.shiftRight(1).bitAnd(1), i.shiftRight(2).bitAnd(1))));

/** Probes per axis of a brick (shared faces: neighboring bricks each store the probes on the shared face, so the 8 probes of a point always lie in one brick) */
export const BRICK_N = 5;
/** Index of brick probe (ix, iy, iz) in the CPU probe arrays: offsets (x 4), used, captured, snapped all use this order (three bake's order ix + iz·N + iy·N²).
 *  The SH array (probes.js readGrid, giPool.js upload) uses another order, shIndex; the two orders are written only in these two functions, never by hand elsewhere (a hand-written swap once exchanged the y and z faces) */
export const probeIndex = (ix, iy, iz, n = BRICK_N) => ix + iz * n + iy * n * n;
/** Index of brick probe (ix, iy, iz) in the SH array (times 27 is its first coefficient): readGrid's order ix + iy·N + iz·N² */
export const shIndex = (ix, iy, iz, n = BRICK_N) => ix + iy * n + iz * n * n;

/** Self-shadow offset pushing the surface point along (0.2 N + 0.8 V) (B = 0.3, Majercik et al. 2021 eq. 1). Used only by Chebyshev (distance and direction from probe to this point, same as RTXGI biasedPosToAdjProbeDist);
 *  picking the brick, the cell and the trilinear all use readPoint, see below */
export const biasedPoint = (pos, N, V, spacing) => pos.add(N.mul(0.2).add(V.mul(0.8)).mul(spacing.mul(0.75 * 0.3)));
/**
 * Read point R = pos + N·δ0 (δ0 = probeVisibility.js RELOCATE_MIN_FRONTFACE x level-0 spacing, i.e. the off-surface distance of snapped probes); it drives the brick index, cell choice, in-cell coordinates and the face-coordinate alpha.
 * Why not the pushed point: snapping puts the probes on both sides of a face at distance δ from it, and the read point is also taken at δ off the face; the two definitions are the same number and hold for faces of any orientation (the post-snap clearance guarantees ≥ δ from the face);
 * the pushed point carries the 0.8·V view term, so for a window-side floor seen at a grazing angle it shifts about 0.15 spacing along the view ray, and the trilinear weights slide toward the probe row away from the window, the one facing the window and brighter (1.5x on the window-side floor).
 * RTXGI also uses the pushed point in trilinear because its probes do not hug surfaces and the push only avoids self-shadowing; here the probes already hug the surface, so pushing again inside the trilinear is exactly that 1.5x.
 * A cell never snapped differs only by 0.1 spacing along the normal, harmless; the snapped layer of a level-1 brick sits at 2δ0, R is closer to the face and alpha clamps to 0. The layer point (giCoverRead.js layerPoint) serves another purpose (push a full texel to recognize outside the wall) and is not merged.
 * @param {any} pos surface point @param {any} N normal @param {any} delta δ0 (meters)
 */
export const readPoint = (pos, N, delta) => pos.add(N.mul(delta));
/** CPU version of readPoint (arrays), for callers of readProbeCell @param {number[]} pos @param {number[]} N @param {number} delta */
export const readPointAt = (pos, N, delta) => pos.map((v, a) => v + N[a] * delta);

/**
 * Trilinear axis weights are computed from the "post-snap face coordinates" (design §11.5 R5; CPU version, the TSL version in probeGridIrradiance uses the same formula): for each axis a, take the a coordinates of the 4 probes on the low / high face,
 * bilinearly interpolate by the other two axes' cell weights to get c_lo, c_hi, then clamp into this cell (c_lo ≥ cell low face, c_hi ≤ cell high face), alpha_a = clamp((R_a − c_lo) / max(c_hi − c_lo, 1e-3·s), 0, 1).
 * Why clamp into the cell: cells are chosen by cell coordinates; when a shared layer's probe is shifted by Δ along the axis (snapping, or ordinary probe relocation, at most 0.45 s), unclamped alpha on the side shifted outward does not reach 1 at the cell face,
 * while the neighboring cell gives this layer weight 1 at the same point, so indirect light steps at the face (7% at Δ = 0.2 s, 15% at 0.45 s). After clamping both sides at the face see only the shared layer, so it is continuous;
 * snapping moves probes inward (the snapped side), unaffected; an outward shift falls back to the cell weight in this cell. A cell with no moved probes has c_lo, c_hi equal to the face coordinates, giving the same result as the cell weight.
 * No averaging: the mean of two neighboring cells contains 2 unshared probes each, so on a slanted wall alpha would jump across the cell face perpendicular to the snapped axis; bilinear onto the shared face leaves only the 4 shared probes, which is continuous.
 * @param {number[]} R read point (readPoint) @param {number[]} gridAlpha in-cell coordinates (0..1, per axis) @param {number[][]} corners actual positions of the 8 probes, index i: bit0 = x high, bit1 = y high, bit2 = z high
 * @param {number} s spacing @param {number[]} cellLo grid point of the cell's low corner (the world position when the probe is not moved) @returns {number[]} alpha per axis
 */
export function snappedAlpha(R, gridAlpha, corners, s, cellLo) {
  return [0, 1, 2].map(a => {
    const b = (a + 1) % 3, c = (a + 2) % 3;
    let lo = 0, hi = 0;
    for (let i = 0; i < 8; i++) {
      const ob = (i >> b) & 1, oc = (i >> c) & 1, w = (ob ? gridAlpha[b] : 1 - gridAlpha[b]) * (oc ? gridAlpha[c] : 1 - gridAlpha[c]);
      if ((i >> a) & 1) hi += w * corners[i][a]; else lo += w * corners[i][a];
    }
    lo = Math.max(lo, cellLo[a]); hi = Math.min(hi, cellLo[a] + s);
    return Math.min(1, Math.max(0, (R[a] - lo) / Math.max(hi - lo, 1e-3 * s)));
  });
}

/**
 * CPU reader: the same formulas as probeGridIrradiance (term by term, same order); Node tests, analytic checks and the probe dump of gi-room-check all use this one, no second CPU reading is written.
 * Returns each probe's intermediates for the dump to print directly. Each probe's E and visibility are supplied by the caller (the analytic room uses exact E and no Chebyshev; the native dump uses read-back SH and distance moments).
 * @param {{ origin: number[], s: number, n?: number,
 *   probe: (g: number[]) => { at: number[], covered: boolean, inactive: boolean, eave?: boolean, lent?: boolean, sky?: boolean, E: (dir: number[]) => number },
 *   cheb?: (g: number[], pp: number[], fromProbe: number[], d: number) => number }} g
 *   origin = world position of probe (0,0,0), s = spacing, n = probes per axis (default BRICK_N), probe(g) = probe of cell index g (actual position, layer, irradiance toward dir),
 *   cheb = Chebyshev factor (already includes the d > mean test and the cube; none = 1)
 * @param {number[]} R read point (readPointAt: cell choice, trilinear) @param {number[]} P pushed point (Chebyshev only) @param {number[]} pos surface point (for backface wrap) @param {number[]} N normal @param {number[]} dir facing direction
 * @param {{ f: number, sky: number, open?: number, openSky?: number }} share covered share, sky fraction, open-air openness and the sky probes' openness at the shaded point (giCoverRead.js coverShareAt; see probeGridIrradiance; open and openSky 1 when not given)
 * @returns {{ irr: number, keep: number, c0: number, c1: number, ce: number, E0: number, E1: number, Ee: number, alpha: number[], base: number[], probes: any[] }}
 */
export function readProbeCell(g, R, P, pos, N, dir, share) {
  const n = g.n ?? BRICK_N, s = g.s, f = share.f, open = share.open ?? 1, openSky = share.openSky ?? 1;
  const gc = R.map((v, a) => (v - g.origin[a]) / s);
  const base = gc.map(v => Math.min(n - 2, Math.max(0, Math.floor(v)))), gridAlpha = gc.map((v, a) => Math.min(1, Math.max(0, v - base[a])));
  const gOf = i => base.map((b, a) => Math.min(n - 1, b + ((i >> a) & 1)));
  const probes = [...Array(8)].map((_, i) => ({ i, g: gOf(i), ...g.probe(gOf(i)) }));
  const alpha = snappedAlpha(R, gridAlpha, probes.map(p => p.at), s, base.map((b, a) => g.origin[a] + b * s));
  const acc = [{ sum: 0, wsum: 0, seen: 0 }, { sum: 0, wsum: 0, seen: 0 }], eave = { sum: 0, wsum: 0, seen: 0 };   // 0 = open air (incl. eaves), 1 = covered; eave = eave probes only
  let wsky = 0;   // weight of sky probes (no SH sampled, representing ambient light) in the open-air accumulation
  for (const p of probes) {
    p.tri = [0, 1, 2].reduce((m, a) => m * ((p.i >> a) & 1 ? alpha[a] : 1 - alpha[a]), 1);
    p.skipped = p.inactive || (!p.covered && !p.eave && f >= 1);   // Covered probes are read even at f = 0: the open-air share borrows from them where it cannot see open-air probes; eave probes are read even at f = 1: the covered share borrows from them
    if (p.skipped) continue;
    const pp = p.at, toP = pp.map((v, a) => v - pos[a]), l = Math.hypot(...toP) || 1e-9;
    const wb = (toP.reduce((m, v, a) => m + v / l * N[a], 0) + 1) * 0.5, open = wb * wb + 0.2;
    const fromProbe = P.map((v, a) => v - pp[a]), d = Math.hypot(...fromProbe);
    let w = open * (g.cheb ? g.cheb(p.g, pp, fromProbe, d) : 1);
    w = Math.max(w, 1e-6);
    if (w < 0.2) w *= w * w * 25;
    p.wb = wb; p.r = Math.min(1, w / open); p.share = p.r * p.tri;
    w *= p.tri; p.w = w;
    if (p.sky) { acc[0].wsum += w; acc[0].seen += p.share; wsky += w; continue; }
    p.e = p.E(dir);
    // eave probes go into the eave accumulation; ones that only lend and do not count as open air (lent, auto-laid bricks) stay out of the open-air accumulation
    for (const A of p.covered ? [acc[1]] : p.eave ? (p.lent ? [eave] : [acc[0], eave]) : [acc[0]]) { A.sum += p.e * w; A.wsum += w; A.seen += p.share; }
  }
  const c1 = Math.min(1, Math.max(0, acc[1].seen * 8)), c0 = Math.min(1, Math.max(0, acc[0].seen * 8)), ce = Math.min(1, Math.max(0, eave.seen * 8));
  const E1 = acc[1].sum / Math.max(acc[1].wsum, 1e-8), E0 = acc[0].sum / Math.max(acc[0].wsum, 1e-8), Ee = eave.sum / Math.max(eave.wsum, 1e-8);
  const irr = f * (c1 * E1 + (1 - c1) * ce * Ee) + (1 - f) * (c0 * E0 + (1 - c0) * c1 * E1);
  const keep = f * (1 - c1) * (1 - ce) * share.sky + (1 - f) * (c0 * wsky / Math.max(acc[0].wsum, 1e-8) * openSky + (1 - c0) * (1 - c1) * open);
  return { irr, keep, c0, c1, ce, E0, E1, Ee, alpha, base, probes };
}

/**
 * Irradiance of one brick at a surface point, facing dir (diffuse dir = N). Not multiplied by bounce; the caller does that. R = readPoint (cell choice, trilinear), P = biasedPoint (Chebyshev only).
 * The 8 probes of a cell are each weighted by trilinear x backface (wrap, floor 0.2) x Chebyshev, then normalized; each probe goes into its layer's accumulation by its own layer (offset map w, giCover.js decodeWNode: covered / open air / eave; eave probes also go into the open-air accumulation, except lent ones in auto-laid bricks),
 * disabled ones are skipped; the shaded point's covered share f (giCoverRead.js coverShare) decides which layers are read: f exactly 1 reads only covered and eave probes (a point indoors does not read the row outside the wall that sees the sky,
 * open-air probes are skipped like disabled ones, costing no SH or distance-moment reads), f < 1 reads both layers (covered probes are also read at f = 0, see below), blended by f:
 *   irradiance = f·[c₁·E₁ + (1−c₁)·cₑ·Eₑ] + (1−f)·[c₀·E₀ + (1−c₀)·c₁·E₁], keep = f·(1−c₁)·(1−cₑ)·sky + (1−f)·[c₀·k₀·o_sky + (1−c₀)·(1−c₁)·o]
 * A sky probe in the open-air layer (giCover.js COVER.sky: an open-air probe with no SH sampled) gets its weight computed as usual and counts into c₀, but does not read SH: its k₀ = its weight / open-air weight sum goes to keep (ambient light L0),
 * and the numerator of E₀ holds only sampled probes. So from the sampled row to the unsampled row the reading runs continuously to L0, joining the reading outside the brick, with no jump at the brick edge.
 * o (share.open) = the open-air openness at the point (giCoverRead.js coverShare): the open share that no probe sees keeps only that much of L0. Outside a wall the ground's cell holds
 * only probes behind the wall, and with L0 whole the ground 0–0.3 m from it read the roofless sky, 1.5 x its view-factor value. o_sky (share.openSky) = what a sky probe stands for:
 * the reading outside the brick, which is L0 x o in a cell without a brick under auto placement and plain L0 without it (giPoolNode.tsl.js), so the two join at the brick edge
 * The part of the open-air share that cannot see open-air probes, (1−c₀), first borrows the part the covered layer can see; only if neither layer sees does it go to keep. Why borrow: the layered map's texel is wider than a thin wall, so the texel-wide
 * transition band at the roof edge (0 < f < 1) extends indoors, and points in the band cannot see open-air probes through the wall (the row outside the wall was snapped indoors, or is still outside and blocked by the wall); without borrowing, (1−f) goes to the roofless skylight,
 * and wall corners and wall feet come out more than ten times too bright; covered probes snapped indoors do see it, so borrowing from them is right. Borrowing is continuous in c₀, not switched by "does the cell have an open-air probe": a whole-cell flip would leave seams between neighboring cells.
 * The covered share does not borrow from the open-air layer. Borrowing indoor light is at worst too dark, borrowing outdoor light is light leaking: in a windowed corridor narrower than the spacing all 8 probes of a cell are open-air, and a floor indoors with f = 1 sees them through the window,
 * and borrowing would read full outdoor light; so when the covered share cannot see covered probes it falls back to keep's L0 x sky fraction. Only eave probes (giCover.js COVER.eave: roof overhead, wall behind, looking out horizontally) are the exception:
 * the (1−c₁) of the covered share that cannot see covered probes first borrows the eave probes it can see, cₑ·Eₑ. Exterior walls and ground under eaves are covered points by the height map, and their same-layer covered probes are all inside the wall,
 * so only eave probes can represent that space; without borrowing the whole area falls back to L0 x sky fraction, the sky fraction under eaves is small, and exterior walls come out 2–3 times darker than truth (a dark band below the box roof).
 * Eave probes are also under the roof, so borrowing them is not borrowing roofless skylight; a point indoors that sees its own covered probes (c₁ ≈ 1) does not borrow, and eave probes behind the wall have Chebyshev pushed to about 0, so nothing is borrowed.
 * The coefficients of each segment sum to 1 (convex combination), each probe is read once, the total stays 8.
 * Weights below 0.2 are squashed to w^3/0.04 (RTXGI), so a probe that cannot see leaves no trace of leaking. Probes sit at relocated positions (offset map, relocated by probeVisibility.js), and trilinear weights use the post-snap face coordinates (snappedAlpha).
 * Confidence c = the same-layer trilinear share that sees this point, in units of "the share of one probe at the cell center, 1/8"; a full probe counts 1:
 *   sees = the fraction r of this probe's weight left after Chebyshev / cubing (sees 1, behind a wall / inside a solid about 0); share = trilinear weight x r.
 *   Why not "visible weight sum / open weight sum": beside beams and cabinets one or two probes are often blocked, and DDGI renormalizes among the visible probes (they all lie within one cell and do see this point),
 *   but the ratio form then halves the confidence and falls back to roofless skylight (indoors about 3 times brighter than truth), giving bright blotches at beam edges (measured in the inn hall). Fall back only when not a single probe sees it (outside a thin wall, inside a cabinet).
 *   1/8 is not tuned: it is one probe's trilinear share at the cell center; summing shares (not taking the max) keeps confidence continuous with position, so it does not jump when a probe enters or leaves this cell.
 * @param {{ sh: any, depth: any, offsets: any, origin: any, spacing: any, shBase: any, zSub: any, tile: any, otile: any, depthSize: any }} g
 *   sh = texture3D(SH pool, Nearest), depth = texture(distance-moment pool, linear filter), offsets = texture(offset pool, Nearest; xyz meters + w layer / disabled);
 *   origin = world position of brick probe (0,0,0), spacing = probe spacing (meters), shBase = slot's start texel in the SH pool (ivec3), zSub = layers per sub-volume of the SH pool (int),
 *   tile = slot's block start in the distance-moment pool (probe units, ivec2; times DEPTH_TILE for texels), otile = slot's start in the offset pool (the two pools have different block-array counts, giPool.js poolLayout), depthSize = texel size of the distance-moment pool (vec2)
 * @param {{ f: any, sky: any, open: any, openSky: any }} share covered share, sky fraction, open-air openness (giCoverRead.js coverShare) and the sky probes' openness at the shaded point
 * @returns {any} vec4(irradiance (already times each layer's confidence and f), keep: share left for roofless skylight / ambient light)
 */
export function probeGridIrradiance(g, R, P, pos, N, dir, share, outAmb = null) {
  return Fn(() => {
    const spacing = g.spacing, f = share.f;
    const gc = R.sub(g.origin).div(spacing);
    const maxIdx = ivec3(BRICK_N - 1);
    const base = clamp(ivec3(floor(gc)), ivec3(0), maxIdx.sub(1)).toVar();
    const gridAlpha = gc.sub(vec3(base)).clamp(0, 1).toConst();
    // Axis weights use the post-snap face coordinates (same as snappedAlpha): first read the positions of the 8 probes, accumulate the low / high face coordinate per axis (bilinear by the other two axes' cell weights)
    const faceLo = vec3(0).toVar(), faceHi = vec3(0).toVar();
    eachCorner(off => {
      const p = min(base.add(off), maxIdx), tri = mix(gridAlpha.oneMinus(), gridAlpha, vec3(off));
      const at = g.origin.add(vec3(p).mul(spacing)).add(g.offsets.load(g.otile.add(ivec2(p.x.add(p.y.mul(BRICK_N)), p.z))).xyz);
      const across = at.mul(vec3(tri.y.mul(tri.z), tri.x.mul(tri.z), tri.x.mul(tri.y))), hi = vec3(off);
      faceLo.addAssign(across.mul(hi.oneMinus())); faceHi.addAssign(across.mul(hi));
    });
    // Clamp the face coordinates into this cell (same as snappedAlpha: an outward offset would make the two sides' weights unequal at the cell face)
    const cellLo = g.origin.add(vec3(base).mul(spacing)), lo = max(faceLo, cellLo), hi = min(faceHi, cellLo.add(spacing));
    const alpha = R.sub(lo).div(max(hi.sub(lo), vec3(spacing.mul(1e-3)))).clamp(0, 1).toConst();
    // Accumulation of the two layers: 1 = covered, 0 = open air. sum / wsum are the weighted sums of SH irradiance, seen is the trilinear share that sees this point (confidence)
    const sum1 = vec3(0).toVar(), wsum1 = float(0).toVar(), seen1 = float(0).toVar();
    const sum0 = vec3(0).toVar(), wsum0 = float(0).toVar(), seen0 = float(0).toVar();
    const sumE = vec3(0).toVar(), wsumE = float(0).toVar(), seenE = float(0).toVar();   // eave probes are also recorded separately (they are in the open-air accumulation too)
    const wsky0 = float(0).toVar();   // weight of sky probes in the open-air accumulation (their share goes to keep)
    const ambSum = outAmb ? vec3(0).toVar() : null, ambW = outAmb ? float(0).toVar() : null, openAmbW = outAmb ? float(0).toVar() : null;
    const wantDir = !!(outAmb?.bentNormal && outAmb?.aoScalar && outAmb?.dirRatio);
    const fluxSum = wantDir ? vec3(0).toVar() : null, fluxBase = wantDir ? float(0).toVar() : null;
    const wantSpec = !!(outAmb?.reflDir && outAmb?.specIrr);
    const specSum1 = wantSpec ? vec3(0).toVar() : null, specSum0 = wantSpec ? vec3(0).toVar() : null, specSumE = wantSpec ? vec3(0).toVar() : null;
    eachCorner(off => {
      const p = min(base.add(off), maxIdx).toVar();
      const tri = mix(alpha.oneMinus(), alpha, vec3(off)), triW = tri.x.mul(tri.y).mul(tri.z);
      const center = g.origin.add(vec3(p).mul(spacing));
      const inTile = ivec2(p.x.add(p.y.mul(BRICK_N)), p.z), cell = g.tile.add(inTile).toVar();   // Same order within the offset map and the distance-moment block (px + py * 5, pz), same as probeVisibility.js
      const o = g.offsets.load(g.otile.add(inTile)).toVar();
      const w1 = decodeWNode(o.w);
      If(w1.inactive.or(w1.covered.or(w1.eave).not().and(f.greaterThanEqual(1))), () => { Continue(); });   // Disabled, or open-air probes when f = 1 (covered probes are read even at f = 0: the open-air share borrows from them; eave probes are read even at f = 1: the covered share borrows from them)
      const pp = center.add(o.xyz);
      const toProbe = pp.sub(pos);
      const wb = dot(toProbe.div(max(length(toProbe), 1e-9)), N).add(1).mul(0.5);
      const open = wb.mul(wb).add(0.2), w = open.toVar();
      const fromProbe = P.sub(pp), d = length(fromProbe).toVar();
      const uv = vec2(cell).mul(DEPTH_TILE).add(1).add(octEncode(fromProbe.div(max(d, 1e-4))).mul(0.5).add(0.5).mul(DEPTH_N)).div(g.depthSize);
      const m = g.depth.sample(uv).level(0).xy.toVar();
      If(d.greaterThan(m.x), () => {
        const variance = abs(m.x.mul(m.x).sub(m.y)), t = d.sub(m.x);
        const cheb = variance.div(variance.add(t.mul(t)));
        w.mulAssign(cheb.mul(cheb).mul(cheb));
      });
      w.assign(max(w, 1e-6));
      If(w.lessThan(0.2), () => { w.mulAssign(w.mul(w).mul(25)); });
      // The trilinear share that sees this point; toConst fixes it here (the next line multiplies w by triW, and an expression node is evaluated lazily at the point of use, which would read the multiplied w)
      const share1 = w.div(open).min(1).mul(triW).toConst();
      w.mulAssign(triW);
      const front = outAmb ? clamp(dot(pp.sub(pos), N).div(max(spacing.mul(0.25), 1e-4)).add(0.5), 0, 1) : null;
      If(w1.sky, () => {
        wsum0.addAssign(w); seen0.addAssign(share1); wsky0.addAssign(w);
        if (outAmb) openAmbW.addAssign(triW.mul(front));
      }).Else(() => {   // A sky probe does not read SH: its light is the ambient share in keep
        const shSample = probeSH(g.sh, g.shBase, g.zSub, p, dir, wantSpec ? outAmb.reflDir : null);
        const shVal = shSample.val.toConst();
        const weighted = shVal.mul(w);
        const specWeighted = wantSpec ? shSample.specVal.mul(w).toConst() : null;
        if (wantDir) {
          fluxSum.addAssign(shSample.flux.mul(w));
          fluxBase.addAssign(shSample.c0.mul(w));
        }
        if (outAmb) {
          // Unoccluded front-hemisphere covered / eave probe baseline of this cell: bounds covered fallback in indoor niches occluded from the room's own probes.
          const aw = triW.mul(front);
          If(w1.covered.or(w1.eave), () => {
            ambSum.addAssign(shVal.mul(aw));
            ambW.addAssign(aw);
          }).Else(() => {
            openAmbW.addAssign(aw);
          });
        }
        If(w1.covered, () => {
          sum1.addAssign(weighted); wsum1.addAssign(w); seen1.addAssign(share1);
          if (wantSpec) specSum1.addAssign(specWeighted);
        }).Else(() => {
          If(w1.lent.not(), () => {
            sum0.addAssign(weighted); wsum0.addAssign(w); seen0.addAssign(share1);
            if (wantSpec) specSum0.addAssign(specWeighted);
          });   // Eave probes that only lend and do not count as open air (auto-laid bricks) stay out of the open-air accumulation
          If(w1.eave, () => {
            sumE.addAssign(weighted); wsumE.addAssign(w); seenE.addAssign(share1);
            if (wantSpec) specSumE.addAssign(specWeighted);
          });
        });
      });
    });
    const c1 = seen1.mul(8).clamp(0, 1), c0 = seen0.mul(8).clamp(0, 1), ce = seenE.mul(8).clamp(0, 1);
    // Same as readProbeCell: of the open-air share (1−f), the (1−c₀) that cannot see open-air probes borrows c₁·E₁ from what the covered layer sees; of the covered share f, the (1−c₁) that cannot see covered probes borrows only eave probes cₑ·Eₑ (see the function header)
    const E1 = sum1.div(max(wsum1, 1e-8)), E0 = sum0.div(max(wsum0, 1e-8)), Ee = sumE.div(max(wsumE, 1e-8));
    const irradiance = E1.mul(c1).add(Ee.mul(ce).mul(c1.oneMinus())).mul(f).add(E0.mul(c0).add(E1.mul(c1).mul(c0.oneMinus())).mul(f.oneMinus()));
    if (wantSpec) {
      // Reuse the same visibility/layer weights along the mirror reflection direction for directional room specular fallback (zero extra texture fetches).
      const S1 = specSum1.div(max(wsum1, 1e-8)), S0 = specSum0.div(max(wsum0, 1e-8)), Se = specSumE.div(max(wsumE, 1e-8));
      outAmb.specIrr.assign(S1.mul(c1).add(Se.mul(ce).mul(c1.oneMinus())).mul(f).add(S0.mul(c0).add(S1.mul(c1).mul(c0.oneMinus())).mul(f.oneMinus())));
    }
    const covMiss = f.mul(c1.oneMinus()).mul(ce.oneMinus()).toConst();
    const covKeep = covMiss.mul(share.sky).toConst();
    const edgeMiss = f.oneMinus().mul(c0.oneMinus()).mul(c1.oneMinus()).toConst();
    const edgeKeep = edgeMiss.mul(share.open).toConst();
    const skyProbeKeep = f.oneMinus().mul(c0.mul(wsky0.div(max(wsum0, 1e-8))).mul(share.openSky));
    if (outAmb) {
      // f == 1 is definitively under a roof (giCoverRead.js); f < 1 is uncapped on upward ground at an outer wall foot,
      // while a non-upward wall facing into a room (every front-hemisphere probe covered, none open air) stays capped right to the corner seam.
      const wallEdge = select(N.y.lessThan(0.5), ambW.sub(openAmbW.mul(4)).mul(8).clamp(0, 1), float(0));
      outAmb.covMiss.assign(select(f.greaterThanEqual(1), covMiss, covMiss.add(edgeMiss)));
      outAmb.covKeep.assign(select(f.greaterThanEqual(1), covKeep, covKeep.add(edgeKeep)));
      outAmb.amb.assign(ambSum.div(max(ambW, 1e-8)));
      outAmb.hasAmb.assign(select(f.greaterThanEqual(1), ambW.mul(8).clamp(0, 1), wallEdge));
      if (wantDir) {
        // Energy-conserving directional AO from GTAO bent normal vs L1 net flux vector: (N - bentNormal) points toward the near-field occluder.
        // When the occluder lies toward the dominant window light (+omegaL), occlusion deepens up to ~2.1x (casting a directional soft shadow
        // away from the window); when it lies on the dark side (-omegaL), occlusion relaxes so the spatial mean matches path-traced energy.
        const netFlux = fluxSum.div(max(fluxBase, 1e-6)).toConst();
        const fluxLen = netFlux.length().toConst();
        const omegaL = netFlux.div(max(fluxLen, 1e-5)).toConst();
        const dirStrength = clamp(fluxLen.mul(1.1547), 0, 1);
        const frontWindow = clamp(dot(N, omegaL).mul(1.5), 0, 1);
        const aoS = outAmb.aoScalar;
        const occ = clamp(aoS.oneMinus(), 0, 1);
        const occVec = N.sub(outAmb.bentNormal);
        const occDir = occVec.div(max(occVec.length(), 1e-4));
        const align = clamp(dot(occDir, omegaL), -1, 1);
        const asym = select(align.greaterThanEqual(0), align.mul(1.15), align.mul(0.65));
        const effOcc = clamp(occ.mul(float(1).add(asym.mul(dirStrength).mul(frontWindow))), 0, 0.92);
        const targetAO = float(1).sub(effOcc);
        outAmb.dirRatio.assign(select(fluxBase.greaterThan(1e-6), clamp(targetAO.div(max(aoS, 0.05)), 0.22, 1.35), float(1)));
      }
    }
    return vec4(irradiance, covKeep.add(skyProbeKeep).add(edgeKeep));
  })();
}
