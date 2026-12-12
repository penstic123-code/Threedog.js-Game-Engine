// The default mover: the engine picks the backend each step, a game does not. Inside the physics region (within REGION of a physics source or a moving body, rigid/sync.js)
// the Rapier character controller walks (real shapes, tilted solids, step-up); outside it, and whenever physics is not ready, the grid mover (movers/simple.js) walks, which
// sees every upright collider on the whole map. Both read the same colliders; the difference is only in step-up and slope details.
// The edge has a hysteresis: a walker enters at REGION and leaves at REGION + REGION_KEEP, so one standing on the border does not flip every step.
// shortcut: a tilted solid outside the region is not seen by the grid mover, so a walker passes through one 40 m from every anchor; make such a solid's block an anchor if it ever shows
import { rapierMover } from './rapier.js';

/** Create the 'auto' mover (c is the character, simple its grid mover) */
export function autoMover(c, simple) {
  const rapier = rapierMover(c, simple);
  let active = simple, inside = false;
  /** the backend for this step; the one left parks itself (an NPC's Rapier capsule leaves the world) */
  function pick() {
    const r = c.engine.rigid, p = c.root.position;
    inside = !!r?.ready && r.inRegion(p.x, p.z, inside);
    const next = inside ? rapier : simple;
    if (next !== active) { active.leave?.(); active = next; }
    return active;
  }
  return {
    get name() { return active.name; },
    // what ragdoll.js and the rapier mover's own state read; null while the grid mover walks
    get controller() { return rapier.controller; }, get body() { return rapier.body; }, get collider() { return rapier.collider; }, get world() { return rapier.world; },
    // the edge hysteresis is state like a velocity: a walker inside the keep band stays on Rapier only because it entered earlier. A rebuilt character
    // (a load, far -> near) started outside and walked that band on the grid mover, so "save, load, walk on" left "walk on". Saved with the motion (Character.saveMotion)
    get region() { return inside; }, set region(v) { inside = !!v; },
    move(x, z, run, dt, y) { return pick().move(x, z, run, dt, y); },
    moveDelta(dx, dz, dt, dy) { return pick().moveDelta(dx, dz, dt, dy); },
    leave() { active.leave?.(); },
    dispose() { rapier.dispose?.(); simple.dispose?.(); },
  };
}
