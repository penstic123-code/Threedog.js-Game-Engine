// "Walk along the route" (engine.characters.walkAlong, and npcSim's far walk) for a record nobody simulates with a body (a far NPC, a distant enemy): one coarse route per goal, kept in rec.nav.route (saved), consumed by distance.
// The route is the portal polyline (each point carries the cost of the leg that ends there: walked by cost, the time matches a walker with a model round a wall inside a block, which the straight line between two portals does not show) of characters.findPath({ coarse: true }) (pathCoarse.js): the same graph near walkers' long paths start from, so a body that is far and one that is near
// agree on the way round a wall, and the time it takes differs by the detour only. A goal within one fine search (FINE_MAX) is asked as the fine search itself, so a wall in between is gone round. The straight line survives for two cases: no graph can be built (no collision module, no characters module), and the graph found no way (see ask()).
// The route is asked once (the answer lands a few fixed steps later: the record stands meanwhile and the distance it should have walked is owed in rec.nav.route.owed, paid along the new route when it comes,
// so it ends where an answer at once would have put it; inside engine.time.skip's jump no fixed step comes before the skip returns, so the route is answered at once, characters.findPathNow, and the skip ends where stepping would)
// and walked down: rec.nav.route.pts holds only the points still ahead, so a save halfway goes on from the same spot.
// Not walked meanwhile: the old route. It leads to the old goal (a schedule's previous stop, behind the walker as often as not), and the new route starts where it was asked, so every meter walked on the old one is a meter off at the end.
import { sameFloor } from '../../core/scene/floor.js';
import { FINE_MAX } from './pathAsync.js';

/** Fixed steps after which a route that has not come (a save taken while it was on its way, a dropped request) is asked for again */
const ASK_AGAIN = 300;
/** A goal that moved less than this (m) since the route was asked is the same goal (a chase): the route's end follows it instead of a new route */
const GOAL_DRIFT = 4;
/** rec.nav -> the route request on its way (not saved: a load drops every request anyway). A new ask cancels the one before, whose answer would be dropped: it must not hold one of the few route search slots meanwhile */
const asking = new WeakMap();
const sameHeight = (e, a, b) => a === b || (a != null && b != null && sameFloor(a, b, e.control.movement.height));
function samePasses(a, b) {
  if (a === b || (!a?.length && !b?.length)) return true;
  if (a?.length !== b?.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Move (x, z) `meters` along the route to goal; returns the new { x, z }. Writes only rec.nav.route, not the record's position: the caller places it (several segments may follow each other).
 * The route belongs to the goal (within GOAL_DRIFT) and to where this helper left the record: another goal, or a record moved by anything else (a near walk, a teleport), asks again.
 * @param {any} e engine
 * @param {any} W world
 * @param {{ id: string, nav?: any, position?: any, look?: any }} rec
 * @param {{ x: number, z: number }} goal
 */
export function alongRoute(e, W, rec, x, z, goal, meters) {
  const nav = rec.nav ??= {}, tick = e.time.tick;
  const y = rec.position?.y, radius = rec.look?.radius, passes = rec.look?.passes;
  let r = nav.route;
  if (r && Math.hypot(r.x - x, r.z - z) > 1) r = nav.route = null;   // the record was moved by something else (a near walk, a teleport)
  else if (r?.pts?.length === 0 && (goal.x !== x || goal.z !== z)) r = nav.route = null;   // used up and the goal moved on (a chase): an empty route has no last point to follow it, a new one is asked
  const changed = r && (Math.hypot(r.gx - goal.x, r.gz - goal.z) >= GOAL_DRIFT
    || !sameHeight(e, r.y, y) || !sameHeight(e, r.gy, goal.y)
    || r.radius !== radius || !samePasses(r.passes, passes));
  if (r && !changed) {   // a chased target moves a little each step: keep the route and move its end
    r.gx = goal.x; r.gz = goal.z;
    if (r.pts?.length) { const q = r.pts[r.pts.length - 1]; q.x = goal.x; q.z = goal.z; }
  }
  // A new object invalidates a late answer. Snapshot policy only when asking, including an in-place edit of passes.
  if (!r || changed || (!r.pts && e.time.jumping && r.at !== tick)) {
    r = nav.route = { gx: goal.x, gz: goal.z, x, z, pts: null, at: tick, owed: r?.owed ?? 0 };
    if (y !== undefined) r.y = y;
    if (goal.y !== undefined) r.gy = goal.y;
    if (radius !== undefined) r.radius = radius;
    if (passes?.length) r.passes = passes.slice();
    startRoute(e, W, rec, r, x, z, goal);
  } else if (!r.pts && (tick < r.at || tick - r.at >= ASK_AGAIN)) {
    r.at = tick;
    ask(e, W, rec, r, x, z, goal);
  }
  if (r.pts) { meters += r.owed ?? 0; r.owed = 0; }   // the route is here: what was owed while it was on its way is walked now
  const pts = r.pts;
  let left = meters;
  while (left > 0 && pts?.length) {
    // a leg costs q.c (the way it really goes, from the route) and never less than the straight line; the position moves along the line by the share of the cost walked
    const q = pts[0], d = Math.hypot(q.x - x, q.z - z), k = Math.max(q.c ?? 0, d);
    if (k <= left) { x = q.x; z = q.z; left -= k; pts.shift(); } else { const t = left / k; x += (q.x - x) * t; z += (q.z - z) * t; if (q.c) q.c = k - left; left = 0; }
  }
  // no route yet: the distance is owed, not lost (a long step, a skipped night, must not make the arrival hours late)
  if (!r.pts && left > 0) r.owed = (r.owed ?? 0) + left;
  r.x = x; r.z = z;
  return { x, z };
}

/** A fresh route: a world without a graph, or a record already at its goal (nothing to go round), is the straight line at once; otherwise it is asked */
function startRoute(e, W, rec, r, x, z, goal) {
  if (!e.colliders || !e.characters?.findPath || Math.hypot(goal.x - x, goal.z - z) < 1) r.pts = [{ x: goal.x, z: goal.z }];
  else ask(e, W, rec, r, x, z, goal);
}

/** Within FINE_MAX the ask is the fine search itself (a wall 50 m off is a way round, not a line the spawn search then pushes the walker along); beyond it the portal route */
function ask(e, W, rec, r, x, z, goal) {
  // during a skip's jump no fixed step lands an answer before the skip returns: it is answered now, and alongRoute walks the owed distance in this same call
  asking.get(rec.nav)?.remove(); asking.delete(rec.nav);
  let h = null, answered = false;   // findPathNow may answer before it returns
  h = e.characters[e.time.jumping ? 'findPathNow' : 'findPath']({ x, y: r.y, z }, goal, path => {
    answered = true;
    if (h && asking.get(rec.nav) === h) asking.delete(rec.nav);
    if (W.get(rec.id)?.nav?.route !== r) return;   // the record was replaced (a load) or got another route meanwhile
    // no route (the start or goal stands off the walkable lattice cells, or is walled in): the straight line, since a body nobody sees cannot ask again from where it stands and would never leave
    r.pts = path ?? [{ x: goal.x, z: goal.z }]; r.failed = !path; r.at = e.time.tick;
  }, { coarse: Math.hypot(goal.x - x, goal.z - z) > FINE_MAX, id: rec.id, radius: r.radius, passes: r.passes });
  if (!answered) asking.set(rec.nav, h);
}
