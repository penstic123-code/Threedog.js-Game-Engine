# engine.stream (Stream) — engine.stream builds on demand by space: only entries near the focus get built

- `stream.add(def: StreamEntryOptions) → StreamHandle` — Register something to stream in (not built at once); an object returned by build with no parent is added to the scene automatically. Example: `engine.stream.add({ position: [40, 0, 12], radius: 6, build: () => makeHouse() });`
- `stream.addSource(position: any, opts?: StreamSourceOptions) → StreamSource` — (experimental) Add a stream source: the world around position is loaded (terrain chunks, colliders, nearby models, stream entries) until remove() or until. position may be live (an Object3D or Vector3 that moves) or a function. detail 'simple' loads only terrain (a far view); physics defaults to true for 'full'; pass false for a camera that only needs a picture. radius caps every loader's range (default: each loader's own range); cover (meters) raises every loader's range to at least that, for a camera that must show the ground in view. simulate: true makes it a center of the world's near / far simulation (a base the player is not at: { simulate: true, physics: false }). until: a Promise (removed when it settles) or a function checked every frame (removed when it returns true). Example: `const dest = engine.stream.addSource([800, 0, 300], { radius: 64 }); await dest.whenReady; engine.players.local.character.placeAt([800, 0, 300]); dest.remove();`
- `stream.teleport(position: any, opts: { radius?, move, timeout? }) → Promise<void>` — (experimental) Load the destination before calling the project's synchronous move callback. The move owns the character, camera or other object; the stream owns only the temporary loading request. A trip rejected on timeout, scene replacement or engine shutdown does not call move. Ready means required builders have finished, including builders that reported a failure. Example: `await engine.stream.teleport([800, 2, 300], { move: p => camera.position.fromArray(p) });`
- `stream.addReadyCheck(name: string, fn: (source: StreamSource) => boolean) → { remove(): void }` — (experimental) Register a readiness check for loaders: fn(source) returns whether this loader finished what that source asks for. For module authors whose loader reads stream sources; games only read source.ready. Example: `engine.stream.addReadyCheck('props', s => s.detail !== 'full' // props.queued === 0)`
- `stream.sources(pick?: { detail?, physics?, simulate? }) → StreamSource[]` — (experimental) Sources with fresh positions, filtered: { detail: 'full' } for models and stream entries, { physics: true } for colliders, { simulate: true } for the simulation centers, no filter for terrain
- Properties:
  - `unloadFactor: number` (experimental) Unload only beyond radius x this (walking back and forth does not rebuild), default 1.25
  - `cellSize: number` Grid cell edge in meters, shared with hlod. Finite and positive, default 64.
  - `radius: number | null` Build radius in meters around each full-detail stream source (a source radius caps it); null = follow the terrain view distance (the uViewDistance signal without terrain).
  - `ready: boolean` No build within radius is still waiting (start() waits for it before the loading screen goes away). Nothing pending, not everything built: a build that failed is reported and left out; a game that needs a thing built checks it itself (handle.built)
  - `stats: { entries: number; built: number; queued: number }` entries is the registered count, built the built count, queued the queued count

## Data structures
- **StreamEntryOptions** Parameters of engine.stream.add(): position is the location, radius the size (meters), build generates (may be async), dispose unloads
  - `position: PositionLike` Position (Vector3 / object / [x, y, z] / { x, z }; only the horizontal coordinates count)
  - `radius?: number` Object size (meters); larger ones are built earlier, and one that declares it is built only within the distance where it covers a fixed share of the screen (never past the stream radius, never under the cell size), scaled by the quality tier's view distance
  - `distance?: number` Meters from a stream source out to which this entry is built; default: from `radius` as above, else stream.radius. A game that writes it owns what happens beyond (collision, rays)
  - `standIn?: { model, rot?, scale? }` A far version: the far level of this model (assets.lod's table) stands in where the camera looks past the stand-in `near` (160 m), drawn by the module that presents the stand-ins (the world, or a generator's far table). The full model is then built only out to near x 1.1 + a cell diagonal (not scaled by the tier); `distance` overrides.
  - `build: () => Object3D | Promise<Object3D>` Generate the object (called when entering range, run spread over frames through engine.jobs)
  - `dispose?: (obj: Object3D) => void` Unload (called when leaving range), default engine.remove (frees what nothing else in the scene uses); write your own when the object is reused (e.g. obj.removeFromParent())
  - `keep?: boolean` Do not unload even when out of range
  - `priority?: number` Build order: larger first (nearer first within the same priority), default 0
- **StreamHandle** Handle returned by stream.add(): object is the generated object (null while not generated)
  - `def: StreamEntryOptions`
  - `object: Object3D | null`
  - `built: boolean`
  - `remove()`
<!-- Generated by apidoc.mjs: stream.md -->
