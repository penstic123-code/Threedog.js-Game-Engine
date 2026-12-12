# Performance: jobs, workers, budget, batching, HLOD, occlusion

> **Covers:** finding what makes the game slow, limits that warn, baselines, common fixes, less detail far away.
> **Use when:** the game is slow or you want limits that warn.
> **Shortest:** `createEngine({ budget: { drawCalls: 250, fps: 55 } })`, then `engine.dev.budget.report()`.
> **Sections:** 1 Where things stand · 2 Counts and `snap` do not change · 3 Paint a procedural texture (an async · 4 Set a budget (so going over · 5 Slower than before (a baseline on · 6 Whose CPU is slow · 7 Common fixes · 8 Less detail far away: which tool · 9 Render scale and effects are never · 10 Verify (once before and once after, · Parts you can use alone

Order: numbers first (which category is over: fps, draw calls, CPU, startup?), then who takes the most; after a change compare the same way (section 5).
Which renderer measures: `threedog shot`, `perf`, `stress` and `gallery --shots` use the hardware GPU when headless can reach it (`threedog doctor` says; `--gpu`). On a machine without one, ask the user to press F3 in the browser (bound by `createEngine({ bindings: { ...presets.bindings.debug } })`; the open-world template does).
What this machine can carry: `threedog perf --stress` (COMMANDS.md) prints where 16.7 / 33 ms are crossed for each kind of load. Turn the row for your target machine into `engine.dev.budget` limits (section 2).

## 1. Where things stand
- **One report with verdicts**: `engine.dev.inspect.perf()` / `threedog inspect perf`: draw calls (shadow and post passes included), triangles, programs,
  texture memory (estimate), JS ms per phase, the three dearest modules, compile stalls during play (`startup.compileMs`; a startup compile that missed programs or a light set says so), the three costliest programs (`{ top }` for more), one line per budget
  (`✗` with the next call; your `engine.dev.budget` limits, else a desktop 60 fps reference, not enforced). Plain three.js: `renderer.info`. Textures: `engine.dev.inspect.materials()`.
- **Which materials cost**: `engine.dev.viewMode('shaderCost')` colors materials green -> red by compiled program cost (gray = not compiled yet);
  `engine.dev.viewMode('overdraw')` shows pixels drawn many times over. `'off'` restores. Real GPU timings: `threedog perf --frame` (Spector.js) or the browser's GPU profiler.
- **F3 panel** (`engine.dev.panel`; `debug()` module, dev builds, null without it; action `debugPanel`).
- **Other view modes**: `dev.viewMode('triggers')` shows hidden zones; modules add their own with `engine.dev.defineViewMode(name, { what, apply })`.
- **Text**: `engine.describe().perf` =
  `{ fps, cpuMs, cpuFrames, cpu, apply, drawCalls, triangles, pixelRatio, compute, gpuMemory, budget, notice, startup, compiles, stream, batching, jobs, commits, chunks?, vegetation?, standInScanMs? }`
  (`cpuMs`: median of `cpuFrames` frames, as in `inspect.perf()` and F3; `cpu`: last frame by phase; `compute`: GPU ms per compute pass; `compiles`: program counts around the startup compile and the light sets programs were built for, recipe 23 §2);
  also the Perf line of `threedog shot --describe-only` (headless: fps and cpu are `-`).
- **One line when something is off**: `engine.dev.budget.notice()` (`describe().perf.notice`, printed by `describe.text`, `shot`, `verify`), null when all is fine:
  `Perf: over budget drawCalls 312 (limit 250, +25%); slower than baseline: ...; spiky: ...; lowered automatically: fog.rate, resolution 1.5 -> 1.2 (...)`, against your own limits and baseline (2, 2a).
- **CPU time of a frame**: `engine.dev.inspect.perf().cpuMs`, main thread from input to the afterRender hooks (no GPU time); `cpuPhases` splits it:
  `fixed` (input + fixed steps), `frame` (frame hooks, stream, jobs), `render` (draw submission, uploads, shader compiles), `afterRender`.
  `npm run perf -- --only=stream` measures the stream-in numbers below.
- **Applying background results** (`engine.dev.budget.cost.report()`, `describe().perf.apply`, budget categories `applyBuildMs` ...): what the main thread
  pays for chunks, vegetation, colliders and stream builds, in stages `transit` (worker round trip minus its compute, approximate), `build` (three.js
  objects), `collider`, `upload` (readying streamed textures and shaders, plus the extra render time of frames that first draw new objects), `stream` (sync part of a `stream.add` build).
  Per stage: `n`, `totalMs`, `maxMs`, smoothed `frameMs`, `bytes` (transit).
- **Startup**: `engine.dev.startup` = `{ totalMs, startMs, preloadMs, streamMs, compileMs, firstFrameMs, phases, initParts, modules: { name: { init, ready } } }`. `firstFrameMs` is page open to the first frame drawn after the loading screen, and `phases`
  splits it into parts that add up to it: `script` (page open until `createEngine`), `construct`, `setup` (game code until `start()`), `init` (saves,
  renderer, module init), `preload`, `world` (nearby builds), `compile` (shaders + hidden warm-up frame), `draw`. `inspect.perf().text` prints the line.
  `initParts` splits `init`: `saves`, `boot` (the host's boot: renderer init), `modules` (module init waves), and `host`, the host's own boot steps
  (native: `device`, `window`, `upscalerProbe`, `streamline: { initMs, bindMs, waitMs }`, `data`, `quality`; null in the browser).

## 2. Counts and `snap` do not change while the loop is halted (a stale frame)
A halted loop (pause, `threedog step`, a test) keeps the counts and picture of the last frame drawn; `engine.dev.step(1 / 60)` draws a new one.

## 3. Paint a procedural texture (an async canvas texture helper) without blocking the main thread: slice it with `engine.jobs`
`engine.jobs.add(function* () { for (let y = 0; y < h; y++) { paintRow(y); yield; } })`: `yield` once per row; the queue packs as many steps into a frame as its time budget allows (`jobs.budgetShare` of the measured frame interval, capped by the `targetFps` frame: 1.2 ms at 144 Hz, 3 ms at 55), so no row count to guess. Work that frees something (an unload) passes `{ release: true }`: it runs behind the builds, but one release runs every frame. A step whose real work lands later in the same frame, outside the queue (the sky's environment prefilter runs in a draw hook), passes `{ cost: ms }` (a number or a function read at the step): the budget counts it, so the steps behind it wait for the next frame.

## 4. Set a budget (so going over reports itself)
Off by default and costs nothing. Only the categories given are checked; `gpuMemoryMB` is three's own byte count (WebGPU only, not driver VRAM):
```js
const engine = createEngine({ canvas, budget: { drawCalls: 250, fps: 55, low1: 30, triangles: 600000, gpuMemoryMB: 512, rigidBodies: 300, startupMs: 5000 } });
// or at runtime: engine.dev.budget.enable({ drawCalls: 200 });
const r = engine.dev.budget.report();  // { ok, over: [{ category, value, limit, top }] }; going over also prints one console hint
```
`top` lists the biggest draw-call users grouped by an object's `userData.budgetTag`. Tag your own things to see who it is:
```js fragment
house.userData.budgetTag = 'houses';  // children inherit the parent's tag; untagged ones count as 'other'
engine.dev.budget.byTag();  // [{ tag, drawCalls, triangles }...], largest first
engine.dev.budget.metric('fishCount', () => fish.length, { limit: 50 });  // a module's own category
engine.dev.budget.enable({ modules: { terrain: 1.5, vegetation: 2 } });  // ms per frame of one module (median of engine.dev.profile(), section 3; a fixed-step module counts its dearest single step, catch-up steps are not added)
```

## 5. Slower than before (a baseline on this machine)
`threedog shot --save-baseline` (or `verify <name> --save-baseline`) writes `engine.dev.budget.record()` (draw calls, triangles, module ms, live `cpuMs`) to
`.threedog/perf-baseline.json`, keyed by GPU, canvas size, pixel ratio, headless or live, camera pose. Runs with that key load it into `engine.dev.budget.baseline`
and name what got slower (times +20% and +0.2 ms, new ones past 0.2 ms; counts +5%). Local to this machine, do not commit; save again after a change you accept.

## 6. Whose CPU is slow
```js
engine.dev.profile();  // { terrain: { ms: 0.1, mean: 0.12, p95: 0.4 } } per frame, last 300 (ms: median); on in dev
engine.dev.profile(true); // production: on (afresh); false: off
```
Only the module's own hooks count, not what it hands to `engine.jobs` or `engine.stream` loaders. Fixed hooks count one fixed step per frame, the dearest one: a slow frame runs several catch-up steps, and that is the frame's cost (`cpuMs`), not a spike of the physics module. `threedog inspect perf` lists the three dearest.
Browsers round time to 0.1 ms. `onFrame/onFixed` are not timed; to time one, make it a small module (`29-modules.md`).

## 7. Common fixes
| Symptom | Fix |
|---|---|
| Many draw calls | Use `vegetation` / InstancedMesh for repeated objects; install `hlod()` for a block of buildings; share geometry and materials between copies of a model (`assets.model` shares by default) |
| Expensive shadows | `engine.gfx.shadows.add({ kind: 'budget', light, every: 3 })` (update every 3 frames), reduce `light.shadow.mapSize` / the box's `extent`; filter `renderer.shadowMap.type`: Basic cheapest, PCF default, VSM softest and dearest (switching recompiles); vegetation `shadowRing` (default 1) is how many chunk rings cast (culled per camera: a shadow box or cascade draws only chunks inside it), `engine.gfx.vegetation.setShadowRing('tree', 0)` while playing; grass-scale species: `castShadow: false` (`content check` hints) |
| Stutter while walking | Slice generation work with `engine.jobs` (1c) or put it in `engine.stream.add`; chunk results, vegetation placement and stream builds share the one `engine.jobs` frame budget (`jobs.budgetShare`) |
| Slow start | Look at which is slowest in `engine.dev.startup.modules`; `npm run bake` for large models; preload only the necessary assets |
| Slow physics | Keep dynamic rigid bodies within a few hundred (the `rigidBodies` budget); `rigid({ terrainRing: 1 })` |
| Textures draw black, console says `gpu-out-of-memory` (the GPU ran out of memory; the engine reports once and tells the player, it does not lower quality itself) | Smaller textures (`engine.assets` texture sizes, KTX2), lower render scale, smaller `light.shadow.mapSize`; `describe().render` and `engine.dev.counts()` show what is allocated |
| Too much loaded at once | Each `engine.stream` source loads its own surroundings: remove sources you no longer need, give a far camera `physics: false` and a `radius`, use `detail: 'simple'` for a distant view (recipe 16 section 10) |

**New content while playing: `await engine.gfx.prepare(obj)`, then add it.** A mesh whose material the renderer has not seen is compiled in the frame that first draws it
(3 to 5 ms for each new pipeline, measured on real WebGPU: 40 new ones in one frame cost about 200 ms of CPU). `prepare` uploads the textures and compiles the new materials
off that frame; adding after it draws with no compile (the same 40 cost about 20 ms). Materials the game already drew resolve at once, so calling it for every spawn is cheap.
```js fragment
const props = buildProps();            // new material kinds the player has not seen yet
await engine.gfx.prepare(props);       // compiled against this scene's lights and environment
engine.add(props);                     // its first draw has no compile in it
```
`engine.stream` already does this for what it builds; it is for meshes your own code adds. It is not hooked into `scene.add` (that is three's). Not
needed for objects that share materials with what is already on screen. Switching quality presets rebuilds shadows and post effects, not materials: this does not help there.

**Main thread busy with simulation or pure computation: use workers.** `createEngine({ threads: 'auto' | n | false })`, default 'auto' (cores - 1, at most 4);
false = all on the main thread, same results. The number is ONE budget for the whole engine: lanes borrow workers from it as tasks need them, and the Draco / KTX2 decoders
take theirs from it too, so a 4-core machine runs at most 3 workers. `engine.describe().threads` shows the budget, who holds it, and each lane (workers, `where: 'main-thread'`, restarts).
A worker that goes silent (no reply and no heartbeat for the lane `timeout`) is restarted alone; only 3 failures in a row move its lane to the main thread. A long task must `await` between slices
(the worker then sends a heartbeat); a synchronous loop longer than the timeout looks stuck.
- Many far records: `world.define(kind, { simulate: { far, worker: true } })` (recipe 16 section 7).
- Many paths per step (NPC crowds, AI squads): `engine.characters.findPath(from, to, done)` is already batched and off the main thread (recipe 14 section 4).
- Your own worker script: `engine.threads.lane({ create: () => new Worker(new URL('./w.js', import.meta.url), { type: 'module' }), local: makeHandler })`;
  the worker file is `serve(makeHandler())` from `threedog/worker`. Results that change gameplay go through `ctx.commits`.
  Lanes that work at the same time share the budget by weight (`priority`); a lane's `max` caps its share and what it cannot use goes to the others.

**Two worker limits**, with examples in `../CONVENTIONS.md`, "Worker limits": `ctx.commits` runs your `fallback()` when the worker is late and does not clear pending requests on a load or level change, so give each a `valid()`; `threads.pure` functions are recompiled from source and capture nothing.

## 8. Less detail far away: which tool for which job
Four tools lower the cost of distant things, and each owns a different case. Pick by what is actually over budget: triangles or draw calls.

| You have | Use | Saves | Costs |
|---|---|---|---|
| A few heavy models (a statue, a vehicle, a tower) | `engine.assets.lod` or `lod: true` | Triangles | Each copy stays its own draw calls |
| Many copies of a light model (crates, fences) | `engine.gfx.batching`, on by default | Draw calls | Every copy keeps full triangles |
| A static level seen from far off | `engine.gfx.hlod` | Draw calls, by merging per cell | Same triangles unless a node `xxx_LOD1` exists |
| Plants by the thousand | `engine.vegetation` with `lodGeometry` | Both, per plant by distance (`lodDistance`) | Plants only |

```js fragment
// 1. once: writes public/optimized/tower.lod1.glb, .lod2.glb, .lod3.glb and lists them in assets.optimized.js
// threedog assets optimize --lod            (--lod-shares 0.5,0.2,0.05 sets the triangle share of each level)
// 2. one line in the game; without it no level is ever downloaded
const tower = await engine.assets.lod('tower');  // distances follow the model's size
const gate = await engine.assets.lod('gate', { distances: [40, 120] });  // or your own, in meters
// content/props.js: { model: 'tower', x: 10, z: 4, collide: 'box', lod: true }  // or lod: [40, 120]; also on a template
tower.levels[1].object;  // a plain THREE.LOD: read, replace, tower.addLevel(...), tower.autoUpdate = false
```

- **Distance means size on screen:** levels switch by distance from the render camera scaled by its lens, so the meters you give hold on the default 50° lens, and a zoomed-in camera (a scope, a photo zoom) keeps the finer level farther out. engine.gfx.hlod, vegetation levels and the animation update rate use the same measure.
- **Batching:** instances share one geometry, so a copy cannot change level alone. A LOD object is never batched, which means `lod` on a model placed many times can
  cost more than it saves. Compare `describe().perf` with and without it; dev warns at 32 copies.
- **What stays on the full model:** `engine.rays.cast`, `engine.rays`, your own `THREE.Raycaster`, `collision` and saves. A level draws with the full mesh's material, so swap
  materials on `tower.levels[0].object` and on each level.
- **Asking what is drawn:** far off the full model waits on the batch layer with `visible` true, so read `tower.getCurrentLevel()`, not `tower.levels[0].object.visible`.
- **Skipped by the tool, with the reason in its report:** skinned, morphing and animated models, and models under 1000 triangles. `assets.lod` still works on them: one level, and a
  dev warning.
- **The level follows `engine.camera`** only, so a shadow pass does not change it. `delete tower.update`, while level 0 shows, restores the plain method; far rays then miss the full model.
- **A narrow lens:** `camera.zoom` counts towards the distance, `camera.fov` does not: a scope narrowing `fov` shows the far level, so zoom, or set
  `tower.autoUpdate = false` while scoped.
- **Check the last level up close once:** a low level can lose round details (a dial, a dome) that a few dozen pixels hide and a scope shows. If it shows, raise `--lod-shares` or move the distance out.
- **Popping:** no crossfade (only `hysteresis`); if a switch shows, move the distance out.
- **Scale:** default distances follow a prop's `scale`. On `assets.lod` they follow the model as loaded, so give `distances` when you scale it yourself.

## 9. Quality points and auto quality
- Default render scale: `min(devicePixelRatio, 1.5)`; the `low` preset takes 0.75 of that (its `renderScale` share); the player's `renderScale` row is a share of the same whole.
- Adaptive quality (`createEngine({ adaptiveResolution, targetFps })`, default on) lowers one step a second while frames cost more than the target allows
  (CPU + GPU time where timed, else fps unless locked to the display); the first 1.5 s, compile frames and a 30 Hz lock are not judged.
  Dev warns once; the perf notice (section 1) names what stays lowered; 4 s of cheap frames raise the last one back.
- Precision is a point per effect, `engine.gfx.quality` (`'gfx.<name>'`: `shadows`, `fog`, `gi`, `weather`, `ao`, ...), moved only by the player and the presets (settings layer) and by the device's own preset at start (`low` on a weak device). At `low` every effect draws the same picture with less precision (smaller maps, fewer samples, fewer updates); a weak device's antialiasing method is FXAA instead of MSAA. Each effect's on / off is its own enabled point (`fog.enabled`, `gi.enabled`, `post.<name>.enabled`), declared with the point (`engine.mod.define('gfx.x', { levels, switch })`; `switch: null` for what cannot be turned off).
- Auto quality never writes a point: the module that owns an effect registers a cheap step with `engine.gfx.quality.autoStep('gfx.fog', { name: 'fog.rate', at: 'lighting', apply, can })` that moves only parameters taken back at no cost (a redraw interval, a bake budget, a draw count, a post effect's live uniforms), never under the lowest level the preset table gives that effect. A step is named `<module>.<name>` and sits in a group; the default ladder is the groups in order `post`, `effects`, `lighting`, then the resolution (0.1 a step, floor 0.6), then `shadows` (most seen, last); inside a group in registration order. It runs only in the settings' `auto` quality mode: a fixed preset or a custom pick holds `render.adaptive` off, the resolution step too.
- `engine.view.adaptive.steps`, first lowered first, replaces the default order: `null` (default), names of registered steps (`'gi.bake'`), `'resolution'`, or your own knob `{ name, down, up }` (down: false at its floor). `['resolution']` = scale only, `[]` = nothing. `engine.view.adaptive.register(step, { at })` is what `autoStep` calls; its handle's `remove()` puts back what the step holds. Only downward: what the game or player has off is no step, `adaptive.on = false` puts every effect back. `adaptive.on` is the shared value `render.adaptive`, the game's word; the player's side is the quality row's `auto`.
- The resolution's top is the render scale: the device default times the player's `renderScale` share (`settings.reset('renderScale')` hands it back); `engine.view.setPixelRatio(p)` = the top it climbs back to; a direct `renderer.setPixelRatio` drops the resolution step; `pixelSize` stops it all (recipe 21 4b).
- `describe().render.scale`: `{ current, devicePixelRatio, upscaled, pixelSize, autoLowered, adaptive, floor, max }`. `upscaled: true` means current < devicePixelRatio, the picture
  is softer than the screen (check before blaming the style). Fixed quality: `pixelRatio: n` plus `adaptiveResolution: false`.

## 10. Verify (once before and once after, under the same conditions)
- `npm run perf` (native vs engine vs per-module cost of openWorld), run before and after on the same machine; differences under 10-30% are noise.
- One spot: `threedog shot --pos x,z --save-baseline` before, the same shot after (2a). Attach the numbers.

## Parts you can use alone
**When it does not fit:** these need no terrain or vegetation, so a game with its own world (a planet mesh, its own plants) uses them directly.

- A big mesh-building loop in one frame: a generator in `engine.jobs.add` that yields (§7), or workers, `engine.threads.lane` / `pure` / `array` (§7).
- Quality steps: `settings({ presets: { low: { ... } } })`, `engine.settings.applyPreset(name)`, your own rows with `engine.settings.define` (recipe 11 §6), and `engine.gfx.quality.get(name)` / `watchRunning` for code that scales; no table of quality levels of your own.
