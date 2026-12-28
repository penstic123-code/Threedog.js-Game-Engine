# Engine API & Maintainer Conventions

> Maintainer-only specification (lives in the engine repository under `docs/`, not shipped inside the `threedog` npm package). Game-author conventions live in [packages/engine/docs/CONVENTIONS.md](../packages/engine/docs/CONVENTIONS.md).

## Interface conventions (one style across the engine)
- **A position is one argument**: Vector3, Object3D (its position), `[x, y, z]` or `{ x, z }` all work. Size, radius and count go in the options object after it:
  `particles.emit('dust', p, { count: 20 })`, `world.query({ near: p, radius, kind })`. A position key inside an options object is always `position`
  (`stream.add({ position, build })`, `colliders.add({ shape, position })`). The only exceptions are ground sampling `engine.ground.height / slope / groundType / waterAt(x, z)`;
  `{ place, x, z }` in content data is a data form.
- **Registrations return a handle**: anything that registers a listener, timer, continuing effect or registration (`events.on/once`,
  `onFixed/onFrame`, `time.after/every`, `calendar.add`, `calendar.onSeason`, `colliders.add`, `rays.addStatic`, `stream.add`,
  `hud.add`, `hlod.add`, `particles.attach`, `rigid.add`, `audio.addBus`, `dev.state.define`, `ops.define`, `saves.define`, `ui.define`) returns a
  handle `{ owner?, remove() }`, never a bare function; `h.remove()` is the only give-back form (safe to repeat, removes only its own registration, so `ctx.track` takes any). `remove()` undoes what that call did: models it created itself are deleted with it (such as a
  pickup); objects you passed in are not. APIs that add an object or change business data return what their own signature says: `engine.add(obj)`
  returns the added object, `inventory.add` a result, `world.add` a record; delete those with `engine.remove(obj)` / their own remove call.
  A variadic batch overload such as `gfx.post.add(a, b)` returns one handle per input in order. Track or remove each handle individually.
  Giving back is the verb remove on a handle, never on a service; the other words for it (clear / forget / release / unload / dispose) are allowed only where they do what remove cannot say.
  Exceptions to the verb rules (each with its reason in the table of check rule R69, which checks this line): `dispose`, `level.unload`, `assets.release`, `page.releaseLock`, `dev.clear`, `rays.addStatic`, `rays.addProvider`, `gfx.particles.clear`, `gfx.decals.clear`, `random.fromJSON`, `mod`, `inventory.removeContainer`, `content.spawn`, `remove`, `add`.
  A definition by name (`inventory.define`, `quests.define`, `settings.define`) is data: it returns its own object; defining the name again replaces it.
- **Verbs** (the table is R69's `VERBS`, which checks the two lines below): a named kind or rule is `define` (`vegetation.define`, `ops.define`, `saves.define(key, { save, load })`, name first); placing one instance is `add({ kind | shape })`;
  holding a shared point is `take`; listening is `on`; following a data owner is `watch`; setting the keys of an action is `bind`; `set` writes a value, `get` / `list` / `has` / `is*` read; then `remove` on the handle, `describe`. A noun leaf (`ground.height`, `control.of`) only reads or builds. `spawn`, `register`, `create`, `make`, `put` are not verbs of this engine (an exported factory says `create`).
  Reserved verbs (one meaning each, one return, one way to undo): `add`, `define`, `take`, `on`, `once`, `watch`, `bind`, `set`, `get`, `list`, `has`, `is`, `run`, `use`, `unuse`, `open`, `close`, `load`, `save`, `describe`, `explain`.
  Domain verbs (a module's own action, in the table so a new one is chosen on purpose): `possess`, `after`, `every`, `override`, `wrap`, `preview`, `freeze`, `skip`, `go`, `transition`, `advance`, `start`, `end`, `quit`, `new`, `halt`, `step`, `play`, `stop`, `duck`, `emit`, `attach`, `replace`, `bake`, `render`, `recolor`, `ripple`, `tint`, `scale`, `refresh`, `rebuild`, `retry`, `edit`, `can`, `undo`, `allow`, `guard`, `route`, `trade`, `transfer`, `say`, `launch`, `jump`, `face`, `move`, `push`, `walk`, `place`, `sync`, `teleport`, `impulse`, `cast`, `pick`, `find`, `gate`, `simulate`, `reconnect`, `cut`, `regrow`, `capture`, `prepare`, `queue`, `flush`, `erase`, `write`, `collect`, `export`, `import`, `apply`, `check`, `test`, `track`, `preload`, `trim`, `reset`, `autosave`, `wait`, `live`, `change`, `inspect`, `trace`, `note`, `recent`, `profile`, `pose`, `catalog`, `count`.
  One timer entry: `engine.time.after(seconds, fn, { data, channel })` (calendar seconds, or `'real'` / a channel's seconds); a removed timer never fires, not even later in the same step.
- **Unknown options throw**: every options bag goes through a `readParams` schema (one schema gives the check, the defaults and the catalog entry); an
  unknown key throws in dev with a did-you-mean (warns once in release); `checkOptions` is only for extensible data (item, template state, material fields).
- **Ready is always the boolean property `ready`** (to wait, `await h.whenReady`); a module's readiness hook is `isReady(e)`.
- **Event names are `noun:action`**: the noun is the emitter's singular camelCase name (`item`, `template`...), the action is a lowercase verb or state
  (`add`, `done`, `change`); a game's own events follow the same rule (`door:open`).
- **Time**: one source, `engine.time.tick`; real, ambient, channel and calendar seconds are read-only views (`engine.time.now(name)`), and only
  `core/time/time.js` adds to them (a spec checks).
- **Input**: modules declare actions and their context (`ctx.input.define`) and never name a key; the game binds (`createEngine({ bindings })`,
  `input.bind`, `presets.bindings.*`); only the basics (move, confirm, cancel, UI cursor) have default keys.
- **Errors say how to fix it**: an old form (a numeric position) throws and explains.

## Engine failure rules

Inside the engine a failure takes one of three forms, so every one reaches the reader with a code, a fix and a page: misuse throws `codedError(code, message)` with an `ERROR_CODES` entry (`core/base/errorCodes.js`: what to change, which page to read); a recoverable problem warns once with `warnOnce(coded(code, message))` (dev lists each in `describe().warnings`; a code ending `-clamped`, `-fallback`, `-ignored` or `-replaced` says the engine used something other than what the game gave); a game or module callback that threw goes to `reportError` (a soft one, such as a render or dispose step, is also listed in dev `describe().softErrors`; `tests/specs/clean-start.mjs` fails any example page that shows a soft error or a coded warning). Check rule R45 rejects a plain `throw new Error` and a bare `console.warn` / `console.error` in engine code.

## Stability

`@experimental` means one thing: the name may change or go in any version, with no migration note. Everything unmarked is frozen at 1.0.

- **How to see it.** The tag sits on the declaration; `api/*.md` prints `(experimental)`; the name's line in `docs/api-surface.txt` ends with it. A tag on a module or an engine member covers what hangs off it. A value or a sub-command has no line of its own, so its docs say so.
- **How it is kept.** The API lock (rule R55) lets a marked name change. Marking a stable name needs a line in the changelog: the mark takes a promise back.
- **Objects from other libraries**, which follow that library's version: `rigid.rapier / world / playerBody / playerCollider`, `nav.navMesh / query / tileCache / crowd / helper`, `assets.gltf / draco / ktx2`, `post.object / targets`, `shadows.csm`.
- **Effects still moving with three.js**: all of `threedog/tsl` and the two three-node effects of `@threedog/post-effects` (`reflections`, `temporalAA`).
- **Names nothing uses yet**: a public name no game, recipe, example or template used at 0.8 stays marked until one does; `docs/api-surface.txt` lists them.
- **Coordination no test game has used**: `engine.mod`, `engine.wrap`, `time.channel / channels`.
- **Systems still settling**: `net()`, `engine.threads`, `grids()`, `hlod()`, `swarm()`, `stream.addSource / teleport / addReadyCheck / sources`, `post.take / antialias`, `world.define(kind, { simulate: { worker })`, `terrain.edit`, `ops.guard / allow`, `terrainDraw`, `vegetationDraw`, `weatherDraw`, `engine.gfx.probes.bake / loadProbes / lightmap.load`.
- **Flat content**: an entry's `source`, `content stamp`, `content capture`.
- **Tuning and readings**: `engine.dev.moduleOrder / moduleStates`, `player.saveMotion / loadMotion`, `stream.unloadFactor`, `batching.held`, `world.steps`, `level.heightfield`.
- **Commands.** Only the `--json` and MCP shapes are an interface; printed text keeps changing for AI readers. An error's `code` string is frozen, its message is not.
