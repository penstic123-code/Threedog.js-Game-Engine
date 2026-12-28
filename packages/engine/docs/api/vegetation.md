# engine.vegetation — vegetation(opts?: VegetationModuleOptions)

Vegetation (vegetation() module; grows on terrain or on any ground provider)

- Options `VegetationModuleOptions`:
  - `chunkSize?: number` Chunk edge (meters), default 32
  - `viewDistance?: number` Distance (meters) drawn around each stream source, default 85
  - `density?: number` Placement attempts multiplier, default 1
  - `area?: { min: number[]; max: number[] } | null` Where it may grow: { min: [x, z], max: [x, z] }; default anywhere the ground is
  - `seed?: number` Placement seed, default 1

## Methods and properties
- `vegetation.watch(hooks: { species?, change?, ring?, show?, drop?, removed? }) → { remove(): void }` — Draw the plants: the hooks a draw part that replaces 'vegetation-draw' uses. species(sp): defined or defined again (sp.source = the define() options); change(c, name): c.plants[name] placed, replaced or gone, or c.hidden[name] (felled slots) changed; ring(c, ring): LOD ring; show(c, visible); drop(c): released; removed(name): a species was removed (free what species() built). What is already there is replayed at once. Returns { remove() } (ctx.track it). Example: `ctx.track(engine.vegetation.watch({ change(c, name) { draw(c, c.plants[name]) }, drop(c) { undraw(c) } }))`
- `vegetation.rebuild()` — Place every chunk again: after changing the ground behind the same provider (a ground function reading game state). A new setGround or level is followed automatically
- `vegetation.define(name: string, opts: VegetationOptions) → { name, remove, ready }` — Returns a handle immediately. Await handle.ready for named models in model or lodGeometry to finish loading.
- `vegetation.isCut(species: string, cx: number, cz: number, id: number) → boolean` — Was this instance removed (cut) and not restored
- `vegetation.cut(species: string, cx: number, cz: number, id: number, opts?: { regrowSeconds?: number }) → string` — Remove one (chop a tree). regrowSeconds: grows back after this many calendar seconds, 0 = permanent. The record is saved with the save (save key 'vegetation'). Returns the entry name
- `vegetation.regrow(species: string, cx: number, cz: number, id: number)` — Restore one removed instance
- `vegetation.instanceAt(position: PositionLike, opts?: { radius?, species? }) → VegetationHit | null` — The one nearest to position within radius meters (default 2) (species restricts to one kind), null if none
- `vegetation.plantOf(hit: { object?, instanceId? } | null | undefined) → VegetationHit | null` — The plant a ray hit, read from the hit itself (no spatial guess): the same VegetationHit instanceAt returns (goes to cut), null if not vegetation or a far impostor card
- Also: `vegetation.get(name: string) → Species | undefined`, `vegetation.list() → Species[]`

## Data structures
- **VegetationOptions** Parameters of engine.vegetation.define(name, {...})
  - `geometry?: BufferGeometry` High-detail model (this or model is required)
  - `model?: Object3D | string | [string, ...any[]]` A model name from an asset pack ('pine', or ['flower', color] for a generator with params), resolved as content resolves it (file or generator, cache, bake; await the definition handle's ready promise), or a multi-material Object3D (one material per mesh, e.g. bark trunk + leaf cards); still one InstancedMesh per species. Its materials are cloned
  - `lodGeometry?: BufferGeometry | Object3D | string | [string, ...any[]]` Low-detail model, drawn for plants farther than lodDistance from the camera: a model name, or with model an Object3D with the same mesh order, or a geometry drawn with the first material
  - `rule?: VegetationRule` Placement rule (random scatter per chunk)
  - `positions?: number[][]` The game's own spots instead of the random scatter: [x, z], [x, z, scale] or [x, z, scale, yaw] in world metres / size multiplier / radians.
  - `densityMap?: ((x, z) => number) | { url?, data?, width?, height?, size, center?, … }` How much of this species survives at each spot, 0 (none) ..
  - `wind?: number | { amplitude, tsl, uniforms? }` Wind sway amplitude, 0 = still; or this species' own sway: { amplitude, tsl, uniforms }, which vegetation.setSway() leaves alone (recipes/17)
  - `nearOnly?: boolean` Only generated near the player (grass, flowers)
  - `maxRing?: number` No longer drawn beyond this many rings
  - `fade?: false | { start?: number; end?: number }` Distance fade of a near-only species (grass, flowers, pebbles, debris ...): instances shrink out over a band in metres from the player instead of popping per chunk at the ring edge. Default for nearOnly: end = maxRing x chunk size, start = 65% of it. `false` keeps the hard ring edge (also the default for species that are not nearOnly).
  - `lodDistance?: number` Metres from the camera at which each plant (by its own distance) switches to the low-detail model or card, default 1.5 chunks. Metres on the default 50° lens: a narrower lens moves the switch out by its zoom (lodBand with it)
  - `lodBand?: number` Metres across which the two levels trade pixels (dither), centred on lodDistance, default lodDistance / 3; 0 = a hard edge per plant
  - `impostor?: boolean | { views?: number; size?: number }` Beyond lodDistance, draw camera-facing cards baked from this species' own model and materials: one draw for all far chunks, lit through baked normals, no shadow there. views around the plant (default 8), size in pixels per view (default 128). Not with lodGeometry. WebGPU only (WebGL draws the mesh and warns)
  - `castShadow?: boolean` Cast shadows
  - `shadowRing?: number` Cast shadows within this many rings
  - `receiveShadow?: boolean` Receive shadows, default true
  - `material?: Material` Custom material, any three.js material (default: the style's 'vegetation' role); wind, cloud shadows and season tint are added to it
  - `effects?: boolean` false: leave a custom material untouched (no wind / clouds / season added)
  - `doubleSided?: boolean` Double-sided rendering
- **VegetationRule** Vegetation placement rule (must be JSON-able, no functions: it is sent to the terrain workers)
  - `perChunk?: number` Placement attempts per chunk, default 100
  - `chance?: number` Success probability of each attempt 0–1 (when cluster is 'none'), default 1
  - `minHeight?: number` Altitude range (meters); default unlimited both ways (a terrain game names its band above the water, e.g. minHeight: 1.5)
  - `maxHeight?: number`
  - `maxSlope?: number` Max slope
  - `cluster?: 'forest' | 'meadow' | 'none'` Clustering: 'forest' grows into woods / 'meadow' grows in open ground / 'none' even
  - `scale?: number[]` Size range [min, max] multiplier
  - `stretch?: number[]` Height stretch [min, max] multiplier
  - `sink?: number` How deep to bury into the ground (meters, multiplied by size)
  - `tintJitter?: number` Random color jitter 0–1
  - `tints?: { color: number[]; chance: number }[]` Special color: color [r, g, b] multiplier, chance probability
  - `biomes?: Record<string, number> | null` Which ground types it grows on: { type: probability 0–1 } (engine.ground.type: a terrain groundType, a level mesh's groundType property or material name); omitted = grows anywhere
  - `collider?: number` Collision circle radius (meters, multiplied by size), 0 = no collision
  - `colliderHeight?: number` Height (meters) of the trunk cylinder physics gives a plant with a collider; default: the model's height times its biggest scale and stretch
  - `avoidFlat?: boolean` Avoid flattened plots (villages), default true
  - `salt?: number` Random seed offset (default computed from the name)
<!-- Generated by apidoc.mjs: vegetation.md -->
