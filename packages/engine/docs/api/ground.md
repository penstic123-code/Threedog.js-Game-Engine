# engine.ground (Ground) — engine.ground: one unchanging door to the ground and the water on it; the provider behind it (terrain, level, flat y = 0) comes and goes

- `ground.height(x: number, z: number, refY?: number) → number` / `height(at: PositionLike, refY?: number) → number` — Ground height (meters) at (x, z); a position or object also works: engine.ground.height(mesh.position). For multi-layer ground (bridges, caves, interiors) pass a reference height refY: returns the highest layer not above refY + one step (0.45 m), so standing under a bridge gives the ground and standing on it gives the deck; without it the highest layer is used. Procedural terrain and flat ground have one layer and ignore refY. Off the outline of terrain({ shape }) it is -Infinity (engine.ground.has(x, z) says so as a boolean)
- `ground.slope(x: number, z: number, refY?: number) → number` / `slope(at: PositionLike, refY?: number) → number` — Slope at (x, z); a position or object also works
- `ground.type(x: number, z: number, refY?: number) → string` / `type(at: PositionLike, refY?: number) → string` — Ground type at (x, z) (for footsteps, particles); a position or object also works. 'void' off the outline of terrain({ shape })
- `ground.has(x: number, z: number) → boolean` — Is there ground at (x, z): false only off the outline of terrain({ shape })
- `ground.water(x: number, z: number, refY?: number) → number` / `water(at: PositionLike, refY?: number) → number` — Water surface height at (x, z): standalone water bodies first, otherwise the global water level; -Infinity when there is no water
- `ground.snap(obj: T, offset?: number) → T` — Put an object on the ground under it (y = ground height + offset) and return the object. With multi-layer ground the object's current y is the reference height
- `ground.set(g: Partial<GroundProvider>)` — The game's own ground provider; wins over a module's until the next one. Missing parts fall back to flat ground
- `ground.addWater(opts: WaterBodyOptions) → Handle & { body: WaterBody }` — Add a water body (give radius for a circle, halfWidth / halfDepth for a rectangle) and return a handle { body, remove() }. The water module draws it
- Properties:
  - `waterLevel: number` The global water level (meters), -Infinity when there is none; water bodies and per-point water come on top: read water(at) for a point. Writable
  - `waterBodies: readonly WaterBody[]` Standalone water bodies (lakes, ponds), read-only
