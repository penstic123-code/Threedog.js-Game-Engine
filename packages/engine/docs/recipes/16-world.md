# World: records, streaming, the grid

> **Covers:** world records: things that are saved, grow and change while far away; stream sources: what is loaded around which point (teleport, far camera); grid placement: cells, layers per cell, preview, baked vs changing state; tile maps made in Tiled (§13): drawn, solid, saved by cell.
> **Use when:** an object must live on outside the view or across levels. Or: the camera or the player jumps far away. Or: towers, furniture, buildings or crops on cells.
> **Shortest:** `engine.world.add({ id, kind, position })`. Or: `await engine.stream.teleport([x, y, z])`. Or: `engine.grids.add('board', { cell: 1, size: [16, 12] })`. Or: `await engine.grids.loadTiled('level', '/levels/level1.tmj')` (a tile map from Tiled).
> **Sections:** 1 Three steps: data, picture, change · 2 How to change data · 3 Example: a crop grows on the · 4 Data written in content: `initial` · 5 One object from start to end: · 6 Example: something that wanders · 7 Near, far, camera, player: a huge · 8 Time and ordering rules (nothing lost, · 9 Querying nearby things · 10 zone and data limits · 11 Stream sources: what is loaded where · 12 Grid placement: towers, furniture, buildings, crops · 13 Grids and items · 14 Place, pick up, move: always ops · 15 Layers: per-cell state (soil, creep, paint) · 16 Preview · Materials · 17 Baked data vs state the player · 18 Verify · 21 Procedural architecture: 3D WFC, modular buildings, dungeons and roads (@threedog/arch)

Requires `world()` (part of `openWorld()`) and the streaming service; in Native enable `streaming: true` in `runGame` options before installing it. For example, `await runGame({ streaming: true }, engine => { engine.use(world()); });`. The examples also need any services required by their additional modules; they use `interactions({ ...presets.interactions.nearest })` and `inventory()`. API: `../api/world.md`.

Anything that must remember its state, survive level changes and keep changing while far away (chests, NPCs, crops, the player itself) is one **plain data
record** in `engine.world`: a stable id, a kind, a position, plus your own fields. The model is only how it looks when near; unloading tears down the model,
never the data; a save stores only data; far away the data is still simulated. A decorative rock is a props entry (recipe 20); many copies of one interactive
object are a content template with instances (recipe 04-templates.md), whose records hold only the instance state.

## 1. Persistent world and offscreen NPC simulation

In a living world, villagers keep working when the player is far away. Use `engine.world` to simulate distant NPCs.
Enable `streaming: true` in Native and install `engine.use(world())`. Keep the job, destination and cargo on the record.
Use `simulate.near` for frequent updates and `simulate.far` for elapsed time between distant updates. The near callback alone stops at the simulation radius.
Put the visible character in `present`. Loading scenery with `engine.stream` alone gives it no job or memory.

```js
const W = engine.world;
W.add({ id: 'zombie_1', kind: 'zombie', position: [10, 0, -4], hp: 10 });  // fields must be plain values; without an id one is numbered automatically (saved)
W.define('zombie', { present: {
  build: rec => new THREE.Mesh(zombieGeo, zombieMat),  // required: built when the camera is near (may be async); world adds it to the scene at rec.position
  update: (rec, obj, dt) => { obj.visible = rec.hp > 0; },  // optional: called every frame for records that have a model; change the picture from the data
  dispose: (rec, obj) => engine.remove(obj),  // optional: first argument is the data, second the model; this is the default
  show: rec => rec.hp > 0,  // optional: false = this record has no model right now (picked up, waiting to respawn)
  distance: 40,  // optional: how near to build the model (meters or a function); default world.radius (60). Content props and templates are built by how big they look instead (see below)
  // optional mid-distance layer: a cheap stand-in past the model out to its radius (default: as far as the camera's far plane), picture only, never saved
  standIn: { build: rec => new THREE.Mesh(blobGeo, zombieMat), radius: 400 },
} });
W.define('zombie', { simulate: {
  near: (rec, dt, obj) => { W.move(rec.id, { x: rec.position.x + dt, z: rec.position.z }); },  // near the player: every fixed step; obj may not be built yet (null), gameplay must not depend on it
  far: (rec, dt) => { rec.hp = Math.min(10, rec.hp + dt * 0.1); },  // far away: once every farEvery seconds; dt is accumulated seconds (it can catch up a long time at once)
} });
```
- If `build` throws, fails, or returns something that is not an object, the error is reported once and does not block the loading screen
  (`world.ready`); it retries when you walk away and come back.
- `show` is re-evaluated when `world.set` changes data of that kind. Calling `present` again for the same kind tears down old models with the old
  dispose and rebuilds them with the new one.
- Per-frame picture work (animation, particles) goes in `present.update`, which runs after world placed the model, so motion written there stays: `update: (rec, obj, dt) => { obj.getObjectByName('legL').rotation.x = Math.sin(rec.walk * 9) * 0.5;
  obj.position.x += rec.stagger * 0.1; }` (a leg swing, a stagger offset). Moving the model from anywhere else is put back next frame, with a warning.
- world places only the position of a model your `build` returns: apply `rec.rot` / `rec.scale` yourself (your units, on the root or a child),
  and again in `update` to follow later writes. Content props and templates turn and size theirs.

## 2. How to change data
- Discrete changes (open a chest, switch growth stage, get picked up, change direction) use `W.set(id, { opened: true })`: it emits `world:change` and
  re-evaluates `show`. Don't `set` every step. id / kind cannot be changed (to change the kind, remove then add).
- Things that change every step (position, timers, pathfinding state) are changed directly on the rec's fields inside simulate, and position with
  `W.move`: no event, cheap.
- Both ways are saved. `move` emits no event: a picture that follows position compares in `update`.
- `W.add` returns a handle `{ id, get(), set(patch), remove() }`; `W.define(kind, { present, simulate })` says how a kind looks and changes. Don't hold a rec: a load replaces it. Keep the handle or id.
- Position forms: Vector3 / object / `[x, y, z]` / `{ x, z }` (a missing y keeps the old one). NaN or an array with only two numbers
  throws, writes nothing.

## 3. Example: a crop grows on the calendar, press E to harvest when ripe
The key idea: **record `plantedAt = time.now('calendar')` and compute growth = now - planted time** instead of accumulating every step: right after walking away, a save load or `engine.dev.step(60)`, with no simulate.
```js
import { THREE } from 'threedog';
import { presets } from '@threedog/kits/presets';

const GROW = 120;  // ripe after 120 calendar seconds (the unit of time.now('calendar'))
const growth = rec => Math.min(1, (engine.time.now('calendar') - rec.plantedAt) / GROW);  // 0..1
const geo = new THREE.ConeGeometry(0.25, 0.8, 6);

engine.world.define('crop', {
  parts: { interact: { label: 'Harvest', radius: 2, enabled: rec => growth(rec) >= 1, onUse: rec => harvest(rec) } },  // only when ripe
  present: {
  build(rec) {
    const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0x6aa84f }));
    m.castShadow = true;
    return m;
  },
  update(rec, obj) {  // grows bigger, changes color when ripe
    const g = growth(rec);
    obj.scale.setScalar(0.3 + 0.7 * g);
    obj.material.color.setHex(g >= 1 ? 0xe8a33d : 0x6aa84f);
  },
  dispose(rec, obj) { engine.remove(obj); },
} });

function harvest(rec) {
  engine.inventory.of().change('carrot', 2);
  engine.world.remove(rec.id);  // delete the data after harvesting (the model goes with it). To "grow back after a while": world.set(rec.id, { plantedAt: engine.time.now('calendar') }); to hide temporarily: return false from show
}

// the player plants one: an op, because saved state changes only in a fixed step or an op (recipe 03 §6); a key, a button or a test runs it
engine.ops.define('crop.plant', {
  desc: 'Plant a crop on the ground',
  args: { x: 'number', z: 'number' },
  run(e, { x, z }) { return e.world.add({ kind: 'crop', position: { x, y: e.ground.height(x, z), z }, plantedAt: e.time.now('calendar') })?.id; },
});
```
The same "store when, derive the rest" pattern fits any timed thing: an enemy camp that respawns (`clearedAt`), a turret or machine cooldown
(`usedAt`), a door that shuts again (`openedAt`):
`const ready = rec => engine.time.now('calendar') - rec.usedAt >= rec.cooldown;   // no per-step counter, correct after skip and load`
Test: `engine.ops.run('crop.plant', { x: 2, z: 2 })` -> `engine.dev.step(130)` (130 real seconds, 130 calendar seconds at `time.rate` 1) -> the player walks next to it -> `engine.ops.run('interaction.use')` ->
`engine.inventory.of().count('carrot')`.

## 4. Data written in content: `initial`
Things that exist from the start (3 crops already in the field, chests on the map) are written in `content/props.js`, one entry with a stable id each (a loop in the file is fine); the content loader adds them with `{ initial: true }`, which game code never passes (`npm run check` errors on it). **A
save records only their changes and deletions**: if the content changes (one more crop is placed), an old save shows it too; a deleted one stays gone
after loading, and a deleted field is "no such field" after loading; it does not matter whether `content.load` runs before or after loading the save.
```js fragment
// content/props.js
export default [0, 2, 4].map(x => ({ id: `crop-start-${x}`, template: 'crop', x, z: 0, plantedAt: 0 }));
```
Seeded placement is a loop inside `props.js` (a small pure generator written in the file, same output every start, ids from the index); places that need the engine (flat ground found at start) stay in code and come in through `content.load(data, { places })` (recipe 04); `engine.random.seeded(seed)` is independent of the saved `engine.random`.
Each entry gets a source line (`engine.world.origin(id).definedAt` in dev builds) and a new game stays equal to the content.
Gameplay randomness (drops, wander turns) still uses `engine.random` (saved; after loading it continues the same sequence). Records
generated at runtime (planted by the player, spawned) are saved whole; `add(def, { save: false })` is not saved (temporary things). The rules are
described at the top of `modules/world/persist.js`.
World models are in the thing registry too (`engine.thing(id)` answers with the record, saved `'record'`): do not move them from code. Change the
record (`ops.run('thing.set', { id, position })`, `world.set` / `world.move`) and the model follows; dev reports code that moves a `positionFrom: 'record'` model, and
`engine.add` of a model throws (recipe 04).

## 5. One object from start to end: who owns what
Four questions meet in every object: where its state lives, when it may change, who owns each part, what a save keeps. Here one chest answers all four; a door,
a switch or a parked vehicle goes the same way. It is a flat content entry (recipe 04 §9 and §8) with the `chest` template and `chest.toggle` op of recipe 04 §8:
`content/places.js`:
```js
export default { yard: { x: 12, z: -6 } };
```
`content/props.js`:
```js
export default [{ id: 'yard-chest', template: 'chest', place: 'yard', x: 1 }];
```

| Step | What happens | Who owns what | What a save keeps |
|---|---|---|---|
| Creation | `content.load` makes the record `yard-chest` from the entry and the template's `state` | The content files own the definition and the starting position; `engine.world` owns the record | Nothing: the record equals the content |
| Near | The model is built at the record's position | The record owns position and `opened`; the model only shows them. Geometry and materials belong to `engine.assets`, shared by every chest | Nothing: models are not saved |
| Interaction | Using it runs the op: `e.world.set(id, { opened: true })` | Only an op or a fixed step changes the record; `animate` reads it. Nothing writes to the model | `opened: true`, the one changed field |
| Leaving the area | The model is torn down; the record stays, and `simulate.far` still runs if the kind has it | The world still owns the record; there is nothing to clean up. The shared model data outlives this copy | The same |
| Loading a save | The record becomes a new object with the saved change on top of today's content; the model is built again when near | Code keeps the id and calls `W.get(id)`: a rec or a model held from before is stale | The same; a place moved since the save moves the chest too |
| Removal | An op calls `e.world.remove(id)`; the model goes with the record | The record is gone. The shared model data stays until nothing uses it and `assets.trim()` runs (a level change does) | The deletion: the chest stays gone after loading, while a new game has it again |

The one habit that follows: hold `'yard-chest'`, never the record or the model, across any of these steps.

**Static content keeps its matrices.** What the engine places as static content (stream builds, `engine.gen` cells, level files: the roots it adds with owner `stream` or `level`) has `matrixAutoUpdate = false` on the root and every part, and the engine's scene keeps its own matrix too: three then skips composing and multiplying those matrices on every render, which on a 31k-mesh streamed town took the frame median from 54 to 42 ms. It is the engine's (`thing.set` refuses it): change it at its source (the build, the generator, the level file); a part written directly (`mesh.position.x = 3`) does not move, and in dev the engine names it once (`static-moved`). Your own objects (`engine.add`) compose as usual, and `thing.set` on them also redraws what follows the static world (the GI cover) where the object was and where it is. A part that moves on its own (a turning sign, a door), mark `userData.static = false` before it is added (it and everything under it compose as usual); a root with clips (`root.animations`), skinned meshes and bones are left as they are. World record models are not static content: world places them every frame and their `present` update moves parts. Matrices set by hand on your own objects (`matrixAutoUpdate = false`) follow three's rule: after writing `matrix`, call the object's updateMatrix() or set matrixWorldNeedsUpdate to true; adding an object to the scene flags it once.

## 6. Example: something that wanders
For enemies that chase the player / wandering NPCs there is the ready-made `engine.characters.npcs.behavior(name, { near, far })` + `engine.characters.npcs.avoid` (mutual
avoidance), recipe 09; below is the pure world version.
```js
engine.world.define('chicken', { present: { build: rec => makeChicken() } });
engine.world.define('chicken', { simulate: {
  near: (rec, dt) => wander(rec, dt),  // near: a small step every fixed step
  far:  (rec, dt) => wander(rec, dt),  // far: catch up once every farEvery seconds
  farEvery: 2,
} });
function wander(rec, dt) {
  const a = rec.heading ?? 0;
  engine.world.move(rec.id, { x: rec.position.x + Math.sin(a) * 1.2 * dt, z: rec.position.z + Math.cos(a) * 1.2 * dt });
  if (engine.random.chance(0.01)) engine.world.set(rec.id, { heading: engine.random.range(0, Math.PI * 2) });
}
```

## 7. Near, far, camera, player: a huge map that loads as you walk, a town generated per cell from code
For a persistent world, define how distant NPCs keep working in `simulate.far` (§1). Model visibility and the simulation radius have separate controls.

- **Near / far follows the sources with `simulate: true`**: every player's body, so a cutscene or photo camera far away does not change what is simulated near. A player with no body (strategy view) is simulated at its camera's focus. Another center, such as a base: `engine.stream.addSource(baseObject, { simulate: true, physics: false })`, `.remove()` ends it. A record near several centers is simulated once.
- **The player is a record too**: the id and kind of a character body made by `players.add` are both `'player'` by default; position, facing, motion state (vx, vz, vy, facing,
  grounded...) and which vehicle it is on (vehicle) live in the record and are saved, and it is never torn down by walking away. Only the character's
  mover changes the position and then writes it back to the record. `world.move`, `world.set` and `thing.set` on a live character (the player, an NPC with
  a model) are its `placeAt`: it goes there, standing on what is there, and the record says where it stands. A seated rider gets out to go there; undo of that `thing.set`
  seats it again, and answers `ownerRefuses` with the reason if the seat is gone or taken or it sits elsewhere. A ragdoll goes there whole and at rest, still limp. `rot` and `scale` on its record (`world.set`, `thing.set` `rotation` / `scale`) go to the character too: `rot` is its
  facing, kept in its motion (written with no model, it waits for the model), `scale` sizes `root` and stays on the record, so a rebuild and a load keep it. It
  is the picture: radius and height stay. A tilt about x or z, or a turn while seated (the seat turns its rider), is refused by name. On load the player is
  put back from the record.
- **Models are built around the stream sources** (`16-world.md`): the players' bodies and each player's live camera (its focus, with `cover` = the ground in view, so a camera 200 m up still shows the NPCs under it). Built inside the radius of any source, torn down beyond 1.25x of all of them, with an error of at most 8 meters; at
  the builds are `engine.jobs` steps (nearest first, in the one per-frame budget shared with stream entries; an async result gets a step of its own), torn-down
  ones go in release jobs, and `ready` waits until all are built. A model is attached without waiting for its new materials to compile (a model is gameplay:
  when it exists follows steps, never the GPU), so one `engine.dev.step` builds them all. `world.refresh()` builds on the spot: a sync build is in `view(id)`
  right after it; an async one once `world.whenReady` resolves (on a halted engine it runs the queue itself). Tearing a model down never touches its record.
- `positionFrom: 'view'` (the model moves itself, for example an NPC driven by the character mover): near simulation builds the model on the spot and
  copies the model position back to the data at the end of every fixed step; when not simulated near, the data decides and the model follows the data.
  A write to the record (`world.move`, `world.set`, `thing.set`, or `rec.position` itself, seen at the end of the step) moves the model, and a rigid body on
  that model goes along at rest, however the body was made. `rot` and `scale` on a template with a `body` build a new body where the record stands; with your
  own `present` and `positionFrom: 'view'` they are your fields, so read them there.
  A model moved by a physics body saves its position, not solver state: after a load resting bodies settle again (~0.01 mm apart), so exact replays should not depend on physics props.
- **Hits without a model (`present({ shape })`)**: `shape: { at: rec => ({ object, matrix }) | null, reach: rec => meters | null }` lets rays hit a record
  whose model is not built (far, past the build radius): `object`'s root stands at `matrix`, its children keep their own matrices, and `reach` bounds how far
  that reaches from the record (null: not known yet). The default `engine.rays.cast` hits it with `hit.record` and `hit.thing.id` naming the record (`hit.object`
  is null). Content's props and templates give it, at the same placement the built model gets, so the hit point does not change when the model loads; a
  template with a `body`, or `static: false`, has none. The model's prototype must be built: a cast just after a load may miss once while it builds.
- Radius: `present.distance` (meters or a function; how far a model is built) and `simulate.radius` (how far it is simulated near) are separate: without them both follow `world.radius` (default 60). Content props and templates are built by how big their model looks (`loadDistance`), whatever `world.radius` is; the near simulation never reads the build distance.
- **Mid distance (`present({ standIn })`)**: past the model a stand-in (`build(rec)` → a cheap object, sync; `update`, `dispose`, `radius`; `dispose(rec, obj)` gets the record as it was built when a load has dropped it, and a dispose that throws still has its object taken out of the scene) is drawn out to `standIn.radius`, never past the far
  plane, so a thing seen across open ground does not pop into being at the build radius while the simulation radius stays small. Which one shows goes by distance from the
  render camera on the reference lens (`viewDistance`: a zoom lens reaches farther), never the player: the model within the present's distance as the camera sees it, the
  stand-in beyond. In split screen a record goes by the camera that sees it nearest, so a player standing next to an NPC sees its model whatever the other view
  shows. Both edges fade with the vegetation dither (`render/fx/lodFade.tsl.js`, by distance, not time; patched into copies of your materials, and each mesh gets
  its own material back when torn down, so a material you share elsewhere is never changed), and a model kept by the stream but seen far off is hidden (batch
  layer, rays still hit it) behind its stand-in. `world.standIn(id)` reads the current one. NPCs have one built in: a capsule in the body colour out to 720 m, gliding between far-simulation steps (its `update`; picture only).
- **Far version of a named model (`present({ standIn: { model } })`)**: for records that stay where they are (`positionFrom: 'record'`), the far level of a model stands in for the full one: `model: rec => name | null` (null: none), `place(rec, out)` where the full model stands (default: the record's position). It switches at the table's near distance (160 m by default; `describe().stream.standIns` shows the counts), and the full model is built only out to that look. The engine writes every such record into its far-version member table (internal; grid cells, updated as records move, hide or leave their zone); nothing is drawn from it until a module claims the table, and hlod does, merging one proxy per cell. `describe().stream.standIns.unclaimed` counts the entries no one draws. Content props that stay where they are get this by default.

### Procedural cells (`engine.gen`)
`engine.gen` runs generator kinds per cell and keys every result by what it read, so a change regenerates only the instances it reaches. A kind is a pure module in `picture/gen/` (a file there with no kind as its default export is a helper the kinds import):
```js fragment
// picture/gen/district.js: imports no engine runtime and no three.js (it runs in a worker); helpers from 'threedog/gen-pure' and your own files are fine
export default {
  name: 'district',
  cell: 128,                                          // 128 m cells; leave it out for one global instance
  inputs: { layout: 'townLayout', ground: { from: 'terrain', reach: 8 } },
  params: { lotWidth: 9 },
  run(ctx) {                                          // ctx.cell { cx, cz, x0, z0, x1, z1 }, ctx.in, ctx.params, ctx.lod, ctx.rng(), ctx.rngFor(id)
    const r = ctx.rngFor('lot0');                     // one stream per stable id: removing a lot does not shift the others
    return { lots: Float32Array.of(ctx.cell.x0 + r() * 128, ctx.in.ground.height(ctx.cell.x0, ctx.cell.z0)) };
  },
};
```
```js fragment
import gens from 'virtual:threedog-gen';             // every picture/gen/*.js, bundled into the gen worker too
engine.use(terrain({ ... }), gen({ seed: 7 }));
engine.gen.add(gens);                                // or one kind: engine.gen.add(gens.district)
const district = await engine.gen.get('district', [2, -1]);   // cell index, not meters
```
- **Key.** hash(kind, code hash, params, seed, cell, lod, the output hash of every input). An upstream kind whose code changed but whose output did not leaves its downstream alone (early cutoff). The code hash covers the module file and the project files it imports. The terrain counts as its config (your height function's source, a height map's pixels) plus the edits within `reach`.
- **Rules for `run`.** Read only `ctx`: no `Math.random`, `Date`, `performance.now` or globals (`threedog check` rule R84 scans the modules `virtual:threedog-gen` lists). Return plain objects and typed arrays; build three.js objects on the main thread. A kind imports no `three` and no engine runtime (the `threedog` entry or its files; `threedog/gen-pure` is fine), rule R84 flags both. Stable ids and yes / no choices come from integers, `ctx.rng` and inputs, not from a `Math.sin` threshold (another JS engine may round it the other way): rule R85 flags a comparison, `Math.floor` / `round` / `ceil` / `trunc` or `**` / `Math.pow/exp/log/sin...` result in gen code (a harmless one carries `// float-ok: why`; it follows one `const` only).
- **Files and models as inputs.** `inputs: { tex: { file: 'textures/a.png' } }` (a path under the site root, no `..`) reads a file: `ctx.in.tex` is `{ file, hash, bytes }` (an `ArrayBuffer`, read only when the instance really runs, async: `getNow` refuses it). The file's content hash enters the key of the kinds that list it and of no other, so swapping one texture runs only the instances that read it again (their output, if it comes out the same, stops the change there). The hash is the dev server's (`POST /__threedog/cache/file`), in a release the one in `keys.json` `files` (the build lists the `file: '<literal>'` paths written in a kind's source; a path built at run time is not listed: the page fetches the whole file at the first key and hashes the bytes itself, so write the path as a literal where you can). In dev the vite plugin and the native `--dev` watcher watch the listed files and call `engine.gen.filesChanged()` when one's content really changed; a file whose path is built at run time is not watched, call `engine.gen.filesChanged()` yourself after it changed (the hashes are asked again; loaded cells of the kinds that read a file or model are made again). `{ model: 'name' }` keys on a part model the way a stand-in does (builder source, params, palette, file hash): `ctx.in.x` is `{ model, key }`.
- **Threads.** Generation runs on the `gen` lane of `engine.threads` (the one worker budget); with no worker the same code runs on the main thread. `await engine.gen.verify('district')` runs one instance on both and compares the hashes.
- **A long `run` is a generator.** `*run(ctx) { for (const lot of lots) { yield; ... } }`: with no worker each `yield` ends one `engine.jobs` step (so a 15 ms cell is a few dozen steps well under the frame, not one long one; a step over half a frame warns in dev), and a worker runs it through at once. Both give the same output. `engine.gen.getNow(kind, cell)` runs a whole chain here and now, without yielding (what a house's collision circles use when the worker is late).
- **The cache (dev).** Under `npm run dev` every instance is recorded in the action table `key -> { outHash, bytes, ms }` (`.threedog/cache/actions.json`, a few dozen bytes each) and an output that took `engine.assets.store.cacheMinMs` (20 ms) or more is also kept as a file `<outHash>.bin` (typed arrays read back as views, no copy). A second start of the same world finds each key in the table and reads the file instead of running the generator; the key of a far cell is worked out from the table alone, no upstream output is read or made. Two cells with the same output share one file. Lookup order: memory, dev cache, generate. A release (a build, no dev server) uses the player-machine cache instead (next item); a plain vite server without the plugin has none. Code-made models of `engine.assets` use the same store (`engine.assets.store`). Measured on the example town (real dev server): the first ring's 9 cells are in the scene 0.55–1.2 s after start cold and about 0.35 s the second time with no generator run; most cells make faster than the default `cacheMinMs`, so only the action table is kept for them unless you lower `engine.assets.store.cacheMinMs`.
- **Visible kinds (`show`).** A kind with a `cell` and `show: {}` is drawn: the module follows every `engine.stream` source and keeps the cells within the terrain's view distance (`show: { distance }` sets another, in metres) in the scene, with the same ring, queue order and frustum test as terrain chunks. The output names what to draw:
  ```js fragment
  const out = {
    shell: { position, normal, color, index, material: 'plaster' },   // one mesh (typed arrays); material is a name in engine.gen.materials, else neutral gray with the vertex colours
    parts: [{ model: 'townWindow', m: Float32Array.from(matrices) }], // a model name of engine.assets (or [name, ...params]) and 16 floats per copy (world matrix, column-major)
    colliders: Float32Array.of(x, z, radius),                          // circles that block walking (engine.ground.forEachCollider), solid at the tick the chunk's ring sets, like tree colliders
  };
  ```
  Parts are the shared prototypes of `engine.assets` (code-made or files), so a window made by a different generator is swapped in place and no cell is rebuilt; copies of one model in a cell become instanced draws through `engine.gfx.batching`. The chunk's culling sphere is that of what was made, not of the cell, so a roof that overhangs the cell edge stays drawn. `engine.use(gen())` after the terrain; the loading screen waits for the first ring around each source.
  ```js fragment
  engine.gen.materials.plaster = () => new THREE.MeshStandardMaterial({ vertexColors: true });   // a material or a function making one, by name
  ```
  Main-thread work is only wrapping the output into a `BufferGeometry` and cloning parts, both `engine.jobs` steps; with no worker (`threads: false`) each instance run is jobs steps too (one per `yield`, one when the kind does not yield), nearest cell first. Collision takes effect at a tick fixed by the ring, and a cell whose output has not come back by then is made on the main thread at that tick (`getNow`), so what blocks walking never depends on how fast a worker was. `ctx.lod` (0 by default) is for the generator to drop detail; `await engine.gen.get(kind, cell, { lod: 2 })` reads a coarser level, each level its own instance. `examples/procedural-town` is a 1 km² town (its generators are `examples/procedural-town/picture/gen/`; the engine package scans `examples/*/picture/gen` besides `picture/gen`): `townLayout.js` → `district.js` → `buildings.js`.
- **Gameplay entities and saves.** A visible kind may also return `entities: [{ anchor, kind, position: [x, y, z], ...fields }]` (doors, chests, beds, fences that can be cut). They become initial records of `engine.world` (the same kind of record `content/props.js` adds: a save keeps only what play changed), registered in `engine.jobs` steps when the cell loads, with the id `<generator kind>:<cx>,<cz>:<anchor>` (`buildings:3,-2:door_40_-8`). The id is what ties a saved change to a thing, so the anchor must not be an array index (one more house in front shifts it): use a position rounded to a whole number or a name the generator gives, from integer maths, `ctx.rng` and the upstream outputs; a threshold on `Math.sin` / `Math.pow` can flip in the last digit between browsers and turn a saved change into an orphan. When the cell unloads, its records that play did not change are let go (`world.release`, no removal recorded) and a changed one stays, saved as a change; when the generator or an override changes a thing, the live record takes the new content for every field play did not touch (`world.rebase`). A saved change whose cell ran without making its id is an orphan (one dev warning, listed in `engine.describe().scene.orphans`): it stays in the save and reattaches when the generator makes the id again; before the cell ran it is not reported. A per-id `engine.mod` entry on a generated id stays while its cell is unloaded and is saved; when the cell runs without making that id the entry is dropped (unlike a saved change it holds no play the designer must see, and kept it would ride along in every save). Needs `world()` (or `openWorld`).
- **Far stand-ins (`engine: 'proxy'`).** A cell's far version is a kind too, one the engine runs: `export default { name: 'cellProxy', cell: 64, inputs: { b: { from: 'buildings', lod: 2 } }, engine: 'proxy', show: { far: true } }` (no `run`, no `show.distance`). It reads the cell's input at `ctx.lod 2`, so a generator reads `ctx.lod` and leaves out windows, doors and chimneys there (`ctx.lod >= 2`: the shell alone, wall colours kept; each level is its own cached instance). The engine merges that output (the shells and every copy of every part model, one mesh per material, `mergeCommon`, no simplification) in `engine.jobs` steps on the main thread, and the result is cached like any output, so a second start merges nothing. The key has the keys of the part models it merged (the part's generator source, params, palette) besides the input's output hash: a changed window generator makes the stand-ins again and runs no house. The table loads out to `engine.stream`'s view range and the full kind it reads only out to `stream.standReach()`; `modules/hlod` draws the stand-ins (install `hlod()`), and switches at the stream's stand-in distance (`near`, 160 m). The stand-in stays until the full cell is ready. Without `hlod()` nothing draws them.
- **Designer overrides (`content/gen.js`).** `export default [{ id: 'buildings:3,-2:lot_40_-8', set: { floors: 5 } }, { id: 'buildings:3,-2:door_40_-8', remove: true }]`: data in git, loaded with the rest of the content (`engine.gen.override(list)` does the same in code). The generator opts in with `ctx.apply(anchor, def)`: it returns `def` as it is, `null` for a removed thing, or `def` with the `set` fields on top (arrays replaced whole). An override is part of the key of the one instance its id names, so only that instance runs again.
- **Hot swap (dev).** Saving a generator file, or a project file it imports, does not reload the page: the dev server sends the rebuilt `virtual:threedog-gen`, the page and the gen worker load it, and what is loaded is made up to date. Only instances whose key changed run (the changed kind in every loaded cell; what reads it only when its inputs came out different, so an edit that leaves the bytes the same stops there); each visible cell whose output hash changed gets a new group built beside the old one and swapped in one `engine.jobs` step, a cell whose output is the same keeps its meshes. A part model's generator (the window) is not a cell input: no cell runs and `assetHot` swaps the copies. `engine.gen.add(module)` of a kind that already exists does the same by hand (its `swap` promise resolves with the record); `describe().gen.lastSwap` says what the last swap did: `{ kinds, dirty, ms, runs, hits, cutoff, chunks: { kind: { swapped, same, outputsMs, ms, mountMs } } }`. Measured (16 cores, 49 visible cells, 97 loaded, ~14 000 parts visible): generation of every loaded cell 65–260 ms, the main-thread mount of the new groups 1.7 s of CPU in all, which `engine.jobs` spends at its per-frame budget, so the wall time is that over the frame share (12–14 s at the 16 fps this headless Chromium gives with that many instances, near cells first); a part generator swap over 37 loaded cells 66 ms. A file both a kind and the page import is not swapped for the page. Limits: a cell's collision circles change at the swap, not at a fixed tick.
- **On the native host.** `virtual:threedog-gen` resolves there too: the native host's module hook builds the same source the vite plugin does (one shared function, so the code hashes are the same), from the `picture/gen` of the game folder, and the gen lane runs in `worker_threads` like in a browser. Hot swap works there too: a game started with `--dev` watches its folder, and when a kind or a project file one of them imports changes (a new code hash, the vite plugin's rule) the native host's hot reload (NativeHot) loads the kinds again under a new version of the virtual module's url and swaps them on the main thread and in the gen worker, the way the dev server does in a browser.
- **The cache on the player's machine (release).** With no dev server, `host.cacheStore` (browser: Cache Storage; native: files beside the saves) holds the same two tables: the action table as small shards and each output as `o<outHash>`, under a byte cap (default 1 GB, `engine.assets.store.cacheBytes`, set before the first read) with least-recently-used eviction of the outputs (the action shards are never evicted: without them the outputs cannot be found; reads move the order and save the index at most every 30 s) (`core/gen/localCache.js`; `describe().gen.cache.local`). A second start takes everything from it: 0 generator runs. **The pack (what the game ships).** A kind says `ship: 'pack' | 'generate' | 'auto'` (default `auto`) and, when it has cells and ships, `pack: { cells: [cx0, cz0, cx1, cz1] }` (end excluded: which cells the bake makes; `pack` without it is an error, `auto` without it is `generate`). `threedog bake --gen [-w game] [--page /path/]` builds the game for release, serves the build, makes every instance of those kinds in the running page (so the keys are the release's own) and writes `public/gen/pack/*.pack` and `index.json`; `npm run build` copies them. A cell kind is one file per 16 x 16 cells (a global kind one file), read by a ranged request for its header and one per output; the records of everything the bake touched on the way (also the kinds made on the player's machine) are in it, so a packed kind finds its inputs' hashes without making them. Lookup order: memory, pack, player-machine cache, generate. `auto` packs a kind that is one global instance, or takes at least 0.2 ms per KB of output, and in all is not over 32 MB (`core/gen/pack.js` `AUTO`); the rest is made on the player's machine. A far stand-in shipped as `'pack'` is simplified by the bake (`PROXY_KEEP`, meshoptimizer; the runtime never simplifies). A second bake writes only the kinds whose set of keys changed (the fingerprint in `index.json`); a pack that does not match the build is not wrong, its keys just miss. `describe().gen.pack` counts region and blob reads and failed requests. A region file the server does not have (404) is generated and not asked again; a failed request (5xx, network) is asked again on a later read of that region, up to 4 times with a growing wait, then generated for the session with one warning. A server that ignores Range sends the whole file once and the reader keeps it, cutting every later read of that file from memory. Limit: the bake sends outputs from the page as base64 (a few hundred MB at most); no gzip of region files. **The saves share the cache's quota.** In a browser Cache Storage and the saves' IndexedDB are one origin quota, and best-effort storage is cleared for the whole origin at once. So the cache asks for `navigator.storage.persist()` once, looks at `navigator.storage.estimate()` before every write, and never holds more than half of what the rest of the origin leaves free; over that it evicts its own files first, and when that is not enough it does not write (the output is only made again next time). A write the browser refuses is skipped, never thrown. The build writes a `keys.json` under `gen/` (`kinds`: the code hash of every generator file and the files it imports; `code`: the hash of all other project sources, which the stand-ins' part-model keys carry; `files`: baked model hashes), so a changed generator misses only its own kind in the cache: its key changes, and the kinds that read it hit again when its output came out the same. In dev a part model's key carries the dev server's hash of the file it lives in and the files it imports.
- **Memory.** Outputs held in memory (what `get` returned, the inputs of the next key) count against the same budget as the cached models (`engine.assets`: device memory x the quality's `assetMemory` share): outputs get what the models leave but at least a quarter, and over it the ones used longest ago are dropped (`describe().gen.memory`: held, evicted). A dropped output is read from the content table (dev cache) when asked for again, else the generator runs again; its hash stays in the action table, so keys never change.
- **State.** `engine.describe().gen`: kinds, instances, action table size, runs and hits per kind, `cache` (files read and written, outputs not written again because the file was there), and for a visible kind its chunk table (`chunks.<kind>`: loaded, visible, parts, queued, entities). Scheduling an empty instance costs about 0.05 ms (0.01 ms when its key is already known; Node, one core).

## 8. Time and ordering rules (nothing lost, nothing doubled, loading a save is bit-identical)
- A kind on a channel owes what it lived through: a far `dt` that spans a slowdown is the sum of each stretch at its own speed, and it survives a save.
- The dt of near and far is accumulated fixed-step seconds (not multiplied by `time.rate`; with `simulate(kind, { channel: 'enemies' })` multiplied by that channel's speed). For one record the dts add up to the elapsed time: going from far to near, `far` first catches up the owed time, then `near` runs.
- **Kinds that only define far** (crops) are not split into near and far; even when you stand next to them they advance at the far pace. **Kinds that
  only define near** are not simulated far away, and the owed time is not caught up.
- Near: each step the records inside the radius are simulated one by one **sorted by id** (independent of insertion order and loading, so run-through and save-then-load are bit-identical).
- **Near tiers** for crowds: `simulate(kind, { near, fullRadius: 25, nearEvery: 4 / 60 })` runs records within `fullRadius` every step and the rest of the near zone once every `nearEvery` seconds with the seconds since its last turn. Turns go by hashed id and step count (saved), so a load between turns gives the same result. NPCs use it only on opt-in (`engine.characters.npcs.tiers({ fullRadius, nearEvery })`); leave it off for enemies whose every step matters.
- Far: records are bucketed by id and taken in turns (one round every `farEvery` seconds), at most `world.farMaxPerTick` records per fixed step
  (default 500); the rest queue and dt keeps accumulating. It counts records, not milliseconds, so machine speed does not matter.
- The owed time and step count are saved: after loading they are caught up the same way, whatever the fixed steps per frame. For things measured on the calendar (grows in a few days, respawns at a time), record `engine.time.now('calendar')` and compare.
- **Far in workers** (thousands of crops, spawners or machines): `W.define('crop', { simulate: { far, worker: true } })`. Each step's far batch runs in `engine.threads` workers and is written
  back 4 fixed steps later through `ctx.commits`; a late reply runs on the main thread, so threads on / off / slow give **bit-identical** records, and only fields far changed are written
  back. `far` must be self-contained: it is recompiled from source and sees only `(rec, dt)` and globals like `Math`; an outside variable throws (also with `threads: false`, so you find
  it in development). Limit: a save taken while a batch is in flight re-simulates that stretch after loading (equal within float tolerance, not bit-identical).

## 9. Querying nearby things
```js
let crowd = 0;
engine.world.forEachNear(engine.players.local.character, 5, (rec, d2) => { if (rec.kind === 'zombie') crowd++; });  // no allocation, no sorting; world.query sorts nearest first and returns an array
```
For things that query neighbors every step (hundreds of zombies avoiding each other) use `forEachNear`; inside the callback don't add / remove / move,
note them down and change them after the loop.

## 10. zone and data limits
- A record can carry a `zone` (for example the level name); once `world.zone` is set, records with a different zone get no model and no near
  simulation, and the data stays when the level changes.
- Data must be plain values (numbers, strings, booleans, arrays, plain objects): in development, putting a three.js object or a function in it throws
  immediately and explains the fix — models go in present, logic goes in simulate.

## 11. Stream sources: what is loaded where (teleport, far camera)
World records never unload; this section is about the models, terrain and colliders built around them. Three things are kept apart: **what is shown** (terrain chunks, models, stream entries, hlod), **what has colliders** (rigid terrain colliders, chunk
collision), and **world data** (records and their near / far simulation, which follows the `simulate` sources and never unloads). Every loader reads one
list, the sources of `engine.stream`:

| Source | Shows | Colliders |
|---|---|---|
| a player with a body (made by `players`: `simulate: true`) | full | yes |
| a player's live camera (made by `engine.cameras`: at `view.focus`, `cover` = ground in view; during a blend the leaving camera keeps one) | full | no (yes, and `simulate`, for a player with no body) |
| `engine.stream.addSource(p, { radius, cover, simulate, detail, physics, until })` | `detail: 'full'` (default) or `'simple'` (terrain only) | `physics` (default true for `'full'`) |

```js fragment
// teleport: the player moves only after the destination's terrain, collision and nearby models are ready
// a new game or load during the trip abandons it: it rejects with code stream-removed and the player stays
await engine.stream.teleport([800, 0, 300], { move: pos => engine.players.local.character.placeAt(pos) });

// the same by hand (for a door animation or a fade)
const dest = engine.stream.addSource([800, 0, 300], { radius: 64 });
await dest.whenReady;
engine.players.local.character.placeAt([800, 0, 300]);
dest.remove();

// a photo camera far away: a picture, no colliders; removed when photo mode ends
engine.stream.addSource(photoCam, { physics: false, until: () => !photoMode.active });

// a far view from a tower: terrain only (hlod follows the camera anyway)
const vista = engine.stream.addSource(towerTop, { detail: 'simple', radius: 600 });
```
- `radius` caps every loader's own range around that source (terrain view distance, present radius, `stream.radius`); without it each loader uses its own.
- `cover` (meters) raises every loader's range around the source to at least that (radius still caps it); `simulate: true` makes it a center of near / far simulation.
- `source.ready` is checked at the end of each frame, a new source after one full frame. Collision takes effect on a fixed tick: under `engine.dev.halt()`, step while waiting.
- `ready` means nothing is pending, not that everything built: a failed build is reported and left out, and `teleport` still lands. Need it built? Check
  `handle.built`, `engine.world.view(id)`. A failed terrain chunk (recipe 17) is different: no ground, never ready, `teleport` ends in `stream-timeout`.
- Leaving and coming back is safe: models unload, records stay in `engine.world` and the models are rebuilt from them.
- After start, a stream entry with an undrawn material attaches after its compile, in an `engine.jobs` step after that (not in the same `engine.dev.step`); an async `build`'s result is attached the same way, so every attach counts in the jobs frame budget; `ready` waits. An entry out of range unloads as a `release` job: one runs every frame even while builds keep the queue full. Unloading frees geometry and materials nothing else uses; textures are yours (`dispose`).
- A module's own distance-based loader reads `engine.stream.sources({ detail: 'full' })` / `sources({ physics: true })` and `s.reach(range)`, and
  registers `engine.stream.addReadyCheck(name, s => ...)`, never `engine.view.focus` or the player position.

## 12. Grid placement: towers, furniture, buildings, crops
Requires module `grids()` and `world()` (`openWorld()` includes world; grids is opt-in and costs nothing when not installed). The API list is in
`../api/grids.md`.
A grid turns world positions into cells. Things placed on it are ordinary `engine.world` records; per-cell state that is not a thing (tilled soil, wet
soil, creep on a board, a painted floor) lives in **layers**. Per-cell gameplay state always goes here; `terrain.edit({ paint })` is only for landscape ground types (roads, sand),
see `17-terrain-plants.md`.
Works on any ground: procedural terrain, a Blender level, an indoor floor. Heights come from `engine.ground.height`, ground types from `engine.ground.type`.

## 13. Grids, tile maps (Tiled) and items: place buildings on a grid
```js
import { grids, toast } from 'threedog';
engine.use(world(), grids());
const board = engine.grids.add('board', { cell: 1, origin: [0, 0], size: [16, 12] });  // several grids may exist: a tower-defense board,
const room = engine.grids.add('room', { cell: 0.5, origin: [-3, -3], size: [12, 12], zone: 'house' });  // a dungeon or house room,
const plot = engine.grids.add('plot', { cell: 1, origin: [20, 0], size: [8, 8] });  // a garden plot

engine.grids.define('tower', { size: [2, 2], kind: 'tower', fields: { level: 1 } });  // 2x2 cells on the board
engine.grids.define('crop',  { layer: { soil: 'tilled' }, fields: { plantedAt: 0 } });  // only on cells whose soil layer has tilled
engine.grids.define('bed',   { size: [2, 1], kind: 'furniture', fields: { model: 'bed' } });  // 2x1 cells; world record kind 'furniture'
engine.grids.define('shed',  { size: [3, 2], ground: ['grass', 'dirt'], flat: 0.2 });  // engine.ground.type must match; max 0.2 m height difference
engine.grids.define('crate', { size: [1, 1], can: (e, { cell }) => (cell[1] > 2 ? true : 'tooCloseToRoad') });  // your own rule
```
Coordinates: `board.toCell(pos)` -> `[i, j]`, `board.toWorld(cell, size?, rotation?)` -> footprint center on the ground as a plain `{ x, y, z }` (not a Vector3:
`obj.position.copy(board.toWorld(c))`), `board.snap(pos)`,
`board.inside(cell)`, `board.footprint(cell, size, rotation)`.
Cell `[0, 0]` starts at `origin`. A footprint is anchored at its min corner; `rotation` is quarter turns (0-3), odd turns swap width and depth.

Tile maps (`grids.loadTiled`, `grids.add({ tilesets })`) draw with a lit material by default. A game without lights sets an unlit one on each tile set, any time (before the atlas has loaded too; a material without a map is given the atlas): `for (const t of map.tilesets) t.material = new THREE.MeshBasicMaterial({ alphaTest: 0.5, toneMapped: false });`. Keep `alphaTest`, not `transparent`: the depth buffer then orders the layers.

**Seen at a pitch (oblique).** The pitch is the camera's alone; the grid never reads it for its cell math. An orthographic camera at pitch `p` shows ground depth at `sin p` and heights at `cos p`. Rows of `cell / sin p` keep square tile art square on screen: `grids.loadTiled('town', url, { cell: [1, 1 / Math.sin(PITCH)] })` with the camera's own `PITCH` constant. A layer with the Tiled property `upright: 'edge' | 'center'` stands its cells up, each column run on its bottom cell (only that one is solid). It is drawn `1 / cos p` taller, read from the camera each frame (the same factor `pixelSprite` uses), so it needs no setting. A side-scroller uses `plane: 'xy'`: there every row is a height, and every solid cell blocks.

**Tiled import warning `[grid-tiled]`.** `grids.loadTiled` loads the tile layers and warns once per part it does not read; the rest of the map still loads. Image layers become `grid.images`, and a layer's `parallaxx` / `parallaxy` goes through `parallax` (recipe 21 §11). A layer's offset is ignored: layers sit on the map grid (move the cells in Tiled). Collision shapes on tiles are not read: collision is whole cells, so give a tile the property `solid` (or the layer `solid: true`). Remove the part in Tiled to silence it.

## 14. Place, pick up, move through grid ops
```js
engine.ops.run('grid.place', { grid: 'room', item: 'bed', cell: [4, 4], rotation: 1 });  // { ok, value: record id } or { ok: false, code, facts, nextActions }
engine.ops.run('grid.move',  { id: 'furniture-3', cell: [6, 2], rotation: 0 });  // its own cells do not block it; grid: 'room' moves it to another grid
engine.ops.run('grid.remove', { id: 'furniture-3' });  // value { item, kind }: put it back in the bag yourself
board.check('tower', [3, 5]);  // ask only: { code: null } when it fits, else { code, cell, by? }
```
Failure codes: `outOfBounds` `occupied` `wrongGround` `notFlat` `not<Field>` (from a layer rule: `notTilled`) `noGrid` `idTaken` `unknown` `notPlaced`
`badFields` (fields that set id / kind / grid / position / rot, which the placement owns), or your `can` code.
Show them through i18n (`engine.i18n.t('grid.' + r.code)`). The engine ships `grid.<code>` text for its own codes (zh-CN and en; override with `engine.i18n.set`); a layer rule's `not<Field>` and your `can` codes need their own `grid.<code>` line. `engine.explain({ grid: { grid: 'room', item: 'bed', cell: [4, 4] } }).text` says which cell
and which record is in the way.
A placed record looks like `{ id, kind, position, rot, ...fields, grid: { id: 'room', cell: [4, 4], rotation: 1, item: 'bed' } }`. Named items take their size from the current definition. Give it a picture with `world.define(kind, { present: ... })` (`rot` is yaw in radians).

**Occupancy is not saved separately:** `room.at(cell)` / `room.area(cell, size)` read an index built from the records' `grid` field, so a save holds each thing once. **Don't go around it** (dev): a placed record's `grid` field is frozen (editing throws); `world.set / add` outside an op trigger the ops guard; a hand-added record that overlaps another is reported and the cell stays with the first.

**Occupancy layers and levels.** An item takes cells in its own occupancy layer (`occupy`, default `'main'`), so things in different layers share
a cell and two in one layer do not; `level` is a storey (integer, default 0) with its own cells.
```js
engine.grids.define('tile', { occupy: 'floor' });  // floor tiles, rugs, paint marks
engine.grids.define('lamp', { occupy: 'wall' });  // wall-hung things
engine.grids.define('sofa', { size: [2, 1] });  // 'main': a sofa stands on a tile, a second sofa there is 'occupied'
engine.ops.run('grid.place', { grid: 'room', item: 'sofa', cell: [2, 2], level: 1 });  // upstairs: y = (grid y or the ground) + 1 * levelHeight
room.at([2, 2], { occupy: 'floor', level: 0 }); room.stack([2, 2]);  // one layer's record id; every layer's on that cell { floor, main }
```
`grids.add(name, { y, levelHeight })`: `y` fixes level 0's height (default: the ground under each cell), `levelHeight` is meters per level (default 3);
ground type and flatness are checked only on level 0 of a grid that follows the ground. The record keeps `grid.occupy` / `grid.level` when not the
defaults. The cell <-> world math is one replaceable pair, `grids.add(name, { mapping: { toCell(x, z) => [i, j], center([i, j]) => [x, z] } })`,
used by `toCell`, `toWorld`, tiles and flatness (footprints stay rectangles of cells).
Solid XZ cells support a fixed translation and yaw. Wall colliders and cell rays infer orientation from [0,0] and its available neighbors along each axis.
Keep the axes perpendicular, preserve the declared cell sizes and use at least two cells. A single row or column works. Supply the inverse in toCell.
The box sweep and grid bounds still use the original grid axes. For other lattices or changing transforms, keep the layer data-only and supply your own geometry.
On Native, `streaming: true` enables world records. Add `actions: true` for grid operations and `rays: true` for cell ray queries. Data layers work without rays.

## 15. Layers: per-cell state (soil, creep, paint)
```js
const soil = plot.layer('soil', { tiles: true });  // created on first use, options read then; saved with the game (only cells that differ from content)
engine.ops.define('plot.till',  { args: { cell: 'any' },
  can: (e, { cell }) => (!plot.inside(cell) ? 'outOfBounds' : plot.at(cell) ? 'occupied' : true),
  run: (e, { cell }) => soil.set(cell, { tilled: true }) });
engine.ops.define('plot.water', { args: { cell: 'any' },
  can: (e, { cell }) => (soil.get(cell)?.tilled ? true : 'notTilled'),
  run: (e, { cell }) => soil.set(cell, { watered: true }) });
engine.ops.define('plot.dry',   { run: () => soil.updateAll(d => { delete d.watered; }) });  // bulk change; return null from fn to clear a cell
engine.calendar.add({ at: '06:00', run: () => engine.ops.run('plot.dry') });  // daily reset is the game's job
```
`get(cell)`, `set(cell, patch)` (merge; a field set to null is deleted), `clear(cell)`, `query(cell?, size?)` -> `[{ cell, data }]`, `updateAll(fn)`, `count`.
Writes are saved gameplay state: do them inside an op or a fixed step (the guard reports anything else). Data must be plain values.
Cells that exist from the start go in content: `content/grids.js` <!-- r18-ignore-line -->
`plot: { cell: 1, origin: [20, 0], size: [8, 8], layers: { soil: [[3, 5, { tilled: true }]] } }` <!-- r18-ignore-line -->
(or `grids.add(name, { layers })`). They are the baseline: a save keeps only cells changed from it, so editing the content later still reaches old saves.

**Tiles.** The game gives a layer its colors: `plot.layer('soil', { tiles: { color: d => d.watered ? 0x5b3d2a : d.tilled ? 0x8a6243 : null } })`. A layer with tiles shows crisp per-cell quads just above the ground, following its height.
`tiles: { colors: { watered: 0x5b3d2a, tilled: 0x8a6243 } }` is the same as `color` from a table (first truthy field wins) and wins over the module's `grids({ tiles: { soil: { ... } } })`; `plot.layer('soil', { tiles: false })` turns them off; `{ tiles: true }` draws every non-empty cell gray; `lift` raises them; `{ tiles:
(engine, layer) => ({ update(cells), dispose() }) }` is your own view. Options are read when the layer is first created.
Painted layers and tile-set layers are drawn by the same code: 32 x 32 cell chunks, a change to one cell redraws only its chunk, a ground change redraws them all. A layer is a tile-set layer when it has no color source (`color`, `colors`, the module's table, `true`) and its grid has `tilesets`; its cells are `{ tile: gid }`. `depth`, `upright` and `parallax` go in the same `tiles` object. `layer.material` is the painted layer's material (null on a tile-set layer: set `tileset.material`).
**Solid cells are walls.** A cell of a `solid: true` layer (or with a `solid` tile property) is one thing: a wall one cell tall. On an xz grid it is a `colliders.add` box, so walking, `collision.lineClear` and the follow camera stop at it; `engine.rays.cast` and `grid.solid` / `grid.sweep` read the same cell. `oneWay` is a platform for `grid.sweep` only.

## 16. Preview
```js
engine.input.define('place', { label: 'Place', keys: ['Mouse0'] });  // gameplay reads input actions, not pointer.clicked (recipe 11)
engine.input.bind(presets.bindings.gridRotate);  // R turns it (action 'rotate')
const pv = engine.grids.preview({ grid: 'board', item: 'tower' });  // under the pointer; from: 'front' = the cell in front of the player
engine.onFrame(() => {
  if (engine.input.pressed('place')) { const r = pv.place(); if (!r.ok) toast(engine, engine.i18n.t('grid.' + r.code)); }  // 'noTarget' or a grid.place code
});
pv.remove();  // leave build mode
```
The engine binds no key: the preview declares the action `rotate` (gone with the preview); `presets.bindings.gridRotate` binds it to R, or bind it yourself with
`engine.input.bind('rotate', ['KeyR'])`; pass `rotate: 'myAction'` to read another one, `false` for none. Without a binding the preview warns once and only `pv.rotate()` turns
it. `pv.cell`, `pv.rotation`, `pv.ok`, `pv.code` (the `can` answer, `'noTarget'` with no cell, null when ok)
are readable every frame.
Colors come from `grids({ ok, bad, previewOpacity, previewHeight })`. `draw: false` hides the default box; `draw: (engine) => ({ update(view), hide(), dispose()
})` draws your own (`view = { cells, center, size, rotation, ok, code }`).

## Materials
```js
engine.use(world(), grids({ ok: 0x66dd88, bad: 0xdd5544, previewOpacity: 0.6, tileLift: 0.05 }));
plot.layer('soil').material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 });
pv.material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5, depthWrite: false });
```
Both are plain three.js materials, used as given. Tile colors are vertex colors, so a tile material keeps `vertexColors: true` to show them; the default also has a polygon
offset against the ground. The preview still writes ok / bad to its material's `color`. `layer.material` is null on a layer that draws no tiles, `pv.material` with `draw` off or your own.

## 17. Baked data vs state the player changes
Anything the player can change in play must be runtime state, never baked into generated height or ground-type data: a tilled plot (farming), a dug or mined
tile (survival), a road or placed floor (city builder), a painted tile (puzzle), a breakable wall (action). Bake only what never changes: the landform (hills,
valleys, coast). Runtime state is a grid cell (`layer`), a `terrain.edit` (lower / raise / paint a ground type) or a world record (`grid.place`); all three are
saved, while a baked version cannot be changed in game and is not saved. A save keeps only what differs from the generated base.
```js
engine.use(terrain({ height: (x, z) => 3 + Math.sin(x * 0.05) * 2 }), world(), grids());  // generated: the landform only
engine.grids.add('plots', { cell: 4, origin: [8, 16], size: [4, 4] });
engine.ops.define('plot.dig', { args: { cell: 'any' },
  can: (e, { cell }) => (e.grids.get('plots').inside(cell) ? true : 'outOfBounds'),
  run: (e, { cell }) => {
    const [x, z] = [8 + cell[0] * 4 + 2, 16 + cell[1] * 4 + 2];  // cell centre
    e.terrain.edit({ x, z }, { shape: 'square', radius: 2, lower: 0.5, paint: 'dug' });  // ground shape and type
    e.grids.get('plots').layer('state').set(cell, { dug: true });  // per-cell game state
  } });
```
Undo with `paint: null` and `raise`.

## 18. Verify
`engine.describe().grids` -> `{ room: { occupied, items: { bed: 1 }, layers: {} }, plot: { ..., layers: { soil: 30 } } }`.

## 19. A group of things
A market stall, a gun nest, a pit lane: several things that belong together. Content stays flat: each is its own entry with its own id, held together by the **place** they stand at. Nothing nests at runtime (no group object, parent or per-part override), so `engine.thing(id)`, the save, `threedog content set` and `engine.rays.pick` treat each entry like any other.

`content/places.js`, one place per group; `rot` is optional, radians about Y:
```js
export default { 'stall-1': { x: 40, z: -12 }, 'nest-1': { x: 8, z: 30, rot: 1.57 } };
```
`content/props.js`, entries around that place (`template` is the prototype, `id` the instance):
```js
export default [
  { id: 'stall-1-counter', model: 'counter', collide: 'box', place: 'stall-1', source: 'stall' },
  { id: 'stall-1-chest', template: 'chest', place: 'stall-1', x: 1, source: 'stall' },
  { id: 'nest-1-wall', template: 'sandbags', place: 'nest-1', z: 2, source: 'nest' },
  { id: 'nest-1-gun', template: 'turret', place: 'nest-1', x: 1, rot: 0.5, ammo: 5, source: 'nest' },
];
```
**One edit moves the group.** An entry's `x`, `z` are offsets from the place and turn with its `rot` (the same sense as a model's `rotation.y`); its own `rot` adds to
the place's. Change the place and every entry follows, model and collision included, also without a reload through a second `engine.content.load(data, { places })`. What play moved stays where the player left it, so an old save follows the new place too. Only places in `places.js` (or the `places` of `content.load`) have `rot`; a level marker gives a position.

**`source`** (experimental, with `content stamp` and `content capture`) is an optional string on a model or template entry naming what it was copied from; no runtime effect, only for asking:
```js fragment
engine.world.query({ where: r => r.source === 'stall' });  // every thing copied from that arrangement
```
**Moving entries by hand.** On the dev server press F2 (or `?edit=1`), click an entry and drag its handle: letting go writes `x` and `z` into its content file (an offset on a place), comments kept. A value changed since the click is refused; code-built entries say why they cannot be saved.

**Arrangements.** To stamp out the same group again (`threedog content stamp <name> id=stall-1 x=20 z=5 rot=1.6`, then `threedog content set --source <name> <part> y=2` changes that part in every copy, as one explicit edit), keep it as `content/arrangements/<name>.js`: entries around zero, with a local `part` name instead of an id and no place. Only the tools read it (copying it into `props.js`); the game never loads it, so later changes to the file touch nothing already placed.
```js
export default [
  { part: 'counter', model: 'counter', collide: 'box' },
  { part: 'chest', template: 'chest', x: 1 },
];
```
Copied to `stall-1`, part `chest` becomes `{ id: 'stall-1-chest', template: 'chest', place: 'stall-1', x: 1, source: 'stall' }`.

**Deleting.** Delete an entry and a save that changed it still loads: the change is an orphan (recipe 04, "Orphans are kept");
the `renames` content file says where it went (`null` = deleted on purpose). Delete a place and `threedog check` names every entry still standing on it; the
load refuses it too (`content-place`), because an entry with no place has no position.

## 20. Parts of a record
A record that does more than sit there carries a part: a plain-data field (`pickup`, `interact`, `trigger`, `marker`), saved with the record. The module that owns the part registers it once (`world.definePart`, internal) and the world keeps who carries it. What a part does that cannot be saved is written in the kind: `world.define('medkit', { parts: { pickup: { give } } })`. Recipe 10 has the pickup part. A second owner for one part throws `world-part`.

## 21. Procedural architecture: add a building, check building overlap with inspectLayout, generate roads, dungeons and 3D WFC (@threedog/arch)
Run `npm i @threedog/arch` for seeded roads, buildings with interiors and colliders, dungeons and 3D WFC. Clean up with `disposeArch`.
Check building overlap and road clearance with `inspectLayout` from `@threedog/arch/layout`. For sites on the building layer, try `const report = inspectLayout({ sites, roads: roads.edges, rules: { building: { avoid: ['building', 'road'] } } })`. Inspect `report.issues` or draw `report.svg()`. See the package README for terrain and routes.
```js fragment
import { createWfcTileset, solveWfc3D, createModularBuilding, generateDungeon, generateRoadNetwork } from '@threedog/arch';

const tileset = createWfcTileset([
  { id: 'air', sockets: ['a', 'a', 'a', 'a', 'a', 'a'], weight: 2 },
  { id: 'floor', sockets: ['f', 'f', 'a', 'f', 'f', 'f'], weight: 1 },
]);
const solved = solveWfc3D(tileset, { nx: 4, ny: 2, nz: 4, seed: 42 });
const house = createModularBuilding({ seed: 7, shape: 'L', floors: 2, roof: 'gable', interior: true });
engine.add(house.group);
// For an untransformed house, keep the returned handles for removal on unload.
const unit = new THREE.BoxGeometry(), material = new THREE.MeshBasicMaterial();
const handles = [];
for (const c of house.colliders) {
  if (c.kind === 'wall') handles.push(engine.colliders.add({ shape: 'box', position: c.center, y: c.min[1], size: c.size }));
  if (c.kind === 'floor') { // includes the stairs
    const surface = new THREE.Mesh(unit, material);
    surface.position.fromArray(c.center);
    surface.scale.fromArray(c.size);
    handles.push(engine.characters.support(surface));
  }
}
// On unload, call remove() on each handle and dispose unit, material and house.
const dungeon = generateDungeon({ seed: 9, roomCount: 10, floors: 2 });
engine.add(dungeon.buildMesh({ ao: true }));
const roads = generateRoadNetwork({ seed: 13, width: 120, depth: 120, blockSize: 30 });
engine.add(roads.buildMesh());
```
