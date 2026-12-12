// Rapier character-controller mover (picked by the auto mover inside the physics region; needs the rigid module): real collision shapes, auto step-up, slope snapping.
// Feel parameters (speed, acceleration, jump, air control, swimming) match simple; while physics is not ready or the collision under the feet is not built, simple is used temporarily.
// Native objects: mover.controller (KinematicCharacterController), mover.body, mover.collider.
// The player uses rigid.playerBody / playerCollider (rigid syncs it to the player position each step); each NPC builds its own kinematic capsule.
import { steer, water, float, tryJump, tickJump, leaveGround, land, finish, fall, inherited, fieldSlide } from './common.js';
import { climbLimit } from '../../../core/scene/movement.js';
import { beginMove, endMove, standAt } from './support.js';
import { passesThrough } from '../../collision/grid.js';

const _t = { x: 0, z: 0 };   // the narrowed move target, reused every step

/** Create the 'rapier' mover (c is the character, fallback is the simple mover used when not ready) */
export function rapierMover(c, fallback) {
  function step(dirX, dirZ, run, dt, exact, reqDy) {
    const e = c.engine, r = e.rigid, p = c.root.position;
    if (!r?.ready || !r.readyAt(p)) { m.leave(); m.away = true; return exact ? fallback.moveDelta(dirX, dirZ, dt, reqDy) : fallback.move(dirX, dirZ, run, dt); }
    const isPlayer = c === e.players.local?.character;
    if (m.controller && ((isPlayer && m.body !== r.playerBody) || (!isPlayer && m.body === r.playerBody))) m.dispose();
    const fresh = !m.controller || m.world !== r.world;   // another world (newGame / load rebuilt it, a replaced rigid brought its own): the old controller went with the old one
    if (fresh) setup(e, r);
    const col = m.collider;
    // moved outside the mover (placeAt, load, leaving a vehicle, a platform carrying it; support.js tells exactly): the collider goes there first
    if (beginMove(c) || fresh || m.away) { m.away = false; col.setEnabled(true); m.body.setTranslation({ x: p.x, y: p.y, z: p.z }, true); r.world.propagateModifiedBodyPositionsToColliders(); }
    if (!exact) steer(c, dirX, dirZ, run, dt);
    const ox = p.x, oz = p.z, inh = exact || c.grounded ? null : inherited(c);
    let mx = exact ? dirX : (c.velocity.x + (inh?.x ?? 0)) * dt;
    let mz = exact ? dirZ : (c.velocity.y + (inh?.y ?? 0)) * dt;
    // field ground is no Rapier collider: narrow the move the way the grid mover does before the sweep (a free move keeps its exact numbers)
    const tx = ox + mx, tz = oz + mz; _t.x = tx; _t.z = tz;
    fieldSlide(c, ox, oz, _t);
    if (_t.x !== tx || _t.z !== tz) { mx = _t.x - ox; mz = _t.z - oz; }

    // vertical intent: float to the surface when swimming, otherwise explicit dy (root motion) or gravity + jump
    tickJump(c, dt);
    // -Infinity: no water here any more (placed in a dry cellar under the lake, the water removed); water() below ends the swim, this step already falls
    const floatY = c.swimming ? e.ground.water(p.x, p.z, p.y) - c.swimDepth : -Infinity;
    let dy;
    if (floatY > -Infinity) dy = floatY - p.y;
    else if (exact && reqDy !== undefined) { dy = reqDy; c.vy = dt > 0 ? reqDy / dt : 0; }
    else {
      if (!exact) tryJump(c);
      if (c.grounded && c.vy <= 0) { c.vy = 0; dy = 0; }   // do not press down while standing (it would break auto step-up); downhill relies on ground snapping
      else dy = fall(c, dt);
    }
    const wasGrounded = c.grounded;
    // a collision-module collider with a layer this body passes is skipped (the same passesThrough the simple mover and paths use); no layers anywhere: no predicate
    const through = c.passes && r.layered ? m.through : undefined;
    m.controller.computeColliderMovement(col, { x: mx, y: dy, z: mz }, r.rapier.QueryFilterFlags.EXCLUDE_DYNAMIC | r.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, through);
    const mv = m.controller.computedMovement();
    // the sweep slid along a wall onto field ground: no horizontal move this step
    if ((mv.x !== 0 || mv.z !== 0) && e.colliders?.blockedAt(ox + mv.x, oz + mv.z, c.radius)) { mv.x = 0; mv.z = 0; }
    const oy = p.y;
    p.x += mv.x; p.y += mv.y; p.z += mv.z;
    if (!exact) {
      // hit a wall (not stepping up): velocity becomes the wall-sliding velocity, so standing at a wall does not keep walking
      const want = Math.hypot(c.velocity.x, c.velocity.y) * dt, got = Math.hypot(mv.x, mv.z);
      if (wasGrounded && mv.y <= 1e-3 && got < want * 0.5) c.velocity.set(mv.x / dt, mv.z / dt);
    } else if (dt > 0) c.velocity.set(mv.x / dt, mv.z / dt);
    else c.velocity.set(0, 0);
    let grounded = m.controller.computedGrounded();
    // a registered support is no Rapier collider: a top within stepHeight of where this step began is landed on or stepped up to, also from physics ground, as the grid mover does
    if (dy <= 0 && floatY === -Infinity) { const sup = standAt(e, p.x, p.z, oy, c.stepHeight); if (sup.on && p.y <= sup.y + 1e-3) { p.y = sup.y; grounded = true; } }
    if (c.vy > 0 && mv.y < dy * 0.5) c.vy = 0;                                   // hit the ceiling

    const { swimY, ground, hit } = water(c, ox, oz);
    if (c.swimming) float(c, swimY);
    else if (grounded && !wasGrounded && c.vy <= 0) land(c, -c.vy);
    else if (!grounded && wasGrounded && c.vy <= 0) leaveGround(c);   // walked off an edge
    else c.grounded = grounded;
    if (m.body !== r.playerBody) m.body.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
    if (exact) c._finishExact();
    else finish(c, dt);
    endMove(c, dt, hit && Math.abs(ground - p.y) < 0.1 ? hit : null, 'collider');   // a support counts when the capsule stands on its top
  }

  const m = {
    name: 'rapier', controller: null, body: null, collider: null,
    move(dirX, dirZ, run, dt) { step(dirX, dirZ, run, dt, false, undefined); },
    moveDelta(dx, dz, dt, dy) { step(dx, dz, false, dt, true, dy); },
    /** Another mover took over: an NPC's capsule stays out of the world until this mover runs again, or it is an invisible wall where the character left and blocks that mover's own sweeps. The player's belongs to rigid, which keeps it on the character */
    leave() {
      const r = c.engine.rigid;
      if (m.controller && m.body !== r?.playerBody && m.world === r?.world) { m.collider.setEnabled(false); m.away = true; }
    },
    /** Called when the character is deleted: release the NPC's own capsule and controller */
    dispose() {
      const r = c.engine.rigid;
      if (!m.controller) return;
      // built for a world that was rebuilt or disposed since (engine.dispose runs rigid's before world's, which tears down the NPC models): freed with it
      if (m.world !== r?.world) { m.controller = m.body = m.collider = null; return; }
      r.world.removeCharacterController(m.controller);
      if (m.body !== r.playerBody) r.world.removeRigidBody(m.body);
      m.controller = m.body = m.collider = null;
    },
  };

  function setup(e, r) {
    const R = r.rapier, w = r.world, p = c.root.position;
    m.world = w;   // what the handles below belong to: the world object itself, since a count would match across two rigid modules
    // built with the controller: a replaced rigid keeps its layered colliders in its own map, and a test kept from the first one would read every collider as "no layer"
    m.through = hit => { const o = r.layerOf(hit); return !(o && passesThrough(o, c.passes)); };
    if (c === e.players.local?.character) {
      m.body = r.playerBody; m.collider = r.playerCollider;
      r.fitPlayerCapsule(c.radius);   // the capsule is the character's radius, as for every other character, simple movers and paths
    }
    else {
      const hh = r.playerCapsule.halfHeight;
      m.body = w.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z));
      m.collider = w.createCollider(R.ColliderDesc.capsule(hh, c.radius).setTranslation(0, hh + c.radius, 0), m.body);
    }
    const k = m.controller = w.createCharacterController(0.02);
    k.enableAutostep(c.stepHeight, 0.15, false);
    k.setMaxSlopeClimbAngle(Math.atan(climbLimit(e)));
    k.enableSnapToGround(c.stepHeight);
  }
  return m;
}
