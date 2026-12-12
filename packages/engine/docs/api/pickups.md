# engine.pickups — pickups(opts?: PickupsOptions)

pickups(). Things on the ground that go in the bag. Install: engine.use(world(), inventory(), interactions(), pickups()) (pickups are world records); undefined until installed. A full bag leaves the item on the ground

- Options `PickupsOptions`:
  - `radius?: number` Reach of pickups that do not set their own radius (meters), default 2
  - `showDistance?: number` (experimental) Pickups have a model, float and spin only within this distance (meters) of the stream sources, default 60
  - `takers?: (e: Engine) => string[]` Who walks into auto pickups (actor ids); default engine.players.local.id, plus net peers on a host
  - `color?: ColorLike` Color of the placeholder box and geometry-only models when the pickup and its item set none, default 0xcccccc
  - `size?: number` Edge of the placeholder box (meters), default 0.25
  - `lift?: number` Height above the ground a pickup floats at (meters), default 0.4

## Methods and properties
- Properties:
  - `takers: (e: Engine) => string[]` Who walks into auto pickups: default engine.players.local.id plus net peers on a host, none on a client
  - `material: Material` The three.js material of every placeholder box and geometry-only model. Set it to swap all of them at once; used as given. A pickup with its own color or a vertex-colored geometry draws with a copy of it carrying that color. Example: `engine.pickups.material = new THREE.MeshStandardMaterial({ color: 0xffd24a, metalness: 0.8 })`
