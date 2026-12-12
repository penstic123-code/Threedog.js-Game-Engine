// Dither crossfade between two levels of one thing (a plant's mesh and its low-poly mesh or card, later an NPC fading in): which level a pixel keeps.
// Why dither and not alpha: a pixel keeps exactly one of the two levels (complementary screen-space interleaved gradient noise), so there is no blending,
// no sorting and no transparent pass. The weight of the far level follows the distance from a reference point to the object and nothing else (no timer,
// no fade state), so the result is the same at 30 and at 144 fps.
// Why the reference point is a parameter and not three's cameraPosition: cameraPosition is the camera of the pass being drawn (a probe, a reflection, a
// second view), while the levels are chosen on the CPU from one camera; every pass must keep the level that camera picked, or a plant vanishes in it.
// Known limits: the depth / AO prepass and the shadow passes draw with override materials that do not carry this discard (the AO prepass sees both levels
// of a plant inside the band, a little extra occlusion there; shadows are drawn per level on the CPU side); a discard in the program costs early-z on
// some GPUs, also for objects outside the band.
import { smoothstep, select, interleavedGradientNoise, screenCoordinate, varying, distance, vec2, max } from 'three/tsl';

/** The shared noise, `offset` (a vec2 node) shifts it so that two dithers on one pixel do not share a value (the card's view slices use the plain one) */
export function ditherNoise(offset) {
  return interleavedGradientNoise(offset ? screenCoordinate.add(offset) : screenCoordinate);
}

/** Added to the pixel for the level dither, so it is uncorrelated with a card's view-slice dither on the plain noise */
const LEVEL_OFFSET = vec2(5.588, 2.0);

/**
 * Whether this pixel keeps the level its object draws. origin: world position node of the object; ref: world position node of the reference (camera);
 * center, band: float nodes in world units, the far weight goes 0 -> 1 across [center - band / 2, center + band / 2] (band 0 = a hard edge at center);
 * far: float node, > 0.5 when the object draws the far level. Near level keeps where noise >= weight, far level where noise < weight.
 */
export function ditherKeep(origin, ref, center, band, far) {
  const half = max(band.mul(0.5), 1e-3);   // smoothstep with equal edges is undefined (NaN on WGSL): a zero band is a 2 mm one
  const w = varying(smoothstep(center.sub(half), center.add(half), distance(origin, ref)));   // per vertex: one value per object
  const noise = ditherNoise(LEVEL_OFFSET);
  return select(far.greaterThan(0.5), noise.lessThan(w), noise.greaterThanEqual(w));
}
