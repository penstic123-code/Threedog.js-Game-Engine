# engine.colliders — colliders(opts?: CollidersOptions)

Colliders (colliders() module): the one registry of what stops walkers, the camera, paths and bodies, and the queries over it (walkable, lineClear, sweep, overlap)

- Options `CollidersOptions`:
  - `canopyHeight?: number` A camera above this height (meters) is not considered blocked by trees, default 5
  - `cameraPad?: number` (experimental) Margin between the camera and obstacles (meters), default 0.5
  - `cameraMin?: number` Nearest camera distance (meters), default 1.5
  - `walkableWaterMargin?: number` (experimental) Height above the water surface (meters) at which it counts as walkable, default 0.2
  - `cameraOcclusion?: 'colliders' | 'meshes' | 'both'` What camera occlusion checks: 'both' (default) / 'colliders' / 'meshes' = static meshes registered with engine.rays.addStatic(mesh, { occluder: true })

## Methods and properties
- `colliders.add(spec: ColliderSpec) → Handle` — Register a collider; the one verb for every shape (see ColliderSpec). Returns a handle { remove() }. Example: `engine.colliders.add({ shape: 'box', position: house, size: [6, 6, 4], rotation: 0.3 })`
- `colliders.walkable(position: PositionLike, opts?: { radius?, passes? }) → boolean` — Whether someone can stand at this position (for pathfinding): not in water, not too steep, not inside an obstacle. radius is the character radius (meters, default engine.control.movement.radius), passes the collider layers it goes through
- `colliders.lineClear(a: PositionLike, b: PositionLike, opts?: { radius?, who? }) → boolean` — Line of sight with height: is the 3D segment a -> b free of boxes, circles and terrain trees? radius fattens the line; field ground (water) is ignored. Give eye heights in a / b
- `colliders.overlap(position: PositionLike, opts?: { radius?, passes? }) → boolean` — Is a ball of radius (default 0.01) at this position inside something solid: upright colliders and terrain trunks anywhere, the physics world where it is built
- `colliders.sweep(from: PositionLike, to: PositionLike, opts?: { radius?, passes? }) → SweepHit | null` — Move a ball (radius default 0.01, a ray) from there to there: null when clear, else the first hit { point, normal, distance }. Sees upright colliders and trunks on the whole map and the physics world where it is built; the nearest wins
- Properties:
  - `cameraOcclusion: 'colliders' | 'meshes' | 'both'` (experimental) What camera occlusion checks (see CollidersOptions.cameraOcclusion)
  - `version: number` (experimental) +1 each time a static collider is added or removed

## Data structures
- **ColliderSpec** = `({ shape, position, radius?, height? } & UprightColliderOptions & …) | ({ shape, position, size?, rotation?, y?, rays? } & UprightColliderOptions & …) | { shape, position, size, rotation, friction? } | …` — What engine.colliders.add takes: `shape` picks the form. Upright shapes and fields live in the grid (whole map); a tilted box and a ball are held by the physics module (rigid())
