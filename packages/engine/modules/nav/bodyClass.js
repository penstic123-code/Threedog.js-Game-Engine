// Body-size classes: the one ladder of radii the coarse path layer (characters/pathCoarse.js: a lattice point stores how many classes stand there) and the terrain
// tiles (terrainTiles.js: one tile set per class a body asked for) both use, so a body's coarse route and its fine legs agree on what "fits" means.
/**
 * Radius classes (m) above the default body's radius, which is class 0. Why these: a person, a horse or bear (1), a monster or car (2), a truck or giant (4); doubling keeps the
 * sample at a few walkableAt calls a point. Past 4 m a body asks as 4 m: the coarse route is a guide, the fine legs use the real radius.
 */
const RADII = [1, 2, 4];
/** The radius classes of an engine, smallest first: the default body's radius, then the RADII above it */
export const ladder = e => { const r0 = e.control.movement.radius; return [r0, ...RADII.filter(r => r > r0)]; };
/** The class a body of this radius searches with: the smallest that is at least as wide (rounded up, so the route never needs more room than the class had), the top one past it */
export function bodyClass(e, radius = e.control.movement.radius) {
  const L = ladder(e), i = L.findIndex(r => r >= radius - 1e-9);
  return i < 0 ? L.length - 1 : i;
}
