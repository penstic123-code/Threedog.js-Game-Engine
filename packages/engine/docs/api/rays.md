# engine.rays (Rays) — engine.rays is the ray registry (engine.rays.cast hits whatever is registered here)

- `rays.addStatic(obj: THREE.Object3D | THREE.Object3D[], opts?: { occluder?: boolean }) → Handle` — Register a static object and every mesh under it (an array also works; meshes over 256 triangles get a BVH); occluder: true also blocks the camera. Returns a handle { remove() }. Matrices are read once per tick and frame: a registered mesh moved between two rays of one step needs updateMatrixWorld() first. Only visible objects are hit. Something that is merely not drawn is still hit: batched originals, far hlod originals and the full model of a far assets.lod sit on a reserved layer, with their visible true. Unregisters automatically on geometry dispose or engine.remove. Example: `engine.rays.addStatic(house, { occluder: true });`
- `rays.addProvider(fn: RayProvider, opts?: { static?: boolean }) → Handle` — (experimental) A module merges its own hits (rigid adds rigid bodies). Asked when targets is 'all'; with static: true also by the default 'static' cast, for hits that stand for static things (world's records that have no model built: what a player can hit must not depend on what is loaded). An occluders cast asks none: a camera blocker is something drawn. Returns a handle { remove() }
- `rays.cast(origin: Vec3Like, dir: Vec3Like, opts?: RaycastOptions) → RayHit | null` — Cast a ray from origin along dir and return the nearest hit or null (same as engine.rays.cast).
- `rays.pick(ndcX: number, ndcY: number, opts?: RaycastOptions) → RayHit | null` — Cast from screen coordinates (-1..1) through the camera (same as engine.rays.pick).
- Properties:
  - `statics: Map<THREE.Object3D, { refs: number; occ: number }>` (experimental) Registered mesh -> { refs: registration count, occ: camera-blocker registration count }
  - `ray: any` (experimental) The three.js Raycaster (firstHitOnly is on)

## Data structures
- **RaycastOptions** Parameters of engine.rays.cast()
  - `far?: number` Maximum distance (meters), default unlimited
  - `targets?: 'static' | 'all' | Object3D[]` What to hit: 'static' registered static objects (default) / 'all' plus what modules merge in (with rigid installed this includes rigid bodies, hits carry entry and kind: 'rigid') / an array of objects
  - `filter?: (hit: RayHit) => boolean` Hits for which this returns false are skipped
  - `occluders?: boolean` Hit only meshes that block the camera (level buildings, hidden col_ collision meshes); used by collision's cameraOcclusion
- **RayHit** Ray hit: point is the hit point, distance in meters, normal the surface direction, object the mesh hit; entry/kind come from the module that merged the hit in (e.g. a rigid body)
  - `point: Vector3`
  - `distance: number`
  - `normal: Vector3 | null`
  - `object: Object3D | null`
  - `face: any`
  - `instanceId?: number` Which instance of an InstancedMesh was hit, as in a three.js intersection
  - `batchId?: number` Which item of a BatchedMesh was hit, as in a three.js intersection
  - `entry?: any`
  - `kind?: string`
  - `record?: string` The world record id when the hit came from a record with no model built (world's ray provider, kind 'record'; object is null then). What a player can hit does not depend on what is loaded: a far house is hit through its model's shape, at the same point as when built
  - `thing?: HitThing` Point -> thing, computed when read: the world record the hit belongs to (a batched instance resolves to its original), where it was authored and what to edit. Example: `const t = engine.rays.pick(0, 0)?.thing;   // { id: 'chest-home', kind: 'chest', template: 'chest', definedAt: 'content/props.js:14', ... }`
