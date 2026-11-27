// Module and domain error codes (merged into ERROR_CODES by errorCodes.js).
// Plain data with no imports (node tools load ERROR_CODES through threedog/error-hints).

/** @type {Record<string, { fix: string, docs: string[], brief?: boolean }>} */
export const MODULE_ERROR_CODES = {
  'ambience-rule': {
    docs: ['api/ambience.md', 'api/audio.md'],
    fix: 'An ambience rule names no sound: give sound: a name registered in audio.sounds, or use a reverb / filter acoustic zone rule without sound.' },
  'camera-clamped': {
    docs: ['recipes/21-camera.md', 'api/cameraRig.md'],
    fix: 'A camera value the game asked for is outside the range of the rig, so the rig kept it inside, as documented. Widen the range the message names: followCamera({ minDistance, maxDistance, minPitch, maxPitch }), or set it on engine.cameraRig.' },
  'camera-option': {
    docs: ['recipes/21-camera.md §6', 'api/cameraRig.md'],
    fix: 'A camera option is wrong: projection is \'perspective\' or \'orthographic\' (orthographic needs size > 0 and an EngineCamera or a real OrthographicCamera), engine.camera takes a THREE.PerspectiveCamera or THREE.OrthographicCamera, ' +
      'ground / shots use the values the message lists.' },
  'character-option': {
    docs: ['api/characters.md', 'recipes/13-animation.md', 'recipes/02-npc.md'],
    fix: "A character / NPC option or model name is wrong: the message names the option and the accepted forms, and an unknown model lists the registered ones. An NPC's interact is { op: 'name', args?, ... } or null; characters.support(object, { carry, id }) takes an Object3D with meshes, a listed carry mode and a unique id." },
  'collision-misuse': {
    docs: ['api/collision.md'],
    fix: 'A collision call got a wrong argument, e.g. collision.addBlocked needs fn(x, z) => boolean.' },
  'content-id': {
    docs: ['recipes/20-content-actions-save.md §"Save format"', 'api/content.md'],
    fix: 'A content id is invalid (contains # or /) or defined twice across content files, or a rename table is malformed. Ids are ' +
      'unique per kind across files; saves match on them, so rename through the rename table.' },
  'content-misuse': {
    docs: ['recipes/20-content-actions-save.md', 'api/content.md'],
    fix: 'content.load / content files hold something the loader cannot use (an unknown key, a rule needing a module that is not ' +
      'installed, a malformed field table). Install the module named in the message or fix the entry it points at.' },
  'content-pack': {
    docs: ['recipes/20-content-actions-save.md §1b', 'api/content.md'],
    fix: 'A content pack is not a plain object, carries code where data is expected, or defines a key another pack already has. ' +
      'Give each pack its own ids.' },
  'content-template': {
    docs: ['recipes/30-templates.md', 'api/content.md'],
    fix: 'A content template definition or instance is invalid (missing model, an onUse without op, a key that is not a template ' +
      'field, a module it needs not installed). The message names the template and the field to fix.' },
  'inventory-misuse': {
    docs: ['recipes/03-items-pickups.md', 'api/inventory.md'],
    fix: "inventory.define(id): an item id may not contain '#', which marks entry keys (sword#3). Pick an id without it." },
  'grids-misuse': {
    docs: ['recipes/29-grid.md', 'api/grids.md'],
    fix: "grids(): a grid or item name is unknown or defined twice, a mapping lacks toCell / center, or a layer / preview material is not a three.js material or has nothing to draw on. Use a listed name, or the form in the message." },
  'content-layer-ignored': {
    docs: ['recipes/05-props-bake.md'],
    fix: 'collide.layer works on an upright prop only (a tilted one is held by collider3d, which has no layers): stand the model up, or drop the layer; until then it stops every mover.' },
  'level-layer-ignored': {
    docs: ['recipes/10-blender-level.md §1', 'api/level.md'],
    fix: 'The custom property layer on a col_ mesh must be one non-empty text (the name a character lists in passes). Fix it in Blender; until then the wall stops every mover.' },
  'level-node': {
    docs: ['recipes/10-blender-level.md', 'api/level.md'],
    fix: 'A level node points at content that is not defined, clashes with another record, or is used before the level loaded. Define ' +
      'the content id, or wait for level:loaded.' },
  'light-type': {
    docs: ['api/lightPool.md'],
    fix: 'lights / lightPool got a light type it does not pool. Use one of the listed types and reserve slots for it.' },
  'music-track': {
    docs: ['api/music.md'],
    fix: 'A music track is defined twice or has neither url nor stems. Define each track once with { url } or { stems }.' },
  'net-option': {
    docs: ['recipes/27-net.md', 'api/net.md'],
    fix: 'net() needs role \'host\' or \'client\' and a transport; reconnect() is for clients only.' },
  'rigid-misuse': {
    docs: ['recipes/11-physics.md §3', 'api/rigid.md'],
    fix: "The message says which: an id already used by another body or vehicle (give each its own id); a mesh that another body or a character already owns (one object, one physics owner: remove the first, or give the second its own object); joints lost when newGame / a load rebuilt the physics world (re-create them in a rigid:rebuilt listener, recipe 11 section 3 \"Joints\"); rigid.ragdoll() got something it cannot drive (a skinned character out of its vehicle, with the bones named when they cannot be read); or a moving body left the terrain colliders and froze (raise rigid({ terrainRing }) if it must keep moving there, recipe 11 section 3)." },
  'settings-row': {
    docs: ['api/settings.md'],
    fix: 'A settings row nobody owns or nobody draws. settings.set() with a key no row owns: use a listed key, add the tab that has the row (settings({ sections })) or define it: settings.define(key, default, apply). A defined row the menu cannot draw, in a missing tab, or drawn twice: give it min/max or options, a tab that exists, or menu: false when your own tab draws it.' },
  'settings-tab': {
    docs: ['api/settings.md'],
    fix: 'settings({ sections }) contains a built-in section that does not exist. Use a listed name, or register one with engine.settings.addSection(id, { title, render }).' },
  'time-owner-conflict': {
    docs: ['recipes/06-clock-events.md §"The time table: read the current game time"', 'api/calendar.md'],
    fix: 'calendar() and sky({ time }) both set the time of day. calendar owns time while it is installed: move the starting time to calendar({ time }) and remove sky({ time }).' },
  'save-provider-changed': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'The module of a save part was unloaded or replaced while an earlier part of the same load was still loading, so the data read for it has nobody to take it. The load failed and rolled back (the data stays in the save). Do not unload or replace modules while a load is in flight; retry the load.' },
  'rollback-incomplete': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A rollback could not restore one save part: its save() gave nothing before and it has no new-game state to go back to, so it keeps what the failed load or op wrote. ' +
      'Make that part\'s save() return restorable data (or give it a new-game state), then reload the page before retrying.' },
  'clock-time': {
    docs: ['recipes/06-clock-events.md', 'api/calendar.md'],
    fix: "A clock time (?time= in the URL, calendar({ time }), sky({ time }), a schedule's at, calendar.at / between, skip({ to })) is 'HH:MM' such as '18:30' or a fraction of the day 0-1 such as 0.75; words like 'night' are not times." },
  'calendar-option': {
    docs: ['recipes/06-clock-events.md', 'api/calendar.md'],
    fix: 'A calendar option, season name or scenario season is wrong (day length not > 0, a season list entry without name / days, a season the ' +
      'calendar does not have). Day, time, seasons and hours per day are calendar({...}) options; sky({ time }) is only the fixed time drawn without a calendar.' },
  'sky-option': {
    docs: ['recipes/08-weather-sky.md', 'api/sky.md'],
    fix: 'A sky or clouds option has a wrong value (day length, days and seasons are calendar() options). Own GLSL goes through ' +
      'engine.sky.clouds() and engine.sky.layer(), not an option key. The message lists the accepted values.' },
  'terrain-chunk-failed': {
    docs: ['recipes/28-terrain.md §7', 'api/terrain.md'],
    fix: 'A terrain chunk failed on every try and stays empty (no ground, no collision there). Usually the height / groundType / placement rule ' +
      'throws at that spot: fix what it reads, then engine.terrain.retry() sends the failed chunks again (terrain:chunkFailed names each one).' },
  'terrain-option': {
    docs: ['recipes/28-terrain.md', 'api/terrain.md'],
    fix: 'A terrain option or terrain edit is wrong (shape mask missing, a brush number not a number, an unknown paint). Use the form ' +
      'in the message.' },
  'vegetation-option': {
    docs: ['api/vegetation.md', 'recipes/36-ground-plants.md §"Plants and wind"'],
    fix: 'A vegetation option is wrong: positions entries, densityMap form, fade range or a model with several materials. Fix the ' +
      'entry the message points at.' },
  'vegetation-ignored': {
    docs: ['api/vegetation.md', 'recipes/36-ground-plants.md §"Plants and wind"'],
    fix: 'A model given to vegetation.define has an attribute (uv, color ...) on only some meshes; one instanced geometry keeps only what every mesh has, so its ' +
      'material draws without it. Give every mesh the attribute (a plain uv / white color on the parts that need none), or define the parts as separate species.' },
  'water-option': {
    docs: ['api/water.md', 'recipes/44-water-weather-hooks.md'],
    fix: 'A water option is wrong; own GLSL goes through engine.water.shader({ wave, surface }) and must define the function the message names.' },
  'weather-option': {
    docs: ['api/weather.md', 'recipes/44-water-weather-hooks.md'],
    fix: "A weather type, field, pool, particle definition or weather.set argument is wrong. The message lists the defined types and the accepted forms." },
  'world-option': {
    docs: ['recipes/18-world.md', 'api/world.md'],
    fix: 'A world option is wrong (an anchor shape, a simulate channel that is not a time channel). Use the form in the message.' },
  'material-option': {
    docs: ['recipes/09-materials-lights-models.md §1', 'recipes/43-shader-patches-surfaces.md §"Ready-made effects: `detail`"'],
    fix: 'A material / surface / detail / lighting spec is wrong: an unknown type, texture slot or setting, or GLSL that does not define ' +
      'the function the slot expects. The message names the key and the accepted values.' },
  'post-effect': {
    docs: ['api/post.md', 'recipes/52-around-the-picture.md §"Post effect chain"'],
    fix: 'A post effect is malformed or clashes: engine.post.add takes a three.js Pass, a node function (WebGPU) or { name, create | node | fuse }, ' +
      'with a unique name and a known slot. Change an existing effect with its handle (engine.post.get(name).set(params), .enabled); add one with engine.post.add (the one way).' },
  'post-effect-failed': {
    docs: ['recipes/52-around-the-picture.md §"Post effect chain"'],
    fix: "The device could not build the shader of a post effect's own pass (a driver compiler error, or a device limit), so the engine holds that effect off and " +
      'the frame draws without it. The message ends with what the device said. Same picture on other devices: nothing to do. ' +
      'To run it here: change the option the error points at, then remove the effect and add it again.' },
  'own-frame': {
    docs: ['THREE.md', 'recipes/52-around-the-picture.md §"Post effect chain"'],
    fix: 'The game draws the canvas itself (its own composer.render() / renderer.render outside engine.onRender), so the engine yielded ' +
      'the frame. Intended: nothing to do. To get the engine frame back delete your render call; to add a pass to it use engine.post.add(pass).' },
  'shader-patch': {
    docs: ['recipes/43-shader-patches-surfaces.md §"Patch a slot"'],
    fix: 'A shader patch is malformed: glsl goes with a slot name (a string per slot), raw anchors use vertex / fragment, and the ' +
      'material must provide what the patch needs. The message lists the slot names.' },
  'renderer-backend': {
    docs: ['recipes/50-own-renderer.md'],
    fix: "The WebGPU route could not start as asked: WebGPU is unavailable with fallback: 'error', a NodeMaterial met fallback: 'webgl' " +
      "(WebGLRenderer cannot draw TSL; use fallback: 'webgl2'), a WebGL-only material is in the scene, or threedog/tsl is not imported. The message names which." },
  'photo-path-trace': {
    docs: ['recipes/26-ui-parts.md §"Photo mode: the picture"', 'api/photo.md'],
    fix: "photo.trace() could not trace: the game's import is missing (npm i -D three-gpu-pathtracer three-mesh-bvh, then photo({ pathTracer: () => import('three-gpu-pathtracer/webgpu') }), or 'three-gpu-pathtracer' on WebGL), " +
      'the page runs the WebGL2 fallback, no sample arrived in time, a traced photo is still accumulating, or the engine was disposed. The message names which.' },
  'ui-misuse': {
    docs: ['recipes/26-ui-parts.md', 'api/hud.md'],
    fix: 'A UI part, theme or toast call is wrong (an unknown part or verb, a value of the wrong type, the engine not passed first). ' +
      'The message lists the defined parts and the accepted forms.' },
  'module-needs': {
    docs: ['recipes/14-custom-module.md', 'recipes/18-world.md', 'api/engine.md'],
    fix: "A call needs a module that is not installed or not ready yet (the data of NPCs, props and pickups lives in world(), pickups need interactions(), timeline say needs dialogue(), rigid bodies need engine.start() first). Install the module named in the message before the one that needs it (openWorld() already includes world()), or call after engine:ready." },
  'tween-property': {
    docs: ['api/timeline.md'],
    fix: 'A tween names a property path that does not exist or is not a number / color / vector. Check the path (a.b.c) against the object.' },
  'level-size': {
    docs: ['api/level.md'],
    fix: 'The level is larger than the heightfield resolution allows, so the cell was enlarged (coarser ground). Pass a larger ' +
      'cellSize on purpose, or split the level.' },
  'nav-build': {
    docs: ['recipes/12-navmesh.md', 'api/nav.md'],
    fix: 'The navmesh could not be built from this geometry; paths fall back. The message has the builder\'s reason (usually too few ' +
      'walkable triangles or wrong cell sizes).' },
  'fog-fallback': {
    docs: ['recipes/56-webgpu-tsl.md §"Sky and fog hooks"', 'recipes/34-environment-lighting.md §"Fog: plain three.js, signals, your own math"'],
    fix: "On WebGPU the engine reads the color of scene.fogNode = fog(color, factor) only when color is a THREE.Color, color(..) or uniform(Color) (new THREE.Color(0xaabbcc), color(0xaabbcc)). With a computed color the sky dome's fog band, the water's grazing reflection and the horizon check cannot follow your fog. Give fog() a color(..) or uniform(Color), or set scene.fog too." },
  'nav-fallback': {
    docs: ['recipes/12-navmesh.md §5', 'api/nav.md'],
    fix: 'nav() builds its mesh from the ground of a level. With none (procedural terrain, or a level still loading) paths use collision A*: they work but ignore nav links, crowds and floor changes. Load a level for a navmesh, or ignore this if A* is what you want.' },
  'nav-link': {
    docs: ['recipes/12-navmesh.md §6', 'api/nav.md'],
    fix: 'A nav link needs both ends within its radius of the mesh (which stops about the agent radius short of every edge) and within maxClimb of its height, and the places ' +
      'where they meet the mesh in the same tile or neighbouring tiles (a tile is tileSize x cellSize meters). Move the end onto walkable ground, raise radius, split a long link in two, or raise tileSize.' },
  'nav-height': {
    docs: ['recipes/12-navmesh.md §5', 'api/nav.md'],
    fix: 'A height given to a path or a stop is more than a body height from every walkable surface at that spot, so the nearest surface was used. Leave y out to mean the ground, or give the height of the floor you mean.' },
  'grid-overlap': {
    docs: ['recipes/29-grid.md §2', 'api/grids.md'],
    fix: 'Two grid items claim the same cell; the second is skipped. Move one, or remove the other first.' },
  'grid-orphan': {
    docs: ['recipes/29-grid.md §2', 'api/grids.md'],
    fix: 'A placed record names an item the content no longer defines, so it has no size and takes no cells; the record is kept. Define the item again, or remove the record with grid.remove.' },
  'module-requires': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: "A module requires a capability ('world', 'inventory') no installed module provides yet. Install the engine's part of that name first (engine.use(world(), mine())), or your own module with provides: ['<name>'] (a typo is suggested in the message)." },
  'module-provides': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: "provides is a list of exclusive slot names (provides: ['inventory']); a slot name must not be a shared value's name." },
  'module-replaces': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: "engine.use(mine(), { replaces: 'slot' }): an installed module must hold the slot, a module in the same call must provide it, and no other module may require the old one by its module name (require the slot). The world holds every record, so it is never replaced under modules that use it or after start(): install your world before the modules that need it." },
  'module-cycle': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: 'before / after constraints of two or more modules point at each other. Remove one of them or give a module a different stage.' },
  'module-type': {
    docs: ['recipes/14-custom-module.md §"Type: what the module"'],
    fix: "A module's type names what it owns: 'rules' (game logic, the default), 'world' | 'picture' | 'actor' | 'ui' | 'net' | 'tool' (core/engine/moduleTypes.js). This one is not a type: a typo?" },
  'module-type-rule': {
    docs: ['recipes/14-custom-module.md §"Type: what the module"'],
    fix: 'A warning, the call went through: a module did something its type does not usually own (a picture module defining an op or writing world records, a ui module binding keys or registering a save part). Move that part into a module of the right type, or change the type, as the message says, or leave it if the game means it.' },
  'module-stage': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: 'Modules sort by stage (+ before / after), not by number. Use one of the listed stage names.' },
  'module-name': {
    docs: ['recipes/14-custom-module.md'],
    fix: 'The module name becomes engine.<name>; it must not be an existing engine property, another module name or a capability another module provides (requires and engine.<name> would reach different modules).' },
  'module-handle': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: "ctx.track(handle) (the ctx install / init receive) and engine.session.track(handle) take something with remove(), such as the result of events.on / onFixed / clock.after; ctx.borrow(obj, values) takes two objects, and one property has one holder at a time: end the first borrow, or use a shared point (engine.mod) when several parties want the value. A handle tracked after its module was unloaded (an async init resuming after replaces / unload) is removed at once: check what the init does after its await." },
  'module-called': {
    docs: ['recipes/01-new-game.md', 'api/engine.md'],
    fix: 'engine.use() takes the module object: write engine.use(sky()), not engine.use(sky).' },
  'describe-name': {
    docs: ['recipes/16-dev-bridge.md', 'api/engine.md'],
    fix: 'describe.add names share one namespace with the standard fields and module names. Pick a unique name.' },
  'input-keys': {
    docs: ['recipes/01-new-game.md', 'api/input.md'],
    fix: "Keys are names like 'KeyE', 'Space', 'PadA', 'Mouse0'. The engine binds no gameplay key on its own and modules take no keys option: bind the action the module declares, createEngine({ bindings: { ...presets.bindings.<name> } }) or engine.input.bind('<action>', ['KeyX']); [] = deliberately no key." },
  'interaction-option': {
    docs: ['api/interactions.md', 'recipes/03-items-pickups.md'],
    fix: "interactions.add(): hold is seconds the key stays down (a number >= 0), radius is meters > 0 (Infinity = from anywhere), counter is a HUD counter name, and a once item needs its own stable id or mesh.name. Fix the option the message names." },
  'hud-option': {
    docs: ['api/hud.md', 'recipes/26-ui-parts.md'],
    fix: "A hud element option is wrong: anchor is one of the listed corners / edges, a counter value is a number or text, and hud.bump needs a counter that shows a number. Fix the option the message names." },
  'describe-threw': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: "A module's describe(e, ctx) hook threw; describe() put { error, code } under that module's name and kept the rest. Fix the " +
      'hook named in the message (it must return plain data or nothing).' },
  'world-plain': {
    docs: ['recipes/18-world.md §9', 'api/world.md'],
    fix: "A saved record holds a three.js object, function or class instance. World data must be JSON-like (it is saved and may go to a worker): write { x, y, z } for a vector. A model: world.present('crate', { build: rec => mesh }), then world.view(id) gets it. Nothing to save: world.add(rec, { save: false }) may hold anything." },
  'pickup-misuse': {
    docs: ['recipes/03-items-pickups.md', 'api/inventory.md'],
    fix: "pickups.spawn() got a wrong value (give is an item id, which needs inventory(), or a function (e, { actor }) => result; radius is a positive number), or engine.pickups.material got something that is not a three.js material." },
  'world-id': {
    docs: ['recipes/18-world.md', 'api/world.md', 'recipes/03-items-pickups.md'],
    fix: "Two things claim one id: every world record (props, pickups, NPCs, template instances) shares one id space. Omit id to auto-number, give each its own id, or use world.set(id, patch) to update the existing record." },
  'world-record': {
    docs: ['recipes/18-world.md', 'api/world.md'],
    fix: 'The id was never added, was removed, or is misspelled. world.query({ kind }) lists what exists.' },
  'world-add': {
    docs: ['recipes/18-world.md', 'api/world.md'],
    fix: 'world.add({ kind, position, ... }) needs a kind; initial records need a stable id; id and kind of an existing record cannot be changed by set().' },
  'world-present': {
    docs: ['recipes/18-world.md', 'api/world.md'],
    fix: 'present(kind, { build }) must return a three.js object (or use show: rec => false to hide). Errors inside build also land here.' },
  'bad-position': {
    docs: ['CONVENTIONS.md', 'api/world.md'],
    fix: "A position was NaN, out of range or the wrong shape: a Vector3 used like an array (v[0]), a missing field, a division by zero upstream, or the old (x, z) number form. A position is one argument: a Vector3, [x, y, z] or { x, z }; a 2-element [x, z] array does not work." },
  'state-value': {
    docs: ['recipes/16-dev-bridge.md'],
    fix: 'applyState got a value it cannot use: the message names the key and the accepted forms. Nothing was applied.' },
  'content-place': {
    docs: ['recipes/20-content-actions-save.md §1b', 'api/content.md'],
    fix: 'content.load references a place that has no coordinates, or needs world() for props / pickups. Give the place in content.load({ places }) or add the marker to the level.' },
  'container': {
    docs: ['recipes/03-items-pickups.md §"Chests / corpses"', 'api/inventory.md'],
    fix: 'Container id / capacity / count was invalid, or a container used in transfer was never created. Create it first with inventory.container(id, { capacity }).' },
  'npc-behavior': {
    docs: ['recipes/02-npc.md §"Changing behavior / custom"', 'api/characters.md'],
    fix: 'The schedule / behavior name is unknown. Register it with engine.npcs.behavior(name, { near, far }) before npcs.add, or use a listed built-in.' },
  'unknown-option': {
    docs: ['api/engine.md', 'CONVENTIONS.md'],
    fix: 'An options key is misspelled or does not exist for this call (ignored, so the feature silently does nothing). Use the suggested key or one of the listed options.' },
  'unknown-name': {
    docs: ['CONVENTIONS.md', 'api/engine.md'],
    fix: 'A name (action, item, asset, weather, text key, ...) was never registered or has a typo. The message lists the registered names.' },
  'event-typo': {
    docs: ['api/events.md'],
    fix: "This event name is one letter or so from an engine event, and nothing emits it. Use the suggested name; if this really is a new event of your own, ignore the warning." },
  'owned-prop': {
    docs: ['recipes/52-around-the-picture.md §"Who writes it"', 'THREE.md'],
    fix: 'The engine wrote this value on its own (sky, camera, fog distance ...); your direct write took it over, so the engine no longer changes it. Intended: say so with the manual() call in the message. Not intended: give it back with manual(key, false) and adjust it with set(...).' },
  'picture-held': {
    docs: ['recipes/62-picture-code.md §3f'],
    fix: 'A picture value is held by a part (provides) and other code wrote it, so one of the two never reaches the screen. Delete the stray write; or swap the holder with engine.use(mine(), { replaces: slot }); or, when both need a say, make it a shared value the holder reads (recipes/62-picture-code.md §3f).' },
  'picture-leftover': {
    docs: ['recipes/62-picture-code.md §3f'],
    fix: "A picture part was removed and what it added stayed. In its install, hand each thing to ctx.track({ remove() { ... } }) (or undo it in dispose), so it goes with the part (recipes/62-picture-code.md §3f)." },
  'module-unuse': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: "engine.unuse(name): the module must be installed, and no other module may still require it or a slot only it provides. Unload the dependent first, or swap the provider with engine.use(mine(), { replaces: 'slot' })." },
  'picture-conflict': {
    brief: true,
    docs: ['recipes/62-picture-code.md §3e'],
    fix: 'Two places write this value, so one write never shows. Pick the one that owns the value and delete the other, or turn the second into a signal the owner reads (recipes/62-picture-code.md §3c). Both lines are in the message.' },
  'camera-kind': {
    docs: ['recipes/21-camera.md', 'api/cameraRig.md'],
    fix: 'setCamera() got an unknown camera kind. Use one of the listed kinds; for a camera of your own, take it with engine.takeCamera(owner) and place engine.camera yourself (recipes/21-camera.md).' },
  'camera-none': {
    docs: ['recipes/21-camera.md', 'api/cameraRig.md'],
    fix: 'setCamera() switches between camera kinds once a camera module is installed. Install one first: engine.use(fixedCamera({ position, lookAt })) (or followCamera / firstPersonCamera / rtsCamera), or name one: openWorld({ camera: \'follow\' }).' },
  'movement': {
    docs: ['api/characters.md', 'api/engine.md'],
    fix: "createEngine({ movement }): every movement value is a number > 0. A typo in a name gives undefined; the message names the key." },
  'commit-fallback': {
    docs: ['api/jobs.md'],
    fix: "commits.request() needs fallback: () => result. Async results apply at fixed steps; when a result is late, the fallback computes it on the main thread, so the outcome never depends on machine speed." },
  'asset-critical': {
    docs: ['recipes/05-props-bake.md §3', 'api/assets.md'],
    fix: 'An asset marked critical: true in the manifest (or an engine.loading.track step) failed, so start() stopped instead of starting a broken game. The line names the file, HTTP status and manifest. Fix the path or the file; if the game can run without it, drop critical so it falls back. engine.loading.list({ phase: "failed" }) or threedog loading shows every failure.' },
  'asset-missing-ref': {
    docs: ['recipes/05-props-bake.md', 'api/assets.md'],
    fix: 'The model file loaded, but a file it references (texture image or .bin) is missing, usually after moving the .gltf without its folder or a case mismatch in the referenced name. Export as .glb (everything in one file) or copy the referenced files next to it.' },
  'asset-needs': {
    docs: ['recipes/05-props-bake.md §2f', 'api/assets.md'],
    fix: 'A model file lacks a node or animation clip its manifest entry declares in needs: { nodes, clips }, usually a re-export that dropped or renamed it. The line names each missing part and the closest name in the file. Restore it in the model (Blender: keep the name, check the action is not unused and has a fake user or is in an NLA track), or change needs. `threedog assets check` reads the same declaration from the glb without running the game.' },
  'asset-not-loaded': {
    docs: ['api/assets.md', 'recipes/05-props-bake.md'],
    fix: 'assets.modelNow only hands out a model something already loaded; it never starts a load. A code-built model loads too (built, or read from the bake cache). Write `modelNow(name) ?? await model(name)`, or mark it preload: true and await assets.preload() before the code that must not wait.' },
  'asset-lod': {
    docs: ['recipes/15-perf.md §4a', 'api/assets.md'],
    fix: 'assets.lod and a prop\'s lod need level files from `threedog assets optimize --lod` (skipped models say why in its report), distances as rising meters, and levels made from the same version of the model. A LOD object is never batched, so for many copies of a light model drop lod and let engine.batching draw them.',
  },
  'asset-fallback-cycle': {
    docs: ['api/assets.md'],
    fix: 'Entries name each other as fallback (A falls back to B, B back to A), so a failed load would wait on itself forever. The line lists the chain. Give one of them no fallback, or point it at a file that loads.' },
  'asset-load': {
    docs: ['api/assets.md', 'recipes/05-props-bake.md'],
    fix: "Read the reason in the message first. \"called before the backend is initialized\" means the load ran before engine.start() finished: await engine.start() first, or register the file in a manifest. Otherwise the file was not found (404) or is not valid. Check the path (files under public/ are served from /), the extension, and the case of the name. A file that is not critical falls back (a registered fallback, a stand-in texture, silence) and the game runs on; engine.loading.get(name) has the details." },
  'audio-unsupported': {
    docs: ['api/audio.md'],
    fix: 'No AudioContext in this browser / test environment. Guard calls with typeof AudioContext, or skip audio in headless tests.' },
  'indexeddb': {
    docs: ['api/saves.md', 'recipes/20-content-actions-save.md §"Save failures and versions"'],
    fix: 'Saves use IndexedDB, which is blocked in private windows and some embedded browsers. Test in a normal window, or export / import the save as a file.' },
  'gameplay-frozen': {
    docs: ['recipes/16-dev-bridge.md §8', 'recipes/14-custom-module.md §2'],
    fix: 'In dev / tests a gameplay error freezes the game on purpose, so half-applied state is not mistaken for normal. Read the error printed with it (engine.error has where + message), fix it, reload.' },
  'canvas-released': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() gave the WebGL context back to the browser, so that canvas cannot draw again. Create the new engine on a new canvas, or dispose the old one with engine.dispose({ keepContext: true }).' },
  'dispose-options': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() takes nothing or { keepContext: true }.' },
  'tsl-misuse': {
    docs: ['recipes/43-shader-patches-surfaces.md'],
    fix: "A threedog/tsl function cannot work here; the message says why. Usually: pass the engine, draw with the engine renderer, on a Mesh or InstancedMesh." },
  'vertex-inputs': {
    docs: ['recipes/56-webgpu-tsl.md §"The engine\'s shader"'],
    fix: "One program needs more vertex inputs than the device has (16 on most; WebGPU also 8 vertex buffers). The message counts what stacked up: geometry attributes the " +
      "material reads, the instance matrix (4) and color (1), last frame's matrix for temporalAA's velocity buffer (4), engine patches, your own attribute nodes. " +
      'Drop what is not read, pack per-instance values into one vec4, or move them to a storage buffer (instancedArray from three/tsl); temporalAA off frees 4.' },
  'texture-bindings': {
    docs: ['recipes/56-webgpu-tsl.md §"The engine\'s shader"'],
    fix: "One shader stage binds more sampled textures or samplers than the device allows (16 each on most). The message names the material and counts them, with the shadow maps " +
      "and environment / cube maps among them. Use fewer texture layers, pack maps into one texture's channels, or cast shadows from fewer lights." },
  'webgpu-needs-tsl': {
    docs: ['recipes/56-webgpu-tsl.md §"Turning it on"'],
    fix: "On WebGPURenderer the engine draws with node materials. Either threedog/tsl is not loaded (add import 'threedog/tsl' at the top of the entry), " +
      'or a part is written only as GLSL text: give it a tsl form too (a patch: tsl next to glsl; sky / fog hooks: { glsl, tsl }; a weather glsl spec: ' +
      'create(engine) returning your own node-material object). The message names the part.' },
  'swarm-full': {
    docs: ['recipes/65-swarm.md §"Time, saves, limits"'],
    fix: 'The swarm holds capacity objects and spawn returned -1, so that object does not exist. Raise capacity in engine.swarm({ capacity }), or remove objects sooner; describe().swarm.<name>.dropped counts the refused spawns.' },
  'swarm-handle': {
    docs: ['recipes/65-swarm.md §"The id rule"'],
    fix: 'free takes a handle, not a row: rows move when objects are removed. Inside onStep or near pass d.id[i]; to remove the object onStep is on, return false.' },
  'swarm-step': {
    docs: ['recipes/65-swarm.md'],
    fix: "swarm.onStep(fn) sets the one function that runs every fixed step: pass a function, once at setup, not from onFixed. Do several jobs in one function, or h.remove() the old one first." },
  'swarm-field': {
    docs: ['recipes/65-swarm.md'],
    fix: 'spawn() was given a name that is no column. Columns are x, y, z, the names in engine.swarm({ fields }), and with { color: true } r, g, b and the spawn key color.' },
  'swarm-name': {
    docs: ['recipes/65-swarm.md §"Time, saves, limits"'],
    fix: 'Swarm names are unique: they are the keys in describe() and in saves. Pick another name, or dispose() the old swarm first.' },
  'swarm-disposed': {
    docs: ['recipes/65-swarm.md §"Time, saves, limits"'],
    fix: 'This swarm was disposed. Make a new one with engine.swarm(options), or keep it and call clear() to empty it.' },
  'module-disabled': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: 'A picture or ui module (particles, sky, music, a panel...) threw and was switched off; the game keeps running without it. The error printed with it is the real cause.' },
  'decal-option': {
    docs: ['recipes/09-materials-lights-models.md §"Surface decals"', 'api/decals.md'],
    fix: 'engine.decals (define, add, material) got a wrong argument: define takes a non-empty name first, add takes a position or raycast hit and an optional defined kind.' },
};
