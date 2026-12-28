# Navigation: pathfinding and the navmesh

> **Covers:** the navigation mesh, paths, many paths at once, links across gaps, sight lines.
> **Use when:** characters walk around obstacles to a goal.
> **Shortest:** `engine.characters.findPath(from, to, done)` (with `nav()` for a mesh).
> **Sections:** 1 Install (main.js) · 2 Use · 3 Verify · 4 Asking for a path, long ways · 5 One source for "can walk there" · 6 NPC links across gaps · Fences and rivers (collision) · Gates some characters pass: collider layers · Line of sight, stealth vision cones

There is a single public pathfinding entry point: `engine.characters.findPath(from, to, done)` (asynchronous, worker-backed, with A* fallback); NPC schedules and `walkTo` use it too. Do not call `engine.nav.findPath` directly in game code—that method is an internal synchronous navmesh query.
- Without `nav()` (or before it is built): the collision module's grid A* (good enough for open terrain with a few obstacles).
- With `nav()` on a level: one Recast mesh is cut when it loads. On `engine.terrain`: 32 m Recast tiles are cut in the path worker around stream sources and the
  boxes paths ask for, trees and colliders rasterised in; `terrain.edit` re-cuts only the tiles it touches. Without either, dev warns once (`nav-fallback`) and A* answers.

## 1. Install (main.js)
A level is a file or a `THREE.Object3D` built in code: `level({ scene: group })`, its meshes named as in `19-level-blender.md`.
```js fragment
import { level, world, colliders, followRig, nav } from 'threedog';
import { characters } from '@threedog/kits/rpg';
engine.use(level({ url: '/models/town.glb' }), world(), colliders(), characters(),
  nav({ agentRadius: 0.4, agentHeight: 1.8, maxClimb: 0.45, maxSlope: 45, debug: false }));  // debug: true draws the navmesh
engine.cameras.add(followRig());
```
- Mesh source: the walkable meshes in the level (naming convention in `19-level-blender.md`). Walls = the level's `col_` boxes + every
  `colliders.add` of a box, circle or segment;
  they sync automatically as dynamic obstacles: add an obstacle in game and the affected tiles rebuild themselves, no manual refresh.
- Recast (728 KB, 218 KB gzipped) starts loading when `nav()` is installed, and a game without `nav()` never downloads it; the path worker's bundle holds a second copy. Without nav, paths use collision A*. With nav installed, pending mesh builds can queue path requests until ready; do not treat that wait as noPath.

## 2. Use
```js fragment
engine.characters.findPath(engine.players.local.character.position, { x: 4, z: 5 }, path => console.log(path));  // [{ x, y, z }...] or null (unreachable); a y on either end picks the floor
const wall = engine.colliders.add({ shape: 'box', position: [16, 0, 0], size: [9, 6, 2] });  // temporarily block a gap (center, half width, half depth); the navmesh updates with it
wall.remove();  // remove the obstacle
engine.characters.npcs.add({ name: 'Courier', position: [4, 0, -5], schedule: [{ at: 0, position: [4, 0, 5] }] });  // the NPC finds its own way there
```
Native Recast objects: `engine.nav.navMesh / query / tileCache / crowd` (crowd needs `nav({ crowd: true })`).

## 3. Verify
- `describe().nav`: `{ ready: true, version, obstacles: number of obstacles, capacity }` (the obstacle pool: it doubles by itself when full: the mesh is cut again in the build worker, paths use the old one until it arrives); in `describe.text()` it is the "nav: {...}" line.
- In a test: after `engine.dev.halt()` call `findPath`, `engine.dev.step(0.2)` and look at the waypoints (going around a wall they pass through the gap); after `colliders.add`,
  step and query again: the path should switch sides.
- Did the NPC arrive: after `engine.dev.step(30)`, check `engine.characters.npcs.get('Courier').position`.
- To see the mesh: `nav({ debug: true })` + `npm run shot -- /your-page.html`.
  `packages/engine/tests/nav/`).

## 4. Asking for a path, long ways
`findPath` is asynchronous: the search runs in `engine.threads` workers (navmesh when installed and ready; collision A* without nav) and `done(path, status)` runs at the start of a fixed step about 4 steps (67 ms) later, through `ctx.commits`. It is a callback on purpose: a Promise's `then` would run after all of a frame's steps.
```js fragment
const req = engine.characters.findPath(guard.position, target, (path, status) => {  // status 'ok' | 'partial' | 'noPath' | 'notReady'
  guard.path = path;
}, { radius: 0.5 });
req.remove();  // the target changed before the answer came: done is never called
// at most 32 requests leave per fixed step, the rest wait in order
```
- No fixed distance limit (a search touches at most 1500 blocks, so a goal that needs a detour through more counts as unreachable: `noPath`). A goal over ~100 m off is planned on a graph of 64 m blocks (where a route leaves each block, built lazily: with threads on the main thread only samples the blocks and the path worker links and searches them; with threads 0 the same work runs here a few slices a step, so a first long ask over new ground waits longer). The answer is the first two stretches (`status: 'partial'`, about 130 m): ask again from its end. `walkTo` and NPCs do. A search never covers more than a few blocks.
- The graph fits the body: `findPath(a, b, done, { radius })` is routed only through gaps a body of that radius fits (radius classes: the default body, 1, 2, 4 m; a radius rounds up). It ignores `passes`: a body that walks through some layers can get a stretch that fails (`noPath`). Ground edits (`terrain.edit`) and `colliders.add / remove` rebuild the blocks they touch.
- threads on / off / slow / crashed give identical paths; the step a path lands on may differ (pathfinding is async and promises no step): the worker mirrors the navmesh (exported bytes) and the collision colliders; if either changes while a batch is in flight, that batch is recomputed on the main thread on the new state.
- With A*, a cell is passable when any point in it can be stood on (a 5 x 5 lattice inside the cell, nearest the centre first), and the path runs through the point found, so a door narrower than a cell is found wherever the cell grid falls on it; a gap narrower than a quarter of a cell can still be missed (`describe().pathing` says A* is in use). With A*, ground shape (height, water, slope) is sampled on a 1 m raster cached 5 s, every floor of it, so what stands under a bridge or a storey counts (colliders and terrain trees are tested exactly), and each search stays inside the box of its start and goal plus 32 m.
- A save taken while a request is in flight does not keep it: the NPC asks again after loading.

## 5. One source for "can walk there"
`createEngine({ movement: { radius, height, maxSlope, stepHeight } })` sets it once; read it as `engine.control.movement`. Collision, the Rapier capsule, the
navmesh, A* and level steps all read it, so a module never writes its own 0.4 or 0.45. A character's position belongs to its mover: other systems
request movement (`placeAt`, `move`, vehicle `enter`) and never set `player.position`.

A navmesh is cut for one body; other sizes get their own. `nav({ agentRadius })` is the size built at load; a path with another `radius` (`findPath`, `walkTo` and NPCs, which pass the character's own) uses a mesh of that size, kept until the next rebuild. Sizes the game declares are cut with the level (`nav({ sizes: [{ radius }] })`; every character's radius and passes are declared when it is made), and `nav.ready` comes after them. A level loaded while the game runs is the same: the loading screen waits for its mesh (and declared sizes), and `findPath` requests wait in their queue meanwhile rather than stand on collision A*; a size that first appears while the game runs is cut in a worker, so no frame stalls: its first path answers a few frames late, and a sync `nav.findPath` says `notReady` meanwhile. A small body takes the gap a large one cannot; a body too wide for every way gets `noPath` and stays put.
- Sizes are whole cells (`cellSize`, 0.3 m by default), rounded up: 0.5 and 0.6 share a mesh, and only a body no wider than `agentRadius` shares that one. To tell closer sizes apart, or fit a gap within a cell of the body, make `cellSize` smaller.
- Each extra size is another mesh in memory and costs a cut: about 10 ms on a 40 m level, 0.4 s on a 240 m one. Declared sizes pay it behind the loading screen; one that first appears at run time pays it in the build worker (engine.describe().nav.lateBuilds counts those; with threads off it is cut on the main thread). Obstacles and rebuilds reach all sizes.
- Links exist on each size where both ends still reach its mesh, and their ends sit a little differently on each. `engine.nav.links` is the links of `agentRadius`; `crossing.to` on a path is the walker's own.
- Height, step and slope are the same for all sizes: only the radius differs.
- `nav({ crowd: true })` keeps one crowd on the `agentRadius` mesh: Recast's crowd runs on a single mesh, so give it the size of the widest crowd NPC. Use plain NPCs where sizes must differ.

A level mesh is cut once per level. Terrain tiles follow `ground:change`, collider adds/removes and felled or planted trees, tile by tile. On terrain a radius rounds up to the coarse graph's classes (default body, 1, 2, 4 m) and each class has its own tile set, started when a body of that class first asks for a path; `passes` are not told apart. `nav({ links })` are cut into the tile their start is in: keep each end on ground a few meters from a 32 m tile edge.

Floors: a `y` on a path, a stop or `colliders.walkable([x, y, z])` picks the nearest floor at that height; `{ x, z }` means the ground. Further than `engine.control.movement.height` from every surface goes to the nearest one and warns once `[nav-height]`. A box added with `y` blocks only that floor. Between floors takes the navmesh (A* answers `noPath`). Without `nav()` name your stairs: `engine.mod('characters.path', { owner, set: ({ from, to }) => points })` returns waypoints with `y` for `walkTo`, NPCs and `findPath`; a walker that falls off asks again, so it must work from anywhere.

## 6. NPC links across gaps
A link joins two places no one can walk between (Recast: off-mesh connection): a gap, a ledge, a teleporter. Paths use it like any way; a walker crosses in a straight line at walking speed.
```js fragment
nav({ links: [
  { id: 'gap', from: [-2.2, 0, 0], to: [2.2, 1.5, 0] },  // both ways
  { id: 'drop', from: [10, 4, 2], to: [12, 0, 2], oneWay: true },  // down only
] });
engine.characters.findPath(a, b, path => {});  // path: [{ x, y, z }, { x, y, z, link: { id: 'gap', from, to } }, { x, y, z }...]: the leg after a point with link is the crossing
```
- Put each end on or near walkable ground: within `radius` sideways (default the agent radius + 3 cells, enough for a point at a ledge or a ladder just off it) and within `maxClimb` in height. A `y` left out is the ground there.
- Each end then moves onto the mesh, where walkers step on and land: the mesh stops about the agent radius short of every edge, so a ladder at a deck's side or hatch ends 0.6 to 0.8 m in from the edge. `engine.nav.links` and `crossing.to` give those places. The straight line cuts the deck's edge: a ladder that must look straight uses `linkPose` (below) to climb first and step in last.
- A link reaches at most the neighbouring tile, counted where its ends meet the mesh: two platforms up to `tileSize` x `cellSize` meters (9.6 m by default) minus a little on each side. An end that attaches nowhere gets the `nav-link` warning at the build; no path uses that link.
- An obstacle on an end cuts the link until the obstacle goes. Elsewhere, rebuilt tiles keep their links. Links are fixed at `nav()`: none can be added at run time.

The engine moves the walker and says when; the look and duration are yours (no default animation: the body keeps its last state). NPCs, `character.walkTo` and crowd NPCs all cross this way.
```js
engine.events.on('link:enter', ({ character, crossing }) => {  // crossing: { link, from, to, seconds, time }
  if (crossing.link === 'gap') { crossing.seconds = 0.7; character.playAction('jump'); }
});
engine.events.on('link:exit', ({ id, crossing }) => console.log(id, 'crossed', crossing.link));
engine.characters.linkPose = (t, position) => { position.y += Math.sin(t * Math.PI) * 1.2; };  // t 0-1: bend the straight line into a hop
engine.characters.linkPose = (t, position, { from: a, to: b }) => {  // or through a hatch: up the opening, then the step onto the deck; coming down, the step first
  const up = b.y > a.y, side = up ? Math.max(0, t - 0.85) / 0.15 : Math.min(1, t / 0.15), rise = up ? Math.min(1, t / 0.85) : Math.max(0, t - 0.15) / 0.85;
  position.set(a.x + (b.x - a.x) * side, a.y + (b.y - a.y) * rise, a.z + (b.z - a.z) * side);
};
```
- During a crossing the walker has no gravity or collision; its talk, goal and behavior wait. `npc.placeAt` ends it (`link:exit` still comes). A control holder above the walker (a cutscene, a ragdoll, a `walkTo` on an NPC) does not wait: the walker lands at the far end at once, with `link:exit`. A walker with no speed (a `move.speed` mod of 0) also lands at once, unless `link:enter` sets `seconds`.
- An NPC's crossing is saved (`rec.nav.link`). After a load it goes on from the same spot: `link:enter` is not sent again (a clip started there does not restart); `linkPose` and `link:exit` work as before. An NPC out of range mid-crossing lands at the far end at once, with `character: null` in `link:exit`. A `walkTo` is not saved: its crossing ends with the walk, and `walk.remove()` lands the character at the far end.
- `linkPose` must depend only on its arguments, or a loaded crossing jumps. The game cannot hold a walker on a link until a clip ends: give `seconds` the clip's length.
- With `crowd: true` the crowd takes a link about 1 m short of its end, so the NPC walks the rest and crosses from the end like any walker; the agent is pulled back to the NPC after the crossing, and only the character's own crossing counts. Recast does not say which link an agent took, so the nearest link end is used: keep the ends of two links apart. Recast times a traversal by x, z distance, so ends closer than speed / 30 m (a ladder straight up through a solid deck) are over before the NPC sees them: not for crowd NPCs. Through an opening the ends are far enough apart.
- A link has no queue. Walkers on it share the line and pass through each other, up and down at once, and other agents do not avoid them; six crowd NPCs through one hatch never jammed. Taking turns is the game's.
- A walker is not done while a link is left on its path, however close the goal is in x, z, so a goal at the top of a ladder is reached at the top. An NPC standing within `arriveDistance` of such a goal with no path yet, or one steered by the crowd, still stops at the foot: give the goal a place away from the ladder.
- Paths choose a link by its length, like walking: there is no extra cost for a jump. Start and goal heights still come from `engine.ground.height`, so a path from under a deck starts on top of it.

## Fences and rivers (collision)
Walls and water that are not meshes: `engine.colliders.add({ shape: 'segment', position: a, to: b, thickness })` is a thin wall along a line; `add({ shape: 'field', fn })` marks ground impassable where `fn(x, z)` is true. Both return `{ remove() }` and are free when unused.

```js
// A river along x 5..9 with a bridge at z -1..1: the bridge is just a hole in the blocked function
engine.colliders.add({ shape: 'field', fn: (x, z) => x > 5 && x < 9 && !(z > -1 && z < 1), bounds: { minX: 5, maxX: 9, minZ: -50, maxZ: 50 } });
// A fence with a gate: two segments, the gap between them is the gate
engine.colliders.add({ shape: 'segment', position: [-18, 0, -12], to: [-18, 0, -4] });
engine.colliders.add({ shape: 'segment', position: [-18, 0, 0], to: [-18, 0, 12], thickness: 0.4 });
```

Walkers stop at the edge and slide along it; `colliders.walkable()` and A* pathing, sync and async, see both. `fn` must be pure and deterministic (no clock, no random). Async paths cannot send a function to the worker, so `fn` is sampled into the 1 m ground raster (re-sampled when a field is added or removed): give `bounds`, or every requested tile is sampled in full. Navmesh mode (`nav()` installed) does not see `colliders.add({ shape: 'field', fn })`; use `colliders.add({ shape: 'segment', position: a, to: b, thickness })` for a boundary or bake the river into the mesh there.

## Gates some characters pass: collider layers
A collider with a `layer` stops every mover but those whose `passes` names it (a pen, a members' door). Walking, paths and the navmesh obey it.

```js fragment
engine.colliders.add({ shape: 'box', position: gate, size: [4, 6, 0.6], layer: 'gate' }); // any add*
engine.characters.npcs.add({ id: 'pig', name: 'Pig', passes: ['gate'] }); // or players.add, findPath
```

Content: `collide: { layer: 'gate' }` on a prop or template; a Blender level: custom property `layer` on a `col_` / `collider` object or its parent.

`character.passes` may be rewritten. Each layer list gets a navmesh, like a size (section 5). Rigid bodies, `lineClear`, the camera and `nav({ crowd: true })` NPCs ignore layers.

## Line of sight, stealth vision cones and straight-line checks: colliders.lineClear
`engine.colliders.lineClear(a, b, { radius })`: is anything solid between a and b (3D segment; the wall test of a guard's vision cone, the cone being your own angle check)? Boxes, circles, trees and tilted solids, with heights (a 1 m wall does not block a line 3 m up); not terrain, not `field` ground. Eye heights go in `a` / `b`; `radius` fattens the line (the character radius: can I walk straight there).
```js fragment
const sees = engine.colliders.lineClear([guard.x, 1.6, guard.z], [player.x, 1.6, player.z]);  // true = clear view
const straight = engine.colliders.lineClear(me.position, goal, { radius: engine.control.movement.radius });
```
The A* fallback smooths paths with the same idea: it samples each shortcut at most one character radius apart (so a thin fence cannot be skipped), starts from the character's real position, and its cell size follows `radius` (1-2 m) unless you pass `step`.
