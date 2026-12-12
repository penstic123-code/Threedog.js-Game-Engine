// @ts-check
// The 14 lamps and fires of the inn as data: where each is, what kind, how much light (lumens) and what colour (kelvin), with the source of each number.
// Pure data and functions (no scene, no engine), so a Node test reads the same table the page lights from. Positions in metres, plan.js axes.
import { lm, kelvin } from 'threedog/units';

/**
 * What a kind of lamp gives. `lm` is the total luminous flux, `K` the colour temperature of the flame, `flame` the flame's [width, height] in metres
 * (its size sets the flicker rate, see `flickerOf`), `amp` the flicker depth (fraction of the mean).
 * Sources:
 *  - candle: 1 cd in every direction is 4 pi lm = 12.57 lm; a candle is about 1 cd, so about 12 lm (Wikipedia "Luminous flux", "Candela"). Flame 1850 K (Wikipedia "Color temperature").
 *  - oil: a kerosene lantern gives about 100 lm (Wikipedia "Lumen (unit)", table of typical lamps; measured wick lanterns range 8-82 lm, Stanford "Technical and
 *    Economic Performance Analysis of Kerosene Lamps and ..." offgrid-lighting.pdf, so 100 is the upper end of a clean new lamp). A kerosene flame is about 2000 K (design 2.1).
 *  - lantern and sconce are the same oil lamp behind glass or on a bracket (the table's 100 lm is already a glass-globe lantern).
 *  - fire: no published lumen figure for a log fire was found. Estimate: a luminous flame turns the same share of its fuel power into visible light whatever its size;
 *    a candle gives 12 lm for about 77 W of burning paraffin (about 6 g/h x 46 kJ/g), so 0.15 lm/W (an estimate from memory of the burn rate, not a measurement);
 *    a modest hearth fire burns about 4 kW of wood, split 2 : 1 over the two flame groups. Flame colour 1850 K like any luminous soot flame.
 * Flicker amplitudes are assumptions (no source found): small flames +-10%, a hearth fire +-25%.
 */
const CANDLE_LM_PER_WATT = 12 / 77;
export const KINDS = {
  candle: { lm: 12, K: 1850, flame: [0.01, 0.025], amp: 0.1 },
  oil: { lm: 100, K: 2000, flame: [0.015, 0.03], amp: 0.1 },
  lantern: { lm: 100, K: 2000, flame: [0.015, 0.03], amp: 0.1 },
  sconce: { lm: 100, K: 2000, flame: [0.015, 0.03], amp: 0.1 },
  fire: { lm: 0, K: 1850, flame: [0.5, 0.45], amp: 0.25 },
};

/** @typedef {'fire' | 'oil' | 'candle' | 'lantern' | 'sconce'} Kind */
/** @typedef {{ name: string, kind: Kind, at: [number, number, number], lm: number, K: number, flame: [number, number], amp: number, shadow: boolean, rest?: number, hang?: ['x' | 'y' | 'z', number], post?: number }} Lamp */

/** @type {{ name: string, kind: Kind, at: number[], watts?: number, width?: number, shadow?: boolean, rest?: number, hang?: ['x' | 'y' | 'z', number], post?: number }[]} */
const SLOTS = [
  // the two flame groups of the hearth (firebox x 5.4-7.0, z -7.4 to -6.5, floor 0.19)
  { name: 'hearth_fire_a', kind: 'fire', at: [5.7, 0.55, -7.0], watts: 2667, shadow: true },
  { name: 'hearth_fire_b', kind: 'fire', at: [6.7, 0.35, -6.9], watts: 1333, width: 0.3 },
  // oil lamps stand on a brass font (furniture.js oilLamp): the flame is in the middle of the glass chimney, 0.2 m above the font's base
  { name: 'floor_lamp', kind: 'oil', at: [3.5, 1.6, -6.7] },
  { name: 'bar_lamp', kind: 'oil', at: [11.25, 1.25, -5.2] },
  { name: 'table_candle', kind: 'candle', at: [6.0, 0.9, -3.2], rest: 0.78 },
  { name: 'stair_foot_lantern', kind: 'lantern', at: [15.2, 1.9, 7.2], hang: ['z', 7.4] },
  { name: 'gallery_sconce', kind: 'sconce', at: [14.2, 5.7, 2.4], post: 3.9 },
  { name: 'corridor_sconce', kind: 'sconce', at: [8.0, 5.9, 0.22], shadow: true },
  { name: 'guest_room_lamp', kind: 'oil', at: [2.2, 4.95, 7.35] },
  { name: 'basin_candle', kind: 'candle', at: [2.5, 5.0, 7.3], rest: 4.85 },
  { name: 'entry_lantern', kind: 'lantern', at: [6.0, 2.4, 4.0], hang: ['y', 3.6] },
  { name: 'street_lantern', kind: 'lantern', at: [-2.7, 2.88, -6.0], hang: ['y', 3.1] },
  { name: 'front_door_lantern', kind: 'lantern', at: [-0.3, 2.5, 2.8], hang: ['x', 0] },
  { name: 'courtyard_lantern', kind: 'lantern', at: [28.0, 2.45, 5.5], hang: ['y', 2.7] },
];

/** @type {Lamp[]} */
export const LAMPS = SLOTS.map(s => {
  const k = KINDS[s.kind];
  return { name: s.name, kind: s.kind, at: /** @type {[number, number, number]} */ (s.at), lm: s.watts ? Math.round(s.watts * CANDLE_LM_PER_WATT) : k.lm, K: k.K,
    flame: /** @type {[number, number]} */ (s.width ? [s.width, k.flame[1] * s.width / k.flame[0]] : k.flame), amp: k.amp, shadow: !!s.shadow, ...(s.rest ? { rest: s.rest } : {}), ...(s.hang ? { hang: s.hang } : {}), ...(s.post ? { post: s.post } : {}) };
});

/** A lamp's colour (linear sRGB, luminance 1) from its kelvin */
export const colorOf = (/** @type {Lamp} */ l) => kelvin(l.K);
/** A lamp's intensity for the light pool, in scene units (lm -> cd -> /1000) */
export const intensityOf = (/** @type {Lamp} */ l) => lm(l.lm);
/**
 * How far the light is cut off, m. Physical light never ends; three's point light has a range, so it is set where the lamp's illuminance is below the night sky's:
 * starlight is about 0.002 lux; the window of three's cut-off (1 - (d / range)^4)^2 is still 0.98 at a third of the range, so the range is three times that distance.
 */
export const reachOf = (/** @type {Lamp} */ l) => 3 * Math.sqrt((l.lm / (4 * Math.PI)) / 0.002);

/** 1-D value noise in 0..1: random values on the whole numbers (hashed with the seed), smoothly interpolated between. Pure in (t, seed), so any frame rate sees the same signal. */
export function noise(/** @type {number} */ t, /** @type {number} */ seed) {
  const i = Math.floor(t), f = t - i, s = f * f * (3 - 2 * f);
  return hash(i, seed) * (1 - s) + hash(i + 1, seed) * s;
}
function hash(/** @type {number} */ i, /** @type {number} */ seed) {
  let h = Math.imul(i, 374761393) ^ Math.imul(seed + 1, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * The brightness factor of a flame at time `t` seconds (mean 1): two octaves of seeded noise. The base rate is the natural flicker rate of a buoyant diffusion flame,
 * f = 1.5 / sqrt(D) Hz for a flame of width D m (Cetegen & Ahmed 1993, "Experiments on the periodic instability of buoyant plumes and pool fires"; Malalasekera et al. 1996):
 * a candle (1 cm) about 15 Hz, a lantern (1.5 cm) 12 Hz, a half-metre hearth fire 2 Hz.
 * @param {Lamp} l @param {number} seed
 * @returns {(t: number) => number}
 */
export function flickerOf(l, seed) {
  const f = 1.5 / Math.sqrt(l.flame[0]);
  return t => 1 + l.amp * (2 * (0.65 * noise(t * f, seed) + 0.35 * noise(t * f * 2.3, seed + 101)) - 1);
}
