# Engine API index (generated, do not edit by hand; produced by npm run map)

> A new feature starts at `AI.md` or `threedog how`; this page is for looking up a name.
> The api pages are generated too, do not edit them by hand; `?` in a signature means optional, what follows `→` is the return value; the full types are in `types/*.d.ts`.
> One line per core object / module; for the one you need, **read only that page** `api/<name>.md`.
> Paths are relative to the package (`node_modules/threedog/`). Entry: `import { createEngine, … } from 'threedog'` (optional L3 kits: '@threedog/kits/rpg', '@threedog/kits/open-world', '@threedog/kits/photo', '@threedog/kits/presets'); a module the game needs is installed with `engine.use` before `await engine.start()`; `engine.xxx?.method()` is only for a feature the game works without, and a required module left out that way fails in silence.
> By task: ordinary picture is plain three.js (`THREE.md`); game rules are `onFixed`, `ops`, `world`; modules are `use` and `ctx.track`; drawing of your own is at the end of the module list; to troubleshoot, `describe` gives state and `explain` why.

## Core everyday API (all methods, properties, createEngine options and how to write a module are in [api/engine.md](api/engine.md))
- `createEngine(opts: EngineOptions) → Engine` — creates the engine (core only); options: canvas ui loading saveKey headless budget …
- `openWorld(opts: OpenWorldOptions) → ModuleDef[]` — open-world preset (world and environment + basic modules; add gameplay modules yourself; `xxx: false` turns one off), options in [api/openWorld.md](api/openWorld.md)
- `engine.use(...mods: (ModuleInput | { replaces })[])` — Install one or more modules
- `engine.start() → Promise<this>` — Start: initialize modules, preload assets, wait for the world to be ready
- `engine.onFixed(fn: (dt: number) => void, opts?: { channel?, phase? }) → Handle` — Fixed-step logic (60 times per second, dt in fixed seconds): movement, physics, cooldowns, and game…
- `engine.onFrame(fn: (dt: number) => void) → Handle` — Once per frame
- `engine.add(obj: T, ...more: (Object3D | { id?, save? })[]) → T` — Add objects to the scene and register them (engine.thing), returns the first one
- `engine.remove(...objs: Object3D[])` — Fully delete an object (use it when you no longer want the object): removes it from its parent, unr…
- `engine.ready` — phase is 'ready' or 'running': the world is built and the loading screen is gone…
- `engine.players` — The people playing: each has an input, one body (a world record id), a bag and an id. players.add…
- `engine.scene` — three.js scene
- `engine.camera` — The camera the engine draws with, a plain THREE.PerspectiveCamera to begin with

## Core objects (engine.xxx, no install needed)
- [`engine.events`](api/events.md) the event bus: traceFocus note trace recent on once emit; event table
- [`engine.input`](api/input.md) Input: read by "action": define bind addTouchButton simulate addSeat keysOf isUnbound label down value pressed released pressedRaw push …
- [`engine.time`](api/time.md) the one time source: channels: channel channels scale now dt after left every freeze skip
- [`engine.vars`](api/vars.md) story state: get set change
- [`engine.saves`](api/saves.md) engine.saves handles saving: define writeAttachment eraseAttachment attachments storageKey flush collect check apply save autoSlot load list erase …
- [`engine.assets`](api/assets.md) Assets: manifest paramsOf setParams preload font model lod modelNow onModel geometry gridFromImage texture useTexture release …
- [`engine.audio`](api/audio.md) buses: addBus addNode addDsp setVolume reverb duck addFilter condition measure value playSfx playNoise playTone load …
- [`engine.i18n`](api/i18n.md) string tables: set setLocale has t
- [`engine.rays`](api/rays.md) engine.rays is the ray registry…: addStatic addProvider cast pick
- [`engine.jobs`](api/jobs.md) engine.jobs queues build work in a binary heap: add run
- [`engine.stream`](api/stream.md) engine.stream builds on demand by space: only entries n…: add addSource teleport addReadyCheck sources
- [`engine.dev.budget`](api/budget.md) engine.dev.budget: performance budget…: enable disable metric limitOf gameSpeed report checkStartup values record notice byTag
- [`engine.gfx.post`](api/post.md) PostFX: object add get take render
- [`engine.gfx.occlusion`](api/occlusion.md) Occlusion
- [`engine.ground`](api/ground.md) one unchanging door to the ground and the water on it: height slope type has water snap set addWater
- [`engine.control`](api/control.md) engine.control: take of position has describe
- [`engine.players`](api/players.md) Players: add get list

## Modules (installed with engine.use; the openWorld preset installs only world and environment, see [api/openWorld.md](api/openWorld.md))
- [`engine.terrain`](api/terrain.md) terrain() Procedural terrain, data part: genInput watch retry rebuild edit
- [`engine.vegetation`](api/vegetation.md) vegetation() Vegetation: watch rebuild define get list isCut cut regrow instanceAt plantOf
- [`engine.calendar`](api/calendar.md) calendar() Time of day, day, seasons and clock-time timers: add onSeason untilMark
- [`engine.weather`](api/weather.md) weather() Weather state: set label
- [`engine.world`](api/world.md)  World data: add origin idOf get set move remove query forEachNear define view standIn …
- [`engine.net`](api/net.md)  net: reconnect
- [`engine.gen`](api/gen.md)  gen: add override get getNow verify filesChanged
- [`engine.grids`](api/grids.md)  grids: add loadTiled get list define preview
- [`engine.colliders`](api/colliders.md) colliders() Colliders: add walkable lineClear overlap sweep
- [`engine.rigid`](api/rigid.md) rigid() Real physics, Rapier: add ragdoll impulse setPosition addWheeled
- [`engine.cameras`](api/cameras.md)  Virtual cameras with priority: add live output forward right screenToGround list isLive
- [`engine.timeline`](api/timeline.md) timeline() Cutscenes, tweens: tween play skip
- [`engine.level`](api/level.md) level() Hand-built level: marker markersWith unload load track
- [`engine.triggers`](api/triggers.md) triggers() Trigger zones
- [`engine.swarm`](api/swarm.md)  swarm
- [`engine.settings`](api/settings.md) settings() Settings menu: get set applyPreset define defineSection reset save
- [`engine.characters`](api/characters.md) characters() Characters: findSpawn moveInput addVehicle support findPath walkAlong; Character, NPC; engine.characters.npcs: list add behavior tiers get character avoid (behavior and avoid: see recipes/09-npc-dialogue)
- [`engine.interactions`](api/interactions.md) interactions() Interaction prompts
- [`engine.dialogue`](api/dialogue.md) dialogue() Dialogue: define start say bubbles end
- [`engine.inventory`](api/inventory.md) inventory() Inventory: of define item transfer removeContainer contents
- [`engine.pickups`](api/pickups.md) pickups() pickups
- [`engine.quests`](api/quests.md) quests() Quests: define start state advance isDone isActive isFailed check list
- [`engine.photo`](api/photo.md) photo() Photo mode: take addCamera subject
- [`engine.nav`](api/nav.md) nav() Navmesh
- [`engine.content`](api/content.md) content() Content loading: load condition test run placeOf where template fields spawn
- [`engine.flow`](api/flow.md) flow() Game flow and scene transitions: define go transition
- [`engine.hud`](api/hud.md) hud() Objective markers, counters, progress bars: add
- [`engine.gfx.sky`](api/sky.md) sky() Sky dome, sun and daylight signals. sky: set override clouds layer replace addEnvironment radianceColor
- [`engine.gfx.fog`](api/fog.md) fog() Fog: set
- [`engine.gfx.water`](api/water.md) water() Water surface: ripple setShader normalMap
- [`engine.gfx.particles`](api/particles.md) particles() Particles: define emit attach addTrail count clear
- [`engine.gfx.decals`](api/decals.md) decals() Surface decals: define add clear
- [`engine.gfx.lightPool`](api/lightPool.md) lightPool() Light pool: add
- [`engine.gfx.hlod`](api/hlod.md) hlod() hlod: add
- [`engine.audio.music`](api/music.md) music() Background music: define play stop playStinger rules override
- [`engine.audio.ambience`](api/ambience.md) ambience() Ambience: add rules nearWater

## Custom drawing (only to replace how a module draws: the facades above are the entry; `engine.use(mine, { replaces })`, recipe 17 §8)
- [`engine.gfx.weather`](api/weatherDraw.md) weather() weather: defineField
- [`engine.gfx.terrain`](api/terrainDraw.md) terrain() terrain: recolor
- [`engine.gfx.vegetation`](api/vegetationDraw.md) vegetation() vegetation: setSway setColor setShadowRing kind

## Other
- [Utility functions](api/tools.md): pageParams PICTURE_SLOTS world net fakeNetwork webSocket grids followRig firstPersonRig fixedRig topDownRig shotRig swarm gen screenToGround sampleGrid ease checkOptions readParams threePatches terrainMaterial mergeColored applyEffects bakeVertexAO …
