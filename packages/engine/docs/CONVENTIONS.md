# Additional conventions (read when the task is relevant)

For API details see `api/<module>.md`; this file holds conventions that don't belong to one API but cause problems when broken. `AI.md` lists each in
one line; the detail is here.

## Where a thing goes in the world

| The thing | Use |
|---|---|
| Built by code on every start | `scene.add` (plain three.js) or `engine.add` |
| Must be saved, or live on while far away | `engine.world` (`world.add`, `world.define` for its model) |
| Written as data | `content`, the data front of `engine.world` |
| Drawn in a level file | a level, through `level()` |
| Placed on cells | `engine.grids`, on top of the above |

`engine.stream` is the low-level loader under these; reach for it only for your own distance-based loading.

## World data and level ownership
- **World data**: game objects that must be saved, survive level changes, or change while far away go in `engine.world` (the model is built with
  `present` only when near, the simulation runs with `simulate`).
  Items written in content (`content/props.js`) are added by the loader with `{ initial: true }`, which game code never passes (an id is required; a save records only changes and deletions, independent of the order
  relative to content.load); items generated at runtime use a plain `add`; temporary ones use `{ save: false }`;
  discrete changes use `world.set` (it emits world:change), things that change every step modify the field directly or use `move`. Usage is in `api/world.md`.
- **Level ownership**: world data carrying `zone: engine.world.zone` (= the current level name) gets its model built and is simulated only in that
  level; when you leave, the data stays (content NPCs, pickups and props already work this way);
  things that need not be kept (a handle with `remove()`) use `level.track(handle)` and are deleted automatically on level change.
- **Module type**: a module says what it owns with `type` (`'rules'` for game logic, the default; `'world'` state that draws nothing, `'picture'` what is
  seen and heard, `'ui'` panels, `'actor'`, `'net'`, `'tool'`; recipes/29). Modules depend on capabilities (`requires: ['inventory']`), never on
  another module's name or private fields; a module doing two kinds of thing is two definitions from one factory (`weather()`: state + drawing).
- **Who owns a handle**: every `{ remove() }` handle has one owner that removes it, chosen by how long it should live: the module
  (`ctx.track(h)` in its install / init: until the module goes), the playthrough (`engine.session.track(h)`: until the next state replacement, a quick load included; handles the engine makes outside boot (timers, holds, windows, input contexts, cameras, loops, decals, scene objects) are adopted, so those need no call), or
  the level (`level.track(h)`: until the level changes). A handle with none lives until `engine.dispose()`.
- **Two doors, one scene**: plain three.js (`engine.add(mesh, { id })`) and templates (`engine.content.spawn`, props) land in the same registry;
  `engine.thing(id)` says what it is and what a save keeps (`recipes/04-content-save.md`). What must be saved with its own state or edited without
  code goes in `content/` (templates + props with ids, pickups, npcs, containers, game kinds) or the level model; a save stores only changes on top.
  Startup code never creates what a save stores whole: things that appear during play come from `engine.content.spawn` inside an op.
- To find leaks read `engine.dev.counts()` (listeners, timers, geometry count; they should not grow when entering and leaving a level repeatedly).

## Textures
The opts of `assets.texture(name, opts)` are part of the cache key: the same image with different opts gives two separately configured textures.

## Values the engine writes on its own (camera, shadow box)
Lights, fog, exposure and the environment have one writer, the game's `picture/` code (recipe 21). What the engine writes itself, the camera pose and the shadow box, and how to take it: recipe 21 "Who writes it".

## Layers the engine keeps
The three.js layers below belong to the engine (one table: `RESERVED_LAYERS` in `threedog/layers`, file `render/layers.js`). A game's own layers are 1 to 25; 30 is the default camera `hideLayer`.

| Layer | Name | What sits there |
| --- | --- | --- |
| 27 | `occlusionBox` | occlusion culling's query boxes, seen by the scene render of the view camera alone |
| 28 | `occlusionHidden` | nothing sits here: culling sets it on shadow cameras, so what it hides still casts |
| 29 | `outlineOff` | objects `outline({ offLayer })` leaves without lines; `OUTLINE_OFF_LAYER` from `@threedog/post-effects` is this same layer |
| 31 | `batched` | originals drawn through `engine.gfx.batching`, still hit by `engine.rays` |

## Customization ladder
Each row is the one entry for what you want (take the first that fully works); plain JS fields and your own `onFixed` logic need none of this.

| You want to | Use | Detail |
|---|---|---|
| Tweak a parameter of a system | its options (`createEngine({...})`, `terrain({...})`, `openWorld({...})`; unknown keys throw), or content data | `api/<module>.md` |
| Let several systems change one shared value (speed, time scale, gravity, damage taken): the game sets, effects multiply, settings cap | `engine.mod(point, { owner, set \| add \| mul \| clamp, for })`, in a module `ctx.mod`; `mul` / `add` cooperate, two owners' `set` on one layer is an error with the fix; your own point: `engine.mod.define` | `recipes/03-shared-ops.md` |
| Run code before / after / around a module method (a weight limit on every container's `change`) | `engine.wrap(engine.inventory.Container.prototype, 'change', (next, ...a) => next(...a), { owner })` | `recipes/03-shared-ops.md` |
| Close one action for a while (stunned: no jump) | `engine.input.gate(action, { owner, for })` | `recipes/03-shared-ops.md` |
| Replace a whole system (your own inventory, interactions, dialogue, quests, flow, characters, camera, colliders, level; your own vehicle for `character.enter`) | `engine.use(mine(), { replaces: '<slot>' })` for a part that `provides` that slot; a module (or object) that meets that contract (`<module>.contract.js`; vehicle: `modules/characters/vehicle.contract.js`), checked with `runContract` | `recipes/03-shared-ops.md` "Replacing a module" |
| Change a picture value (light, fog, sky, water, tone, post) | write it in your `picture/` code on the three.js object or the module's `material` (recipe 21); a value the engine drives (camera far, fov, pixel ratio): write it directly, the engine yields; `engine.view.manual(key)` is for borrowing one and giving it back; a screen effect: `engine.gfx.post.add(x)` |
| Write the picture yourself | plain three.js on `engine.scene / camera / renderer` (own node material, TSL, post node); a direct write takes that value over and the engine yields | `THREE.md` |

**What can be replaced**: a slot with a contract file (inventory, interactions, dialogue, quests, flow, characters, calendar, particles, colliders, level, nav) lists what a replacement must supply, and `runContract` checks it. A `nav` replacement must still be Recast underneath (path search, the path worker and NPC steering call Recast's `query`, `navMesh` and `crowd` methods listed in `modules/nav/contract.js`); for a search of another kind, leave `nav()` out and call yours from game code. The slots below have no contract; a replacement must supply what the engine's own callers read:

| Slot | A replacement must supply |
|---|---|
| `sky` | the `engine.gfx.uniforms` signals your `picture/` code reads; `dome` (the object a photo leaves out) if it has one |
| `terrain` | the ground through `engine.ground.set`; `chunkSize`, `stats`, `edit` (nav), `view` and `setPlanter` (vegetation). Replace `terrain-draw` with it: the drawing half reads the engine terrain's chunks |
| `weather` | `types`, `name`, `current`, `label(name)`, `set(name, { seconds })`, `auto`. Replace `weatherDraw` with it |
| `vegetation` | `define(name, rule)` (content), `instanceAt(point, { radius })` (photo), `host` (settings). Replace `vegetation-draw` with it |
| `rigid` | `vehicles`, a list of objects that meet `modules/characters/vehicle.contract.js`; tilted boxes and balls from `colliders.add` |
| `swarm` | nothing: no other module calls it |

**Not replaceable**: `world` (saves, ids, streaming and content stand on its records; `requires: ['world']` names it as a capability), and the player inside `characters` (`engine.players.local.character` is the engine's own character; steer it with `control.take`).

A picture factory can also be passed at the call site, which wins (`terrain({ material })` and the like; the water surface is `engine.gfx.water.material`).

**Time channels**: one group runs slower or faster than the rest (bullet time on enemies): `engine.onFixed(fn, { channel: 'enemies' })` gets that channel's scaled `dt`, `engine.mod('time.enemies', { owner, mul })` scales it (`recipes/02-time-events.md`).

### One task, which entry
Where a task has more than one entry they are layers of the ladder above, not alternatives: take the first, go down only for the reason given.
Picture rows (light, glow, environment, post) follow the order in `THREE.md` (plain three.js first): they name the hook your three.js code plugs
into, or a convenience for after.

| Task | First | Go down a layer when |
|---|---|---|
| Keep objects changing while nobody is nearby. Simulate distant NPCs in a persistent world | `engine.world` records with `world.define` and `simulate.far` (recipe 16) | Use local JS for objects that only exist on screen |
| Show file download progress or a loading bar | Read `engine.loading.list()` for task phase and progress (recipe 20 §9) | Use `engine.loading.track` to include custom work |
| Windows, signs, screens glow at night | a material whose `emissiveIntensity` reads `engine.gfx.uniforms.uNight` (recipe 23 §2) | `lightPool.add(obj, { glow })` is something else: the stand-in a pooled lamp shows while it holds no real light |
| Set or read the time of day | Start with `calendar({ time })`. Read or change `engine.calendar.timeOfDay` (fraction of one day). | For a fixed scene without a calendar use `sky({ time })`. For timers and rates use `engine.time` and its channels. |
| Sun / light strength | your own three.js light in `picture/`, reading `engine.gfx.uniforms` (recipe 21) | the placeholders: write `engine.gfx.lights.sun` directly |
| A game test (write one for your game) | a spec file `tests/specs/<name>.mjs` exporting `specs` (COMMANDS.md "A game's tests": minimal example, `threedog test <name>`) | the test is steps and checks only: a scenario JSON `tests/scenarios/<name>.json` (recipes/03 §8); compare whole state: describe snapshots (recipes/28 §14) |
| Teleport the player | `player.placeAt(p)` in an op | not streamed in yet: `await engine.stream.teleport(p)` (waits, then places); a test or scenario: `dev.state.apply({ pos })` |
| Camera (third person, first person, still room view, RTS from above) | `engine.cameras.add(followRig())`, `firstPersonRig()`, `fixedRig({ shots })`, `topDownRig()`, or `openWorld({ camera })` (recipe 07) | switch at runtime: add another camera with a higher priority and `remove()` it; a shot of your own: `cameras.add(shotRig({ position, lookAt }), { priority })`; a view of your own: a rig object, or write `engine.camera` (a manual camera) |
| Sky | `sky({ ... })` start values, tuned through `engine.gfx.sky.uniforms` and `engine.gfx.sky` | a custom sky of your own (shader dome, skybox, painted backdrop): `engine.gfx.sky.replace(obj)` (recipe 18 "Your own sky object"); on WebGPU three's `SkyMesh` the same way |
| Environment light | `engine.gfx.sky.addEnvironment({ into: engine.scene })`, or `scene.environment` | light that changes from place to place: `bakeProbes` |
| Post effects | your own node function in the engine's chain (recipe 24): `engine.gfx.post.add((input, ctx) => node)` | ready-made effects: `@threedog/post-effects` through the same call, tuned with its handle; a whole chain of your own: `engine.gfx.post.take()` |
| Ambient occlusion (soft contact shadows under props) | on by default (`engine.gfx.post.get('ao')`, screen space; recipe 24) | a model made in code: `bakeVertexAO(geometry)`; bounce light between places: `bakeProbes` |
| A person who walks, follows a path, is steered | `engine.characters` (recipe 08, 06) | a mover of your own: `characters.kit` |
| See through the hero's eyes | `cameras.add(firstPersonRig())` (recipe 07) | switch at runtime: add a second camera with a higher priority |
| A map or model from a 3D modeling tool (Blender) | `engine.level` (recipe 19) | art only: recipe 19 |
| Write your own engine system | a module (recipe 29) | one that plugs into saves and time: recipe 29 |
| Levels, items and quests written as data files | `content/` files, read by `engine.content` (recipe 04) | built at runtime: plain code in a module |
| Look at only the normals or overdraw of the scene to find a bug | `engine.dev.viewMode('normals', { owner })`, then `view('off')` (recipe 27) | your own overlay: `engine.dev.defineViewMode` |
| Dev info on screen, a key that shows it | `debug()`: F3 opens the panel, `engine.dev` (recipe 27) | outside the page: `threedog describe` |
| Far buildings or forests merged into one cheap mesh | `engine.gfx.hlod.add(root)` (recipe 27) | close objects: `engine.gfx.batching` |
| Next map, next stage, change level | `engine.level.load(name)` (recipe 19) | a fade around it: `engine.flow` (recipe 05) |
| Background song that changes in a fight or a place | `engine.audio.music`, rules as data (recipe 12) | one track: `engine.audio.play` |
| An enemy walks around obstacles to reach someone | `engine.characters.findPath` on `engine.nav` (recipe 14) | a search of your own is fine: it reads `engine.colliders.walkable` |
| Take a snapshot in the game and keep it | `photo()`, `engine.photo.take()` | the raw image: `renderer.domElement.toBlob` |
| A cutscene: steps in order; tween a value | `engine.timeline`, `engine.timeline.tween(target, to)` (recipe 05) | one delay: `engine.time.after` |
| Something happens when the player enters a zone | `engine.triggers` (recipe 04) | a press inside it: `engine.interactions` |
| Raindrops and snow drawn on screen | `engine.gfx.weather` (recipe 18) | your own drawing: `THREE.md` |
| Lower the resolution when the frame rate drops | `engine.view.adaptive` (recipe 27) | a fixed size: `engine.view.setPixelRatio` |
| Draw many copies of one mesh in one call | `engine.gfx.batching` (recipe 20) | your own `InstancedMesh`: plain three.js |
| A cutscene takes the view for a moment | `cameras.add(shotRig(...), { priority: 100 })`, read `cameras.live()` | a whole shot list: `engine.timeline` |
| Sweep a shape through solid things, overlap tests | `engine.colliders` (recipe 13) | a line: `engine.rays` |
| Physics, rigid body, colliders, tilted box or ball | `engine.colliders.add({ shape })` (tilted box / ball require `rigid()`) or `engine.rigid.add(mesh, { mass })` after `start()` (recipe 13) | a line check: `engine.rays` |
| Height of the floor under a point | `engine.ground.height(x, z)` (recipe 17) | whether there is floor at all, or a fall out of the map: `engine.ground.has(x, z)` / `voidY()` |
| Heavy work done bit by bit without freezing a frame | `engine.jobs` (recipe 27) | off the main thread: `engine.threads` |
| What is the mouse pointing at, click an object | `engine.rays`, `engine.rays.pick(x, y)` (recipe 15) | raw three.js ray against any mesh: `new THREE.Raycaster` |
| Which systems are stopped and who stopped them | `engine.dev.runState` (recipe 28) | every active lock with when it was taken: `describe().holds` |
| Remember progress between visits | `engine.saves` (recipe 04) | preferences outside a save (volume, language): `saves.storageKey` |
| Cloud shadow and season in your own material | `engine.gfx.terms` (recipe 21) | your own uniform on a material: plain three.js |
| How long the first frame took to load | `engine.dev.startup` (recipe 27) | per-frame timing against budgets: `engine.dev.inspect.perf()` |
| How many seconds passed in the game | `engine.time.now()` (recipe 02) | time of day / days: `engine.calendar`; a timer: `engine.time` |
| Hit stop, bullet time | `engine.mod('time.world', { owner, set: 0, layer: 'system', for: 0.06 })`; `for` is real seconds (or `clock: '<channel>'`) | not `time.rate` (the calendar) |
| Remember a flag or a count, a door was opened | `engine.vars` (recipe 04) | structured per-system state: `engine.saves.define` |
| A named fixed view, a second camera to show | a `shots.json` point or `engine.dev.pose` (recipe 19) | render into your own texture: `engine.onRender` |
| Load a model, texture or sound file | `engine.assets` (recipe 20) | a format it does not read: a three.js loader |
| Back to the main menu after losing, game over, retry | `engine.flow`, `engine.session` (recipe 05) | the rules of the ending: recipe 15 |

### Look-alike entries
Each of these does one job. Take the row for your job; none replaces another.

**What each wait waits for**

| Entry | Waits for |
|---|---|
| `engine.ready` (`await engine.start()`) | World built and the loading screen gone |
| `x.whenReady` (`x.ready` is the same as a boolean) | That one thing: a character's model, a stream source's area, `saves` storage |
| `engine.loading.wait()` | Every module installed after start() finished its init, also when one failed |
| `engine.dev.state.applied` | start() done and the URL parameters or latest `dev.state.apply` applied: for tests and screenshots |

**Time**

| Entry | Job |
|---|---|
| `engine.time` | Timers: `after`, `every` |
| `engine.time` | Reading game time: ticks and each channel's `now` |
| `engine.calendar` | Time of day, days, seasons |

**Hooks**

| Entry | Runs | For |
|---|---|---|
| `onFixed` | 60 times a game second, stops when frozen | Rules: movement, damage, cooldowns |
| `onFrame` | Once a frame | Presentation: animation, UI, what the player sees |
| `onRender` | Around the frame's render | Extra three.js renders into your own targets |

**Loading a save**

| Entry | Job |
|---|---|
| `session.load` | The default: Continue or retry, nothing of the current playthrough left over |
| `saves.load` | A quick load inside the same playthrough |

**Putting something in**

| Entry | Use it for | Saved |
|---|---|---|
| `scene.add` | Plain three.js, rebuilt by code on every start | No |
| `engine.add(obj, { id })` | The same, with an id so changes to it persist | Its changes |
| `world.add` | A game object that lives on while far away or across levels | Yes |
| `content.spawn` | A placement of something written as data, at run time | Yes |

**Taking something out**

| Entry | Leaves the scene | Frees |
|---|---|---|
| `scene.remove` | Yes | Nothing: plain three.js, GPU memory stays until you dispose it |
| `obj.removeFromParent()` | Yes | Nothing, on purpose: you will add it back |
| `engine.remove` | Yes | Its and its children's geometry and materials; rays unregistered. Asset-shared data stays with the asset cache |

## Owners
Everything that holds the engine is named by an owner, and only that owner releases it. Positional `freeze('menu')` and `freeze({ owner: 'menu' })` are the same.

| What | Take | Release | Returns |
|---|---|---|---|
| Real-time loop | `dev.halt(owner)` (tests and tools; a game freezes) | `handle.remove()` | handle `{ remove() }` |
| Gameplay freeze | `freeze(owner, { kind? })` | `handle.remove()` | handle |
| Camera | `cameras.add(rig, { priority })` | `handle.remove()` | handle |
| Where a character goes | `control.take(character, { owner, layer, step? })` (layers base < script < cutscene < net; higher pauses lower) | `handle.remove()` | handle `{ active, move(), remove() }` |
| Debug override / view | `dev.override(owner, ...)`, `dev.viewMode(mode, { owner })` | `dev.clear(owner)` | handle / state |

## Worker limits
Terrain generation runs in a Worker and cannot import three.js; a vegetation `rule` is sent to the Worker and must not contain functions.
Create workers through `engine.threads.lane({ create, local })` (the same handler runs on the main thread when there are no workers); lanes share one engine-wide worker budget (Draco / KTX2 decoders too, `threads.decoder`), so never `setWorkerLimit` by hand. Worker files import only worker-safe code (`import { serve } from 'threedog/worker'`), never three.js.

### Worker results that change gameplay: `ctx.commits`
A result that changes gameplay never takes effect "when it arrives"; it takes effect on a fixed tick decided when you ask (`engine.time.tick + lag`,
default 30 steps), so threads on or off, fast or slow machine, give the same state.
```js
const t = ctx.commits.request({
  apply: r => { state.path = r; },  // runs on the due tick, with the worker result or the fallback result
  fallback: () => computePath(from, to),  // required: the SAME computation on the main thread
  valid: () => state.gen === myGen,  // still wanted? checked on the due tick
});
lane.run(job).then(r => t.resolve(r));  // when the worker replies; t.remove() if you no longer want it
```
- **No worker result by the due tick**: `fallback()` runs then, `apply` gets its result, `ctx.commits.stats.late` goes up, and a later reply is ignored. So `fallback`
  must give the same result as the worker (one function for both) and fit inside one fixed step.
- **Dropping an old result**: `t.remove()`, or `valid()` returning false on the due tick. A save load (`saves.apply`) or `level.load` drops pending
  commits that have no `valid` (they were requested for the old world), including `jobs.add(work, { apply })` started before it (`jobs.add` also takes
  `valid`); a request with `valid` decides itself.

### Pure functions for workers: `engine.threads.pure(fn, label)`
A function sent to a worker (`world.define(kind, { simulate: { far, worker: true } })`, your own lane) is sent as source text and recompiled in an empty scope. So
it **cannot use outside variables, `this` or imports**, and cannot be native, bound, a class, `async` or a generator; it may use its parameters,
constants written inside it, and globals such as `Math`. The main thread runs the same recompiled copy, so a mistake fails the same way with threads on or off.
```js
const RATE = 1 / 600;
// wrong: RATE is an outside variable -> ReferenceError "RATE is not defined" (message says to put it inside)
engine.world.define('crop', { simulate: { far: (rec, dt) => { rec.growth += dt * RATE; }, worker: true } });
// right: the constant lives inside, or on the record (rec.rate)
engine.world.define('crop', { simulate: { far: (rec, dt) => { rec.growth = Math.min(1, rec.growth + dt / 600); }, worker: true } });
```
Registration (`threads.pure` / `simulate`) checks that the function recompiles and names outside variables with the fix (a heuristic: a variable inside a template string throws on the first call instead).

## Core conventions
- **Lighting without `sky`**: every engine has `engine.gfx.lights = { sun }` and a neutral sky-ground ambient map on `scene.environment` (both neutral); to light the
  scene yourself hide or adjust them (or `createEngine({ lights: false })`) and add three.js lights. The engine ships no art: models, pickup shapes and flat shading come from the game's `picture/` folder and `assets.js` (e.g.
  `terrain({ shading: 'flat' })`); without them: a gray capsule, box and flat ground at y = 0, with a dev warning naming the fix.
- **State & time**: gameplay state (world, containers, vars, quests) changes only in fixed steps or inside ops; never call `requestAnimationFrame` or `renderer.render`. Game logic uses real or calendar seconds (hook `dt`, `engine.time`; recipe 02), never `setTimeout` / `setInterval` / `performance.now()` (they ignore pause, freeze and `engine.dev.step`).
- **Input**: read gameplay keys in the fixed step (`onFixed` / module `fixed`, where `pressed / down / released` are a snapshot from the step's start), UI keys in `onFrame`. Never read `pointer.clicked` for gameplay; bind a `Mouse0` action.
- **Movement & units**: `engine.control.movement` is the one source for "can walk there", and a character's position belongs to its control holder (`engine.control`, `recipes/06-control-input.md`). Units are meters, Y is up, north is -Z; characters and vehicles face `+Z` (`facing` 0 = +Z, forward = (sin f, cos f)).
- **Saves**: call `engine.saves.define(key, { save, load })` (`load` may return a Promise); `saves.save / load` always return `Promise<boolean>`,
  so `await` them. Saved data names things by stable ids, never positions; when it changes shape raise `version` and add a `migrate` step
  (`recipes/04-content-save.md` "Save format"). Show "saved" only after `saves.save` returns true.
- **Calendar, terrain & streaming**: day / night in gameplay comes from `calendar.isDay` and `calendar.daylight` (0–1, works with no sky). `engine.terrain.edit(pos, { lower|raise|flatten|paint })` runs inside an op or fixed step; custom `terrain({ height, groundType })` must be pure functions. Loading follows `engine.stream` sources; display, physics and world data stay separate (unloading a model never removes its world record).
- **Character bodies & wind**: `engine.players.add({ body: { ...presets.player.thirdPerson, model: 'humanoid' | 'hero' } }).character` (or `{ rig }`); per-character colors use `colors: { body, skin, legs, hair }` on meshes marked `userData.part`. Wind-swayed meshes cast swaying shadows automatically (`shadow-accessors` in `THREE.md`). Shader time, wind and cloud cover live in `engine.gfx.uniforms`; with two engines on a page, pass `{ engine }` to `applyEffects(mat, { engine })`.
- **Module names & presets**: `colliders()` is lightweight collision; `rigid()` is Rapier physics. `openWorld()` installs world, environment and basic modules without picking a default camera (pass e.g. `openWorld({ camera: 'firstPerson' })`).

## Failures: which shape
A runtime "can't" (not enough money, shelf empty) returns `{ ok: false, code, facts, nextActions }` (`ops.run` / `can` / `undo`, `container.trade`, etc.). Misuse (a wrong call or typo) throws a `codedError` with a `code` and fix message. Documented exceptions: `checkSkip` / `checkSave` return `{ ok, diffs }`, `walkTo` returns `{ status }`. Read `code` (there is no `reason` field). Predicates (op `can`, `grid.check().code`) may return a plain code string.

*(Engine-maintainer API verb rules, error-code rules and `@experimental` stability locks live in `docs/api-conventions.md` in the engine repository.)*
