// Built-in mover (default): snap to ground height, step up within step height, back off slopes that are too steep, light collision push-out, swimming, jumping.
// Needs no physics engine, cheap on large maps. Registered supports (characters.support) are ground too, and carry the character (support.js).
import { steer, water, float, tryJump, tickJump, leaveGround, land, finish, fall, inherited, fieldSlide } from './common.js';
import { climbable, slopeClimbable, climbLimit } from '../../../core/scene/movement.js';
import { groundAt, supportSlope, beginMove, endMove } from './support.js';

const MIN_PIECE = 0.05;   // a body of no radius still walks in pieces of this length (m), not in endless ones

/** Move by (dx, dz) where the ground and colliders let it. False once it stopped dead: the rest of the step goes nowhere */
function walkPiece(c, dx, dz) {
  const e = c.engine, p = c.root.position, ox = p.x, oz = p.z, oh = groundAt(c, ox, oz, p.y);
  p.x += dx; p.z += dz;
  // back to the old position where it cannot climb. On the ground: rising onto ground steeper than the one slope rule allows (core/scene/movement.js, the same as Rapier and
  // pathfinding; on a registered support its own tilt, not the terrain's under it), or a ledge (a jump in height over one piece, above step height, steeper than the limit). In the air: ground higher than itself counts as a wall
  const nh = groundAt(c, p.x, p.z, p.y), step = Math.hypot(p.x - ox, p.z - oz), rise = nh - Math.max(oh, c.grounded ? oh : p.y);
  const sup = supportSlope(c);
  const blocked = c.grounded ? (rise > 0 && (!(sup == null ? climbable(e, p.x, p.z, nh) : slopeClimbable(e, sup)) || (rise > c.stepHeight && step > 1e-4 && rise / step > climbLimit(e)))) : nh > p.y + c.stepHeight;
  let moving = true;
  if (blocked) { p.x = ox; p.z = oz; c.velocity.set(0, 0); moving = false; }
  if (!fieldSlide(c, ox, oz, p)) moving = false;
  e.colliders?.resolve(p, c.radius, c.passes);
  return moving;
}

function stepSimple(c, dx, dz, dt, exact, dy) {
  const p = c.root.position, ox = p.x, oz = p.z;
  // a step longer than half the body is walked in pieces: colliders only push out of what the body overlaps, so one long step would land past a thin wall, on its far side
  const pieces = Math.max(1, Math.ceil(Math.hypot(dx, dz) / Math.max(c.radius / 2, MIN_PIECE)));
  for (let i = 0; i < pieces && walkPiece(c, dx / pieces, dz / pieces); i++);

  const { ground, swimY, hit } = water(c, ox, oz);

  // vertical: gravity, jump (or explicit root-motion dy), walking off an edge, landing
  tickJump(c, dt);
  if (c.swimming) float(c, swimY);
  else if (exact && dy !== undefined) {
    p.y += dy;
    if (p.y <= ground) { p.y = ground; if (!c.grounded) land(c, Math.max(0, -c.vy)); else c.vy = 0; }
    else { if (c.grounded && p.y > ground + 1e-4) leaveGround(c); c.vy = dt > 0 ? dy / dt : 0; }
  } else {
    if (c.grounded && ground < p.y - c.stepHeight) leaveGround(c);   // walked off an edge
    if (!exact) tryJump(c);
    if (c.grounded) { p.y = ground; c.vy = 0; }
    else {
      p.y += fall(c, dt);
      if (p.y <= ground) { const impact = -c.vy; p.y = ground; land(c, impact); }
    }
  }
  if (exact) {
    if (dt > 0) c.velocity.set((p.x - ox) / dt, (p.z - oz) / dt); else c.velocity.set(0, 0);
    c._finishExact();
  } else finish(c, dt);
  endMove(c, dt, hit, 'ground');
}

/** Create the 'simple' mover (c is the character) */
export function simpleMover(c) {
  return {
    name: 'simple',
    move(dirX, dirZ, run, dt) {
      beginMove(c);   // a platform under the feet moved since last step: move with it first
      steer(c, dirX, dirZ, run, dt);
      const inh = c.grounded ? null : inherited(c);
      stepSimple(c, (c.velocity.x + (inh?.x ?? 0)) * dt, (c.velocity.y + (inh?.y ?? 0)) * dt, dt, false);
    },
    moveDelta(dx, dz, dt, dy) {
      beginMove(c);
      stepSimple(c, dx, dz, dt, true, dy);
    },
  };
}
