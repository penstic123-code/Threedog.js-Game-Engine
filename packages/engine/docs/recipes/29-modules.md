# Your own modules: the module contract and replacing a module

> **Covers:** a module of your own: template, what it may own, hooks and order, what it must clean up; the five contracts of a game system module (saves, skip, describe, ops, time).
> **Use when:** a mechanic with its own state, per-frame logic and saving. Or: a system of your own that must save and skip time like the built-in ones.
> **Shortest:** `export const stamina = () => ({ name: 'stamina', install(e, ctx) { … } })`. Or: a module `{ name, install }` that keeps the five contracts.
> **Sections:** 1 Template (example: stamina, in the game · A typed place for the module's · Type: what the module may own · 2 Hooks and order cheat sheet; who · 3 Extra steps when it goes into · 4 Verify · 5 Writing a game system module (a · The five contracts · Declaring stage and dependencies · One copyable module: something that finishes · Check "advance 10h normally == skip · Checking it: a contract file and · What the engine does NOT check

Use a module when lifecycle cleanup, replacement or reuse benefits the project. A small mechanic can stay in ordinary JS closures with `onFixed` or `onFrame`; it need not adopt all five contracts below. For a reusable module, separate art and text when that makes reuse easier. The library packaging rules below apply when choosing that distribution route.

**A whole system to reuse.** A folder `systems/<name>/` with a `system.json` (`{ "summary", "module", "plug", "requires", "entries", "content", "text" }`) carries the module, its content piece, its words and its tests (`tests/*.mjs`, game specs) as one unit: fishing, a day-night shop, wave spawning, tides. `threedog lib add systems/fishing --kind system` refuses colors, art files and text in the code and a `requires` left out of `system.json`, then proves an entry with tests by pulling it into an empty game and running them (`--no-proof` skips that). `threedog lib pull fishing` puts it in `systems/fishing/`, writes its wiring file in `plugins/`, its tests in `tests/specs/` and merges its content into `content/index.js`.

## 1. Template (example: stamina, in the game as `stamina.js`)
```js
// Stamina: running drains it, standing recovers it; at 0 you can't run. engine.stamina.value is 0..max
import { readParams } from 'threedog';

export function stamina(opts = {}) {
  const PARAMS = { max: { type: 'number', default: 100 }, drain: { type: 'number', default: 20 }, regen: { type: 'number', default: 10 } };
  const { max, drain, regen } = readParams('stamina', PARAMS, opts);  // a misspelled option throws in dev with the fix (a release build warns once), a wrong type or a missing required option throws in every build; put PARAMS on the module as params to show it in engine.dev.catalog()
  let e = null, ctx = null, tired = null, shown = -1, bar = null;
  const api = {
    value: max, max,
    /** Eating restores stamina */
    restore(n) { api.value = Math.min(max, api.value + n); },
  };
  return {
    name: 'stamina', type: 'rules', label: 'Stamina', requires: ['characters', '@state'], optional: ['hud'], stage: 'gameplay',  // once installed, engine.stamina === api
    install(engine, c) {
      e = engine; ctx = c;  // what the module adds through ctx leaves with it (uninstall, replaces, a rolled-back use)
      e.i18n.set({ 'zh-CN': { 'stamina.label': '体力' }, en: { 'stamina.label': 'Stamina' } });  // don't hard-code UI text
      bar = e.hud?.add({ kind: 'bar', id: 'stamina', value: max, max, label: e.i18n.t('stamina.label') });
      if (bar) ctx.track(bar);
      e.saves.define('stamina', { save: () => api.value, load: v => { if (typeof v === 'number') api.value = v; } });
      return api;
    },
    fixed(dt) {  // timing and value changes go in fixed (60 Hz, doesn't run while paused)
      const p = e.players.local.character; if (!p) return;
      api.value = p.state === 'run' ? Math.max(0, api.value - drain * dt) : Math.min(max, api.value + regen * dt);
      // no stamina: run speed = walk speed. A modifier, not a write to p.runSpeed: the base stays the game's, and haste / mud entries still combine
      if (api.value <= 0 && !tired) tired = ctx.mod('move.runSpeed', { id: 'player', set: p.speed });  // owner: the module
      else if (api.value > 0 && tired) { tired.remove(); tired = null; }
    },
    frame() {  // UI goes in frame; update only when the value changed (set() on an unchanged value is cheap)
      const v = Math.round(api.value);
      if (v !== shown) { shown = v; bar?.set({ value: v }); }
    },
    describe() { return { value: Math.round(api.value), max }; },  // this becomes describe().stamina
  };
}
```
This example needs state for saves and the services used by characters. In Native enable `state: true`, `gameplay: true` and `streaming: true` before installing these modules.

Install it: `engine.use(openWorld({ camera: 'follow', ...}), stamina({ max: 80 }))` (dependencies must be installed first).

## A typed place for the module's handle on `engine` (`declare module`)
What `install` returns is `engine.<name>`; type it with `declare module 'threedog' { interface Engine { stamina: { value: number } } }` in a `.d.ts` so `check` knows the property.

## Type: what the module may own
`type` is not when it runs (that is `stage`); it says what the module may own. It is optional: a module without one is `'rules'`, game logic. An unknown name throws with the list. Pick by what it changes:

| type | for | dev warns when it |
|---|---|---|
| `'rules'` | game logic: save parts, ops, events; may take input, control or the camera for a while. The usual one for a game module | - |
| `'world'` | game state: save parts, records, ops, ground / collision / navigation data; draws nothing | - |
| `'picture'` | what is seen and heard: picture values, three.js objects, particles, sounds | defines an op, writes world records |
| `'ui'` | panels and menus: declares input actions, runs ops | writes world records, binds keys (`input.bind`; keys are the game's), registers a save part (preferences are not game saves) |
| `'actor'` | characters and their control | - |
| `'net'` | multiplayer: remote characters, the transport | - |
| `'tool'` | a one-shot job that undoes itself (a photo, a bake) | - |

No subtypes: inside a type the differences are declarations (`provides`, `requires`, `ctx.mod` values, material slots, post stage, sounds).
A module that does two kinds of thing is two definitions returned together (`weather()` returns the `weather` state and the `weatherDraw` drawing part;
`engine.use(weather())` installs both). The warning comes once and refuses nothing: it names the module, its type, what it did, why not, and the fix. A game's own module may do what it needs; a split into two modules is usually the fix.

## 2. Hooks and order cheat sheet; who frees materials and textures when a module goes
- `install(e, ctx)` returns the public object; `init(e, ctx)` (may be async) prepares at start; `ctx.track(handle)` ties a listener or timer to
  the module (next bullet but four); while `isReady(e)` returns false the loading screen waits for it
 ; `afterLoad(e, turn)` (may be async; recipe 04 says what `turn` is for) runs after a save loaded, to rebuild
  what the loaded state needs nearby (`engine.view.focus` is already where the loaded state's camera looks), with gameplay frozen and ops refused (`'loading'`) until it resolves. It rebuilds by writing state directly, inside
  `e.ops.allow(...)` when the write is guarded, not through `e.ops.run`.
- `fixed(dt, e)` movement, timing, gameplay keys (`input.pressed` read in fixed is this step's snapshot, independent of frame rate); `frame(dt, e)`
  animation, camera, UI (it reads this frame's latest input); `afterRender(dt, e)` after rendering.
- `describe(e, ctx)`: see recipe 29 contract 4; `ctx.near(object or {x,z}, { name, kind })` reports things nearby. `skip(dt, e, done)`: recipe 29 contract 3.
- `applyState(e, p)`: called by `engine.dev.state.apply` / URL parameters with the keys `time`, `season`, `weather`, `cutscene`, `play` and `at` (core handles the rest); `stateKeys: ['time']` lists what the module handles, and it refuses with `{ refused: { key: reason } }`.
- `stage`: only when the hooks run (first -> last): `control` timeline, camera -> `ground` terrain, level -> `environment` weather, sky, water -> `gameplay`
  interactions, dialogue -> `effects` particles, objective markers -> `late` (the default) characters, physics -> `audio` music. Within
  a stage, to read another module's result for this frame, write `after: ['its-name']` (or `before`). The name may be a capability, `after: ['ground']`: whichever module provides it
  now, so the order survives a `replaces`. The stage always wins: a contradicting `before` / `after` (a `control` module `after` an `audio` one) makes `engine.use` throw `module-order` naming both: give
  them the same stage or drop the line. `engine.use(a, b)` is all-or-nothing.
- Installed is not running: `engine.has('nav')` says it is installed; after `await engine.loading.wait()`, `engine.explain({ module: 'nav' })` says whether it runs and, if not, why.
- A module with `provides: ['inventory']`, or one another module `requires`, is checked in dev against that capability's contract when it binds: a missing method is one
  `module-contract` warning and a line in `engine.dev.catalog(name).problems`. The module still runs: only the game knows which calls it makes.
- Between modules: notify with `e.events.emit('stamina:empty')` and let others `on` it; use optional dependencies as `e.hud?.` and list them in
  `optional: ['hud']` (for engine modules R16 of `npm run check` verifies this). Never import another module's files directly.
- A module the game cannot run without sets `critical: true`: if its `init` fails, `engine.start()` rejects with the module name and reason (default
  false: a failed init is reported and start goes on). A module installed after start gets no `fixed` / `frame` before its `init` finished:
  `engine.explain({ module })` shows `initializing` / `running` / `failed`, and `await engine.loading.wait()` waits for it. A module whose `isReady` never
  turns true makes `start()` reject after `engine.loading.timeoutMs` (default 120 s), naming it.
- The `type` decides what an error does: in a `picture` or `ui` module (gameplay works without it) an error in a hook only switches that module off
  (`module:disabled`, listed in `describe().disabledModules`); in any other type it freezes the game in development/tests and is recorded in `engine.dev.error`.
- `requires` means the provider works, not only that it is installed: until a required provider runs, the module is `'blocked'` in `engine.explain({ module })` (no init, no hooks); `engine.dev.catalog(name).blockedBy` says on what. A module that can live without it lists it in `optional`. A `critical` module blocked by a failure stops `start()`.
- Whatever the module registers goes through `ctx` (same arguments as the engine call): `ctx.ops.define`, `ctx.saves.define`, `ctx.ui.define`, `ctx.stream.addReadyCheck`, `ctx.budget.metric`, `ctx.things.addSource` / `explainWith`,
  `ctx.ground.provide` / `addColliders`; `engine.dev.catalog(name).resources` lists them. They leave with the module, so `engine.unuse` then
  `engine.use` works; a save part's data stays in the save and goes back to the part when it registers again.
- Listeners and timers the module adds go through `ctx.track(...)`: `ctx.track(e.events.on('item:add', fn))`, also `onFixed` / `onFrame` /
  `time.after` / `audio.measure` / a `createWindow` window, anything with `remove()`. They leave with the module: when its `engine.use(...)` batch
  rolls back, when its `init` fails, and on `engine.dispose()` before its `dispose` hook.
  A class the module builds takes `ctx` as a constructor argument. DOM listeners use
  `addEventListener(type, fn, { signal: engine.signal })`, and UI elements attach to `engine.ui.root` (not `document.body`); jobs and stream
  entries are collected by `engine.dispose()`; scene GPU memory is its creator's: `engine.dispose()` does not free the meshes, materials and textures you made, so track their removal: `ctx.track({ remove: () => engine.remove(mesh) })` (`engine.remove` disposes geometry and materials, not their textures: three's `material.dispose()` leaves its maps, so dispose a texture you made when nothing uses it). The `dispose(e)`
  hook frees the rest (Workers, the physics world, WASM objects, real-time timers), in reverse install order.
- Your data in a replaceable provider: `ctx.feeds('collision', () => addMyWalls())` runs before the `use()` of a new holder returns.
- Foundation slots are the ones a running game cannot swap: `world` alone, because it owns every record. Choose your own holder before `start()`; every other slot takes `replaces` at any time.
- A module's changes to shared values go through `ctx.mod(point, { mul: 0.8, layer: 'effect' })` (= `ctx.track(e.mod(point, { owner: ctx.name, ... }))`),
  so they leave with it too. A module that must be the only one of its kind declares `provides: ['inventory']`; others `requires: ['inventory']`
  (a capability, never a module name), and a game swaps it with `engine.use(mine(), { replaces: 'inventory' })` (`03-shared-ops.md`). `engine.unuse('name')` removes a module with nothing in its place, and refuses while another still requires it. Picture slots: `21-picture-code.md` 3e:
  A missing capability throws naming both fixes: install the engine's part of that name, or your own module with `provides`.
- `engine.phase` says where the engine is: `'constructed'` -> `'starting'` (modules init) -> `'loading'` (assets and the world; in both frame hooks run, fixed steps do not, so no game
  time passes while the machine loads) -> `'ready'` (the world is built; fixed steps from here) -> `'running'` (start() resolved) ->
  `'disposed'`. `engine.ready` is true in the last two live ones; `engine.dev.step()` while loading runs frame hooks only.
- While frozen (`engine.time.freeze`, flow pause) `fixed` is skipped entirely and `frame` still runs: check `e.time.frozen` before gameplay decisions.
- Changing what a saved part looks like: `version` + `migrate` (recipe 29 contract 1). A save written by a newer build is refused (load returns false).
- Saved state the module writes joins the ops guard (experimental): `e.ops.guard('stamina.set')` in each writing method (a no-op in production builds,
  no DEV check needed), `e.ops.allow(fn)` around writes that are allowed anyway (recipe 03 section 5).
- **Per-playthrough state** is a save part: whatever changes during play and matters for what happens next (a zone's `once` / cooldown, a
  transition's progress, a hand-picked music track, a check timer, markers an effect placed) goes in `e.saves.define(...)`. The engine calls it
  on all three paths: save, load, and new game (a new game loads the state captured when `start()` finished), so there is nothing to reset by
  hand. What cannot be saved ends with its playthrough: a background result goes through `ctx.commits` (a load or new game drops old ones;
  keep `ctx.commits.epoch` on a queued request and drop it when that changed), and an effect of a running playthrough (an open dialogue, a
  running cutscene, the music playing) stops in `sessionEnd(e)`; derived state rebuilds in `worldLoad`, `afterLoad`, `sessionStart` (that order,
  modules by `stage` / `before` / `after`, never install order; core/saves/session.js). Events are for game code; a rollback restores on
  `'session:failed'`. `sessionEnd` only stops things. A module's `describe()` should show such state.
- When you only need a per-frame callback and no module structure: `const h = engine.onFrame(dt => ...)` / `engine.onFixed`, and `h.remove()` cancels it.

## 3. Extra steps when it goes into the engine
- Declare a `type`: rule R47 requires it of engine modules, and a `world` module's file draws nothing.
- Write the declarations and JSDoc in `index.d.ts` (or `types/*.d.ts`) of the engine package; `threedog check --only types` checks that the exports of index.js are declared.
- Hand out a picture as `.material`, `.uniforms`, `.patches` (see `20-models-assets.md` §20), put text in i18n, then `npm run map` to generate `API.md` + `api/` (and `docs/CODEMAP.md` in the engine repository).

## 4. Verify
- `npm run check` (hard rules + types + generated docs up to date).
- In a test: watch `stamina.value` in the describe returned by `engine.dev.step(2)`; `engine.saves.collect().parts.stamina` shows the save content.
- Add an automated test: write one entry like those in `tests/specs/*.mjs` and run only it with `threedog test name`.

## 5. Writing a game system module (a smelter, a recharging turret, growing crops) that plugs into the engine's contracts
A game system is a module (`{ name, install, ... }`) given to `engine.use(...)`. If it follows the five contracts below it saves, loads, skips time,
shows in `describe()` and the dev bridge, and can be driven by ops, without special cases. Read recipe 29 (template, hook cheat sheet), 06 (clock, skip), 18 (world records), 23 (ops).

## The five contracts
1. **State.** Prefer world records (`engine.world.add({ kind, ... })`, recipe 16): saved, streamed and far-simulated for you. State that is not a
   record (a counter, a machine's queue) goes in `engine.saves.define(key, { save, load, version?, migrate? })`. Raise `version` by 1 whenever the
   saved shape changes and add `migrate: { oldVersion: d => newData }`. Never keep game state only in a closure or module variable.
2. **Time, normal play.** Store *when* something happened in calendar seconds (`engine.time.now('calendar')`), and derive the state from `now - startedAt`. Never use
   `Date.now`, `performance.now` or `setTimeout` for game time: they ignore pause, time channels, `step` and saves. If you must accumulate, do it in
   the module `fixed(dt, e)` hook (dt is real seconds; a speed several systems change goes through `engine.mod`, recipe 03).
3. **Time, skipped** (`engine.time.skip`, the op `time.skip`, recipe 02 section 3). `fixed` hooks, physics and near simulation do **not** run during a skip.
   A state derived from `time.now('calendar')` is exact for free. A module that accumulates in `fixed` must also implement `skip(dt, e, done)` (called once per
   segment, `done` on the last; do heavy work once when `done`), or put the logic in a world record `far(rec, dt)`, which gets one catch-up call.
   Say which on the definition with `skipKind`: `exact`, `approx`, `step` or `none` (`ModuleDefinition` in the types says what each means); `engine.dev.catalog` reports a module with a `fixed` or `skip` hook that does not.
4. **Observable.** Module hook `describe(e, ctx)` puts its return value in `describe().<module name>` (plain JSON; the bridge `describe <name>` and
   `describe.text()` show it). A game without a module uses `engine.describe.add(name, fn)`. The name must be new (it throws on a clash).
   Keep it compact: the state an AI checks to verify the module worked.
5. **Actions are ops.** `engine.ops.define('noun.verb', { args, can, run, offers, reasons, desc })`. `can` is read-only and returns `true` or a reason
   string (a key of `reasons`); `run` changes state; `offers(e, ctx)` lists the arg sets possible right now (shown by the bridge `ops` command and
   `describe`). Call with `engine.ops.run(name, args)` -> `{ ok, value }` or `{ ok: false, code, facts, nextActions }` (read `r.code`). Never mutate state from UI code directly.

## Declaring stage and dependencies
`stage` only picks where the hooks run (first to last): `control, ground, environment, gameplay, effects, late (default), audio`; `before / after`
(module names) only order modules inside one stage; a contradiction with the stage order throws. `requires: ['world']` names a capability that must already be provided (throws
otherwise, naming both fixes: the engine's `world()` first, or your own module with `provides: ['world']`). `type` says what the module owns
(recipe 29): none means `'rules'`, game logic like this one, and a module doing what its type does not usually own (a `'picture'` module defining an op) gets a dev warning, never a refusal. `optional: { sky: 'what is lost without it' }` is a soft dependency (use `engine.gfx.sky?.`). Core never imports
modules. The module `name` must not clash with an existing engine property.

## One copyable module: something that finishes after a delay (a smelter, a turret recharge, a crop)
```js
export const machines = () => {
  const started = new Map();  // id -> startedAt (calendar seconds)
  return {
    name: 'machines', type: 'rules', stage: 'gameplay', requires: ['inventory'],
    install(e) {
      e.saves.define('machines', { version: 1,  // contract 1: saved and restored
        save: () => [...started],
        load: d => { started.clear(); for (const [id, t] of d) started.set(id, t); } });
      const progress = id => Math.min(1, (e.time.now('calendar') - started.get(id)) / 120);  // contracts 2+3: derived from time.now('calendar'), so normal == skipped
      e.ops.define('job.start', { args: { id: 'string' }, desc: 'Start a job on a machine',  // contract 5
        can: (_, { id }) => (started.has(id) ? 'busy' : true),
        run: (_, { id }) => { started.set(id, e.time.now('calendar')); return id; }, reasons: { busy: 'Already running' } });
      e.ops.define('job.collect', { args: { id: 'string' }, desc: 'Collect a finished job',
        can: (_, { id }) => (!started.has(id) ? 'idle' : progress(id) < 1 ? 'notDone' : true),
        offers: () => [...started.keys()].filter(id => progress(id) >= 1).map(id => ({ id })),
        run: (_, { id }) => { started.delete(id); e.inventory.of().change('item', 2); return id; },
        reasons: { idle: 'Nothing running', notDone: 'Not done yet' } });
      return { progress };  // becomes engine.machines (engine.jobs is the engine's own job queue)
    },
    describe: e => ({ running: started.size, done: [...started.keys()].filter(id => e.machines.progress(id) >= 1) }),  // contract 4
  };
};
```
Needs an `inventory` (the engine's, or a game's own module with `provides: ['inventory']`; drop the `inventory.add` line and the requires
if the game has none).

## Check "advance 10h normally == skip 10h" (bridge, no new tools)
```
threedog op job.start id=a ; threedog step 36000 ; threedog describe machines     # A: normal play
threedog reload ; threedog op job.start id=a ; threedog op time.skip seconds=36000 ; threedog describe machines   # B: skipped
threedog js "JSON.stringify(engine.machines.progress('a'))"    # same number both times; compare whole state with: threedog describe --save|diff
```
Both runs must give equal `describe machines` (and `describe time`); if B differs, the module accumulates in `fixed` and needs a `skip` hook or `far`.

## Checking it: a contract file and the shared contract test
Write the five points down as data in `contract.js` (`{ name, api, ops, events, saves: { key: version }, describe, options, probe }`, see
`modules/gameplay/inventory.contract.js`) and run it from your tests (works in a game installed from npm):
```js fragment
import { runContract } from '@threedog/tools/contract';
await runContract(contract, () => myModule(contract.options), { check });  // check(label, ok, detail?)
```
It installs the module, checks the api / ops / save versions / probe events / describe, and that the probed
value survives save -> fresh install -> load. `props` lists fields that must exist (`dialogue.active`), `probe.state.map` turns a non-number read
into a comparable value. The engine's own inventory, interactions, dialogue, quests, flow, characters and camera pass the same test (recipe 03).

## What the engine does NOT check for you
- That `save` includes **all** your state: the contract test only round-trips the value its probe reads.
- That your state is equal after skip versus step: it only skips the hooks it knows about. A `setTimeout`, a closure counter or a `fixed` accumulator
  is silently *not* advanced during a skip.
- That `can` is side-effect free and that `run` does not need `can` to have passed; `offers` is not checked against `can`.
- That `describe` returns everything that matters (a field left out is invisible to the AI and to snapshot diffs).
- That the stage/`before`/`after` you chose is the right one for your logic (only contradictions throw).
- Raising `version` and writing `migrate` when the saved shape changes (the engine only reports a missing step when an old save is loaded).
