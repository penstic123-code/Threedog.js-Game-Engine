// Module and domain error codes (merged into ERROR_CODES by errorCodes.js).
// Plain data with no imports (node tools load ERROR_CODES through threedog/error-hints).

/** @type {Record<string, { fix: string, docs: string[], brief?: boolean }>} */
export const MODULE_ERROR_CODES = {
  'ambience-rule': {
    docs: ['api/ambience.md', 'api/audio.md'],
    fix: 'An ambience rule names no sound: give sound: a name registered in audio.sounds, or use a reverb / filter acoustic zone rule without sound.' },
  'camera-clamped': {
    docs: ['recipes/07-camera.md', 'api/cameras.md'],
    fix: 'A camera value the game asked for is outside the range of the rig, so the rig kept it inside, as documented. Widen the range the message names: followRig({ minDistance, maxDistance, minPitch, maxPitch }), or set it on the rig of the handle (handle.rig.maxDistance = 60).' },
  'camera-option': {
    docs: ['recipes/07-camera.md §8', 'api/cameras.md'],
    fix: 'A camera option is wrong: projection is \'perspective\' or \'orthographic\' (orthographic needs size > 0 and an EngineCamera or a real OrthographicCamera), engine.camera takes a THREE.PerspectiveCamera or THREE.OrthographicCamera, ' +
      'ground / shots use the values the message lists.' },
  'character-option': {
    docs: ['api/characters.md', 'recipes/08-animation.md', 'recipes/09-npc-dialogue.md'],
    fix: "A character / NPC option or model name is wrong: the message names the option and the accepted forms, and an unknown model lists the registered ones. An NPC's interact is { op: 'name', args?, ... } or null; characters.support(object, { carry, id }) takes an Object3D with meshes, a listed carry mode and a unique id." },
  'collision-misuse': {
    docs: ['api/colliders.md'],
    fix: 'A collision call got a wrong argument, e.g. colliders.add needs fn(x, z) => boolean.' },
  'content-id': {
    docs: ['recipes/04-content-save.md §"Save format"', 'api/content.md'],
    fix: 'A content id is invalid (contains # or /) or defined twice across content files, or a rename table is malformed. Ids are ' +
      'unique per kind across files; saves match on them, so rename through the rename table.' },
  'content-misuse': {
    docs: ['recipes/04-content-save.md', 'api/content.md'],
    fix: 'content.load / content files hold something the loader cannot use (an unknown key, a rule needing a module that is not ' +
      'installed, a malformed field table). Install the module named in the message or fix the entry it points at.' },
  'content-pack': {
    docs: ['recipes/04-content-save.md §2', 'api/content.md'],
    fix: 'A content pack is not a plain object, carries code where data is expected, or defines a key another pack already has. ' +
      'Give each pack its own ids.' },
  'content-template': {
    docs: ['recipes/04-content-save.md', 'api/content.md'],
    fix: 'A content template definition or instance is invalid (missing model, an onUse without op, a key that is not a template ' +
      'field, a module it needs not installed). The message names the template and the field to fix.' },
  'inventory-misuse': {
    docs: ['recipes/10-items-quests.md', 'api/inventory.md'],
    fix: "inventory.define(id): an item id may not contain '#', which marks entry keys (sword#3). Pick an id without it." },
  'grids-misuse': {
    docs: ['recipes/16-world.md', 'api/grids.md'],
    fix: "grids(): a grid or item name is unknown or defined twice, a mapping lacks toCell / center, a layer / preview material is not a three.js material or has nothing to draw on, a tile set is incomplete, or a Tiled file could not be read (XML instead of JSON, missing file, unsupported setting: the message says the Tiled menu that fixes it). Use a listed name, or the form in the message." },
  'content-layer-ignored': {
    docs: ['recipes/20-models-assets.md'],
    fix: 'collide.layer works on an upright prop only (a tilted one is held by Rapier, which has no layers): stand the model up, or drop the layer; until then it stops every mover.' },
  'level-layer-ignored': {
    docs: ['recipes/19-level-blender.md §1', 'api/level.md'],
    fix: 'The custom property layer on a col_ mesh must be one non-empty text (the name a character lists in passes). Fix it in Blender; until then the wall stops every mover.' },
  'level-node': {
    docs: ['recipes/19-level-blender.md', 'api/level.md'],
    fix: 'A level node points at content that is not defined, clashes with another record, or is used before the level loaded. Define ' +
      'the content id, or wait for level:loaded.' },
  'light-type': {
    docs: ['api/lightPool.md'],
    fix: 'lights / lightPool got a light type it does not pool. Use one of the listed types and reserve slots for it.' },
  'music-track': {
    docs: ['api/music.md'],
    fix: 'A music track is defined twice or has neither url nor stems. Define each track once with { url } or { stems }.' },
  'music-rules-override': {
    docs: ['api/music.md'],
    fix: 'music.play() or stop() was called while track rules are on: it acts as music.override(name) and the rules stay paused until the override handle is removed (music.override(name).remove() hands them back). Call override() directly to say so, or turn the rules off.' },
  'net-option': {
    docs: ['recipes/30-net.md', 'api/net.md'],
    fix: 'net() needs role \'host\' or \'client\' and a transport; reconnect() is for clients only.' },
  'rigid-misuse': {
    docs: ['recipes/13-physics.md §3', 'api/rigid.md'],
    fix: "The message says which: an id already used by another body or vehicle (give each its own id); a mesh that another body or a character already owns (one object, one physics owner: remove the first, or give the second its own object); joints lost when newGame / a load rebuilt the physics world (re-create them in a rigid:rebuilt listener, recipe 13 section 3 \"Joints\"); rigid.ragdoll() got something it cannot drive (a skinned character out of its vehicle, with the bones named when they cannot be read); or a moving body left the terrain colliders and froze (raise rigid({ terrainRing }) if it must keep moving there, recipe 13 section 3)." },
  'settings-row': {
    docs: ['api/settings.md'],
    fix: 'A settings row nobody owns or nobody draws. settings.set() with a key no row owns: use a listed key, add the tab that has the row (settings({ sections })) or define it: settings.define(key, default, apply). A defined row the menu cannot draw, in a missing tab, or drawn twice: give it min/max or options, a tab that exists, or menu: false when your own tab draws it.' },
  'settings-tab': {
    docs: ['api/settings.md'],
    fix: 'settings({ sections }) contains a built-in section that does not exist. Use a listed name, or register one with engine.settings.defineSection(id, { title, render }).' },
  'time-owner-conflict': {
    docs: ['recipes/02-time-events.md §"The time table: read the current game time"', 'api/calendar.md'],
    fix: 'calendar() and sky({ time }) both set the time of day. calendar owns time while it is installed: move the starting time to calendar({ time }) and remove sky({ time }).' },
  'save-provider-changed': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'The module of a save part was unloaded or replaced while an earlier part of the same load was still loading, so the data read for it has nobody to take it. The load failed and rolled back (the data stays in the save). Do not unload or replace modules while a load is in flight; retry the load.' },
  'rollback-incomplete': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A rollback could not restore one save part: its save() gave nothing or threw before and it has no new-game state to go back to (a save() that threw is never replaced by the new-game state: its real state is unknown), so it keeps what the failed load or op wrote. ' +
      'Make that part\'s save() return restorable data (or give it a new-game state), then reload the page before retrying.' },
  'clock-time': {
    docs: ['recipes/02-time-events.md', 'api/calendar.md'],
    fix: "A clock time (?time= in the URL, calendar({ time }), sky({ time }), a schedule's at, calendar.add, skip({ to })) is 'HH:MM' such as '18:30' or a fraction of the day 0-1 such as 0.75; words like 'night' are not times." },
  'calendar-option': {
    docs: ['recipes/02-time-events.md', 'api/calendar.md'],
    fix: 'A calendar option, season name or scenario season is wrong (day length not > 0, a season list entry without name / days, a season the ' +
      'calendar does not have). Day, time, seasons and hours per day are calendar({...}) options; sky({ time }) is only the fixed time drawn without a calendar.' },
  'sky-option': {
    docs: ['recipes/18-sky-weather-water.md', 'api/sky.md'],
    fix: 'A sky or clouds option has a wrong value (day length, days and seasons are calendar() options). Your own tsl goes through ' +
      'engine.gfx.sky.clouds() and engine.gfx.sky.layer(), not an option key. The message lists the accepted values.' },
  'terrain-chunk-failed': {
    docs: ['recipes/17-terrain-plants.md §9', 'api/terrain.md'],
    fix: 'A terrain chunk failed on every try and stays empty (no ground, no collision there). Usually the height / groundType / placement rule ' +
      'throws at that spot: fix what it reads, then engine.terrain.retry() sends the failed chunks again (terrain:chunkFailed names each one).' },
  'gen-kind': {
    docs: ['recipes/16-world.md §7', 'api/gen.md'],
    fix: 'A procedural generator kind is wrong or missing: add it with engine.gen.add (a module { name, run, cell?, inputs?, params? }, ' +
      'usually the default export of virtual:threedog-gen), give a celled kind its cell, keep inputs free of circles, and return plain data from run.' },
  'terrain-option': {
    docs: ['recipes/17-terrain-plants.md', 'api/terrain.md'],
    fix: 'A terrain option or terrain edit is wrong (shape mask missing, a brush number not a number, an unknown paint). Use the form ' +
      'in the message.' },
  'vegetation-option': {
    docs: ['api/vegetation.md', 'recipes/17-terrain-plants.md §"Plants and wind"'],
    fix: 'A vegetation option is wrong: positions entries, densityMap form, fade range or a model with several materials. Fix the ' +
      'entry the message points at.' },
  'vegetation-ignored': {
    docs: ['api/vegetation.md', 'recipes/17-terrain-plants.md §"Plants and wind"'],
    fix: 'A model given to vegetation.define has an attribute (uv, color ...) on only some meshes; one instanced geometry keeps only what every mesh has, so its ' +
      'material draws without it. Give every mesh the attribute (a plain uv / white color on the parts that need none), or define the parts as separate species.' },
  'water-option': {
    docs: ['api/water.md', 'recipes/18-sky-weather-water.md'],
    fix: 'A water option is wrong; the look goes through engine.gfx.water.setShader({ wave, depthColor, foam, uniforms }). The message lists the accepted values.' },
  'weather-option': {
    docs: ['api/weather.md', 'recipes/18-sky-weather-water.md'],
    fix: "A weather type, field, pool, particle definition or weather.set argument is wrong. The message lists the defined types and the accepted forms." },
  'world-option': {
    docs: ['recipes/16-world.md', 'api/world.md'],
    fix: 'A world option is wrong (an anchor shape, a simulate channel that is not a time channel). Use the form in the message.' },
  'material-option': {
    docs: ['recipes/20-models-assets.md §15', 'recipes/22-shaders.md §"Ready-made effects: `detail`"'],
    fix: 'A material / surface / detail / lighting spec is wrong: an unknown type, texture slot or setting, or a tsl that is not a function. ' +
      'The message names the key and the accepted values.' },
  'post-effect': {
    docs: ['api/post.md', 'recipes/24-post.md §"Post effect chain"'],
    fix: 'A post effect is malformed or clashes: engine.gfx.post.add takes a node function or { name, node } (a three.js Pass is not drawn), ' +
      'with a unique name and a known slot. Change an existing effect with its handle (engine.gfx.post.get(name).set(params), .enabled); add one with engine.gfx.post.add (the one way).' },
  'areas-option': {
    docs: ['recipes/23-lighting.md §"Exposure and the tone curve"', 'api/post.md'],
    fix: 'An exposure area (engine.gfx.areas.add) is malformed: box is { min: [x, y, z], max: [x, y, z] } with min <= max, blend is metres >= 0, exposure.min / max are multipliers above 0 with min <= max, ambient is a factor >= 0. The message names the key.' },
  'post-effect-failed': {
    docs: ['recipes/24-post.md §"Post effect chain"'],
    fix: "The device could not build the shader of a post effect's own pass (a driver compiler error, or a device limit), so the engine holds that effect off and " +
      'the frame draws without it. The message ends with what the device said. Same picture on other devices: nothing to do. ' +
      'To run it here: change the option the error points at, then remove the effect and add it again.' },
  'own-frame': {
    docs: ['THREE.md', 'recipes/24-post.md §"Post effect chain"'],
    fix: 'The game draws the canvas itself (its own composer.render() / renderer.render outside engine.onRender), so the engine yielded ' +
      'the frame. Intended: nothing to do. To get the engine frame back delete your render call; to add a pass to it use engine.gfx.post.add(pass).' },
  'shader-patch': {
    docs: ['recipes/22-shaders.md §"Patch a slot"'],
    fix: 'A shader patch is malformed: provide a tsl function with a valid slot name, and the material must provide what the patch needs. The message lists the slot names.' },
  'renderer-backend': {
    docs: ['recipes/21-picture-code.md'],
    fix: "The renderer could not start as asked: WebGPU is unavailable with fallback: 'error', a WebGL-only material (ShaderMaterial or onBeforeCompile) entered the scene. The message names which. The check reads a material as it enters the scene (or is swapped onto a mesh): an onBeforeCompile assigned afterwards is not seen, and never runs." },
  'ui-misuse': {
    docs: ['recipes/11-ui.md', 'api/hud.md'],
    fix: 'A UI part, theme or toast call is wrong (an unknown part or verb, a value of the wrong type, the engine not passed first). ' +
      'The message lists the defined parts and the accepted forms.' },
  'module-missing': {
    docs: ['recipes/29-modules.md', 'api/engine.md'],
    fix: "An engine.gfx.<x> or engine.audio.<x> entry (sky, water, weather, terrain, vegetation, particles, decals, lightPool, hlod, music, ambience) was read " +
      "while its module is not installed. Add the module with engine.use(...) as the message says; for an optional one ask engine.has('<module name>') first." },
  'module-needs': {
    docs: ['recipes/29-modules.md', 'recipes/16-world.md', 'api/engine.md'],
    fix: "A call needs a module that is not installed or not ready yet (the data of NPCs, props and pickups lives in world(), pickups need interactions(), timeline say needs dialogue(), rigid bodies need engine.start() first). Install the module named in the message before the one that needs it (openWorld() already includes world()), or call after engine:ready." },
  'tween-property': {
    docs: ['api/timeline.md'],
    fix: 'A tween names a property path that does not exist or is not a number / color / vector. Check the path (a.b.c) against the object.' },
  'level-size': {
    docs: ['api/level.md'],
    fix: 'The level is larger than the heightfield resolution allows, so the cell was enlarged (coarser ground). Pass a larger ' +
      'cellSize on purpose, or split the level.' },
  'nav-build': {
    docs: ['recipes/14-nav.md', 'api/nav.md'],
    fix: 'The navmesh could not be built from this geometry; paths fall back. The message has the builder\'s reason (usually too few ' +
      'walkable triangles or wrong cell sizes).' },
  'fog-fallback': {
    docs: ['recipes/22-shaders.md §"Sky and fog hooks"', 'recipes/23-lighting.md §"Fog: the fog module"'],
    fix: "On WebGPU the engine reads the color of scene.fogNode = fog(color, factor) only when color is a THREE.Color, color(..) or uniform(Color) (new THREE.Color(0xaabbcc), color(0xaabbcc)). With a computed color the sky dome's fog band, the water's grazing reflection and the horizon check cannot follow your fog. Give fog() a color(..) or uniform(Color), or set scene.fog too." },
  'nav-fallback': {
    docs: ['recipes/14-nav.md §5', 'api/nav.md'],
    fix: 'nav() cuts its mesh from a level or from engine.terrain. With neither (or a level still loading) paths use collision A*: they work but ignore nav links, crowds and floor changes.' },
  'nav-link': {
    docs: ['recipes/14-nav.md §6', 'api/nav.md'],
    fix: 'A nav link needs both ends within its radius of the mesh (which stops about the agent radius short of every edge) and within maxClimb of its height, and the places ' +
      'where they meet the mesh in the same tile or neighbouring tiles (a tile is tileSize x cellSize meters). Move the end onto walkable ground, raise radius, split a long link in two, or raise tileSize.' },
  'nav-pending': {
    docs: ['recipes/14-nav.md §5', 'api/nav.md'],
    fix: 'The navmesh of this body size is still being cut in the build worker, so a sync nav.findPath has no answer yet (status notReady). Ask again in a few frames, use engine.characters.findPath (it waits), or declare the size at load: nav({ sizes: [{ radius }] }), or a character with that radius.' },
  'nav-height': {
    docs: ['recipes/14-nav.md §5', 'api/nav.md'],
    fix: 'A height given to a path or a stop is more than a body height from every walkable surface at that spot, so the nearest surface was used. Leave y out to mean the ground, or give the height of the floor you mean.' },
  'grid-overlap': {
    docs: ['recipes/16-world.md §14', 'api/grids.md'],
    fix: 'Two grid items claim the same cell; the second is skipped. Move one, or remove the other first.' },
  'grid-tiled': {
    docs: ['recipes/16-world.md §13', 'api/grids.md'],
    fix: 'The Tiled map has a part the engine does not read (image layer, layer offset or parallax, collision shapes on tiles). The rest loaded; remove the part in Tiled or ignore this.' },
  'grid-orphan': {
    docs: ['recipes/16-world.md §14', 'api/grids.md'],
    fix: 'A placed record names an item the content no longer defines, so it has no size and takes no cells; the record is kept. Define the item again, or remove the record with grid.remove.' },
  'module-requires': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: "A module requires a capability ('world', 'inventory') no installed module provides yet. Install the engine's part of that name first (engine.use(world(), mine())), or your own module with provides: ['<name>'] (a typo is suggested in the message)." },
  'module-provides': {
    docs: ['recipes/29-modules.md §2'],
    fix: "provides is a list of exclusive slot names (provides: ['inventory']); a slot name must not be a shared value's name." },
  'module-replaces': {
    docs: ['recipes/29-modules.md §2'],
    fix: "engine.use(mine(), { replaces: 'slot' }): an installed module must hold the slot, a module in the same call must provide it, and no other module may require the old one by its module name (require the slot). The world holds every record, so it is never replaced under modules that use it or after start(): install your world before the modules that need it." },
  'module-cycle': {
    docs: ['recipes/29-modules.md §2'],
    fix: 'before / after constraints of two or more modules point at each other. Remove one of them or give a module a different stage.' },
  'module-type': {
    docs: ['recipes/29-modules.md §"Type: what the module"'],
    fix: "A module's type names what it owns: 'rules' (game logic, the default), 'world' | 'picture' | 'actor' | 'ui' | 'net' | 'tool' (core/engine/moduleTypes.js). This one is not a type: a typo?" },
  'module-type-rule': {
    docs: ['recipes/29-modules.md §"Type: what the module"'],
    fix: 'A warning, the call went through: a module did something its type does not usually own (a picture module defining an op or writing world records, a ui module binding keys or registering a save part). Move that part into a module of the right type, or change the type, as the message says, or leave it if the game means it.' },
  'module-stage': {
    docs: ['recipes/29-modules.md §2'],
    fix: 'Modules sort by stage (+ before / after), not by number. Use one of the listed stage names.' },
  'module-name': {
    docs: ['recipes/29-modules.md'],
    fix: 'The module name becomes engine.<name>; it must not be an existing engine property, another module name or a capability another module provides (requires and engine.<name> would reach different modules).' },
  'module-handle': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: "ctx.track(handle) (the ctx install / init receive) and engine.session.track(handle) take something with remove(), such as the result of events.on / onFixed / time.after; ctx.borrow(obj, values) takes two objects, and one property has one holder at a time: end the first borrow, or use a shared point (engine.mod) when several parties want the value. A handle tracked after its module was unloaded (an async init resuming after replaces / unload) is removed at once: check what the init does after its await." },
  'module-called': {
    docs: ['recipes/01-start.md', 'api/engine.md'],
    fix: 'engine.use() takes the module object: write engine.use(sky()), not engine.use(sky).' },
  'describe-name': {
    docs: ['recipes/28-dev-tools.md', 'api/engine.md'],
    fix: 'describe.add names share one namespace with the standard fields and module names. Pick a unique name.' },
  'input-keys': {
    docs: ['recipes/01-start.md', 'api/input.md'],
    fix: "Keys are names like 'KeyE', 'Space', 'PadA', 'Mouse0'. The engine binds no gameplay key on its own and modules take no keys option: bind the action the module declares, createEngine({ bindings: { ...presets.bindings.<name> } }) or engine.input.bind('<action>', ['KeyX']); [] = deliberately no key." },
  'interaction-option': {
    docs: ['api/interactions.md', 'recipes/10-items-quests.md'],
    fix: "The interact part of a world record: radius is meters > 0 or 'any' (from anywhere), hold is seconds the key stays down (a number >= 0), action is an input action name, and label in the record is text (a function goes in the kind: world.define(kind, { parts: { interact: { label } } })). Fix the option the message names." },
  'hud-option': {
    docs: ['api/hud.md', 'recipes/11-ui.md'],
    fix: "A hud element option is wrong: anchor is one of the listed corners / edges, a counter value is a number or text, a hint needs an action, a button needs run, and kind is counter | bar | button | hint. Fix the option the message names." },
  'hud-duplicate': {
    docs: ['api/hud.md', 'recipes/10-items-quests.md §12'],
    fix: "hud.add({ kind, id }) with an id that is already on the HUD: one id is one element. Change the one on screen with its handle's set(patch), remove() it first, or give the new one another id. An element added during play ends with the playthrough, so add it again on 'session:start'." },
  'describe-threw': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: "A module's describe(e, ctx) hook threw; describe() put { error, code } under that module's name and kept the rest. Fix the " +
      'hook named in the message (it must return plain data or nothing).' },
  'world-plain': {
    docs: ['recipes/16-world.md §10', 'api/world.md'],
    fix: "A saved record holds a three.js object, function or class instance. World data must be JSON-like (it is saved and may go to a worker): write { x, y, z } for a vector. A model: world.define('crate', { present: { build: rec => mesh } }), then world.view(id) gets it. Nothing to save: world.add(rec, { save: false }) may hold anything." },
  'pickup-misuse': {
    docs: ['recipes/10-items-quests.md', 'api/inventory.md'],
    fix: "A pickup part (world.add({ kind: 'pickup', pickup: { ... } })) got a wrong value (give is an item id, which needs inventory(), or omitted with a give function on the kind: world.define(kind, { parts: { pickup: { give } } }); radius is a positive number, count is 1 or more), or engine.pickups.material got something that is not a three.js material." },
  'world-id': {
    docs: ['recipes/16-world.md', 'api/world.md', 'recipes/10-items-quests.md'],
    fix: "Two things claim one id: every world record (props, pickups, NPCs, template instances) shares one id space. Omit id to auto-number, give each its own id, or use world.set(id, patch) to update the existing record." },
  'world-record': {
    docs: ['recipes/16-world.md', 'api/world.md'],
    fix: 'The id was never added, was removed, or is misspelled. world.query({ kind }) lists what exists.' },
  'world-add': {
    docs: ['recipes/16-world.md', 'api/world.md'],
    fix: 'world.add({ kind, position, ... }) needs a kind; initial records need a stable id; id and kind of an existing record cannot be changed by set().' },
  'world-part': {
    docs: ['recipes/16-world.md §20', 'api/world.md'],
    fix: 'definePart(name, { check, attach, detach }) needs a check or an attach function and one owner per part name: the module that owns the part registers it once; remove its handle before registering another.' },
  'world-present': {
    docs: ['recipes/16-world.md', 'api/world.md'],
    fix: 'world.define(kind, { present: { build } }) must return a three.js object (or use show: rec => false to hide). Errors inside build also land here.' },
  'bad-position': {
    docs: ['CONVENTIONS.md', 'api/world.md'],
    fix: "A position was NaN, out of range or the wrong shape: a Vector3 used like an array (v[0]), a missing field, a division by zero upstream, or the old (x, z) number form. A position is one argument: a Vector3, [x, y, z] or { x, z }; a 2-element [x, z] array does not work." },
  'state-value': {
    docs: ['recipes/28-dev-tools.md'],
    fix: 'applyState got a value it cannot use: the message names the key and the accepted forms. Nothing was applied.' },
  'content-place': {
    docs: ['recipes/04-content-save.md §2', 'api/content.md'],
    fix: 'content.load references a place that has no coordinates, or needs world() for props / pickups. Give the place in content.load({ places }) or add the marker to the level.' },
  'container': {
    docs: ['recipes/10-items-quests.md §"Chests: open a chest in the level"', 'api/inventory.md'],
    fix: 'Container id / capacity / count was invalid, or a container used in transfer was never created. Create it first with inventory.of(id, { capacity }).' },
  'npc-behavior': {
    docs: ['recipes/09-npc-dialogue.md §"Changing behavior / custom"', 'api/characters.md'],
    fix: 'The schedule / behavior name is unknown. Register it with engine.characters.npcs.behavior(name, { near, far }) before npcs.add, or use a listed built-in.' },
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
    docs: ['recipes/21-picture-code.md §"Who writes it"', 'THREE.md'],
    fix: 'The engine wrote this value on its own (sky, camera, fog distance ...); your direct write took it over, so the engine no longer changes it. Intended: say so with the manual() call in the message. Not intended: give it back with manual(key, false) and adjust it with set(...).' },
  'picture-held': {
    docs: ['recipes/21-picture-code.md §9'],
    fix: 'A picture value is held by a part (provides) and other code wrote it, so one of the two never reaches the screen. Delete the stray write; or swap the holder with engine.use(mine(), { replaces: slot }); or, when both need a say, make it a shared value the holder reads (recipes/21-picture-code.md §9).' },
  'picture-leftover': {
    docs: ['recipes/21-picture-code.md §9'],
    fix: "A picture part was removed and what it added stayed. In its install, hand each thing to ctx.track({ remove() { ... } }) (or undo it in dispose), so it goes with the part (recipes/21-picture-code.md §9)." },
  'module-unuse': {
    docs: ['recipes/29-modules.md §2'],
    fix: "engine.unuse(name): the module must be installed, and no other module may still require it or a slot only it provides. Unload the dependent first, or swap the provider with engine.use(mine(), { replaces: 'slot' })." },
  'picture-conflict': {
    brief: true,
    docs: ['recipes/21-picture-code.md §8'],
    fix: 'Two places write this value, so one write never shows. Pick the one that owns the value and delete the other, or turn the second into a signal the owner reads (recipes/21-picture-code.md §6). Both lines are in the message.' },
  'movement': {
    docs: ['api/characters.md', 'api/engine.md'],
    fix: "createEngine({ movement }): every movement value is a number > 0. A typo in a name gives undefined; the message names the key." },
  'commit-fallback': {
    docs: ['api/jobs.md'],
    fix: "commits.request() needs fallback: () => result. Async results apply at fixed steps; when a result is late, the fallback computes it on the main thread, so the outcome never depends on machine speed." },
  'asset-critical': {
    docs: ['recipes/20-models-assets.md §9', 'api/assets.md'],
    fix: 'An asset marked critical: true in the manifest (or an engine.loading.track step) failed, so start() stopped instead of starting a broken game. The line names the file, HTTP status and manifest. Fix the path or the file; if the game can run without it, drop critical so it falls back. engine.loading.list({ phase: "failed" }) or threedog status shows every failure.' },
  'asset-missing-ref': {
    docs: ['recipes/20-models-assets.md', 'api/assets.md'],
    fix: 'The model file loaded, but a file it references (texture image or .bin) is missing, usually after moving the .gltf without its folder or a case mismatch in the referenced name. Export as .glb (everything in one file) or copy the referenced files next to it.' },
  'asset-needs': {
    docs: ['recipes/20-models-assets.md §8', 'api/assets.md'],
    fix: 'A model file lacks a node or animation clip its manifest entry declares in needs: { nodes, clips }, usually a re-export that dropped or renamed it. The line names each missing part and the closest name in the file. Restore it in the model (Blender: keep the name, check the action is not unused and has a fake user or is in an NLA track), or change needs. `threedog assets check` reads the same declaration from the glb without running the game.' },
  'asset-not-loaded': {
    docs: ['api/assets.md', 'recipes/20-models-assets.md'],
    fix: 'assets.modelNow only hands out a model something already loaded; it never starts a load. A code-built model loads too (built, or read from the bake cache). Write `modelNow(name) ?? await model(name)`, or mark it preload: true and await assets.preload() before the code that must not wait.' },
  'asset-lod': {
    docs: ['recipes/27-perf.md §8', 'api/assets.md'],
    fix: 'assets.lod and a prop\'s lod need level files from `threedog assets optimize --lod` (skipped models say why in its report), distances as rising meters, and levels made from the same version of the model. A LOD object is never batched, so for many copies of a light model drop lod and let engine.gfx.batching draw them.',
  },
  'asset-fallback-cycle': {
    docs: ['api/assets.md'],
    fix: 'Entries name each other as fallback (A falls back to B, B back to A), so a failed load would wait on itself forever. The line lists the chain. Give one of them no fallback, or point it at a file that loads.' },
  'asset-load': {
    docs: ['api/assets.md', 'recipes/20-models-assets.md'],
    fix: "Read the reason in the message first. \"called before the backend is initialized\" means the load ran before engine.start() finished: await engine.start() first, or register the file in a manifest. Otherwise the file was not found (404) or is not valid. Check the path (files under public/ are served from /), the extension, and the case of the name. A file that is not critical falls back (a registered fallback, a stand-in texture, silence) and the game runs on; engine.loading.get(name) has the details." },
  'audio-unsupported': {
    docs: ['api/audio.md'],
    fix: 'No AudioContext in this browser / test environment. Guard calls with typeof AudioContext, or skip audio in headless tests.' },
  'indexeddb': {
    docs: ['api/saves.md', 'recipes/04-content-save.md §"Save failures and versions"'],
    fix: 'Saves use IndexedDB, which is blocked in private windows and some embedded browsers. Test in a normal window, or export / import the save as a file.' },
  'gameplay-frozen': {
    docs: ['recipes/28-dev-tools.md §15', 'recipes/29-modules.md §2'],
    fix: 'In dev / tests a gameplay error freezes the game on purpose, so half-applied state is not mistaken for normal. Read the error printed with it (engine.dev.error has where + message), fix it, reload.' },
  'canvas-released': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() gave the WebGL context back to the browser, so that canvas cannot draw again. Create the new engine on a new canvas, or dispose the old one with engine.dispose({ keepContext: true }).' },
  'dispose-options': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() takes nothing or { keepContext: true }.' },
  'tsl-misuse': {
    docs: ['recipes/22-shaders.md'],
    fix: "A threedog/tsl function cannot work here; the message says why. Usually: pass the engine, draw with the engine renderer, on a Mesh or InstancedMesh." },
  'vertex-inputs': {
    docs: ['recipes/22-shaders.md §"The engine\'s shader"'],
    fix: "One program needs more vertex inputs than the device has (16 on most; WebGPU also 8 vertex buffers). The message counts what stacked up: geometry attributes the " +
      "material reads, the instance matrix (4) and color (1), last frame's matrix for temporalAA's velocity buffer (4), engine patches, your own attribute nodes. " +
      'Drop what is not read, pack per-instance values into one vec4, or move them to a storage buffer (instancedArray from three/tsl); temporalAA off frees 4.' },
  'texture-bindings': {
    docs: ['recipes/22-shaders.md §"The engine\'s shader"'],
    fix: "One shader stage binds more sampled textures or samplers than the device allows (16 each on most). The message names the material and counts them, with the shadow maps " +
      "and environment / cube maps among them. Use fewer texture layers, pack maps into one texture's channels, or cast shadows from fewer lights." },
  'patch-needs-tsl': {
    docs: ['recipes/22-shaders.md §"Turning it on"'],
    fix: "The engine draws with WebGPURenderer and node materials (TSL). A patch of this material has no tsl function: give it one " +
      '(a patch: { name, slot, tsl }). The message names the patch.' },
  'swarm-full': {
    docs: ['recipes/15-combat.md §"Time, saves, limits"'],
    fix: 'The swarm holds capacity objects and spawn returned -1, so that object does not exist. Raise capacity in engine.swarm({ capacity }), or remove objects sooner; describe().swarm.<name>.dropped counts the refused spawns.' },
  'swarm-handle': {
    docs: ['recipes/15-combat.md §"The id rule"'],
    fix: 'free takes a handle, not a row: rows move when objects are removed. Inside onStep or near pass d.id[i]; to remove the object onStep is on, return false.' },
  'swarm-step': {
    docs: ['recipes/15-combat.md'],
    fix: "swarm.onStep(fn) sets the one function that runs every fixed step: pass a function, once at setup, not from onFixed. Do several jobs in one function, or h.remove() the old one first." },
  'swarm-field': {
    docs: ['recipes/15-combat.md'],
    fix: 'spawn() was given a name that is no column. Columns are x, y, z, the names in engine.swarm({ fields }), and with { color: true } r, g, b and the spawn key color.' },
  'swarm-name': {
    docs: ['recipes/15-combat.md §"Time, saves, limits"'],
    fix: 'Swarm names are unique: they are the keys in describe() and in saves. Pick another name, or dispose() the old swarm first.' },
  'swarm-disposed': {
    docs: ['recipes/15-combat.md §"Time, saves, limits"'],
    fix: 'This swarm was disposed. Make a new one with engine.swarm(options), or keep it and call clear() to empty it.' },
  'module-disabled': {
    docs: ['recipes/29-modules.md §2'],
    fix: 'A picture or ui module (particles, sky, music, a panel...) threw and was switched off; the game keeps running without it. The error printed with it is the real cause.' },
  'decal-option': {
    docs: ['recipes/25-particles-decals.md §"Surface decals"', 'api/decals.md'],
    fix: 'engine.gfx.decals (define, add, material) got a wrong argument: define takes a non-empty name first, add takes a position or raycast hit and an optional defined kind.' },
};
