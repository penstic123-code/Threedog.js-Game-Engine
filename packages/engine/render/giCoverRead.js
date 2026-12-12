// The cover layer's shader-side reads: the point a shaded surface point is layered by (layerPoint) and its covered share (coverShare, TSL; coverShareAt, the CPU twin).
// The criterion and the ring address live in giCover.js; the layered read of the probe grid is probeGridRead.tsl.js.
import { bool, float, int, vec2, floor, max, select } from 'three/tsl';
import { coverNode, coveredNode, coveredAt } from './giCover.js';

/** point used to find the layer of a shaded point (TSL): the surface point pushed along the normal by one layering-map texel (see the "shaded point" paragraph of the file header). @param {any} pos @param {any} N @param {number} texel texel edge (meters) */
export const layerPoint = (pos, N, texel) => pos.add(N.mul(texel));

/**
 * covered share f and sky-visibility ratio of a shaded point (TSL): each of the 4 texel centers around the layer point L (bilinear weights) is judged covered by coveredNode. When L's own texel is covered, f is exactly 1 (a point inside a room reads only the covered layer,
 * however close to the roof edge); when its own texel is open air, f = the bilinear weight sum of the covered texels (the transition band in the one texel outside the house: doorway, open gallery, eave drip line).
 * Why 1 when its own texel is covered, rather than bilinear throughout: the bilinear band spans half a texel on each side of the roof edge, and when the roof edge is less than half a texel from the outer wall face (low tier texel 0.375 m), f on the floor, ceiling and window wall along the inner wall
 * drops to about 0.7, the (1 − f) part reads the open-air probes outside the roof edge, whose downward view half grazes the roof edge and hits the ground (reads brighter than the truth), and the whole inside corner lights up.
 * Why the outside stays bilinear rather than a continuous band that starts at 1: a point on the outer wall face pushed out one texel lands anywhere in the first texel outside, and on a slanted wall that position varies periodically with the texel steps;
 * a band starting at 1 would make f outside a slanted wall swing between 0 and 0.4 with the steps, giving vertical stripes (page "gi cover on an outer wall"). Cost: at the outer edge of the last covered texel f jumps from 1 to about 0.5, the jump is outside the house.
 * the sky-visibility ratio takes the B channel of the covered texels, normalized by their bilinear weights (B of an open-air texel is undefined and not read); with no covered texel it returns 1 (f = 0, never used).
 * open: what the open-air share keeps of three's environment light where no probe sees the point, the openness (A channel, giCover.js CoverRing _open) of the open texels normalized
 * by their bilinear weights (1 with none), taken by the normal's upward part: 1 − max(N.y, 0)·(1 − openness). The openness is an upward surface's (the ground at a wall foot);
 * a vertical face looks out at the open air in front of it whatever stands at its foot, and three's environment light for that normal already holds its half below the horizon.
 * @param {any} tex offset pool texture node @param {any} L layer point (layerPoint) @param {any} N the shaded point's normal @param {any} x0z0 @param {any} omod @param {{ size: number, texel: number, base: number }} m same as coverNode
 * @returns {{ f: any, sky: any, open: any }}
 */
export function coverShare(tex, L, N, x0z0, omod, m) {
  const u = L.xz.sub(x0z0).div(m.texel).sub(0.5), i0 = floor(u).toConst(), fr = u.sub(i0).toConst();
  // L's own texel is the one of the 4 with (fr ≥ 0.5 ? 1 : 0)
  const ox = fr.x.greaterThanEqual(0.5), oz = fr.y.greaterThanEqual(0.5);
  let f = float(0), skyW = float(0), skyN = float(0), openW = float(0), openN = float(0), n = int(0), own = bool(false);
  for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    // texel center (the address before the modulo has the same form as coverNode; the center falls mid-texel, so floor is not affected by rounding)
    const tb = coverNode(tex, x0z0.add(i0.add(vec2(dx + 0.5, dz + 0.5)).mul(m.texel)), x0z0, omod, m).toConst(), cov = coveredNode(tb.x, tb.y, L.y);
    const w = (dx ? fr.x : fr.x.oneMinus()).mul(dz ? fr.y : fr.y.oneMinus()), wc = select(cov, w, float(0));
    const wo = select(cov, float(0), w);
    f = f.add(wc); skyW = skyW.add(wc); skyN = skyN.add(wc.mul(tb.z)); openW = openW.add(wo); openN = openN.add(wo.mul(tb.w)); n = n.add(select(cov, int(1), int(0)));
    own = own.or(cov.and(dx ? ox : ox.not()).and(dz ? oz : oz.not()));
  }
  // when all 4 are covered / none is covered f is exactly 1 / 0: the weight sum has rounding, and the reader uses whether f is 0 / 1 to decide whether to read the other layer's probes
  const open = select(openW.greaterThan(0), openN.div(openW), float(1));
  return { f: select(own.or(n.equal(4)), float(1), select(n.equal(0), float(0), f)).toConst(), sky: select(skyW.greaterThan(0), skyN.div(skyW), float(1)).toConst(),
    open: float(1).sub(max(N.y, 0).mul(open.oneMinus())).toConst() };
}

/**
 * CPU form of coverShare (analytic check, gi-room-check probe dump, GPU comparison): the 4 texel centers around layer point L are judged covered by coveredAt (margin 0); when L's own texel is covered f = 1,
 * otherwise f = bilinear weight sum of the covered texels, and exactly 0 / 1 when all 4 are in the same layer; sky-visibility ratio = sky of the covered texels normalized by weight, 1 when no covered texel exists;
 * open = openness of the open texels normalized by weight (1 with none, or without maps.open), taken by the normal's upward part as coverShare.
 * @param {{ top: (x: number, z: number) => number, bottom: (x: number, z: number) => number, sky?: (x: number, z: number) => number, open?: (x: number, z: number) => number }} maps
 * @param {number[]} L layer point @param {number[]} N the shaded point's normal @param {number} texel texel edge @param {number[]} x0z0 left edge (x, z) of any texel (x0, z0 of CoverRing, or the cell phase of the analytic room)
 * @returns {{ f: number, sky: number, open: number }}
 */
export function coverShareAt(maps, L, N, texel, x0z0) {
  const ux = (L[0] - x0z0[0]) / texel - 0.5, uz = (L[2] - x0z0[1]) / texel - 0.5, ix = Math.floor(ux), iz = Math.floor(uz), fx = ux - ix, fz = uz - iz;
  const ox = fx >= 0.5 ? 1 : 0, oz = fz >= 0.5 ? 1 : 0;
  let f = 0, skyN = 0, openW = 0, openN = 0, n = 0, own = false;
  for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const cx = x0z0[0] + (ix + dx + 0.5) * texel, cz = x0z0[1] + (iz + dz + 0.5) * texel, w = (dx ? fx : 1 - fx) * (dz ? fz : 1 - fz);
    if (!coveredAt(maps.top(cx, cz), maps.bottom(cx, cz), L[1], 0)) { openW += w; openN += w * (maps.open ? maps.open(cx, cz) : 1); continue; }
    f += w; skyN += w * (maps.sky ? maps.sky(cx, cz) : 1); n++;
    if (dx === ox && dz === oz) own = true;
  }
  return { f: own || n === 4 ? 1 : n === 0 ? 0 : f, sky: f > 0 ? skyN / f : 1, open: 1 - Math.max(N[1], 0) * (1 - (openW > 0 ? openN / openW : 1)) };
}
