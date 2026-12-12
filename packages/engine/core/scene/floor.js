// The one height tolerance of walking, and the one way to list a spot's floors and pick the one a walker comes to. Everything that asks "is this the same floor" uses it (nav.point,
// arrival, passing path points, A*, NPC avoidance), so a floor can't count as near for one system and far for another. Its own file with no imports because the path worker needs it,
// and movement.js brings in the option checks.

/** Two heights are one floor when a body standing at one would reach the other. body: engine.control.movement.height */
export const sameFloor = (a, b, body) => Math.abs(a - b) <= body;

/**
 * Which of a spot's layers below its top a walker comes to: the highest not above lim (its height plus a step), else the lowest, so a cave with only a ceiling overhead still has a floor.
 * The ground (level heightfield) and the path worker's snapshot of it both choose with this, so a floor can't be one height to the search and another to the walker.
 * @param {{ y: number }[]} layers
 * @param {number} lim
 */
export function layerUnder(layers, lim) {
  let best = null, low = layers[0];
  for (const l of layers) { if (l.y <= lim && !(best?.y >= l.y)) best = l; if (l.y < low.y) low = l; }
  return best ?? low;
}

/** Floors looked for under a spot's top one: only a ground that answers something new for every height ever reaches it */
export const MAX_FLOORS = 16;
const NONE = Object.freeze([]);

/**
 * The floors under a spot's top one, highest first, as heights: the ground gives floors by height only, so go down it. Asked from a body under a floor (nearer is the same floor,
 * and a ground's step is its own) it answers the next one, or the same one when that was the lowest. The one way to list a spot's floors: the fine raster (pathAsync tile) and the
 * portal graph's lattice both use it, so a floor can't exist for one search and not the other. An empty list (shared, never written) when there is none.
 * @param {(x: number, z: number, refY?: number) => number} height engine.ground.height
 * @param {number} top the top floor's height, height(x, z)
 * @param {number} body engine.control.movement.height
 * @returns {readonly number[]}
 */
export function floorsDown(height, x, z, top, body) {
  let out = NONE;
  for (let n = 0, y = top, b; n < MAX_FLOORS && (b = height(x, z, y - body)) < y; n++, y = b) (out === NONE ? (out = []) : out).push(b);
  return out;
}

/**
 * Which floor of a spot a walker at height y comes to: null for the top one (no y, or the top within a step of y), else the layer of `lower` that layerUnder picks.
 * What the body does on the ground (support.js, through ground.height), written once for the snapshots that hold a spot as top + lower floors: the path worker's raster and the portal graph's lattice.
 * @template {{ y: number }} L
 * @param {number} top
 * @param {L[] | null | undefined} lower
 * @param {number | undefined} y
 * @param {number} climb engine.control.movement.stepHeight
 * @returns {L | null}
 */
export function floorOf(top, lower, y, climb) {
  return y === undefined || !lower?.length || top <= y + climb ? null : layerUnder(lower, y + climb);
}
