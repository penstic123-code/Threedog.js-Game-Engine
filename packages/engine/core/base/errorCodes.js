// Stable error codes: errors the engine raises by name end their message with "[code]" and carry err.code / err.fix / err.docs (codedError in errorHints.js).
// Plain data; its only import is the module half (errorCodesModules.js), also plain data (node tools load both through threedog/error-hints). A code never changes meaning once shipped: tools and tests match on it.

// Naming rule for a NEW code: `<area>-<problem>` in lowercase with hyphens (save-version, unknown-name): the area first so the codes sort
// and grep by subsystem. Codes already published keep their names even where they do not follow it (renaming would break the tools and tests that match them).
// One code per kind of misuse per module: the message names the exact call, the value it got and the accepted values; the fix says what to change.
// The engine used something other than what the game gave (design.md 2.4) and the game can go on: a warnOnce(coded(code, text)), never silent, with a code
// named by what happened: `<area>-clamped` kept to a documented range, `<area>-fallback` another way or value used because the asked one cannot run here,
// `<area>-ignored` not applied at all, `<area>-replaced` the engine works on its own copy or name in its place. The text names the value, what was used
// instead and the option to change; describe().warnings lists them.

import { MODULE_ERROR_CODES } from './errorCodesModules.js';

/**
 * Errors the engine raises by name (the message ends with "[code]"): code -> { fix, docs }. Codes are stable: tools and tests may match on them.
 * brief: a hint that stays one line on the console, because its message already says where the rest is; err.fix and errorInfo still give it.
 * @type {Record<string, { fix: string, docs: string[], brief?: boolean }>}
 */
export const ERROR_CODES = {
  'save-part-threw': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A save part\'s save() threw or returned what a save cannot hold, so nothing was written and the previous save is kept. Fix the save() named in the message ' +
      '(it must return plain data; NaN and Infinity at any depth count, and the message gives the path).' },
  'save-load-threw': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A save part\'s load() threw, so the game was rolled back to how it was before the load. Fix the load() named in the ' +
      'message.' },
  'save-refused': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'The save is unreadable, from a newer build, or a migrate step is missing; nothing changed. Add the migrate step, or run ' +
      'the newer build.' },
  'save-version': {
    docs: ['recipes/20-content-actions-save.md §"Save format"', 'api/saves.md'],
    fix: 'saves.define(key, { version, migrate }): version is a whole number >= 1; migrate keys are older versions, each a ' +
      'function data => newData.' },
  'save-import': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Import only text or files made by saves.export / exportFile; attachments must be data: URLs. Nothing was fetched or ' +
      'changed.' },
  'save-key-taken': {
    docs: ['recipes/20-content-actions-save.md §"Save format"', 'api/saves.md'],
    fix: 'One owner per save key: pick another key, or call remove() on the handle of the first saves.define before defining it again.' },
  'save-busy': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Wait for the load to end (await it) before collecting. engine.saves.save waits by itself.' },
  'save-nested': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: "Something waits behind a state replacement that has not ended; with no sign of life for loading.timeoutMs it fails with this code. If a save part's load() or a module's afterLoad awaits it, it waits for itself: pass the turn they are given to " +
      'level.load / content.load ({ turn }). A new saves.apply / load / save or session.newGame / load / quit starts after the running one: do not await it there, or ask from a save:loaded or session:start listener.' },
  'save-autosave': {
    docs: ['recipes/20-content-actions-save.md §2', 'api/saves.md'],
    fix: 'saves.autosave(minutes) takes a positive number of minutes of play.' },
  'session-early': {
    docs: ['recipes/20-content-actions-save.md §4', 'api/engine.md'],
    fix: 'engine.session needs the new-game state that start() captures: call it from a button or after `await engine.start()`.' },
  'session-start-missed': {
    docs: ['recipes/20-content-actions-save.md §4', 'api/engine.md'],
    fix: "The first playthrough began inside engine.start() (?play, or newGame / load during start), so a session:start listener added after `await engine.start()` missed it. Add the listener before start(), or read the state after it: engine.session.playing, engine.events.recent('session:start')." },
  'clock-interval': {
    docs: ['recipes/06-clock-events.md', 'api/clock.md'],
    fix: 'clock.after / every take a finite number of calendar seconds (every needs > 0). For every fixed step use engine.onFixed.' },
  'threads-option': {
    docs: ['recipes/15-perf.md §4', 'api/engine.md'],
    fix: 'createEngine({ threads }) takes \'auto\', a worker count (0 = none) or false.' },
  'threads-transfer': {
    docs: ['recipes/15-perf.md §4', 'api/engine.md'],
    fix: 'The worker died after the task moved its buffers away (transfer), so the task cannot rerun on the main thread. Resend ' +
      'it, or send it without transfer.' },
  'pure-function': {
    docs: ['recipes/18-world.md', 'recipes/15-perf.md §4'],
    fix: 'A worker function sees only its parameters and worker-safe globals (Math, JSON, Number...): no closure variables, ' +
      'engine, window or document. Pass values in, or store them on the record.' },
  'asset-name-clash': {
    docs: ['recipes/05-props-bake.md', 'api/assets.md'],
    fix: 'One name was registered as two asset types (models / textures / sounds). Give each its own name, e.g. grass and ' +
      'grass_tex.' },
  'audio-synth-gone': {
    docs: ['recipes/31-audio.md §1', 'api/audio.md'],
    fix: 'A synthesized sound is an asset: register the function in assets.manifest({ sounds: { ding: fn } }); audio.sounds entries only say ' +
      'how it plays (src: the sound name, volume, variants, bus).' },
  'audio-name-clash': {
    docs: ['recipes/31-audio.md §8', 'api/audio.md'],
    fix: 'One audio name is defined twice: a sound / footstep in both createEngine({ audio }) and a content pack, or a rule key that ' +
      'is both a condition and a measure. Keep each name in one place.' },
  'audio-option': {
    docs: ['recipes/31-audio.md §9', 'api/audio.md'],
    fix: 'An audio call got an invalid argument (e.g. audio.filter cutoff outside 80-20000 Hz, negative fade, or unknown bus). Fix the value named in the message.' },
  'engine-disposed': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() ran, so start() stopped or refused to run. Create a new engine instead of starting a disposed one.' },
  'skip-amount': {
    docs: ['recipes/06-clock-events.md §2', 'api/engine.md'],
    fix: 'engine.skip takes { to: \'06:00\' } (needs the calendar module) or { seconds: 600 } (calendar seconds, > 0).' },
  'skip-busy': {
    docs: ['recipes/06-clock-events.md §2', 'api/engine.md'],
    fix: 'Await the skip that is running (engine.skip returns its Promise), then call engine.skip again.' },
  'stream-timeout': {
    docs: ['recipes/18-world.md', 'api/stream.md'],
    fix: 'The teleport destination did not finish loading in time (terrain, colliders, nearby models). Read describe().loading or ' +
      '`threedog loading`; raise { timeout } or check the place exists.' },
  'stream-removed': {
    docs: ['recipes/18-world.md §6', 'api/stream.md'],
    fix: 'A stream source was removed (remove(), its until, or engine.dispose) before it was ready, so its whenReady rejects. Await ' +
      'whenReady only on a source you keep. stream.teleport also rejects with it when a new game or a load replaced the state during the trip: start the trip again from the new state if it is still wanted.' },
  'stream-option': {
    docs: ['recipes/33-stream-sources.md', 'api/stream.md'],
    fix: 'stream.source(position, { detail }) takes \'full\' or \'simple\'; stream.radius takes a finite number of meters or null.' },
  'op-misuse': {
    docs: ['recipes/23-ops.md §1', 'api/engine.md'],
    fix: 'Ops are defined with ops.define(name, { can, run }) and run with ops.run(name, args); args are plain data and can() only ' +
      'reads. The message says which rule was broken.' },
  'halt-owner': {
    docs: ['recipes/23-ops.md §11', 'api/engine.md'],
    fix: 'const h = engine.haltLoop(owner); ... h.remove() ends that owner\'s halt; the loop restarts only when every owner has removed theirs.' },
  'mod-owner': {
    docs: ['recipes/55-mods-time-wrap.md §"The rules in full"', 'api/engine.md'],
    fix: "engine.mod(point, { owner, set | add | mul | clamp, layer?, for?, clock?, id? }): owner is a non-empty string, exactly one of set / add / mul / clamp for a number (set for a value point); in a module ctx.mod(point, { mul }) names the module itself. haltLoop / freeze / takeCamera / debug.view name their owner the same way. Only that owner ends it, with the handle's remove()." },
  'shared-conflict': {
    docs: ['recipes/55-mods-time-wrap.md §"The rules in full"'],
    fix: "Two owners set one shared value on the same layer, so nothing says which one decides (every build throws; the first value stays). Copy one fix from the message: contribute instead (mul / add), decide on another layer ({ layer }), or take it over on purpose (manual, or a set on the system layer)." },
  'shared-taken': {
    docs: ['recipes/55-mods-time-wrap.md §"Replacing a module"', 'recipes/14-custom-module.md §2'],
    fix: "Two modules provide the same exclusive slot (provides: ['inventory']; terrain and level both hold 'ground'). Install only one, or swap: engine.use(mine(), { replaces: 'inventory' }) unloads the holder and its changes. Terrain and level together: give both { part: true } and add compositeGround({ parts })." },
  'shared-settings': {
    docs: ['recipes/55-mods-time-wrap.md §"Picture points follow"'],
    fix: "The settings layer only restricts what the scene chose: clamp or mul on a number, set: false on a value point. It cannot switch something on or raise it; leave the setting out to allow the scene's value." },
  'shared-value': {
    docs: ['recipes/55-mods-time-wrap.md §"The rules in full"'],
    fix: 'A number shared value got a value it cannot combine: set / add / mul take a finite number; clamp takes { min?, max? } with each given bound a finite number and min <= max. The same check runs on engine.mod and on handle.change, so a NaN never reaches the value.' },
  'shared-layer': {
    docs: ['recipes/55-mods-time-wrap.md §"The rules in full"'],
    fix: "layer is one of engine < game < effect < system < settings < debug (default game); most code never passes it." },
  'views-define': {
    docs: ['recipes/46-blender-art-route.md §"The same shot"', 'api/engine.md'],
    fix: "engine.views.define(name, { position: [x, y, z], target?: [x, y, z], fov? }): position and target are 3-number arrays." },
  'ops-guard': {
    docs: ['recipes/23-ops.md §5'],
    fix: 'Gameplay state (world, containers, vars, quests) was changed outside a fixed step and outside an op. Do it inside ' +
      'engine.ops.run(...) or an onFixed / module fixed hook.' },
  'quest-step': {
    docs: ['recipes/04-quests.md §1', 'api/quests.md'],
    fix: "A quest step is wrong. In a definition: each step has done (a function) or all: [parts] with at least one part not optional, and step ids are unique. In a save: a step id the definition no longer has restarts the quest from its first step; keep step ids stable, or add a migrate step to the quests save part." },
  'save-write': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'The browser refused to store the save (storage full, private mode, blocked IndexedDB); the previous save is kept. Free ' +
      'space or export the save as a file.' },
  'save-bad-record': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: "A core field of saved data is malformed (a position that is not three finite numbers, a record without kind, a swarm without its columns); the load was refused and rolled back. The save was edited by hand or damaged: fix the field the message names, or load another save." },
  'save-value': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A saved number was not finite or out of range (a negative clock, a count beyond any stack), or a saved shared value broke a rule engine.mod checks; it was clamped or dropped and the ' +
      'rest of the part loaded. The save was edited by hand or damaged; save again to write the fixed values.' },
  'save-stale': {
    docs: ['recipes/20-content-actions-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Another tab or window of this game saved into this slot after this one last loaded or saved it, so it was not overwritten ' +
      '(that would lose the newer progress). Load the slot to continue from it, save into another slot, or close the other tab.' },
  'budget-over': {
    docs: ['recipes/15-perf.md §2', 'api/budget.md'],
    fix: 'A performance budget set with createEngine({ budget }) was exceeded; the message names the biggest costs. Measure with ' +
      'describe().perf or npm run perf.' },
  'budget-option': {
    docs: ['recipes/15-perf.md §2', 'api/budget.md'],
    fix: 'A budget limit was set that this renderer cannot measure (gpuMemoryMB is counted by three only on WebGPURenderer), so it is not checked. ' +
      'Use createEngine({ renderer: "webgpu" }) to check it, or watch engine.counts() (geometries, textures) instead.' },
  'webgpu-records-unread': {
    docs: ['recipes/56-webgpu-tsl.md'],
    fix: 'three.js changed the private list of draw records the WebGPU sweep reads (usually a three upgrade), so the sweep is off and the game runs on. ' +
      'Until the engine is updated, send the event yourself when a mesh is gone for good: mesh.dispatchEvent({ type: \'dispose\' }).' },
  'geometry-undisposed': {
    docs: ['recipes/56-webgpu-tsl.md §"Dropping a mesh"'],
    fix: 'Meshes are leaving the scene with their geometry never disposed, so the renderer keeps counting it. Call mesh.geometry.dispose() when a mesh is gone for good, ' +
      'or engine.remove(mesh). Geometry parked for reuse is fine; this warns only about a steady climb.' },
  'jobs-slow': {
    docs: ['recipes/15-perf.md §4', 'api/jobs.md'],
    fix: 'A job step ran too long or a job queued too many steps. Yield more often inside the generator (engine.jobs.add(function* ' +
      '() { ...; yield; })).' },
  'jobs-endless': {
    docs: ['api/jobs.md'],
    fix: 'A job with apply reached its due tick and engine.jobs.maxSteps steps were not enough to finish it, so its promise rejected and apply did not run. ' +
      'A generator that loops forever needs an end; one that is only long needs a later lag or a higher engine.jobs.maxSteps.' },
  'threads-crash': {
    docs: ['recipes/15-perf.md §4', 'api/engine.md'],
    fix: 'A worker failed or went silent past the lane timeout (the reason is printed with it); the lane now runs on the main thread with the same ' +
      'results, only slower. Fix the worker file or its imports; a lane whose tasks really take longer passes a bigger lane({ timeout }).' },
  'input-bound-twice': {
    docs: ['recipes/58-input.md §4', 'api/input.md'],
    fix: "Two different owners bound the same action (createEngine({ bindings }) of the game and a module, or two modules). One owner binds an action: keep one of the two, or bind another action name. The same owner binding again just replaces its keys." },
  'input-action-context': {
    docs: ['recipes/58-input.md §4', 'api/input.md'],
    fix: 'Two owners declared one action in different input contexts. An action belongs to one context: rename one of them, or declare both in ' +
      'the same context (then they share the action).' },
  'input-seat': {
    docs: ['recipes/58-input.md §"Local players on one"', 'api/input.md'],
    fix: 'A seat owns its pad and keys alone. Give each seat its own pad index and keys, or remove() the seat that holds them; one seat drives one player.' },
  'input-unbound': {
    docs: ['recipes/58-input.md §4', 'api/input.md'],
    fix: "An action a module needs is read but no key is bound, so it never fires. Modules bind no keys: bind it with " +
      "engine.input.bind('action', ['KeyX']), createEngine({ bindings }) or a presets.bindings.* map." },
  'interaction-no-key': {
    docs: ['recipes/63-third-person-start.md §4', 'recipes/58-input.md §4', 'api/interactions.md'],
    fix: 'Interactions were added but their action has no key, so no key press reaches them; the game keeps running. Bind it in createEngine({ bindings }) or with ' +
      'engine.input.bind; any key works, and bind it to [] if the game reaches them another way (a click, a touch, its own button): that ends this warning.' },
  'signal-overwritten': {
    docs: ['recipes/62-picture-code.md §2'],
    fix: 'This signal has one writer that rewrites it every frame, so a direct write lasts at most a frame. The message names the entry that changes it.' },
  'asset-cache': {
    docs: ['recipes/05-props-bake.md', 'api/assets.md'],
    fix: 'The dev model cache could not be used, so code-generated models are built from code. Run the game through its vite ' +
      'config (threedog gameConfig); npm run bake once a model is final.' },
  'webgl-lost': {
    docs: ['api/engine.md'],
    fix: 'The browser dropped the WebGL context (GPU reset, too many tabs); gameplay waits until it is restored. Nothing to fix ' +
      'unless it repeats: then lower quality or texture sizes.' },
  'module-params': {
    docs: ['recipes/51-capability-catalog.md §3'],
    fix: "A module option or call argument does not fit (unknown key, wrong type, out of range or not one of the allowed values). The message names it and what it should be; engine.catalog(name).params lists every option with its default." },
  'module-dispose': {
    docs: ['recipes/14-custom-module.md §2'],
    fix: 'A module\'s dispose(e) threw; the other modules and core were still cleaned up. Fix that module\'s dispose.' },
  'module-order': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: 'A module\'s before / after contradicts the stage order (stages always run in order; before / after only order modules inside one ' +
      'stage). Give both modules the same stage, or remove the before / after.' },
  'module-critical': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: 'A module declared critical: true failed in init(), or a provider it requires failed, so start() stopped instead of starting a broken game. The message names the module ' +
      'and the reason: fix that init(), or drop critical if the game can run without it.' },
  'module-contract': {
    docs: ['recipes/14-custom-module.md §2', 'recipes/49-game-module-contract.md §"The five contracts"'],
    fix: "A module provides (or another module requires) a capability the engine has a contract for, and its API lacks methods or fields that contract lists. Add them, or accept the risk " +
      "if your game calls none of them: the module still runs. The behavior half of the contract is checked by runContract from @threedog/tools/contract." },
  'module-not-ready': {
    docs: ['recipes/14-custom-module.md §2', 'api/engine.md'],
    fix: 'start() waited longer than engine.loading.timeoutMs for modules whose isReady(e) stays false. Fix what that module waits for, ' +
      'or raise engine.loading.timeoutMs if the load is only slow. engine.loading.view().waiting names the current item.' },
  'step-during-load': {
    docs: ['api/engine.md'],
    fix: 'engine.step() ran during a load nobody awaited. Await engine.start(), or the session.newGame / load / quit that is running, then step.' },
  'step-seconds': {
    docs: ['api/engine.md'],
    fix: 'engine.step(seconds) takes a finite number >= 0 in real seconds: 0 advances nothing, 0.5 is half a second, 1 / 60 is one fixed step.' },
  'player-control': {
    docs: ['recipes/01-new-game.md §3', 'api/characters.md'],
    fix: "addPlayer() has no default feel: give control. Usually addPlayer({ ...presets.player.thirdPerson, spawn }); else control: 'camera' | " +
      "(player, input, dt) => ({ x, z }) (null stands still), plus cameraFollow as wanted (run / jump keys: presets.bindings.walk). The game moving the player itself " +
      "takes control: engine.control.take(player, { owner, layer: 'script', step })." },
  'control-conflict': {
    docs: ['recipes/57-control.md §"Who takes what"'],
    fix: "Two owners want the same character on the same control layer, so nothing says which one steers, and the first keeps it (every build). " +
      "End the old one first (its handle.remove()), or take another layer: base < script < cutscene (higher pauses lower)." },
  'control-net': {
    docs: ['recipes/57-control.md §"Who takes what"', 'recipes/27-net.md §4'],
    fix: "That character is driven by another machine (net holds its control for good). Change it where it is driven: run an op the host runs " +
      "(engine.ops.run), or steer the character that is yours (engine.player)." },
  'control-bypass': {
    docs: ['recipes/57-control.md §"Moved by script"'],
    fix: "character.move() was called on a character someone controls, from outside that owner. Take control and move through it: " +
      "const h = engine.control.take(ch, { owner, layer: 'script', step }) (or h.move(x, z, run, dt)), then h.remove() to hand it back." },
  'control-layer': {
    docs: ['recipes/57-control.md §"Who takes what"'],
    fix: "engine.control.take(character, { owner, layer?, step? }): a character (or its id), a non-empty owner name, layer 'base' | 'script' | 'cutscene' (physics and net are the engine's own), step a function (dt, ch) => ({ x, z, run }) or left out." },
  'interaction-setup': {
    docs: ['recipes/02-npc.md', 'api/interactions.md'],
    fix: 'interactions() has no default pick: use interactions({ ...presets.interactions.nearest }) or interactions({ pick }); the game binds ' +
      "the 'interact' keys (createEngine({ bindings: presets.bindings.interact }))." },
  'open-world-camera': {
    docs: ['recipes/21-camera.md', 'api/openWorld.md'],
    fix: "openWorld() installs no camera on its own: pass camera: 'follow' | 'firstPerson' | 'rts' | 'fixed' | a camera module | false." },
  'lightpool-dusk': {
    docs: ['api/lightPool.md', 'recipes/09-materials-lights-models.md §"Night glow: emissive"'],
    fix: 'A lightPool source has a wrong dusk value, or follows daylight while nothing tells day from night: install sky() or calendar(), or register the daylight measure.' },
  'engine-terms': {
    docs: ['recipes/52-around-the-picture.md §"Surfaces: ground, plants"'],
    fix: 'engine.shaderTerms was given a spec it cannot draw: a term is { glsl, tsl, uniforms?, pars?, slot? } with the form this renderer needs, or false for none.' },
  'engine-two-copies': {
    docs: ['THREE.md'],
    fix: "vite.config.js: resolve: { dedupe: ['threedog', 'three'] }. Two copies of threedog are loaded (the message names both paths); each hooks THREE.Mesh.prototype for shadows, so keep one: `npm ls threedog`, and packs / tools list threedog as a peerDependency." },
  'debug-override': {
    docs: ['recipes/40-scene.md §9'],
    fix: "engine.debug.override(owner, target, patch): owner names who sets it (engine.debug.clear(owner) removes all of them), target is a thing id or Object3D, " +
      "patch is { visible?, material?: 'flat' | 'wire', apply? }; a three.js value: override(owner, object, key, value). Overrides change only what the screen shows and are never saved." },
  'plugin-shape': {
    docs: ['THREE.md', 'recipes/40-scene.md §1'],
    fix: 'A file in the plugins folder is plugged by what it exports: an Object3D, a three.js Pass, a post effect { name, create | node | fuse }, ' +
      'a module { name, type, install }, or an array of these (default export, else every named export). ' +
      'A function is never a plugin (on either renderer): export what a factory returns (export default makeIt({ ... })), a node pass as { name, node }; threedog lib pull writes that line for library code. plugins.json names only files that exist.' },
  'thing-id': {
    docs: ['recipes/40-scene.md §4'],
    fix: "Ids given to engine.add(obj, { id }) are non-empty strings without '#', unique across engine.add objects and world records. " +
      'engine.thing(id) takes such an id, a world record id, an object name or an Object3D; the message suggests the closest id.' },
  'thing-owned': {
    docs: ['recipes/40-scene.md §4b', 'recipes/18-world.md §4b'],
    fix: "Two systems manage one object: a world model is placed by world every frame. Change the record (ops.run('thing.set', { id, " +
      "position }), world.set / world.move) instead of the model, and never engine.add a model world built." },
  'thing-unsaved': {
    docs: ['recipes/40-scene.md §3'],
    fix: 'An object you expect to keep cannot be saved: it has no stable id or was added during play. Give it an id at setup ' +
      "(engine.add(obj, { id })), or make it a template and create it inside an op with engine.content.spawn(name, at)." },
  'thing-orphan': {
    docs: ['recipes/40-scene.md §4c'],
    fix: "The 'scene' save part names an id no engine.add object has: the code that added it changed its id or no longer runs. " +
      'The data is kept in the save; restore the id, or ignore it if the object was deleted on purpose.' },
  'engine-misuse': {
    docs: ['api/engine.md'],
    fix: 'An engine call got an argument it cannot use; the message names the call and the accepted forms.' },
  'pixel-conflict': {
    docs: ['recipes/62-picture-code.md §4b', 'api/engine.md'],
    fix: 'pixelSize decides the render resolution, and a camera\'s pixelSnap its view height, while they are on; something else asked for it too. The message names both: keep one, or turn it off first (engine.setPixelSize(null), or drop pixelSnap).' },
  'many-lights': {
    docs: ['recipes/09-materials-lights-models.md §1b', 'api/lightPool.md'],
    fix: "Too many real-time lights are in the scene (the message has the count). Use engine.use(lightPool({ point: 8 })) and register torches / lamps with engine.lightPool.add(...), so a fixed small set of real lights follows the nearest sources." },
  'light-recompile': {
    docs: ['recipes/09-materials-lights-models.md §1b', 'api/lightPool.md'],
    fix: 'The number of lights changed during play, so three.js compiled new shader programs (a long frame). Keep the light ' +
      'count fixed: engine.use(lightPool({ point: 8 })) before engine.start() and register torches / lamps with ' +
      'engine.lightPool.add(...), or create your own lights before start and fade them with intensity instead of adding, ' +
      'removing or hiding them.' },
  'preset-option': {
    docs: ['api/openWorld.md', 'api/engine.md'],
    fix: 'An openWorld() / preset option has a wrong value or a part name it does not know. The message lists the accepted values; ' +
      'use one of them, or leave the key out for the default.' },
  'asset-misuse': {
    docs: ['api/assets.md', 'recipes/05-props-bake.md'],
    fix: "An engine.assets call got a model it does not know, an object that is not an assets.model() copy, or setParams on a model with no params schema. Register the model (engine.assets.manifest) and pass its name, or the object assets.model() returned." },
  'batching-option': {
    docs: ['recipes/15-perf.md'],
    fix: "createEngine({ batching }) takes false or an object with the keys named in the message." },
  'debug-view': {
    docs: ['recipes/15-perf.md §1', 'api/engine.md'],
    fix: 'engine.debug.defineView(name, { what, apply }): the name must be new (not a built-in view mode) and apply(scene) returns ' +
      'what to restore. Pick another name or fix the definition.' },
  'probes-option': {
    docs: ['recipes/34-environment-lighting.md §"Light probes (baked indirect light)"', 'api/engine.md'],
    fix: 'engine.bakeProbes / loadProbes got a wrong option: bounds must be a Box3 or { min, max }, spacing a positive number of meters ' +
      '(raise it when the grid has too many probes). On a device that cannot render to float textures, bake elsewhere and ship the file.' },
  'probes-check': {
    docs: ['recipes/34-environment-lighting.md §"Light probes (baked indirect light)"'],
    fix: 'A probe grid is live and something around it will look wrong: lit objects reach outside it (widen bounds or light them another way) ' +
      'or other light adds to what the bake saw (lower it where the probes take over). The details are in describe().render.probes.' },
  'probes-data': {
    docs: ['recipes/34-environment-lighting.md §"Light probes (baked indirect light)"', 'api/engine.md'],
    fix: 'engine.loadProbes(json) was given data that is not a probe file (or a damaged one), so nothing was added. Pass what ' +
      'handle.toJSON() returned, or bake again with engine.bakeProbes.' },
  'lightmap-data': {
    docs: ['recipes/34-environment-lighting.md §"Lightmaps (baked light on what never moves)"', 'api/engine.md'],
    fix: 'engine.loadLightmap(file) was given something that is not a file from `threedog bake light`, or a damaged one, so nothing was changed. Bake it again.' },
  'lightmap-check': {
    docs: ['recipes/34-environment-lighting.md §"Lightmaps (baked light on what never moves)"'],
    fix: 'A lightmap is on and something around it will look wrong: a baked mesh moved or is missing, a baked material is shared with an unbaked mesh, ' +
      'or ambient light adds to what the bake saw. The details are in describe().render.lightmap.' },
  'grid-data': {
    docs: ['recipes/29-grid.md', 'api/grids.md'],
    fix: 'sampleGrid / gridFromImage / decodePng got data it cannot read: wrong width * height, an unknown interp or channel, or a PNG ' +
      'kind it does not decode (interlaced, palette). Fix the numbers, or re-save the image as plain 8 / 16-bit gray or RGB.' },
  'ground-missing': {
    docs: ['api/ground.md'],
    fix: 'Nothing provides ground height at that spot: install terrain() or a level with a heightfield, or place the object at an ' +
      'explicit y instead of snapping it.' },
  'input-owner': {
    docs: ['api/input.md'],
    fix: 'input.push(name, { owner }) needs a non-empty owner string (who pushed the context), so pop / describe can tell owners apart.' },
  'owned-misuse': {
    docs: ['recipes/52-around-the-picture.md §"Who writes it"', 'THREE.md'],
    fix: 'defineOwned / engine.autoView.manual(key) was called wrongly: a module definition misses id / part / read / levels.manual, or ' +
      'manual() named a key the part does not write. Use a key listed in the message.' },
  'shadow-cascades': {
    docs: ['recipes/45-cascaded-shadows.md'],
    fix: 'engine.shadows (cascades, box, budget, include, enabled) was called wrongly: the message names what to change. ' +
      'An engine draws one set of cascades, and a light takes a box or cascades, not both.' },
  'wrap-misuse': {
    docs: ['recipes/55-mods-time-wrap.md §"Wrapping a module"'],
    fix: "engine.wrap(target, method, fn): target is an object, fn a function, and method the name of a method that exists on it (the message lists the public ones). A name with a leading _ is the object's inside: it can be wrapped, a dev warning says so once, and an engine update may change it without notice." },
  ...MODULE_ERROR_CODES,
};
