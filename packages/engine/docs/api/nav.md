# engine.nav — nav(opts?: NavOptions)

Navmesh (nav() module)

- Options `NavOptions`:
  - `cellSize?: number` Voxel cell size (meters), default 0.3; smaller is more accurate but slower to build
  - `agentRadius?: number` Character radius (meters), default reads engine.control.movement.radius (this is an override). The mesh built at load; a path with another radius gets a mesh of its own: cut at load when the size is declared (sizes, or a character with that radius), else in a worker the first time it is asked for, and that path waits until it is there
  - `agentHeight?: number` Character height (meters), default reads engine.control.movement.height
  - `maxClimb?: number` Step height that can be climbed (meters), default reads engine.control.movement.stepHeight
  - `maxSlope?: number` Max walkable slope (degrees), default reads engine.control.movement.maxSlope
  - `tileSize?: number` (experimental) Tile size (in cells), default 32
  - `crowd?: boolean` NPCs use Recast crowd avoidance, default false
  - `debug?: boolean` Show the navmesh (debug), default false
  - `maxAgents?: number` (experimental) Most crowd agents (with crowd: true), default 128
  - `arrive?: number` Meters past the character's radius a path may end short of its goal and still count as arrived, default 0.6
  - `sizes?: { radius: number; passes?: string[] }[]` Body sizes the game will use besides agentRadius, cut with the level so their first path finds the mesh there. Every character's radius and passes are declared the same way, so this is for sizes no character carries yet (paths asked with a radius of their own)
  - `links?: NavLink[]` (experimental) Places joined by a jump or a climb instead of walking (Recast off-mesh connections); walkers cross them straight unless the game says otherwise

## Methods and properties
- Properties:
  - `ready: boolean` The navmesh has been generated, the sizes the game declared (nav({ sizes }), characters) included
  - `links: readonly { id: string | number; from: { x: number; y: numbe…` (experimental) The links in effect, ends in 3D, in the order given to nav({ links }); empty until the mesh is built
  - `navMesh: any` (experimental) Native Recast NavMesh (null until ready)
  - `query: any` (experimental) Native Recast NavMeshQuery
  - `tileCache: any` (experimental) Native Recast TileCache (for dynamic obstacles)
  - `crowd: any` (experimental) Native Recast Crowd (only when crowd: true)
  - `helper: any` (experimental) three.js object for the debug display (only when debug: true)
  - `version: number` (experimental) +1 on rebuild / unload: code that cached native objects (crowd agents etc.) must recreate them when it changes
  - `agent: { radius, height, maxClimb, maxSlope } | null` (experimental) Character size actually in effect (from engine.control.movement, or the override in nav())
