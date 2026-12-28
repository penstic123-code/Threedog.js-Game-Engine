# Shared values, wrapping, replacing modules and player actions (ops)

> **Covers:** ops: one entry for what players and NPCs do, the log, the guard, tests, explain; wrapping and replacing module methods.
> **Use when:** several systems change one value, or a module needs replacing. Or: any discrete act (buy, talk, attack, build) that keys, UI and tests share.
> **Shortest:** `engine.mod('move.speed', { owner, mul: 0.5 })`. Or: `engine.ops.define('shop.buy', { can, run })`.
> **Sections:** The rules in full: `engine.mod(point, { · A stale handle after loading a · Picture points follow the same rule · Wrapping a module method: `engine.wrap(target, method, · Replacing a module: swap in your · Who holds what · 1 Ops: one entry point for what · 2 Define and run · 3 Who calls it, and when · 4 Built-in ops (installed with their modules) · 5 Read the log · 6 The guard (dev) · 7 Testing · 8 Scenario tests: a test written as · 9 Inspect and explain · 10 Randomness · 11 Structured failures, nextFixed, and who halted · 12 Failing in run, atomic ops, revision

A shared value is something several owners change: the game, a module, an effect. Name it, say who you are, say how you change it:

```js
engine.time.channel('enemies');  // a channel of your own (built-in ones: recipe 02)
const slow = engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35, for: 2 });  // bullet time; slow.remove() ends it early
engine.mod('time.world', { owner: 'hitstop', set: 0, layer: 'system', for: 0.06 });  // decide on a higher layer: hides everything below

const storm = () => ({ name: 'storm', type: 'rules', install(e, ctx) {
  ctx.mod('time.world', { mul: 0.8, layer: 'effect' });  // inside a module: owned by it, gone when the module goes
} });

const myBag = () => ({ name: 'myBag', type: 'rules', provides: ['inventory'], install(e) { /* ... */ } });  // only one may hold 'inventory'
engine.use(myBag(), { replaces: 'inventory' });  // swap the engine's part: the old one leaves with all its changes
const shop = () => ({ name: 'shop', type: 'rules', requires: ['inventory'] }); // depend on the slot, not on a module name

engine.describe().shared['time.world'];  // { value: 0.8, writer: 'default', how: 'default 1 × storm 0.8', also: [{ owner: 'storm', ... }] }
```

What to remember:
- **Layers combine by themselves.** The game sets a base, effects (weather, sunset, bullet time) multiply on top, the player's settings cap it. Game code writes `'game'` (default); effects pass `layer: 'effect'`.
- **`mul` / `add` to cooperate, `set` to decide.** Any number of owners can multiply and add. Two owners `set` the same value on the same layer is
  an error (in development and release alike) that names both lines and gives three copyable fixes; copy one. The earlier value stays.
- **`replaces` to swap an engine part** that `provides` a slot; a second provider without it is the error `shared-taken`. What the old part issued goes with it: read `engine.<slot>` where you use it, and keep the issuer beside any handle so you can compare (`if (from !== engine.rigid) { from = engine.rigid; crate = from.add(mesh); }`). Version numbers count per module, so they cannot tell two modules apart. `world` is the exception: it owns every record, so install your world before the modules that need it; once they are installed, or after `start()`, `replaces: 'world'` and `unuse('world')` are refused (`module-replaces`, `module-unuse`). A factory that gives two modules goes in whole: `engine.use(terrain(o), { replaces: 'terrain' })` swaps its drawing part too. A module of your own wraps what it registers in `ctx.track(...)` (recipe 29), so it leaves with it.
- Every handle ends with `h.remove()` (`engine.mod`, `ctx.mod`, `input.gate`, `wrap`, `freeze`, `cameras.add`); it drops only your own entry.

Only things several parties write are shared values (time speeds, holders, move stats, input gates, shadow and post parameters); your own
objects stay plain three.js. Which tool to reach for: `../CONVENTIONS.md` "Customization ladder".

```js
const menu = engine.time.freeze('pause-menu');  /* ... */  menu.remove();  // pause menu: the picture, UI and ambient uTime (wind, water, clouds) keep running; { still: true } stops those too
engine.input.gate('jump', { owner: 'stun', for: 1.5 });  // no jumping while stunned
engine.wrap(engine.inventory.Container.prototype, 'change', function (next, id, by, o) {  // `this` is the container written: pickups, quest rewards, ops, your code
  if (this !== engine.inventory.of()) return next(id, by, o);   // a weight rule for your own bag only: chests and a peer's bag are not limited by what you carry
  return by > 0 && carried() + weightOf(id) * by > 30 ? { ok: false, code: 'tooHeavy' } : next(id, by, o);
}, { owner: 'weight' });
```

## The rules in full: `engine.mod(point, { owner, set | add | mul | clamp, layer?, for?, id? })`; which values are being changed now, `important` points
| Layer (low to high) | Who writes it |
|---|---|
| `engine` | the engine's own defaults and drivers |
| `game` (default) | game code, game modules |
| `effect` | temporary effects: weather, sunset fade, bullet time, haste |
| `system` | cutscenes, menus, photo tools (also "lock this number": a `set` here hides every layer below) |
| `settings` | the player's settings menu: only `clamp` / `mul` (a value point: `set: false`), so it can turn things down or off, never on. Above `system`, so the restriction holds in a cutscene too |
| `debug` | debug overrides and panels |

- Inside a layer: `set`, then every `add`, then every `mul`, then every `clamp` (`{ min, max }`); the result is clamped to the point's own min / max.
- One entry per owner; the same owner writing again replaces its own entry (never a conflict). Only the owner ends it: `remove()`, or `for` seconds.
- Nothing remembers an old value: every read recomputes from the base and the entries still there, so effects end in any order without fighting.
- Dev builds print one console line when a value the game `set` is shown as another number because effects changed it ("'game' set sun 3, shown 1.8 = game 3 × weather 0.6 ..."): the rule working, not a bug.
- `describe().shared` has one row per point with entries: `value`, `writer` (whose value the rest acts on; `'default'` when nobody set it),
  `layer`, `at` (the code line, development builds), `how` (`'cave 180 × storm 0.6'`), `also` (everyone else; `hidden: true` when a set above hides
  theirs). `describe('shared')` lists every entry and who made it. Per-record points read `'move.speed[player]'`.
- A point holds a value and writes no three.js by itself: whoever reads it writes three.js. A value the engine writes on its own shows in
  `describe().owned`, and a direct three.js write takes it (the row says `writer: 'three (engine yielded)'`).
- Base values are yours: `player.speed = 6` is always fine; modifiers go through `engine.mod('move.speed', { owner, id: 'player', mul })`.
- Your own point: `engine.mod.define('damageTaken', { per: true, min: 0 })`, then `engine.mod.get('damageTaken').value(enemyId)`;
  `kind: 'value'` holds a color, a string or a flag (set only), `kind: 'one'` is an exclusive slot (what `provides` makes).
- "What is being changed right now": `engine.describe.text()` has one line `Values being changed now: move.speed[player] 6 → 4.2 (default 6 × haste 1.4 × mud 0.5), …`,
  read from the "Values being changed now" line of `describe.text()` (the dev panel shows the same list): the points off their base or capped by a setting, furthest first, at most five.
  `engine.mod.define(name, { important: true })` keeps a point on that line even at its base and before the cap, for the few values a reader must always see.
- Saved: `engine` to `effect` entries. Not saved: `settings` (the settings module re-applies the player's choices), `system`, `debug`.

## A stale handle after loading a save; an additive stat that reads 1 with no `base`
- A point reads its `base` (default 1) while nothing is set: write `engine.mod.define(name, { base: 0 })` for an additive stat.
- A loaded save rewrites each entry in place, so an old handle's `remove()` still works; with none, `engine.mod` again with the same owner and `remove()` that.

## Picture points follow the same rule
`shadows.enabled`, `shadows.lights`, `post.<name>.enabled`, `sky.tint`, `sky.flash` and `ground.cover` are shared points like the rest.
`sky.tint`, `ground.cover` (blend by amount) and `sky.flash` (adds) are written with `engine.mod`.
```js
const hold = engine.mod('shadows.enabled', { owner: 'cutscene', layer: 'system', set: false });  // decides over the game
engine.describe().shared['shadows.enabled'];  // who decided and who is hidden
hold.remove();  // the handle ends yours
```
- The exact number whatever else is stacked: set on `{ layer: 'system' }` (the player's settings can still lower it), or write the three.js value.
- The settings menu only restricts (`shadows` off is `shadows.enabled` set false on the settings layer; the low preset holds `shadows.lights` off, the lamps' shadows only), so neither a game's nor a cutscene's `enabled: true`
  switches them back on, and a cutscene's `false` is not undone by the menu.
- A direct three.js write (`engine.gfx.lights.sun.intensity = 0.2`, any value) still works, and describe tags it `three`.

## Wrapping a module method: `engine.wrap(target, method, (next, ...args) => ...)`
- Before: do something, then `return next(...args)`. After: `const r = next(...args); ...; return r`. Around: change the args, or skip `next`.
- Several wrappers compose: the last one wrapped runs first. `handle.remove()` takes one out; the method is restored when the last goes.
- Every caller of that method goes through it (the game, the module's own ops, other modules). It wraps one method: a rule for every way items
  enter a bag wraps `change` and `trade` on `engine.inventory.Container.prototype` (every container's writes), and `engine.inventory.transfer`.
- Meant for public methods (the module's `contract.js` `api` list); a `_private` name warns once in dev and still works. `describe().wraps` lists `{ 'Container.change': [owners] }`.

## Replacing a module: swap in your own dialogue, camera or inventory system
Two modules that each want to be "the" one (a sky, a tone-mapping stage, an inventory) declare an exclusive slot: `provides: ['inventory']`.
Other modules `requires: ['inventory']` and work with whichever holds it. `engine.use(myInventory(), { replaces: 'inventory' })` unloads the
holder (its tracked handles, its `ctx.mod` entries, its `dispose`) before the new install, and puts it back if that fails, with its save data and content sections. Either way the holder is a fresh install, so `module:fresh` fires with the fresh modules once their `init` is done: content sections load again, as a `content.load` on a running game would (a newcomer with its own format may refuse a pack written for the old holder: that part stays out, with a warning naming the pack); game code redefines on that event what it defined by hand on the old holder. Level walls and solid props need no event: they go into whichever `collision` or `collider3d` is installed, also one that came late or came back.

Most replaceable modules have a contract (`modules/gameplay/*.contract.js`, `modules/*/contract.js`; object contract `modules/characters/vehicle.contract.js`; the rest and what cannot be replaced: CONVENTIONS.md "What can be replaced"): the api, fields, ops, events
and save keys other code relies on, and nothing more (the engine's callers use only that surface). `await runContract(contract, () => myInventory(), { check })`
from `@threedog/tools/contract` checks a replacement (in a game installed from npm too); `tests/contract/` in the engine's repository (not shipped) holds small
whole replacements such as `fakeInventory.js`.
A camera module's `prepare` hook: `await runContract(contract, () => myCamera(), { check, prepare: e => { e.camera = ... } })` adds what it needs to the
small engine. A vehicle is checked as an object: `runContract(vehicleContract, () => myBoat, { check })`.

## Who holds what
Holders: `describe().holds` (recipe 28, Notes). Every other shared value and slot: `describe().shared`.

## 1. Ops: one entry point for what players and NPCs do (engine.ops)
**What is an op**: one discrete thing an actor decides to do: buy, talk, attack, roll, fire, reload, craft, build, demolish. Write one with
`engine.ops.define`; every caller (key press, UI button, dialogue choice, dev bridge, test, later replay and network peers) runs it with `engine.ops.run`.
**What is not an op**: continuous input (stick, look, aim while moving) and simulation (hunger, crop growth, burning, bullets in flight). Those stay
in a module's `fixed` or `world.define`. Low-level functions such as `inventory.transfer` and `world.set` are not wrapped either: an op's `run` calls them.

## 2. Define and run
```js
const PRICE = { bread: 5 };
engine.ops.define('shop.buy', {
  desc: 'Buy from a shop shelf',
  atomic: true,  // a failed run puts everything back (section 12)
  args: { shop: 'string', item: 'string', n: 'int?' },  // types: string number int bool position id any; ? = optional
  can(e, { shop, item, n = 1 }, ctx) {  // read-only: return true or a reason string
    if (!e.inventory.of(shop).has(item, n)) return 'soldOut';
    if (e.inventory.of(ctx.actor).count('gold') < PRICE[item] * n) return 'noMoney';
    return true;
  },
  run(e, { shop, item, n = 1 }, ctx) {  // runs only after can passed
    e.inventory.of(ctx.actor).change('gold', -PRICE[item] * n);
    if (e.inventory.transfer(shop, ctx.actor, item, n) < n) return { ok: false, code: 'bagFull' };
    return n;  // plain data; becomes r.value
  },
  offers: (e, ctx) => [{ shop: 'shop-bakery', item: 'bread' }],  // optional: arg sets possible now (ops list / dev bridge `ops`)
  reasons: { soldOut: 'Shelf is empty', noMoney: 'Not enough gold', bagFull: 'No room in the bag' },  // optional developer notes
  // optional: undo(e, args, value, ctx) reverses a finished run; engine.ops.undo('shop.buy', args, r.value) calls it ({ ok: false, code: 'noUndo', facts: { op } } without one)
});

const r = engine.ops.run('shop.buy', { shop: 'shop-bakery', item: 'bread' });
// r = { ok: true, value: 1 } or { ok: false, code: 'noMoney', facts, nextActions }
const { ok } = engine.ops.can('shop.buy', { shop: 'shop-bakery', item: 'bread' });  // ask only: grey out a button
```
Rules that keep ops replayable and network-ready:
- **Use `ctx.actor`, never `engine.players.local.character`.** `ctx.actor` is the world record id of whoever acts (default the local player's id, `'player'` — also
  the player's container id — unless the game hands control to a vehicle or squad member). NPCs run the same op with `{ actor: 'npc_3' }`; where an
  actor stands is `engine.control.position(ctx.actor)`. `ctx` also has `source`, `tick` and `frozen`; a nested op inherits source and actor.
- **Args are plain data and self-contained**: no three.js objects (pass `[x, y, z]`), and anything not in world data (aim direction, a clicked build
  position) goes in the args. Pass a fresh object each call; in dev the args are frozen because the history keeps them.
- **Put eligibility checks in `can`.** `run` can still fail; use `atomic` for rollback of registered state and `after` for committed side effects (§12). A failure always has a reason (camelCase English). Show it to the player through
  i18n (`e.i18n.t('op.shop.buy.' + r.code)`); the engine shows nothing itself.
- An op may call another op inside `run` (logged with `depth`); `can` must not call `run` or change state.
- Name ops `noun.verb`. A dot means "asking to do"; events (`noun:action`) mean "already happened". `run` emits your own domain events itself.

## 3. Who calls it, and when
| Caller | How | History `phase` / `source` |
|---|---|---|
| A key in a module's `fixed` (attack, roll, fire) | `e.ops.run('combat.roll', { dir }, { source: 'player' })` | `fixed` / `player` |
| A UI button or click | `engine.ops.run('shop.buy', args)` | `between` / `player` |
| Dialogue choices, triggers, quest rewards in content | `do: { op: ['shop.buy', { shop: 'shop-bakery', item: 'bread' }] }`, `if: { can: ['shop.buy', {...}] }` | inherits the caller |
| Dev bridge | `threedog op shop.buy shop=shop-bakery item=bread` / `threedog op` | `between` / `bridge` |
| Enemy AI in `world.define` | `e.ops.run('combat.attack', { kind: 'light' }, { actor: rec.id })` | `fixed` / `game` |

`run` is synchronous and returns at once. Between fixed steps it counts as "after step N", which replays the same. Ops still run while gameplay is
frozen by a menu (`ctx.frozen` is true; return `'paused'` from `can` for things that must wait); after a gameplay error (`engine.dev.error`) every op
returns `'halted'`. While a save replaces the state (reading it, its parts, `afterLoad`, a rollback) every op returns
`'loading'` and changes nothing; try again after the load.

## 4. Built-in ops (installed with their modules)
| Op | Args | Reasons |
|---|---|---|
| `interaction.use` | `{ id?, action? }` (the id of a world record that carries the interact part; omit it to use the one the actor would pick now by `interactions({ pick })`, optionally only among one key action) | `unknown` `nothingNear` `disabled` `tooFar` `inputLocked` |
| `dialogue.advance` | none | `noDialogue` |
| `dialogue.choose` | `{ index }` (0-based among visible choices) | `noDialogue` `noChoice` |
| `inventory.transfer` | `{ from, to, item, n? }` (item = item id or entry key `sword#3`) | `noContainer` `notEnough` `full` |
| `inventory.trade` | `{ take, give, takeN?, giveN?, container? }` (all or nothing in `ctx.actor`'s container; reversible with `engine.ops.undo`, recipe 10) | `noContainer` `notEnough` `full` |
| `inventory.use` | `{ item }` (from `ctx.actor`'s container; runs the item's `use`, see recipe 10) | `notEnough` `notUsable` or the item's `canUse` reason |
| `inventory.drop` | `{ item, n? }` (a pickup at the actor's feet, data kept) | `notEnough` `noWorld` `noPosition` |
| `thing.set` | `{ id, position?, rotation?, scale?, visible? }` (core; a world record via `world.set` / `move`, so a live character is placed with its `placeAt`, an `engine.add` object saved as an override when it has an id; undoable, recipe 04) | `noThing` `engineOwned` `recordVisible` |
| `thing.remove` | `{ id }` (core; undoable: an `engine.add` object is detached and kept, a record re-added) | `noThing` `engineOwned` |
| `pickup.take` | `{ id }` (the item goes into `ctx.actor`'s container, or its give function runs) | `unknown` `respawning` `noPosition` `tooFar` and more; `ops.list()` has them all |
| `npc.talk` | `{ npc, script?, channel? }` (`channel` `main` locks input, `bubble` shows lines over the NPC) | `noDialogue` `unknown` |
| `grid.place` · `grid.remove` · `grid.move` | `{ grid, item, cell, rotation?, level?, fields?, id? }` · `{ id }` · `{ id, cell, rotation?, grid?, level? }` (recipe 16) | `noGrid` `unknown` `notPlaced` and more; `ops.list()` has them all |
| `time.skip` | `{ seconds }` (core; timers, calendar events and far simulation catch up in order) | `notForward` |
| `photo.take` | none (`r.value` is the shot; can = `photo.canTake()`, the key emits `photo:denied { reason }`) | `denied` or yours |

## 5. Read the log
```js
engine.ops.recent('shop.buy');  // [{ seq, tick, phase, name, args, source, actor, ok, code, depth, count }] old -> new
engine.ops.list();  // defined ops [{ name, desc, args }]
engine.ops.list({ available: true });  // each offer checked with can [{ name, args, ok, code }]
```
Consecutive identical failures (same actor, op and code, e.g. `cooldown` while the trigger is held) merge into one entry with `count`.
The ring keeps `engine.ops.historySize` entries (256). A save load writes a `(load)` entry: what follows happened in the loaded world.
A thrown `run` freezes gameplay in dev / tests and `engine.dev.error` names `ops.run('name')` plus the last 5 ops.

## 6. The guard (dev)
Saved gameplay state (`world.add/set/move/remove`, containers and the inventory, `vars`, quest start / advance) may change only while loading, inside
a fixed step, inside an op, during `saves.load` or `dev.state.apply`. Anywhere else (a UI callback, `onFrame`, `setTimeout`, `threedog js`) prints once
per place:
`[engine] gameplay state changed outside a fixed step or an op: world.set, called at ...`. Fix: turn the write into an op and `engine.ops.run` it, or
move simulation into `fixed`. `npm test` prints the first place and lists every one in the game's `.threedog/ops-guard.log`.

A module that owns its own saved state joins the guard (experimental): call `engine.ops.guard('store.set')` (a no-op in production builds) at the top
of each writing method, and wrap writes that are allowed anyway (loading your save part) in `engine.ops.allow(() => ...)`.

## 7. Testing
A test runs the op directly instead of walking, pressing keys and waiting for typing:
```js
engine.ops.run('shop.buy', { shop: 'shop-bakery', item: 'bread', n: 2 }, { source: 'test' });
// check engine.inventory.of().count('bread'), and engine.ops.recent('shop.buy').at(-1).code on failure
```
Keep one `press` test per key to prove "key -> op" itself works (the history shows `interaction.use` after `press interact`). Set up the scene
(move the player, the time, the weather) with `await engine.dev.state.apply({ pos: '40,-20', time: '18:30' })`: setup is not gameplay, so it passes the
ops guard, while a bare `player.placeAt` in a test warns.

## 8. Scenario tests: a test written as data
Put `<workspace>/tests/scenarios/<name>.json` in the engine package or a game; `threedog test` runs each file as the item `scenario: <name>`, and
`threedog verify <name>` runs one on the page under `npm run dev`.
```json
{ "name": "barter: buy until sold out", "url": "/", "state": { "pos": "@fisher", "cutscene": "skip" },
  "steps": [
    { "op": "barter.buy", "args": { "shop": "fisher-basket", "item": "berry" } },
    { "op": "barter.buy", "args": { "shop": "fisher-basket", "item": "berry" }, "expect": "soldOut" },
    { "step": 0.5 },
    { "press": "interact" },
    { "expect": { "inventory.items.berry": 1, "ui.dialogue": null } },
    { "snapshot": "after-barter", "only": ["inventory"] }
  ] }
```
- `state` is `engine.dev.state.apply` params; `"pos": "@id"` stands 1 m beside a world record. The loop is halted first, so game time moves only in `step`
  (seconds) and `press`.
- `op` steps run with `source: 'test'` (`actor` optional); `expect` is `"ok"` (default) or the failure code. A failure prints the `engine.explain` sentence.
- `expect` maps `describe()` paths to values (`nearby[0].name` works; numbers within 0.01; `null` = absent). `snapshot` compares with
  `tests/snapshots/<name>.describe.json` (`only` / `ignore` / `tolerance`; write it with `threedog test <name> --update-snapshots`).
- A file has 120 s under `threedog test`; a long one sets `"timeout"` at the top, in milliseconds, as a spec does.
- Before any step runs, every op name and step field is checked; a typo fails with "did you mean". The run stops at the first failed step.
- `{ "until": { path: value }, "within": seconds }` reaches a state by a deadline, however the game freezes on the way; check the end with `expect`. A missed deadline, an error or a stuck load each name themselves. `step` stays strict: one that moved less than asked fails, a freeze the game raised itself included (a win window opening 0.4 s into `{ "step": 0.6 }`: the failure says how far it got and which window froze the game).
- Use `press` only for the one test per key that proves "key -> op".

## 9. Inspect and explain
```js fragment
engine.dev.inspect();  // { actor: 'player', at, near: [...nearby], ops: [{ op, args, ok, code?, why? }] }: what is around and possible now
engine.dev.inspect('npc_3');  // the same as another actor; engine.dev.inspect([x, z]) around a spot
engine.explain({ op: 'shop.buy', args: { shop: 'bakery', item: 'bread' } }).text;
// text: 'shop.buy {...} cannot run now: noMoney (Not enough gold)'; detail: 'last attempt at tick 812 (player, player): noMoney' (+ recent, events)
engine.explain({ quest: 'first-light' }).text;  // 'quest ... waits on step 2/3 "...": its done() returns false'
```
Other keys come from modules: add `explain: { myKey(e, value, query) { return { ok, text }; } }` to the module definition. Dev bridge: `threedog
inspect [id | x,z]`, `threedog explain op shop.buy shop=bakery item=bread`, `threedog explain quest first-light`.

Why did this event fire? In dev set `engine.events.traceSize = 200` (default 0 = off, no cost). Every emitted event then records its cause: `engine.events.trace('item:add').at(-1)`
is `{ id, tick, name, parent: 'op:shop.buy#12', chain: ['op:shop.buy#12'] }`; a parent is `ev:<id>` (a handler of that event emitted it) or `op:<name>#<seq>` (the
op's `run` emitted it, seq is the history seq); `chain` walks up to the root as far as the ring holds.

## 10. Randomness
Gameplay randomness uses `engine.random` (`next / range / int / pick / chance`): it is saved with the game and `createEngine({ seed })` fixes it, so a
scenario replays the same. `Math.random` breaks both.

## 11. Structured failures, nextFixed, and who halted the loop
`can` may return a reason string (`'noMoney'`) or a structured failure. Every failed result from `run` / `can` / `undo` has `{ ok: false, code, facts, nextActions }`; a string failure becomes `code = that string`, `facts = {}`, `nextActions = []`, so read `.code` without checking the shape. `engine.dev.inspect()`, `ops.list({ available: true })`, `engine.describe()` actions and `engine.explain({ op })` carry `facts` / `nextActions` too.
```js
const gold = ctx => engine.inventory.of(ctx.actor).count('gold');
engine.ops.define('shop.rent', {
  can: (e, a, ctx) => gold(ctx) >= 5 || { code: 'noMoney', facts: { need: 5, have: gold(ctx) }, nextActions: [{ op: 'job.work', args: {} }] },
  run: (e, a, ctx) => { /* ... */ },
});
const r = engine.ops.run('shop.rent', {});  // r.ok === false, r.code === 'noMoney', r.facts.need === 5, r.nextActions[0].op === 'job.work'
```
`engine.nextFixed(fn)` runs `fn` at the start of the next fixed step and returns a Promise of its value, so a UI click or a promise callback can safely write gameplay state: `await engine.nextFixed(() => engine.ops.run('door.open', { id: 'gate' }))`. It is built on the commits queue (`ctx.commits`) and waits while frozen or loading.

Tests that halt the loop name themselves (default `'game'`) and end their own halt with the handle: `const h = engine.dev.halt('my-test'); ... h.remove()`. The loop stays halted until every owner has removed theirs, so one helper cannot end another's halt.

## 12. Failing in run, atomic ops, revision
`run` can fail like `can`: return or throw `{ ok: false, code, facts, nextActions }` (`ok: false` is required). `facts` is an object (`{ need: 5 }`) or a list of `{ id, field, actual, expected? }` naming the record and field that were wrong. Every result carries `revision` (`engine.ops.revision`), a counter bumped once per committed op.
```js
engine.ops.define('craft.bread', {
  atomic: true,  // every save part declared atomic is undone if run fails or throws
  run(e, { oven }, ctx) {
    const bag = e.inventory.of(ctx.actor);
    if (!bag.has('flour', 2)) return { ok: false, code: 'missingFlour' };
    const spent = bag.change('flour', -2);
    if (!spent.ok) return spent;
    if (e.world.get(oven).heat < 3) return { ok: false, code: 'ovenCold', facts: [{ id: oven, field: 'heat', actual: e.world.get(oven).heat, expected: 3 }], nextActions: [{ op: 'oven.light', args: { oven } }] };
    return bag.change('bread', 1);  // failure rolls back the flour too
  },
  after: (e) => e.audio.playSfx('ding'),  // sound / animation: runs only after the op committed
});
```
What atomic covers: it copies the save parts declared `saves.define(key, { atomic: true })` before `run` and loads them back on failure, so it costs one save of those per run (wrong for a per-frame op in a huge world). Emitted events, sound, animation and other modules' state are not undone; keep such effects in `after`. Ops called from an atomic run join it (their `after` hooks run, nested first, at the outermost commit; a rolled-back outer takes back their revision). `ops.list()` and `engine.explain({ op })` report `atomic`.

Causal trace (`events.traceSize > 0`, recipe 02): failed ops are noted as `op:<name>` with their `code`; `colliders.lineClear(a, b, { who })` as `sight` (blocked lines always, clear ones for the focused object only); NPC state changes as `npc:state`. A game's behavior notes its own mode switch with `engine.events.note('npc:mode', { obj: rec.id, data: { from: 'patrol', to: 'investigate' } })`; `events.traceFocus('guard-1')` makes one object verbose.

Atomic details: a rolled-back run still bumps `ops.revision` (it never goes back) and its committed nested ops show in `ops.recent()` as `ok: false`, code `rolledBack`. The rollback skips `afterLoad` and mutes the events its loads would emit, so atomic state must be plain data. It is synchronous like `run`: `saves.define` refuses an atomic part with an async `load`, and a `load()` that returns a Promise anyway is reported at rollback (`engine-misuse`) and not waited for.
