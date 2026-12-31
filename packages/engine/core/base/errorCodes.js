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
  'hash-value': {
    docs: ['recipes/16-world.md §7'],
    fix: 'Only plain data can be hashed (plain objects, arrays, typed arrays, strings, numbers, booleans, null). Turn a Map, a class instance or a three.js object ' +
      'into plain data first; a procedural generator returns plain objects and typed arrays and builds three.js objects on the main thread.' },
  'save-part-threw': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A save part\'s save() threw or returned what a save cannot hold, so nothing was written and the previous save is kept. Fix the save() named in the message ' +
      '(it must return plain data; NaN and Infinity at any depth count, and the message gives the path).' },
  'save-load-threw': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A save part\'s load() threw, so the game was rolled back to how it was before the load. Fix the load() named in the ' +
      'message.' },
  'save-refused': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'The save is unreadable, from a newer build, or a migrate step is missing; nothing changed. Add the migrate step, or run ' +
      'the newer build.' },
  'save-version': {
    docs: ['recipes/04-content-save.md §"Save format"', 'api/saves.md'],
    fix: 'saves.define(key, { version, migrate }): version is a whole number >= 1; migrate keys are older versions, each a ' +
      'function data => newData.' },
  'save-import': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Import only text or files made by saves.export / exportFile; attachments must be data: URLs. Nothing was fetched or ' +
      'changed.' },
  'save-initial-required': {
    docs: ['api/saves.md'],
    fix: "Register the part before start() captures the opening state, or pass initial for a late part, for example { state: score, initial: { points: 0 } }. A factory must return data synchronously." },
  'save-provider-changed': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: "A save part changed during collection or loading. Wait for the save or load to finish before replacing its module. Retry with the new provider installed." },
  'save-files-disabled': {
    docs: ['api/saves.md'],
    fix: "Enable save slots with state: { files: true }. Browser attachments require IndexedDB. The Native file store supports world saves only. Use saves.collect() and saves.apply(data) for in-memory snapshots." },
  'save-index-pending': {
    docs: ['api/saves.md'],
    fix: 'Await engine.saves.whenReady before calling engine.saves.list() so the slot index is available.' },
  'save-key-taken': {
    docs: ['recipes/04-content-save.md §"Save format"', 'api/saves.md'],
    fix: 'One owner per save key: pick another key, or call remove() on the handle of the first saves.define before defining it again.' },
  'save-busy': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Wait for the load to end (await it) before collecting. engine.saves.save waits by itself.' },
  'save-nested': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: "Something waits behind a state replacement that has not ended; with no sign of life for loading.timeoutMs it fails with this code. If a save part's load() or a module's afterLoad awaits it, it waits for itself: pass the turn they are given to " +
      'level.load / content.load ({ turn }). A new saves.apply / load / save or session.newGame / load / quit starts after the running one: do not await it there, or ask from a save:loaded or session:start listener.' },
  'save-autosave': {
    docs: ['recipes/04-content-save.md §3', 'api/saves.md'],
    fix: 'saves.autosave(minutes) takes a positive number of minutes of play.' },
  'state-closed': {
    docs: ['api/engine.md §"engine methods"', 'api/saves.md'],
    fix: 'Finish state reads and replacements before disposing the engine. Cancel pending callbacks on engine.signal and use the current engine for new requests.' },
  'session-restart-disabled': {
    docs: ['recipes/04-content-save.md §5', 'api/saves.md'],
    fix: 'Enable restart in the state options before creating the engine so start() captures the opening state for session.newGame() and session.quit().' },
  'session-early': {
    docs: ['recipes/04-content-save.md §5', 'api/engine.md'],
    fix: 'engine.session needs the new-game state that start() captures: call it from a button or after `await engine.start()`.' },
  'session-start-missed': {
    docs: ['recipes/04-content-save.md §5', 'api/engine.md'],
    fix: "The first playthrough began inside engine.start() (?play, or newGame / load during start), so a session:start listener added after `await engine.start()` missed it. Add the listener before start(), or read the state after it: engine.session.playing, engine.events.recent('session:start')." },
  'render-three-store': {
    docs: ['recipes/23-lighting.md §1'],
    fix: 'three.js no longer keeps its texture store where render/threeCompat.js reads it (renderer._textures.has), so the engine cannot tell a drawn shadow map from a freed one. Adjust drawnShadowMap in render/threeCompat.js to the new three; the tests that guard it name the same place.' },
  'time-interval': {
    docs: ['recipes/02-time-events.md', 'api/time.md'],
    fix: 'time.after / every take a finite number of calendar seconds (every needs > 0). For every fixed step use engine.onFixed.' },
  'data-world': {
    docs: ['recipes/15-combat.md'],
    fix: 'The data world (core/data/world.js) was called with a name it does not have (component, field) or with an option it cannot honour (a rows system asked for a target other than js). Define the component first with world.define.component(name, schema); the message names the call and the value.' },
  'data-world-gpu': {
    docs: ['recipes/15-combat.md §"Pure picture: GPU compute"'],
    fix: 'The GPU target of the data world is not usable here: no GPU context (call world.setGpu({ renderer, tsl }) once the renderer exists), a column type or construct the TSL compiler has no form for, or data that is newest on the GPU (await world.sync(name) before reading or spawning).' },
  'data-compile': {
    docs: ['recipes/15-combat.md'],
    fix: 'world.system() was given something the compiler cannot read as a function (a restricted-subset system must be an arrow or function expression). Pass the function itself; use rows: true for a closure.' },
  'system-conflict': {
    docs: ['recipes/15-combat.md'],
    fix: 'world.system() added a system whose reads and writes form a cycle with others, so no run order satisfies them all. Break the cycle: remove the mutual read/write between these systems, split one system, or merge them into one.' },
  'compile-missing': {
    docs: ['recipes/15-combat.md'],
    fix: 'This world has no compiler, so only rows: true systems can be registered. Pass createWorld({ compile }) with compileSystem from core/data/compile.js (it brings acorn), or register the system with rows: true.' },
  'world-full': {
    docs: ['recipes/15-combat.md §"Time, saves, limits"'],
    fix: 'spawn() was called with every slot in use. Create the world with a larger createWorld({ capacity }), or despawn entities sooner.' },
  'storage-bindings': {
    docs: ['recipes/15-combat.md §"Time, saves, limits"'],
    fix: 'A data-world system on the gpu binds one storage buffer per column its code touches plus one per mask word it tests (word 0 holds the first 30 components defined, each later word 32 more); the device allows fewer. Split the system, merge fields into fewer components, or define the components it needs among the first 30.' },
  'schema-changed': {
    docs: ['recipes/15-combat.md'],
    fix: 'world.define.component() was called again for an existing name with different fields. Keep the schema, or reset() the world and define it again (a hot-swapped schema goes through save, reset, load).' },
  'threads-option': {
    docs: ['recipes/27-perf.md §7', 'api/engine.md'],
    fix: 'createEngine({ threads }) takes \'auto\', a worker count (0 = none) or false.' },
  'threads-transfer': {
    docs: ['recipes/27-perf.md §7', 'api/engine.md'],
    fix: 'The worker died after the task moved its buffers away (transfer), so the task cannot rerun on the main thread. Resend ' +
      'it, or send it without transfer.' },
  'pure-function': {
    docs: ['recipes/16-world.md', 'recipes/27-perf.md §7'],
    fix: 'A worker function sees only its parameters and worker-safe globals (Math, JSON, Number...): no closure variables, ' +
      'engine, window or document. Pass values in, or store them on the record.' },
  'asset-name-clash': {
    docs: ['recipes/20-models-assets.md', 'api/assets.md'],
    fix: 'One name was registered as two asset types (models / textures / sounds). Give each its own name, e.g. grass and ' +
      'grass_tex.' },
  'audio-synth-gone': {
    docs: ['recipes/12-audio.md §1', 'api/audio.md'],
    fix: 'A synthesized sound is an asset: register the function in assets.manifest({ sounds: { ding: fn } }); audio.sounds entries only say ' +
      'how it plays (src: the sound name, volume, variants, bus).' },
  'audio-name-clash': {
    docs: ['recipes/12-audio.md §8', 'api/audio.md'],
    fix: 'One audio name is defined twice: a sound / footstep in both createEngine({ audio }) and a content pack, or a rule key that ' +
      'is both a condition and a measure. Keep each name in one place.' },
  'audio-option': {
    docs: ['recipes/12-audio.md §9', 'api/audio.md'],
    fix: 'An audio call got an invalid argument (e.g. audio.addFilter cutoff outside 80-20000 Hz, negative fade, or unknown bus). Fix the value named in the message.' },
  'engine-disposed': {
    docs: ['api/engine.md'],
    fix: 'engine.dispose() ran, so start() stopped or refused to run. Create a new engine instead of starting a disposed one.' },
  'skip-amount': {
    docs: ['recipes/02-time-events.md §3', 'api/engine.md'],
    fix: 'engine.time.skip takes { to: \'06:00\' } (needs the calendar module) or { seconds: 600 } (calendar seconds, > 0).' },
  'skip-busy': {
    docs: ['recipes/02-time-events.md §3', 'api/engine.md'],
    fix: 'Await the skip that is running (engine.time.skip returns its Promise), then call engine.time.skip again.' },
  'stream-timeout': {
    docs: ['recipes/16-world.md', 'api/stream.md'],
    fix: 'The teleport destination did not finish loading in time (terrain, colliders, nearby models). Read describe().loading or ' +
      '`threedog status`; raise { timeout } or check the place exists.' },
  'stream-removed': {
    docs: ['recipes/16-world.md §7', 'api/stream.md'],
    fix: 'A stream source was removed (remove(), its until, or engine.dispose) before it was ready, so its whenReady rejects. Await ' +
      'whenReady only on a source you keep. stream.teleport also rejects with it when a new game or a load replaced the state during the trip: start the trip again from the new state if it is still wanted.' },
  'stream-option': {
    docs: ['recipes/16-world.md', 'api/stream.md'],
    fix: 'stream.addSource(position, { detail }) takes \'full\' or \'simple\'; stream.radius takes a finite number of meters or null.' },
  'op-misuse': {
    docs: ['recipes/03-shared-ops.md §2', 'api/engine.md'],
    fix: 'Ops are defined with ops.define(name, { can, run }) and run with ops.run(name, args); args are plain data and can() only ' +
      'reads. The message says which rule was broken.' },
  'halt-owner': {
    docs: ['recipes/03-shared-ops.md §11', 'api/engine.md'],
    fix: 'const h = engine.dev.halt(owner); ... h.remove() ends that owner\'s halt; the loop restarts only when every owner has removed theirs.' },
  'mod-owner': {
    docs: ['recipes/03-shared-ops.md §"The rules in full"', 'api/engine.md'],
    fix: "engine.mod(point, { owner, set | add | mul | clamp, layer?, for?, clock?, id? }): owner is a non-empty string, exactly one of set / add / mul / clamp for a number (set for a value point); in a module ctx.mod(point, { mul }) names the module itself. haltLoop / freeze / view.take / debug.view name their owner the same way. Only that owner ends it, with the handle's remove()." },
  'shared-conflict': {
    docs: ['recipes/03-shared-ops.md §"The rules in full"'],
    fix: "Two owners set one shared value on the same layer, so nothing says which one decides (every build throws; the first value stays). Copy one fix from the message: contribute instead (mul / add), decide on another layer ({ layer }), or take it over on purpose (manual, or a set on the system layer)." },
  'shared-taken': {
    docs: ['recipes/03-shared-ops.md §"Replacing a module"', 'recipes/29-modules.md §2'],
    fix: "Two modules provide the same exclusive slot (provides: ['inventory']; terrain and level both hold 'ground'). Install only one, or swap: engine.use(mine(), { replaces: 'inventory' }) unloads the holder and its changes. Terrain and level together: give both { part: true } and add compositeGround({ parts })." },
  'shared-settings': {
    docs: ['recipes/03-shared-ops.md §"Picture points follow"'],
    fix: "The settings layer only restricts what the scene chose: clamp or mul on a number, set: false on a value point. It cannot switch something on or raise it; leave the setting out to allow the scene's value." },
  'shared-value': {
    docs: ['recipes/03-shared-ops.md §"The rules in full"'],
    fix: 'A number shared value got a value it cannot combine: set / add / mul take a finite number; clamp takes { min?, max? } with each given bound a finite number and min <= max. The same check runs on engine.mod and on handle.change, so a NaN never reaches the value.' },
  'shared-layer': {
    docs: ['recipes/03-shared-ops.md §"The rules in full"'],
    fix: "layer is one of engine < game < effect < system < settings < debug (default game); most code never passes it." },
  'pose-define': {
    docs: ['recipes/19-level-blender.md §"The same shot"', 'api/engine.md'],
    fix: "engine.dev.pose({ position: [x, y, z], target?: [x, y, z], fov? }): position and target are 3-number arrays, fov is degrees above 0 and below 180." },
  'ops-guard': {
    docs: ['recipes/03-shared-ops.md §6'],
    fix: 'Gameplay state (world, containers, vars, quests) was changed outside a fixed step and outside an op. Do it inside ' +
      'engine.ops.run(...) or an onFixed / module fixed hook.' },
  'quest-step': {
    docs: ['recipes/10-items-quests.md §11', 'api/quests.md'],
    fix: "A quest step is wrong. In a definition: each step has done (a function) or all: [parts] with at least one part not optional, and step ids are unique. In a save: a step id the definition no longer has restarts the quest from its first step; keep step ids stable, or add a migrate step to the quests save part." },
  'save-write': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Check the storage error and available space. In a browser, check IndexedDB access for attachments. On Native, check write access to the save folder. The Native file store supports world saves only.' },
  'save-bad-record': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: "A core field of saved data is malformed (a position that is not three finite numbers, a record without kind, a swarm without its columns); the load was refused and rolled back. The save was edited by hand or damaged: fix the field the message names, or load another save." },
  'save-value': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'A saved number was not finite or out of range (a negative clock, a count beyond any stack), or a saved shared value broke a rule engine.mod checks; it was clamped or dropped and the ' +
      'rest of the part loaded. The save was edited by hand or damaged; save again to write the fixed values.' },
  'save-stale': {
    docs: ['recipes/04-content-save.md §"Save failures and versions"', 'api/saves.md'],
    fix: 'Another tab or window of this game saved into this slot after this one last loaded or saved it, so it was not overwritten ' +
      '(that would lose the newer progress). Load the slot to continue from it, save into another slot, or close the other tab.' },
  'budget-over': {
    docs: ['recipes/27-perf.md §4', 'api/budget.md'],
    fix: 'A performance budget set with createEngine({ budget }) was exceeded; the message names the biggest costs. Measure with ' +
      'describe().perf or npm run perf.' },
  'budget-option': {
    docs: ['recipes/27-perf.md §4', 'api/budget.md'],
    fix: 'A budget limit was set that this renderer cannot measure (gpuMemoryMB is counted by three only on WebGPURenderer), so it is not checked. ' +
      'Use createEngine({ renderer: "webgpu" }) to check it, or watch engine.dev.counts() (geometries, textures) instead.' },
  'webgpu-records-unread': {
    docs: ['recipes/22-shaders.md'],
    fix: 'three.js changed the private list of draw records the WebGPU sweep reads (usually a three upgrade), so the sweep is off and the game runs on. ' +
      'Until the engine is updated, send the event yourself when a mesh is gone for good: mesh.dispatchEvent({ type: \'dispose\' }).' },
  'compile-items-unread': {
    docs: ['recipes/27-perf.md §7'],
    fix: 'three.js changed the private compileAsync work-item methods the engine reads (usually a three upgrade), so content prepared after start compiles for the canvas, ' +
      'not for the post chain scene pass, and its first draw builds its shaders. The game runs on; until the engine is updated, add new content behind a loading screen.' },
  'gpu-cull-input': {
    docs: ['recipes/15-combat.md §"Pure picture: GPU compute"'],
    fix: 'Use one live gpuCull handle per mesh, a fixed set of matrices and one non-wireframe material. For per-instance colors, morphs or attributes use an ordinary InstancedMesh.' },
  'gpu-cull-webgpu': {
    docs: ['recipes/15-combat.md §"Pure picture: GPU compute"'],
    fix: 'gpuCull (threedog/tsl) needs the WebGPU backend: it uses storage atomics and indirect draw, which WebGL2 does not have. ' +
      'On a WebGL2 page leave the InstancedMesh alone; three.js frustum-culls it as a whole as usual.' },
  'gpu-cull-shadow-lights': {
    docs: ['recipes/15-combat.md §"Pure picture: GPU compute"'],
    fix: 'gpuCull keeps the instances whose shadow can fall into the view, so a castShadow InstancedMesh needs the lights that draw its shadows: ' +
      'gpuCull(mesh, camera, { shadowLights: [engine.gfx.lights.sun] }); each one a DirectionalLight, PointLight or SpotLight. Pass [] when no light casts on it.' },
  'renderer-webgl-removed': {
    docs: ['recipes/22-shaders.md §"WebGPU and WebGL2"'],
    fix: "去掉 renderer:'webgl'，WebGPURenderer 没有 WebGPU 时自动用 WebGL2；画面代码改用 TSL / 节点材质，见 recipe 22" },
  'geometry-undisposed': {
    docs: ['recipes/22-shaders.md §"Dropping a mesh"'],
    fix: 'Meshes are leaving the scene with their geometry never disposed, so the renderer keeps counting it. Call mesh.geometry.dispose() when a mesh is gone for good, ' +
      'or engine.remove(mesh). Geometry parked for reuse is fine; this warns only about a steady climb.' },
  'static-moved': {
    docs: ['recipes/16-world.md §5'],
    fix: 'Static content (stream builds, gen cells, level files) keeps its matrices, so a position / rotation / scale written directly does not move it. ' +
      'Change it at its source (the build, the generator, the level file), or mark the object userData.static = false before it is added so it composes its matrix every frame.' },
  'jobs-slow': {
    docs: ['recipes/27-perf.md §7', 'api/jobs.md'],
    fix: 'A job step ran too long or a job queued too many steps. Yield more often inside the generator (engine.jobs.add(function* ' +
      '() { ...; yield; })).' },
  'jobs-endless': {
    docs: ['api/jobs.md'],
    fix: 'A job with apply reached its due tick and the step cap of one run was not enough to finish it, so its promise rejected and apply did not run. ' +
      'A generator that loops forever needs an end; one that is only long needs a later lag, or more work between its yields.' },
  'threads-crash': {
    docs: ['recipes/27-perf.md §7', 'api/engine.md'],
    fix: 'A worker failed or sent no reply and no heartbeat past the lane timeout (the reason is printed with it). Only that worker is restarted and its tasks sent again; ' +
      'after 3 failures in a row the lane runs on the main thread with the same results, only slower. Fix the worker file or its imports; a task that blocks ' +
      'synchronously longer than the timeout should yield (await) between slices, or the lane gets a bigger lane({ timeout }).' },
  'input-bound-twice': {
    docs: ['recipes/06-control-input.md §5', 'api/input.md'],
    fix: "Two different owners bound the same action (createEngine({ bindings }) of the game and a module, or two modules). One owner binds an action: keep one of the two, or bind another action name. The same owner binding again just replaces its keys." },
  'input-action-context': {
    docs: ['recipes/06-control-input.md §5', 'api/input.md'],
    fix: 'Two owners declared one action in different input contexts. An action belongs to one context: rename one of them, or declare both in ' +
      'the same context (then they share the action).' },
  'input-seat': {
    docs: ['recipes/06-control-input.md §"Local players on one"', 'api/input.md'],
    fix: 'A seat owns its pad and keys alone. Give each seat its own pad index and keys, or remove() the seat that holds them; one seat drives one player.' },
  'input-pad-mapping': {
    docs: ['recipes/06-control-input.md §6', 'api/input.md'],
    fix: "A connected gamepad reports a mapping other than 'standard', so its buttons are not where PadA / PadB / ... expect them. The engine keeps reading it by index; let the player rebind " +
      "its buttons (the settings menu's key page, or engine.input.bind(action, keys, { layer: 'settings' })). describe().input.nonStandardPads lists such pads; the event 'input:padMapping' says when one connects." },
  'input-unbound': {
    docs: ['recipes/06-control-input.md §5', 'api/input.md'],
    fix: "An action a module needs is read but no key is bound, so it never fires. Modules bind no keys: bind it with " +
      "engine.input.bind('action', ['KeyX']), createEngine({ bindings }) or a presets.bindings.* map." },
  'interaction-no-key': {
    docs: ['recipes/01-start.md §10', 'recipes/06-control-input.md §5', 'api/interactions.md'],
    fix: 'Records carry an interact part but its action has no key, so no key press reaches them; the game keeps running. Bind it in createEngine({ bindings }) or with ' +
      'engine.input.bind; any key works, and bind it to [] if the game reaches them another way (a click, a touch, its own button): that ends this warning.' },
  'signal-overwritten': {
    docs: ['recipes/21-picture-code.md §3'],
    fix: 'This signal has one writer that rewrites it every frame, so a direct write lasts at most a frame. The message names the entry that changes it.' },
  'asset-cache': {
    docs: ['recipes/20-models-assets.md', 'api/assets.md'],
    fix: 'The dev model cache could not be used, so code-generated models are built from code. Run the game through its vite ' +
      'config (threedog gameConfig); npm run bake once a model is final.' },
  'webgl-lost': {
    docs: ['api/engine.md'],
    fix: 'The browser dropped the WebGL context (GPU reset, too many tabs); gameplay waits until it is restored. Nothing to fix ' +
      'unless it repeats: then lower quality or texture sizes.' },
  'gpu-readback-layout': {
    docs: ['recipes/23-lighting.md §"GI volumes (indoor bounce light)"'],
    fix: 'A GPU readback came back in a row layout the engine does not know (neither unpadded nor whole 256-byte rows), so the engine refused to guess which texel is which. ' +
      'This follows a three.js or native backend update that changed how readbacks are padded: update render/heightField.js read() to the new layout.' },
  'gpu-out-of-memory': {
    docs: ['recipes/27-perf.md §7'],
    fix: 'The browser reported GPUOutOfMemoryError: a texture, buffer or render target did not fit in graphics memory, so textures may draw black. ' +
      'Lower texture sizes, render scale or shadow map sizes; the message names what three had allocated. Said once per device.' },
  'module-params': {
    docs: ['recipes/28-dev-tools.md §23'],
    fix: "A module option or call argument does not fit (unknown key, wrong type, out of range or not one of the allowed values). The message names it and what it should be; engine.dev.catalog(name).params lists every option with its default." },
  'module-dispose': {
    docs: ['recipes/29-modules.md §2'],
    fix: 'A module\'s dispose(e) threw; the other modules and core were still cleaned up. Fix that module\'s dispose.' },
  'module-order': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: 'A module\'s before / after contradicts the stage order (stages always run in order; before / after only order modules inside one ' +
      'stage). Give both modules the same stage, or remove the before / after.' },
  'module-critical': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: 'A module declared critical: true failed in init(), or a provider it requires failed, so start() stopped instead of starting a broken game. The message names the module ' +
      'and the reason: fix that init(), or drop critical if the game can run without it.' },
  'module-contract': {
    docs: ['recipes/29-modules.md §2', 'recipes/29-modules.md §"The five contracts"'],
    fix: "A module provides (or another module requires) a capability the engine has a contract for, and its API lacks methods or fields that contract lists. Add them, or accept the risk " +
      "if your game calls none of them: the module still runs. The behavior half of the contract is checked by runContract from @threedog/tools/contract." },
  'module-not-ready': {
    docs: ['recipes/29-modules.md §2', 'api/engine.md'],
    fix: 'start() waited longer than engine.loading.timeoutMs for modules whose isReady(e) stays false. Fix what that module waits for, ' +
      'or raise engine.loading.timeoutMs if the load is only slow. engine.loading.view().waiting names the current item.' },
  'step-during-load': {
    docs: ['api/engine.md'],
    fix: 'engine.dev.step() ran during a load nobody awaited. Await engine.start(), or the session.newGame / load / quit that is running, then step.' },
  'step-seconds': {
    docs: ['api/engine.md'],
    fix: 'engine.dev.step(seconds) takes a finite number >= 0 in real seconds: 0 advances nothing, 0.5 is half a second, 1 / 60 is one fixed step.' },
  'player-add': {
    docs: ['api/players.md', 'recipes/01-start.md §4'],
    fix: "players.add({ id, input, body, drive }): id is a string, body is required (an object makes a character, a world record id, or null for no body), drive is (body, input, dt) => intent. " +
      "player.possess(body, { drive }) takes the same body and drive." },
  'player-body': {
    docs: ['api/players.md'],
    fix: "A player's body is a world record id that exists (a character, a boat from characters.addVehicle with a record, a unit) or null. Add the record first (engine.world.add), or pass an object to players.add to make a character." },
  'possess-gone': {
    docs: ['api/players.md'],
    fix: "The save has this player in a body that does not exist now, so it went back to its home body. A body the game builds after the load: build it before the load, or possess it again from the game's own start code." },
  'control-conflict': {
    docs: ['recipes/06-control-input.md §"Who takes what"'],
    fix: "Two owners want the same character on the same control layer, so nothing says which one steers, and the first keeps it (every build). " +
      "End the old one first (its handle.remove()), or take another layer: base < script < cutscene (higher pauses lower)." },
  'control-net': {
    docs: ['recipes/06-control-input.md §"Who takes what"', 'recipes/30-net.md §4'],
    fix: "That character is driven by another machine (net holds its control for good). Change it where it is driven: run an op the host runs " +
      "(engine.ops.run), or steer the character that is yours (engine.players.local.character)." },
  'control-bypass': {
    docs: ['recipes/06-control-input.md §"Moved by script"'],
    fix: "character.move() was called on a character someone controls, from outside that owner. Take control and move through it: " +
      "const h = engine.control.take(ch, { owner, layer: 'script', step }) (or h.move(x, z, run, dt)), then h.remove() to hand it back." },
  'control-layer': {
    docs: ['recipes/06-control-input.md §"Who takes what"'],
    fix: "engine.control.take(character, { owner, layer?, step? }): a character (or its id), a non-empty owner name, layer 'base' | 'script' | 'cutscene' (physics and net are the engine's own), step a function (dt, ch) => ({ x, z, run }) or left out." },
  'interaction-setup': {
    docs: ['recipes/09-npc-dialogue.md', 'api/interactions.md'],
    fix: 'interactions() has no default pick: use interactions({ ...presets.interactions.nearest }) or interactions({ pick }); the game binds ' +
      "the 'interact' keys (createEngine({ bindings: presets.bindings.interact }))." },
  'camera-save-name': {
    docs: ['recipes/07-camera.md §3', 'api/cameras.md'],
    fix: "The save holds a view for a camera name that no camera in this game has (it was renamed, or its add() no longer runs before the load), so that saved view is ignored. Add the camera with the same name before loading, or accept the saved view being dropped." },
  'camera-rig-failed': {
    docs: ['recipes/07-camera.md §10', 'api/cameras.md'],
    fix: "A camera's update threw, so the engine removed that camera instead of breaking every frame. The message has the camera name and the original error: fix the error in its update, then add() the camera again." },
  'open-world-camera': {
    docs: ['recipes/07-camera.md', 'api/openWorld.md'],
    fix: "openWorld() installs no camera on its own: pass camera: 'follow' | 'firstPerson' | 'rts' | 'fixed' | a camera module | false." },
  'units-kelvin': {
    docs: ['api/lightPool.md'],
    fix: 'units.kelvin(K) fits the black-body colour only from 1667 to 25000 K (a flame is 1850-2000 K, a bulb 2700 K, daylight 6500 K): pass a temperature in that range.' },
  'lightpool-dusk': {
    docs: ['api/lightPool.md', 'recipes/23-lighting.md §"Night glow: emissive"'],
    fix: 'A lightPool source has a wrong dusk value, or follows daylight while nothing tells day from night: install sky() or calendar(), or register the daylight measure.' },
  'engine-terms': {
    docs: ['recipes/21-picture-code.md §"Surfaces: ground, plants"'],
    fix: 'engine.gfx.terms was given a spec it cannot draw: a term is { tsl, uniforms?, slot? }, or false for none.' },
  'engine-two-copies': {
    docs: ['THREE.md'],
    fix: "vite.config.js: resolve: { dedupe: ['threedog', 'three'] }. Two copies of threedog are loaded (the message names both paths); each hooks THREE.Mesh.prototype for shadows, so keep one: `npm ls threedog`, and packs / tools list threedog as a peerDependency." },
  'debug-override': {
    docs: ['recipes/28-dev-tools.md §28'],
    fix: "engine.dev.override(owner, target, patch): owner names who sets it (engine.dev.clear(owner) removes all of them), target is a thing id or Object3D, " +
      "patch is { visible?, material?: 'flat' | 'wire', apply? }; a three.js value: override(owner, object, key, value). Overrides change only what the screen shows and are never saved." },
  'thing-id': {
    docs: ['recipes/04-content-save.md §18'],
    fix: "Ids given to engine.add(obj, { id }) are non-empty strings without '#', unique across engine.add objects and world records. " +
      'engine.thing(id) takes such an id, a world record id, an object name or an Object3D; the message suggests the closest id.' },
  'thing-owned': {
    docs: ['recipes/04-content-save.md §19', 'recipes/16-world.md §5'],
    fix: "Two systems manage one object: a world model is placed by world every frame. Change the record (ops.run('thing.set', { id, " +
      "position }), world.set / world.move) instead of the model, and never engine.add a model world built." },
  'thing-unsaved': {
    docs: ['recipes/04-content-save.md §17'],
    fix: 'An object you expect to keep cannot be saved: it has no stable id or was added during play. Give it an id at setup ' +
      "(engine.add(obj, { id })), or make it a template and create it inside an op with engine.content.spawn(name, at)." },
  'thing-orphan': {
    docs: ['recipes/04-content-save.md §20'],
    fix: "The 'scene' save part names an id no engine.add object has: the code that added it changed its id or no longer runs. " +
      'The data is kept in the save; restore the id, or ignore it if the object was deleted on purpose.' },
  'engine-misuse': {
    docs: ['api/engine.md'],
    fix: 'An engine call got an argument it cannot use; the message names the call and the accepted forms.' },
  'pixel-conflict': {
    docs: ['recipes/21-picture-code.md §11', 'api/engine.md'],
    fix: 'pixelSize decides the render resolution, and a camera\'s pixelSnap its view height, while they are on; something else asked for it too. The message names both: keep one, or turn it off first (engine.view.setPixelSize(null), or drop pixelSnap).' },
  'many-lights': {
    docs: ['recipes/23-lighting.md §2', 'api/lightPool.md'],
    fix: "Too many real-time lights are in the scene (the message has the count). Ordinary lights: ClusteredLighting; shadow-casting lights, dusk / glow / flicker sources or a hard cap: lightPool (recipes/23-lighting.md §2)." },
  'light-recompile': {
    docs: ['recipes/23-lighting.md §2', 'api/lightPool.md'],
    fix: 'The number of lights changed during play, so three.js compiled new shader programs (a long frame). Ordinary lights: ' +
      'ClusteredLighting adds without recompiling. Otherwise keep the light ' +
      'count fixed: lightPool before engine.start(), or create your own lights before start and fade them with intensity instead of adding, ' +
      'removing or hiding them.' },
  'preset-option': {
    docs: ['api/openWorld.md', 'api/engine.md'],
    fix: 'An openWorld() / preset option has a wrong value or a part name it does not know. The message lists the accepted values; ' +
      'use one of them, or leave the key out for the default.' },
  'asset-misuse': {
    docs: ['api/assets.md', 'recipes/20-models-assets.md'],
    fix: "An engine.assets call got a model it does not know, an object that is not an assets.model() copy, or setParams on a model with no params schema. Register the model (engine.assets.manifest) and pass its name, or the object assets.model() returned." },
  'batching-option': {
    docs: ['recipes/27-perf.md'],
    fix: "createEngine({ batching }) takes false or an object with the keys named in the message." },
  'debug-view': {
    docs: ['recipes/27-perf.md §1', 'api/engine.md'],
    fix: 'engine.dev.defineViewMode(name, { what, apply }): the name must be new (not a built-in view mode) and apply(scene) returns ' +
      'what to restore. Pick another name or fix the definition.' },
  'gi-option': {
    docs: ['recipes/23-lighting.md §"GI volumes (indoor bounce light)"', 'api/engine.md'],
    fix: "engine.gfx.gi.add got a wrong option: kind is 'volume'; give fit (the room's Object3D, with visible meshes) or box { min, max } with min < max; " +
      'spacing is metres (more than 0), bounce a factor of 0 or more, priority a number. npx threedog inspect gi suggests a box for a room in view.' },
  'probes-option': {
    docs: ['recipes/23-lighting.md §"Light probes (baked indirect light)"', 'api/engine.md'],
    fix: 'engine.gfx.probes.bake / loadProbes got a wrong option: bounds must be a Box3 or { min, max }, spacing a positive number of meters ' +
      '(raise it when the grid has too many probes). On a device that cannot render to float textures, bake elsewhere and ship the file.' },
  'probes-check': {
    docs: ['recipes/23-lighting.md §"Light probes (baked indirect light)"'],
    fix: 'A probe grid is live and something around it will look wrong: lit objects reach outside it (widen bounds or light them another way) ' +
      'or other light adds to what the bake saw (lower it where the probes take over). The details are in describe().render.probes.' },
  'probes-data': {
    docs: ['recipes/23-lighting.md §"Light probes (baked indirect light)"', 'api/engine.md'],
    fix: 'engine.gfx.probes.load(json) was given data that is not a probe file (or a damaged one), so nothing was added. Pass what ' +
      'handle.toJSON() returned, or bake again with engine.gfx.probes.bake.' },
  'gfx-prepare-arg': {
    docs: ['recipes/27-perf.md §7', 'api/engine.md'],
    fix: 'engine.gfx.prepare(obj) takes the three.js Object3D (mesh or group) you are about to add, and nothing was readied. Build the object first, then `await engine.gfx.prepare(obj)` and add it.' },
  'inspect-hdr-no-renderer': {
    docs: ['recipes/27-perf.md §7', 'api/engine.md'],
    fix: 'engine.dev.inspect.hdr() reads the frame back from the GPU, and this engine has no renderer (headless without a canvas). Run it on a page with a canvas (threedog shot --hdr does).' },
  'inspect-gi-window-stale': {
    docs: ['recipes/28-dev-tools.md §21', 'api/engine.md'],
    fix: 'The GI window follows the camera inside the frame hook, and the camera moved since the last frame: a reading now would use the old ring indices of the GI index. Step one frame (engine.dev.step(1 / 60), then wait for the next animation frame) and measure again.' },
  'inspect-loading': {
    docs: ['recipes/28-dev-tools.md §21', 'api/engine.md'],
    fix: 'engine.dev.inspect.scene / seen / materials / perf / gi / hdr and engine.dev.catalog live in a lazy chunk in a production build. `await engine.dev.loadTools()` once, then call again (dev and tests load it before start() resolves).' },
  'read-pixels-canvas': {
    docs: ['recipes/26-judge-picture.md §"How to judge"', 'api/engine.md'],
    fix: 'engine.dev.pixels() with no target copies the canvas through its document, and this canvas has none (a host without a DOM canvas). Draw into a render target with engine.gfx.renderOnce(target, camera) and read that: engine.dev.pixels(target).' },
  'lightmap-data': {
    docs: ['recipes/23-lighting.md §"Lightmaps (baked light on what never moves)"', 'api/engine.md'],
    fix: 'engine.gfx.lightmap.load(dir) was given a directory that is not a lightmap bake in the layout of render/lightmapFormat.js (manifest.json, page .ktx2 files, uv1/*.bin), or a damaged one, so nothing was changed. Bake it again with threedog bake lightmap.' },
  'lightmap-check': {
    docs: ['recipes/23-lighting.md §"Lightmaps (baked light on what never moves)"'],
    fix: 'A lightmap is on and something around it will look wrong: a baked mesh moved or is missing, a page file could not be read, a baked material is shared with an unbaked mesh, ' +
      'or a map holds direct light that stays realtime too. The details are in describe().render.lightmap.' },
  'grid-data': {
    docs: ['recipes/16-world.md', 'api/grids.md'],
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
    docs: ['recipes/21-picture-code.md §"Who writes it"', 'THREE.md'],
    fix: 'defineOwned / engine.view.manual(key) was called wrongly: a module definition misses id / part / read / levels.manual, or ' +
      'manual() named a key the part does not write. Use a key listed in the message.' },
  'shadow-cascades': {
    docs: ['recipes/23-lighting.md'],
    fix: 'engine.gfx.shadows (cascades, box, budget, enabled) was called wrongly: the message names what to change. ' +
      'An engine draws one set of cascades, and a light takes a box or cascades, not both.' },
  'wrap-misuse': {
    docs: ['recipes/03-shared-ops.md §"Wrapping a module"'],
    fix: "engine.wrap(target, method, fn): target is an object, fn a function, and method the name of a method that exists on it (the message lists the public ones). A name with a leading _ is the object's inside: it can be wrapped, a dev warning says so once, and an engine update may change it without notice." },
  // 3dog.native (packages/native) raises these through the same codedError, so its errors carry a fix too: one registry for both backends
  'native-capability-unavailable': {
    docs: [],
    fix: 'The requested Native service could not load. Install the service and its dependencies or omit its createEngine option.' },
  'native-rt-unavailable': {
    docs: [],
    fix: "Optional heavy per-pixel RT passes require '@threedog/native-rt'. Install it or run with raster / DDGI (rt: false)." },
  'native-brick-gi-retired': {
    docs: [],
    fix: 'Legacy raster brick GI volumes (engine.gfx.gi) are retired on the Native default path. Use DDGI probes or pass brickGi: true to opt in.' },
  'native-quality-option': {
    docs: [],
    fix: "createEngine({ quality }) takes 'auto', a preset name (low | medium | high | ultra) or an options object such as { preset: 'medium' }. For custom drawing, supply draw(scene, camera) and omit quality. Use takeDraw(fn) for temporary ownership of a running managed frame." },
  'native-quality-switch': {
    docs: [],
    fix: "A settings change asked for a render path (ray tracing on / off) or an upscaler that could not be built while the game ran; the engine stayed on, or went back to, the previous one (or the raster path without an upscaler) and keeps running. The message names what was asked and why it failed: an upscaler the card lacks is refused before anything changes; a build error names the first failing step. Pick a method the card supports (engine.describe().render names it), or leave the setting on auto." },
  'native-raytracing-second-renderer': {
    docs: [],
    fix: 'Only one NativeRenderer per process may have ray tracing on: the ray uniforms are shared by every material. Dispose the first renderer (or set its renderer.raytracing = null) before turning ray tracing on in another.' },
  'native-view-swap': {
    docs: [],
    fix: 'engine.scene takes a THREE.Scene and engine.camera a THREE.Camera; assigning them is how a game swaps what is drawn (the quality pipeline follows).' },
  'native-unimplemented': {
    docs: [],
    fix: "The named operation is unavailable in Native. Omit that call or use a supported alternative. In a Native project, run npm run --silent schema -- services to inspect the available services." },
  'native-outside-pass': {
    docs: [],
    fix: "A draw, setViewport or setScissor reached the backend outside a render pass: it came from code that bypassed renderer.render. Draw through renderer.render / the quality pipeline, which opens the pass." },
  'native-texture-data': {
    docs: [],
    fix: "A texture upload had no pixels or a zero width / height. Give the texture an image (data with width and height, or a loaded image) before it is first drawn; cube maps need all six faces at every level." },
  'native-resource-not-ready': {
    docs: [],
    fix: "A copy or read named a texture or buffer the GPU has not got yet. Render (or upload) it once first: a texture is created on its first use in a render, an attribute on its first draw." },
  'native-before-first-render': {
    docs: [],
    fix: "present / readFramebuffer / copyFramebufferToTexture ran before any frame was rendered, so there is no framebuffer. Call renderer.render(scene, camera) at least once first." },
  'native-ui-misuse': {
    docs: [],
    fix: "engine.ui.open(name) needs the name of a window. Pass a non-empty string." },
  'native-ui-init': {
    docs: [],
    fix: "Check the named WebView2 page, UI module export or part handler. Replace or correct a failed part and wait again. Restart for a failed page initialization." },
  'native-ui-timeout': {
    docs: [],
    fix: "The WebView2 overlay did not finish within engine.ui.wait(timeoutMs). Check navigation and pending UI messages before extending the timeout. Headless projects can also use a UI overlay." },
  'native-ui-fn': {
    docs: ['recipes/11-ui.md §"On native (WebView2): a part is a browser module"'],
    fix: "On native, UI parts and templates run inside WebView2 and cannot share closures with Node. Move the part/template into a browser-side ES module and pass { module: './ui/myPart.js' }." },
  'native-devbridge-op': {
    docs: [],
    fix: "The dev bridge received an op it does not know. The ops native supports are listed in packages/native/src/devBridge.js; use one of them." },
  'f3-target-not-found': {
    docs: ['api/engine.md §"engine properties"'],
    fix: 'Pass the current scene object, its uuid, userData.id or name to F3. Use "camera" for the active camera.' },
  'f3-packed-forbidden': {
    docs: ['api/engine.md §"engine properties"'],
    fix: 'Run the Native project in development and create the F3 overlay only there. Exclude the overlay from the packed entry point. See Native guide 08-observe-pack.md.' },
  'f3-disposed': {
    docs: ['api/engine.md §"engine methods"'],
    fix: 'Remove hotkey and flycam callbacks when disposing the F3 overlay. Bind new callbacks to a live overlay on the current engine.' },
  'f3-preview-prop': {
    docs: ['api/engine.md §"engine properties"'],
    fix: 'Preview position, rotation, scale or visible on an object, fov on a perspective camera, intensity on a light, or color on a target with a settable color.' },
  'native-hot-closed': {
    docs: ['api/engine.md §"engine methods"'],
    fix: 'Stop watching files and waiting for swaps when the hot reload coordinator closes. Retry a cancelled replacement only with a live coordinator and engine.' },
  'native-hot-module': {
    docs: [],
    fix: "A hot-reloaded module must export install(engine) (a material module createMaterial(engine)). Add the missing export to the file named in the message." },
  'native-three-internals': {
    docs: [],
    fix: "The native renderer hooks three's drawing pipeline (StandardDrawingPipeline, RenderList) and the installed three no longer has an internal it relies on. packages/native pins three 0.188.0: reinstall that version, or adapt packages/native/src/scene/NativeDrawingPipeline.js to the new three and rerun examples/scene-cull-check.mjs." },
  'native-scene-cull-mismatch': {
    docs: [],
    fix: "Verify mode of the native drawing pipeline found a render list that differs from three's own. This is an engine bug: report the scene and the item named in the message; until fixed, a renderer whose drawingPipeline is three's StandardDrawingPipeline draws correctly." },
  'native-raytracing-unsupported': {
    docs: [],
    fix: "Ray tracing requires DXR 1.1 (RayQuery). Use a compatible GPU or select raster rendering with quality: { rt: false }." },
  'native-camera-not-finite': {
    docs: [],
    fix: "The camera's position or world matrix has NaN or Infinity, so nothing can be drawn. Find the game code that writes it (a division by zero, a missing target, a lookAt on the same point, a parent object with a NaN scale) and keep camera.position finite; engine.describe() shows the camera." },
  'native-mesh-no-geometry': {
    docs: [],
    fix: "A Mesh in the scene has geometry null or undefined. Usual cause: BufferGeometryUtils.mergeGeometries returned null (inputs with different attributes or a mix of indexed and non-indexed geometry). Give the mesh a geometry or take it out of the scene; the message names the mesh." },
  'sky-no-sun': {
    docs: ['recipes/18-sky-weather-water.md §3', 'recipes/23-lighting.md §"Lights: the placeholders, and your own"'],
    fix: "createEngine({ lights: false }) keeps the engine sun out of the scene, so there is no engine sun shadow (the engine's cascades go on that sun). Use createEngine({ lights: true }), or scene.add(engine.gfx.lights.sun, engine.gfx.lights.sun.target) yourself; with your own lights call engine.gfx.sky.environment() too." },
  'native-upscale-mode': {
    docs: [],
    fix: "upscale(pass, { mode }) takes 'fsr3', 'dlss' or 'dlss-rr'. Fix the mode string." },
  'native-upscale-quality': {
    docs: [],
    fix: "upscale quality is 'quality', 'balanced' or 'performance'. Fix the string." },
  'native-upscale-exposure': {
    docs: [],
    fix: "upscale(pass, { exposure }) takes the exposure the picture is multiplied by after the upscaler: a 1x1 texture node (first channel, e.g. exposureNode(...).texture from engine/render/exposureCore.js) or a number > 0. Pass one of those, or leave it out for 1." },
  'native-upscale-mrt': {
    docs: [],
    fix: "The scene pass feeding upscale() lacks the MRT outputs the upscaler needs (velocity for every mode, the guide buffers for dlss-rr). Build the pass MRT with upscaleMRT(mode, extra) from upscale/UpscaleNode.js and set it on the scene pass before upscale()." },
  'native-upscale-backend': {
    docs: [],
    fix: "UpscaleNode only works on the 3dog.native renderer (NativeRenderer): it needs the addon's FSR 3 / DLSS entry points. Remove the upscale pass on the WebGPU backend." },
  'native-dlss-unsupported': {
    docs: [],
    fix: "DLSS Super Resolution needs an NVIDIA RTX GPU with a current driver and the Streamline DLLs beside the addon; the message gives the reason. Use mode 'fsr3' (any DX12 GPU) instead." },
  'native-dlss-rr-unsupported': {
    docs: [],
    fix: "DLSS Ray Reconstruction needs an NVIDIA RTX GPU with a current driver and the Streamline DLLs. The Native per-pixel ray path requires it. Select raster rendering with quality: { rt: false } before choosing another upscaler." },
  'native-fsr3-unsupported': {
    docs: [],
    fix: "FSR 3 upscaling could not start on this adapter (the message gives the reason: missing FidelityFX DLL or a feature the GPU lacks). Check that the FidelityFX DLLs are beside the addon, or drop the upscale pass." },
  'native-frame-gate': {
    docs: [],
    fix: "frame.gate(node, ...) needs a node that renders in updateBefore (PassNode, RTTNode, GTAONode ...) and, for outputs, a render target; the message names which is missing. Pass such a node, or give { outputs } the textures it writes." },
  'native-framegen-input': {
    docs: [],
    fix: "frameGen.enable needs the scene pass of the picture: with the quality pipeline it finds it itself, but a game that draws its own picture (the createEngine draw option) must pass it, frameGen.enable({ scenePass }). That pass also needs a velocity MRT output: frame generation needs motion vectors." },
  'native-lightpool-option': {
    docs: [],
    fix: "A lightPool.add / set option is wrong: unknown key, a position that is neither an Object3D nor {x,y,z}, dusk not true / false / 0..1, or a type other than 'point' | 'spot'. The message lists the accepted values." },
  'native-rt-builder': {
    docs: [],
    fix: "A ray tracing node (rtNodes, bakedProbes) was built by a node builder that is not HLSLNodeBuilder: these nodes only compile on the 3dog.native renderer. Use them with NativeRenderer, not WebGPURenderer." },
  'native-rtgi-option': {
    docs: [],
    fix: "rtGI({ bounces }) takes 1 or 2 bounces. Pass one of them." },
  'native-hlsl-binding': {
    docs: [],
    fix: "HLSLNodeBuilder found a binding it has no slot for: a node uses a uniform / texture group the builder did not lay out. This is an internal inconsistency; run the shader with the same builder instance that analysed it, or report the node named in the message." },
  'native-quality-camera-type': {
    docs: [],
    fix: "Quality was prepared with one camera projection (perspective or orthographic) and the game camera is the other. A pipeline built for one projection cannot take the other: create the engine with the camera type it will keep." },
  'native-quality-scene': {
    docs: [],
    fix: "Quality.render was given a scene other than the one the pipeline was prepared for. When the game swaps its scene, call quality.contentChanged(scene); assigning engine.scene = s does it for you." },
  'native-quality-clock': {
    docs: [],
    fix: "Auto exposure adapts on the picture's clock: pass new Quality(renderer, { clock }) where clock is any object whose numeric `time` (seconds) advances with the drawn frames (the native engine passes its own picture clock { time, dt }; a tool may pass { get time() { return performance.now() / 1000; } }), or turn adaptation off with exposure: { fixed: multiplier }." },
  'native-quality-unsupported': {
    docs: [],
    fix: "The requested Quality tier or restir mode is not available on this adapter (the message gives the reason, e.g. no DLSS Ray Reconstruction). Use quality 'auto' or a lower tier, or restir 'auto'." },
  'native-addon-failed': {
    docs: [],
    fix: "A call into the native addon was refused; the message after 'NativeBackend:' says why (a bad handle, argument out of range, a D3D12 / NVRHI error). The caller passed something the addon cannot use, or a GPU resource was already released." },
  'native-capture-size': {
    docs: ['api/engine.md §"engine properties"'],
    fix: 'Render a frame at the new surface size before calling writePng() again. Wait for resizing to finish before capturing.' },
  'native-capture-busy': {
    docs: [],
    fix: 'Only one photo is in flight. Wait for capturePng to settle before requesting another.' },
  'native-capture-timeout': {
    docs: [],
    fix: 'The GPU did not complete a frame copy. Check device errors and release GPU memory before retrying.' },
  'native-readback-disposed': {
    docs: [],
    fix: 'The renderer was disposed while a GPU readback (readRenderTargetPixelsAsync, an exposure or GI read) was still in flight, so that readback was rejected. Expected while closing a window or shutting down; otherwise await the readback before calling renderer.dispose().' },
  'native-device-removed': {
    docs: [],
    fix: "The GPU device was removed (driver reset or crash, a GPU hang, the card unplugged or its driver updated). The game cannot draw any more: it tells the player, saves and exits. Update the graphics driver; run with THREEDOG_NATIVE_DRED=1 (DRED only, normal timing) or THREEDOG_NATIVE_DEBUG=1 (with the debug layer) for the DRED dump of the pass that hung." },
  'native-audio-unavailable': {
    docs: [],
    fix: "No usable sound device (no sound card, it was unplugged, or another program holds it exclusively). The game runs on a silent output (time, music rules and onended go on) and the fault exit logs this once. A headless start never asks the device. Plug in or enable a playback device and restart the game." },
  'native-webview-init-failed': {
    docs: [],
    fix: "The offscreen WebView2 for the UI could not start; the message names the step and the HRESULT. A user data folder that cannot be created or written (THREEDOG_WEBVIEW_DATA_DIR, or %LOCALAPPDATA%/threedog-native/webview2/<pid>-<start>) fails at once; a browser process that cannot start shows up as CO_E_SERVER_EXEC_FAILURE (0x80080005) from the controller step about a minute later. Check the folder is writable and the WebView2 Runtime is installed (winget install Microsoft.EdgeWebView2Runtime), then call ui.load again." },
  'native-webview-process-failed': {
    docs: [],
    fix: "The WebView2 browser process or the UI page's render process exited after the page had started (killed, crashed, or out of memory), so the UI page is gone. Load the page again (ui.load); if it keeps happening, the WebView2 Runtime or the page itself is crashing." },
  'native-vram-unreadable': {
    docs: [],
    fix: "DXGI would not say how much video memory is left (QueryVideoMemoryInfo needs Windows 10 and a driver that supports it). Texture streaming uses half of the adapter's dedicated memory instead (at least 256 MB); describe().vram.source says 'default'. Nothing to fix unless the budget is wrong for this machine." },
  'native-shader-failed': {
    docs: [],
    fix: "The DXC shader compiler or the D3D12 pipeline refused the program of a material (the message names the material, the mesh and the compiler's lines). The engine draws that material as a plain stand-in and keeps going: fix the material's nodes, or the TSL it uses, that the HLSL builder cannot express." },
  'native-frame-failing': {
    docs: [],
    fix: "Every frame for the last second threw the same kind of error and nothing was drawn, so the game stops instead of showing a frozen picture. The message has the last error and the log file (errors.log in the save folder) has the first." },
  'native-framegen-requires-restart': {
    docs: [],
    fix: "Create the windowed engine with frameGen: true before enabling frame generation. The device and swap chain are configured at startup." },
  'native-framegen-unsupported': {
    docs: [],
    fix: "DLSS frame generation needs an NVIDIA GPU that supports it, a window with foreground focus and the Streamline DLLs; the message gives the reason. Headless runs cannot use it. Leave frameGen off there." },
  'native-framegen-reflex-failed': {
    docs: [],
    fix: "NVIDIA Reflex could not be switched on through Streamline (the message has the Streamline result). Update the NVIDIA driver and check the sl.reflex DLL is beside the addon." },
  'native-framegen-set-constants-failed': {
    docs: [],
    fix: "Streamline rejected the per-frame camera constants for frame generation. The camera matrices must be finite and the near / far planes valid; the message has the Streamline result." },
  'native-framegen-set-tag-failed': {
    docs: [],
    fix: "Streamline rejected a resource tag (depth, motion vectors or color) for frame generation: the texture is missing or in the wrong format. Check the scene pass depth and velocity outputs; the message has the Streamline result." },
  'native-dlss-frame-token-failed': {
    docs: [],
    fix: "Streamline would not give a frame token for DLSS. Streamline is not initialised for this device: call DLSS after the renderer is created and before it is disposed." },
  'native-dlss-get-function-failed': {
    docs: [],
    fix: "Streamline did not return the DLSS entry point; the DLSS feature is not loaded. Check the NVIDIA driver version and that the Streamline DLLs are beside the addon." },
  'native-dlss-set-options-failed': {
    docs: [],
    fix: "Streamline rejected the DLSS options (mode, output size or quality). Use a render size DLSS supports for that quality; the message has the Streamline result." },
  'native-dlss-set-constants-failed': {
    docs: [],
    fix: "Streamline rejected the DLSS per-frame constants (jitter, camera matrices, reset). Pass finite camera matrices and the jitter the upscale node computes; the message has the Streamline result." },
  'native-dlss-set-tag-failed': {
    docs: [],
    fix: "Streamline rejected a DLSS input tag (color, depth, motion vectors, guides): the texture is missing or in the wrong format. Check the scene pass MRT outputs; the message has the Streamline result." },
  'native-dlss-evaluate-failed': {
    docs: [],
    fix: "DLSS evaluation failed on the GPU; the message has the Streamline result. Usually an input texture has the wrong size or state, or the device was lost; look for a device-removed message before this one." },
  'native-fsr3-create-failed': {
    docs: [],
    fix: "FidelityFX could not create the FSR 3 context (message has the ffx return code). Check the render and output sizes are non-zero and the FidelityFX DLLs beside the addon match the addon build." },
  'native-fsr3-dispatch-failed': {
    docs: [],
    fix: "The FSR 3 upscale dispatch failed (message has the ffx return code). An input texture (color, depth, motion vectors) is missing or has the wrong size or state." },
  'native-fsr3-context-released': {
    docs: [],
    fix: "An FSR 3 dispatch ran after its owner's context was released: the UpscaleNode (or its Quality) was disposed while a frame that uses it was still queued. Dispose the Quality between frames, not inside a frame callback, and stop drawing with it before disposing." },
  // 3dog.native asset import / bake / pack and the data native target
  'asset-not-found': {
    docs: [],
    fix: "engine.assets was asked for a model name that is neither in the manifest nor a file under the game's assets/ folder; the message lists the names it does know. Check the spelling or register the file in the manifest." },
  'asset-load-failed': {
    docs: [],
    fix: "A model or baked texture could not be read: the file is missing, corrupt, or a KTX2 the bake did not write. The message names the file and the reason; the model already on screen stays. Fix or re-export the file; for a baked texture bake the model again." },
  'asset-bake-failed': {
    docs: [],
    fix: "The background bake of a model failed (a BC encoder plugin that is not built, a texture that cannot be decoded, a geometry optimize error). The raw model keeps showing. The message names the model and the stage; run npm run build in packages/native if the BC encoder plugin is missing." },
  'asset-format-unsupported': {
    docs: [],
    fix: "Baking takes .glb, .gltf, .fbx and .obj. Convert the model to one of them." },
  'asset-convert-failed': {
    docs: [],
    fix: "An .fbx / .obj could not be converted to glb on the way to the bake (GLTFExporter refused it). The message names the file; re-export it from the modelling tool, or give a .glb." },
  'asset-baked-missing': {
    docs: [],
    fix: "A packed game lists this model in its bake index but the baked folder or files are gone, so the pack is damaged. Pack the game again." },
  'asset-basis-failed': {
    docs: [],
    fix: "A Basis / KTX2 texture inside the model could not be transcoded to PNG for the bake (invalid, HDR or unsupported). Re-export that texture as PNG or JPEG." },
  'native-data-addon-missing': {
    docs: [],
    fix: "The data-world native addon (data_core_native.node) is not built. Run npm run build in packages/native." },
  'native-artifact-missing': {
    docs: [],
    fix: "A packed game has no precompiled dll for one of its native data systems (missing, or the system code changed after packing); the player's machine never compiles. Pack the game again with tools/pack.mjs." },
  'native-msvc-compile-failed': {
    docs: [],
    fix: "MSVC could not compile a native data system. The message ends with the compiler output: fix the generated C++ error it names (usually an expression the system uses that the native target cannot express), and check MSVC is installed." },
  'native-post-conflict': {
    docs: [],
    fix: "On native, Quality owns the scene pass, its MRT targets and upscaling. Use quality.sceneColor before exposure, or gfx.post.add in hdr, tone, ldr or final. Declare needsBuffers per effect. Custom draw bypasses Quality and holds the post chain." },
  ...MODULE_ERROR_CODES,
};
