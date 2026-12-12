// One shared definition of "can walk there": character radius, height, max slope and step height are defined only here.
// Lightweight collision (resolve / walkable), the Rapier capsule, navigation (Recast agentRadius / agentHeight / maxClimb / maxSlope),
// the A* fallback pathfinding, the level heightfield step height and Character's default radius / step all read engine.control.movement by default, so no one keeps a private number.
// Core only holds this data and depends on no module (hard rule 2); a module's same-named option can still be passed and acts as an override.
//   createEngine({ movement: { radius: 0.5 } })  ->  engine.control.movement.radius === 0.5 (read-only, never changed at runtime)
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';

/** Defaults (meters / degrees): radius is the character radius, height the character height, maxSlope the steepest walkable slope (degrees), stepHeight the step it can climb directly. */
export const MOVEMENT_DEFAULTS = { radius: 0.4, height: 1.8, maxSlope: 48, stepHeight: 0.45 };

/** The world's gravity (m/s², negative points down): the one value rigid bodies fall by and characters fall by (a character's gravityScale times it). Change it with engine.mod('world.gravity', { owner, set }) */
const WORLD_GRAVITY = -9.81;
/** The world's gravity now (m/s², negative points down) @param {any} e engine */
export const worldGravity = e => e.mod.get('world.gravity').value();
/** @internal define the shared point 'world.gravity' (Engine builds it once, next to the tier point) @param {any} mod engine.mod */
export function defineWorldGravity(mod) { mod.define('world.gravity', { base: WORLD_GRAVITY, save: false }); }

/** Build the read-only movement parameters. slopeRatio (rise over run) is maxSlope converted to a ratio, which lightweight collision tests against. */
export function createMovement(opts = {}) {
  readParams('createEngine({ movement })', keysSchema(Object.keys(MOVEMENT_DEFAULTS)), opts);
  const m = { ...MOVEMENT_DEFAULTS, ...opts };
  for (const k of Object.keys(MOVEMENT_DEFAULTS)) if (!(m[k] > 0)) throw codedError('movement', `movement.${k} must be a positive number; got ${m[k]}`);
  m.slopeRatio = Math.tan(m.maxSlope * Math.PI / 180);
  return Object.freeze(m);
}

// "Can I walk up this ground": the ONE slope rule. The built-in mover, the Rapier character controller, grid pathfinding (collision.walkableAt) and the
// spawn search all ask here, so a slope is walkable or not the same way for the body, the NPC planning a route and the player.
// The limit is movement.slopeRatio (createEngine({ movement: { maxSlope } })): no module has a second copy.

/** The steepest ground a walker climbs (rise over run) @param {any} e engine */
export const climbLimit = e => e.control.movement.slopeRatio;

/** Pathfinding keeps this share of the limit as a margin, so a planned route does not graze the steepest ground a walker can still climb */
export const PATH_SLOPE_MARGIN = 0.8;

/**
 * Is the ground at (x, z) (the floor near y) no steeper than a walker climbs? Only the ground's own slope, not steps or colliders.
 * Written as !(slope > limit) so a ground with no slope value (NaN) stays walkable.
 * @param {any} e engine @param {number} x @param {number} z @param {number} [y] @param {number} [margin] share of the limit allowed (pathfinding: PATH_SLOPE_MARGIN)
 */
export function climbable(e, x, z, y, margin = 1) {
  return slopeClimbable(e, e.ground.slope(x, z, y), margin);
}

/** The rule itself for a slope the caller measured on the surface it stands on (a registered support reports its own plane, not the terrain under it) @param {any} e engine @param {number} slope rise over run @param {number} [margin] */
export function slopeClimbable(e, slope, margin = 1) {
  return !(slope > climbLimit(e) * margin);
}
