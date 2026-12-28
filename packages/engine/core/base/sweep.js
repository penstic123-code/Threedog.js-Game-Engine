// Segment-vs-shape tests: a segment a -> b, optionally fattened by a radius and with a height, against circles (trunks, cylinders), rotated boxes and spheres.
// The one place for them: lineClear, camera occlusion, trigger zones and pickups all ask here, so a fast mover and a sight line cannot disagree about "touched".
// Pure functions, no engine, no three.js (worker-safe like grid.js). Not re-entrant: results of the *Span functions are left in the shared scratch SPAN.
// y along the segment is linear in t, so a shape with a height blocks where the segment's y range over its xz span overlaps [bottom, top].

/** Where the last circleSpan / boxSpan call left the segment: it is inside the shape for t0 <= t <= t1 (t = 0 at a, 1 at b) */
export const SPAN = { t0: 0, t1: 0, ny: 0 };

/** One axis of the slab test: narrows S.t0 / S.t1 to where the ray is inside |o + d t| <= h; false when it misses */
function slab(S, o, d, h) {
  if (Math.abs(d) < 1e-6) return Math.abs(o) <= h;
  let ta = (-h - o) / d, tb = (h - o) / d; if (ta > tb) { const t = ta; ta = tb; tb = t; }
  S.t0 = Math.max(S.t0, ta); S.t1 = Math.min(S.t1, tb);
  return S.t0 <= S.t1;
}

/** Does y over the segment part [t0, t1] (y = ay + dy t) overlap (bottom, top)? Clamps t to [0, 1] */
function yOverlaps(ay, dy, t0, t1, bottom, top) {
  t0 = Math.max(t0, 0); t1 = Math.min(t1, 1);
  if (t0 > t1) return false;
  const y0 = ay + dy * t0, y1 = ay + dy * t1;
  if (!(bottom < top && Math.max(y0, y1) > bottom && Math.min(y0, y1) < top)) return false;
  SPAN.ny = 0;
  if (dy !== 0) {
    const enter = ((dy > 0 ? bottom : top) - ay) / dy;
    const leave = ((dy > 0 ? top : bottom) - ay) / dy;
    if (enter >= t0) { SPAN.t0 = enter; SPAN.ny = -Math.sign(dy); }
    SPAN.t1 = Math.min(t1, leave);
  }
  return true;
}

/** The xz part of the segment (from (ax, az), direction (dx, dz) = b - a) inside the circle (cx, cz, R), clamped to [0, 1] in SPAN. False when it misses */
export function circleSpan(ax, az, dx, dz, cx, cz, R) {
  const ox = ax - cx, oz = az - cz, qa = dx * dx + dz * dz, qb = 2 * (ox * dx + oz * dz), qc = ox * ox + oz * oz - R * R;
  if (qa < 1e-12) { SPAN.t0 = 0; SPAN.t1 = 1; return qc < 0; }   // straight up / down: inside or not for the whole segment
  const disc = qb * qb - 4 * qa * qc; if (disc < 0) return false;
  const sq = Math.sqrt(disc);
  SPAN.t0 = Math.max(0, (-qb - sq) / (2 * qa)); SPAN.t1 = Math.min(1, (-qb + sq) / (2 * qa));
  return SPAN.t0 <= SPAN.t1;
}

/** The xz part of the segment inside the box centred (cx, cz), turned by (c, s) = (cos, sin) of its rotation, half sizes hw / hd (slab test in box space); clamped to [0, 1] in SPAN */
export function boxSpan(ax, az, dx, dz, cx, cz, c, s, hw, hd) {
  const ox = ax - cx, oz = az - cz;
  SPAN.t0 = 0; SPAN.t1 = 1;
  return slab(SPAN, ox * c - oz * s, dx * c - dz * s, hw) && slab(SPAN, ox * s + oz * c, dx * s + dz * c, hd);
}

/** Segment a -> b (radius rad fattens it) vs an upright cylinder / trunk: circle (cx, cz, r), y in (bottom, top) */
export function segHitsCylinder(ax, ay, az, bx, by, bz, cx, cz, r, bottom, top, rad = 0) {
  return circleSpan(ax, az, bx - ax, bz - az, cx, cz, r + rad) && yOverlaps(ay, by - ay, SPAN.t0, SPAN.t1, bottom, top);
}

/** Segment a -> b (radius rad fattens it) vs an upright box centred (cx, cz), rotation (c, s), half sizes hw / hd, y in (bottom, top) */
export function segHitsBox(ax, ay, az, bx, by, bz, cx, cz, c, s, hw, hd, bottom, top, rad = 0) {
  return boxSpan(ax, az, bx - ax, bz - az, cx, cz, c, s, hw + rad, hd + rad) && yOverlaps(ay, by - ay, SPAN.t0, SPAN.t1, bottom, top);
}

/** Segment a -> b (radius rad fattens it) vs a sphere centred (cx, cy, cz): the closest point of the segment to the centre is within r + rad */
export function segHitsSphere(ax, ay, az, bx, by, bz, cx, cy, cz, r, rad = 0) {
  const dx = bx - ax, dy = by - ay, dz = bz - az, len2 = dx * dx + dy * dy + dz * dz;
  const t = len2 > 1e-12 ? Math.min(1, Math.max(0, ((cx - ax) * dx + (cy - ay) * dy + (cz - az) * dz) / len2)) : 0;
  const px = ax + dx * t - cx, py = ay + dy * t - cy, pz = az + dz * t - cz, R = r + rad;
  return px * px + py * py + pz * pz <= R * R;
}

/**
 * Segment A + (dx, dy, dz) t vs one collider record of the grid ({ x, z, h, y?, r } circle, or with isBox { x, z, c, s, hw, hd, h, y? }), fattened by rad. The one vertical cylinder / box test
 * behind both lineClear (a yes / no) and sweep (the first t): true on a hit, with the entry in SPAN.t0. floorAt(x, z) gives the ground a collider without its own `y` stands on;
 * it is asked only after the xz part touched, and the caller decides which floor (the one under the line, or under the start).
 */
export function segHitsCollider(it, isBox, ax, ay, az, dx, dy, dz, rad, floorAt) {
  if (!isBox) {
    if (!circleSpan(ax, az, dx, dz, it.x, it.z, it.r + rad)) return false;
    const g = floorAt(it.x, it.z);
    return yOverlaps(ay, dy, SPAN.t0, SPAN.t1, g, g + it.h);
  }
  if (!boxSpan(ax, az, dx, dz, it.x, it.z, it.c, it.s, it.hw + rad, it.hd + rad)) return false;
  const bottom = it.y ?? floorAt(it.x, it.z);
  return yOverlaps(ay, dy, SPAN.t0, SPAN.t1, bottom, bottom + it.h);
}
