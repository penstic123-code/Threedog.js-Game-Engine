// How one fixed step advances the Rapier world: substeps for fast world time, and CCD switched on for bodies that move too fast to be judged at a point.
// The step length Rapier sees never exceeds the engine's fixed step (STEP): a time scale of 10 used to mean one 0.17 s step, which tunnels through anything thin.

/** The most substeps one fixed step runs. 4 substeps with 4 stream sources in a dense forest cost about 17% of a frame (measured, docs/plans/2026-12-08-collision-nav-design.md §4); past it the simulation slows instead. */
export const MAX_SUBSTEPS = 4;

/**
 * The substeps for a world-channel time scale k: `count` steps of `dt` seconds each. k <= 1 is one step (slow motion shortens it); up to MAX_SUBSTEPS each step is at most STEP long and they add up to
 * exactly k * STEP; beyond that every step is STEP long and the world runs slower than asked (`slowed`), which describe() reports.
 * @param {number} worldDt this fixed step's dt on the world channel (STEP x scale) @param {number} step STEP
 */
export function substeps(worldDt, step) {
  const k = worldDt / step;
  if (k <= 1) return { count: 1, dt: worldDt, slowed: false };
  if (k <= MAX_SUBSTEPS + 1e-9) { const count = Math.ceil(k - 1e-9); return { count, dt: worldDt / count, slowed: false }; }
  return { count: MAX_SUBSTEPS, dt: step, slowed: true };
}

// The smallest half-size of a body's collider shapes: a body that travels more than this in one substep can skip over a wall as thin as itself. null when the shape has no such size (trimesh, convex hull).
function minHalfSize(body) {
  let m = Infinity;
  for (let i = 0, n = body.numColliders(); i < n; i++) {
    const c = body.collider(i), h = c.halfExtents?.(), r = c.radius?.();
    if (h) m = Math.min(m, h.x, h.y, h.z);
    else if (r != null) m = Math.min(m, r);
  }
  return m === Infinity ? null : m;
}

/**
 * Turn Rapier's per-body CCD on for dynamic bodies whose travel in one substep exceeds their smallest half-size, and off again once they travel under half of it (so a body at the edge does not flip each step).
 * CCD costs extra solver work, which is why it is not simply left on. A body whose CCD was set by someone else (a ragdoll limb, the game) is never touched.
 */
export function autoCcd(r, subDt) {
  for (const b of r._bodies) {
    if (!b.enabled || b.fixed || b.ragdoll || b.body.isSleeping()) continue;
    const on = b.body.isCcdEnabled();
    if (on && !b._autoCcd) continue;
    if (b._size === undefined) b._size = minHalfSize(b.body);
    if (b._size == null) continue;
    const v = b.body.linvel(), travel = Math.hypot(v.x, v.y, v.z) * subDt;
    if (!on && travel > b._size) { b.body.enableCcd(true); b._autoCcd = true; }
    else if (on && travel < b._size * 0.5) { b.body.enableCcd(false); b._autoCcd = false; }
  }
}
