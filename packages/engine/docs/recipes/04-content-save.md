# Content, templates, things in the scene, saves

> **Covers:** content words (conditions and effects), content packs, key actions, saving and loading; templates: one kind of object defined once, placed many times, instance state; the scene: content and code as two doors, ids, what a save keeps, explain.
> **Use when:** game rules written as data, or saving progress. Or: many objects of the same kind. Or: deciding where an object is written and what persists.
> **Shortest:** `engine.saves.save('slot1')` / `engine.session.load('slot1')`. Or: a template entry in content data, then instances (§8, §9). Or: `engine.add(mesh, { id: 'mill' })`.
> **Sections:** 1 Condition words / effect words · 2 Content packs: several data sets in · 3 actions.js: a game's own key actions · 4 Interact keys: which object, and who · 5 Continue and new game (the engine · 6 Best times and high scores: data · Save failures and versions · Save format · 7 Templates: reusable objects, definition vs instance · 8 Define a template · 9 Place instances · 10 What belongs to the definition, what · 11 Point -> thing: where is this · 12 When to use a template · 13 A group of things · 14 Scene: what is in the world, · 15 Two doors into one scene: add · 16 What goes in content, what stays · 17 Which state a save keeps · 18 Give it an id · 19 Change it: thing.set / thing.remove (ops, · 20 Saves: the `scene` part (version 1) · 21 Moving from three.js to a template · 22 Verify and dev checks · 23 Why is this mesh this colour? · 24 When to write plain three.js directly, · 25 One id, everything: explain and the

## 1. Condition words / effect words
The full vocabulary is in the last section of `../api/content.md` (**generated from `modules/content/rules.js`**, so it never goes stale):
`flag has counter setFlag give take bump startQuest toast particles marker ...`, each with how to write its value. A game's own words go in
`content/rules.js` (format in the comment at the top of `rules.js`), or in code with `engine.content.condition(name, def)`. A game's own actions are
ops, used from content as `{ op: ['noun.verb', { args }] }` / `{ can: [...] }` (`03-shared-ops.md`), not new effect words:
`do: [{ take: { parcel: 1 } }, { op: ['delivery.done', { to: 'baker' }] }]`.
- `has / lacks / give / take` need the `inventory()` module; without it they throw an error that says so.
- Conditions go in: quest step `done`, dialogue choice `if`, line variant `if`; several entries in one object or an array = all must hold.
- Effects go in: dialogue `do`, quest `reward`, trigger zone `onEnter / onExit` (a `trigger` part's record can hold the effect data itself, or an event name; the content `triggers` section is the per-tag fallback); several entries run in order.
- Every word runs even when one fails. `content.run` answers `{ ok: true }` or a failure with `facts.failed` (`{ word, code, facts }`); an op returning it fails with it. Dialogue `do` and triggers: listen to `content:failed`.
- `threedog check` / `map` validate the word names and value forms.

### A game's own data kinds (enemies, recipes, loot tables, waves…)
`content/` knows the engine's files plus any kind registered in `content/rules.js`; the loader, `threedog check` and GAMEMAP then know the file:
```js
// content/rules.js
import { craftOp } from '../crafting.js';  // the game's own code
export default {
  kinds: {
    recipes: {
      desc: 'crafting recipes (id -> { needs: { item: n }, makes: item })',
      // runs inside content.load, after the engine's data (items, NPCs, places)
      load: (e, data) => { for (const [id, r] of Object.entries(data)) e.ops.define('craft.' + id, craftOp(r)); },
      // optional, runs in threedog check; ctx.data = all content, ctx.err / ctx.warn report against content/recipes.js
      check(data, ctx) {
        for (const [id, r] of Object.entries(data)) if (!ctx.data.items?.[r.makes]) ctx.err(`recipe ${id} makes unknown item ${r.makes}`);
      },
      map: data => Object.entries(data).map(([id, r]) => `${id} -> ${r.makes}`),  // optional GAMEMAP lines
      // optional: the keys of each entry (core/base/params.js format, no default); threedog check reports unknown keys, wrong types, out of range
      fields: { needs: 'object', makes: 'string', seconds: { type: 'number', min: 0, optional: true, desc: 'crafting time' } },
    },
  },
};
```
```js
// content/recipes.js
export default { bread: { needs: { flour: 2 }, makes: 'bread' } };
```
Add `recipes` and `rules` to `content/index.js`: the loader knows a kind only from the `rules` it is handed. `load` is optional (the check and the map entry still apply).
An unregistered name in `content/index.js` or `content.load({ enemies })` is an error saying how to register it; a kind may not reuse an engine file name; a file the index does not list gets one warning.
Data the engine never reads (translated story text) belongs outside `content/`, or in `engine.i18n.set()`.

**Field tables.** Every content entry has one (the engine's own, a template's `fields` (recipes/04-content-save.md), a kind's `fields`): `threedog check` validates against it
(a misspelled `scael` names `scale`), and `engine.content.fields(name)` returns it for tools.

## 2. Content packs: one file per feature, several data sets in one load (main.js stays as it is)
A pack with a `level` commits when its file is here. If a newer `level.load`, save load or unload comes first, the newest level stands and only the pack's `level` gives way: the rest goes in once that load has ended, on the level that won. A place only the pack's level had fails with `content-place`, as any unknown place does, and the pack goes back whole.

Bad data throws on the line. The Promise `content.load` returns resolves once the pack committed and rejects when it failed, after the old level and registrations are back; saves and loads asked meanwhile wait. A load nobody awaits is reported all the same. `err.notRestored` lists why the old level could not come back. 

```js fragment
try { await engine.content.load(dlc); }
catch (err) { showError(err.notRestored ? 'reload the game' : 'this pack is broken'); }
```

A content pack is the same object `content/index.js` exports (`{ items, templates, props, quests, ... }`, optional `name` for messages), shipped as a
folder or an npm package: data only, assets by name (never a path or a function; `npm run check` and a dev warning report both). Load several together:
```js fragment
import base from './content/index.js';
import forest from 'forest-content';  // its props name templates from base and models from the forest asset pack
import packs from './assets.js';  // export default [forestAssets, ...]: the asset packs ({ name, base, models, textures, sounds, fonts })
engine.assets.manifest(packs);  // the same objects `npm run check` reads the names from
engine.content.load([base, forest], { places: { home } });
```
- Packs load in list order, so a pack may use what an earlier one defines. A pack's own `places` load with it; the `places` option goes on top (a place computed at startup).
- Within one call an id may live in one pack only: `items.apple` in two packs, or the same prop / pickup id, is an error naming both packs. A later,
  separate `load` call still overrides by name on purpose (hot reload, a chapter replacing a quest).
- A pack may carry its sounds: `audio: { sounds, ambience, music, footsteps }` (`recipes/12-audio.md` section 8). Sounds, footsteps and music tracks
  are ids like items (two packs, one name: an error); ambience and music rule lists concatenate.

## 3. actions.js: a game's own key actions
Format of `content/actions.js`: **action name -> { keys: default keys, label: display text }**. Engine actions (move...) need not be written; modules
only declare theirs, and run, jump and interact keys come from the game (`presets.bindings.*`, this file or `createEngine({ bindings })`).
```js
// content/actions.js
export default {
  kick: { keys: ['KeyF'], label: 'Push / kick' },
  save: { keys: ['KeyK'], label: 'Save' },
  load: { keys: ['KeyL'], label: 'Load' },
};
```
Add it to `content/index.js` (`export default { ..., actions }`); the load calls `engine.input.define(name, { label, keys })`. The press is read in main.js inside a fixed step:
`engine.onFixed(() => { if (engine.input.pressed('kick')) engine.ops.run('ball.kick', {}, { source: 'player' }); })` (a gameplay action is an op,
recipes/03-shared-ops.md). A game that does not use content calls `engine.input.define('kick', { label: 'Push / kick', keys: ['KeyF'] })` directly.

**The `save` / `load` actions only register keys**: call the engine yourself after the press. Both are async (`Promise<boolean>`): say "saved" only on `true`
(on `false` the engine already showed why). Loading a slot to play on is `engine.session.load`, which leaves nothing of the current playthrough:
```js
import { toast } from 'threedog';
engine.onFixed(() => {  // read keys in the fixed step like every gameplay key; the async work runs after it
  if (engine.input.pressed('save')) engine.saves.save('slot1').then(ok => ok && toast(engine, 'Saved'));
  if (engine.input.pressed('load')) engine.session.load('slot1').then(ok => !ok && toast(engine, 'No save yet'));
});
engine.saves.autosave(3);  // autosave into saves.autoSlot() ('auto' with the default keep: 1) every 3 minutes of play (waits while paused, on the title screen and during newGame / load)
```

A part may return typed arrays anywhere in its data (a `Float32Array` of heights): they are stored as base64 with their class and read back as the same typed array, bytes exact (a NaN in one stays a NaN; the NaN check only covers plain numbers). Only a part that holds one pays for the slower write.

`autosave(3, { keep: 3 })` rotates `auto-1`..`auto-3` (the empty or oldest slot each time), so a state that went wrong does not overwrite the only good save; the start screen's Continue loads the newest one that can be read (`list()` is newest first, `await check(slot)` says which can). `time.skip({ save: true })`, the flow module's autosave and a native crash save write the same slot as the autosave (`saves.autoSlot()`); `save`, `load`, `check` and `export` have no default slot, name it. With the default `keep: 1` the slot is `'auto'`.

Every save, the autosave included, is `saves.save(slot)`: it holds the turn (a load, newGame or door trip asked meanwhile waits) and freezes gameplay while the parts are taken, so every part is of one moment; the picture, camera and UI go on. `engine.jobs` takes one part per frame step, so a big world is a short pause of a few frames, not one long frame; the dearest step shows as the budget metric `autosaveMs`. The save's text is also built a part per step, as a Blob, so storing it never copies a 20 MB string on one frame (a custom `store.putSlot` receives `json` as a string or a Blob). **One part is never split**: keep a world in several parts (cells, fauna, chronicle), not one 20 MB part, or that one step is as long as the whole save. `await engine.saves.save(slot)` resolves after the write; `await` it before `saves.list()` (the row is there when the parts are taken, but the text is on disk only after the write), `check`, `export` or `load` of that slot. Saving needs frames: a background tab runs none (the browser stops them), so a live save asked there would wait with gameplay until the tab is back; because of that a save asked in a hidden tab takes the parts in one go, and with `autosave` running the engine saves once into `saves.autoSlot()` when the tab goes to the background (`page:hidden`, the tab going hidden, also right after a blur; without an autosave it saves nothing by itself, a game that wants more saves on `page:blur` itself). Every save, the autosave included, fires `save:begin` `{ slot, done }` when asked: a "saving" mark shows on it and hides when `done` settles (true written, false failed), e.g. `engine.events.on('save:begin', ({ done }) => { mark.show(); done.then(() => mark.hide()); })`. A write that goes through `engine.ops.allow()` (a transport's join, a teleport landing) between two parts makes the walk start again, like an op does. If the loop halts under a live save (`dev.halt`, a fatal error) or the tab is hidden while one is under way, the rest of the parts are taken at once (so it and the hide autosave both reach storage); `engine.dispose()` gives the save up and writes nothing. An autosave never writes after a gameplay error surfaced while it was being taken. Do not count on the browser finishing an IndexedDB write after the page is closed.

## 4. Interact keys: which object, and who acts
`interactions({ pick })` decides what the interact key uses (no default, `[interaction-setup]` names the fix). It takes no key: bind one in `createEngine({ bindings: presets.bindings.interact })`, or with `engine.input.bind`.
Something to use is a world record with an `interact` part: the kind says what it does (`parts: { interact: { label, enabled, onUse } }`), the record holds plain settings (`interact: { radius, once, hold, approach, action }`). `radius` is measured from the record's position, not an edge: raise it for a large object.

Pick the rule that fits the camera, not the genre default:
```js
engine.use(world());  // prompts are interact parts on world records
engine.use(interactions({ ...presets.interactions.nearest }));  // E, nearest within 2.5 m (top-down, third person)
engine.use(interactions({ pick: 'facing' }));  // only what the actor faces (within 60°): the door behind you stays dark
engine.use(interactions({ pick: 'aim', radius: 2 })); // closest to the screen-center ray: first person, shooters
engine.use(interactions({ pick: (list, ctx) => list.find(c => c.id.startsWith('npc')) ?? list[0] }));  // own rule; list = enabled ones in range, nearest first
engine.interactions.pickMode = 'aim';  // switch at runtime (entering a first-person mode)
```
One spot with two verbs = two records there with different key actions; each key picks among its own action, and `engine.interactions.options` lists
one `{ action, id, label }` per key for a prompt that shows both:
```js fragment
engine.input.define('take', { label: 'Take', keys: ['KeyF'] });
engine.world.define('thing', { parts: { interact: { label: 'Inspect', onUse: inspect } } });   // E
engine.world.define('thing-take', { parts: { interact: { label: 'Take', action: 'take', enabled: () => ready, onUse: take } } });   // F
engine.world.add({ id: 'thing-1', kind: 'thing', position: at }); engine.world.add({ id: 'thing-1-take', kind: 'thing-take', position: at });
```
**Hold and walk-over.** `hold: seconds` makes the key a hold (pump a well, defuse, pick a lock): the engine counts it on fixed steps, interrupts it
when the key is released, the actor leaves the radius, `enabled()` turns false or input locks (`interaction:hold` / `interaction:interrupt
{ reason }`), and the prompt part gets `progress` 0-1 (the default prompt fills its background). `engine.interactions.holding` is the one in progress.
`approach: true` walks the player there first (`walkTo`, stops 1.2 m away) and uses it on arrival; with `radius: 'any'` it is usable from anywhere
(point-and-click, "talk to the clerk across the shop"). The op `interaction.use` is the completed use in both cases (tests and the dev bridge
skip the hold; an approach returns `{ approaching }`, a promise of onUse's result).
```js fragment
engine.world.define('well', { parts: { interact: { label: 'Pump', hold: 1.5, onUse: fill } } });
engine.world.define('clerk', { parts: { interact: { label: 'Talk', radius: 'any', approach: true, onUse: talk } } });   // 'any': from anywhere
engine.world.define('shell', { parts: { interact: { label: 'Pick up', once: true } } });   // spent after E, saved on the record: recipe 10 "Pick and count"
```
**Trigger zones** are the `trigger` part of a record: the zone follows the record; `trigger.used` and the timer `<id>/trigger` (`cooldown`) are saved. Code goes in the kind:
```js fragment
engine.world.define('trap', { parts: { trigger: { onEnter: (rec, { actor }) => hurt(actor) } } });
engine.world.add({ id: 'trap-1', kind: 'trap', position: [4, 0, -2], trigger: { shape: 'box', size: [3, 3, 2], once: true, tag: 'trap' } });
```

**Who acts** is a player (`engine.players`, id `'player'` by default) or a world record id: interactions, trigger zones, marker distances, the world simulation center measure from the player's body with `engine.control.position()`, and ops' default `ctx.actor` is the player's id. Drive a boat or switch squad members with `engine.players.local.possess('boat_1')`: the body changes, the actor and its bag stay. Module code reads
`engine.control.position()`, never `engine.players.local.character.position` (rule R17).
The actor is handed down, never assumed: `label / enabled / onUse` get `(rec, { actor })` (the actor of `interaction.use`: the local user, a net
peer, an NPC); trigger callbacks get `(rec, { actor, who })`, the events carry `actor`; content
`has / lacks / give / take` use the bag of the running op's actor (else the local player's id), and `engine.content.run(effect, { actor })` /
`content.test(cond, { actor })` name one explicitly; trigger `onEnter / onExit` effects act for whoever crossed the zone.
```js fragment
engine.world.define('door', { parts: { interact: { label: (rec, { actor }) => keyOf(actor) ? 'Open' : 'Locked', onUse: (rec, { actor }) => engine.ops.run('door.open', { id: rec.id }, { actor }) } } });
engine.world.add({ id: 'gate-1', kind: 'gate', position: gate, trigger: { radius: 3, who: [engine.players.local.id, ...guards], onEnter: 'gate.alarm' } });
```

## 5. Continue and new game (the engine does not load automatically on start)
After a page refresh the game is a new run; to "continue last time", load **after** `await engine.start()` through `engine.session`, the standard form:
```js
await engine.start();  // modules and the save index are ready, so saves.list() is synchronous (it reads summaries, never a save's text)
const newest = engine.saves.list()[0];
if (newest && await engine.saves.check(newest.slot) === null) await engine.session.load(newest.slot);  // continue from the newest save if it can be loaded
```
- `engine.session.load(slot)` and `engine.session.newGame()` return `Promise<boolean>`. `session.load` starts from the new-game state and puts the save on top,
  so a part the save lacks starts fresh. `engine.saves.load(slot)` is a quick load onto the running playthrough; never build Continue from it.
- A running cutscene and an open conversation are not saved: any load ends them without their remaining steps (a flag their last step sets is missing), so save where the game can continue.
- Loading restores the player, the view (the camera rig's yaw and pitch: a first-person game needs no save code for it), world data (world changes and deletions), inventory, quests, clock and random state; initial data in content files
  (`initial`) is the same whether it is loaded before or after the save, so ignore the order.
- A load rebuilds the props and other world records: an Object3D your code kept from before (a door mesh, a lamp) is gone afterwards. Keep the
  record id, not the mesh, and look it up again on `save:loaded`: `engine.world.get(id)` for the record, `engine.world.view(id)` for its model
  now (null while not built or far away).
- Main menu: show "Continue" only when `await engine.saves.check(slot) === null` (async: it reads the save's text from storage); "New game" is `await engine.session.newGame()`.
- `scope: 'local'`: never sent by `net()` (30-net §4).
- Start screen rows: mark the part with the numbers `summary: true` (`saves.define('hero', { save, load, summary: true })`); `saves.list()` rows then carry `summary.hero`, kept beside the stored save (the store's summary table, a `.meta` file on native), migrated, `{}` if none is marked. Memory holds only these summaries, never the texts of the slots, so `keep: 3` of a 20 MB world costs a few KB, not 60 MB; `check`, `export` and a load read the text from storage when asked. A save made before summaries existed gets its summary built from its text at the first start (once).
- During development, to jump straight into a save: URL `?save=slot1` (`threedog state` also understands `save=`).
- In tests, `await engine.saves.save('x')` writes before reading back (`await engine.saves.flush()` waits for every save asked and every queued write, attachments too; awaited inside a load or newGame it leaves out the saves lined up behind that replacement, which run after it); read a slot's text with `await engine.saves.export(slot)`.

## 6. Best times and high scores: data that outlives saves
Best times, a leaderboard or high scores belong to the player, not one playthrough (a new game would wipe a save part): keep them in `localStorage` under `engine.saves.storageKey(name)`, which shares the game's name and stays out of the slots:
```js
const key = engine.saves.storageKey('records');
const records = () => JSON.parse(localStorage.getItem(key) ?? '{ "laps": [] }');
const addLap = time => { const r = records(); r.laps.push(time); localStorage.setItem(key, JSON.stringify(r)); };
```

## Save failures and versions
- `await engine.saves.save(slot)` is `true` only after the write is on disk; show "saved" only then. On a failed write (storage full, IndexedDB /
  localStorage refused) it is `false`, the player already saw why, and the previous save of that slot is kept (memory follows the disk).
- A corrupt save, a part from a newer build or a missing migrate step is refused before anything changes: `load` returns `false` with a message, the
  running game and the stored save stay as they were. Ask first with `await engine.saves.check(slot)` → `null | 'missing' | 'corrupt' | 'tooNew' | 'migrate'`.
- A part whose `save()` throws makes the whole save fail (`false`, the slot keeps its previous save); a part whose `load()` throws rolls the game back
  to how it was before the load (`false`). So does a listener of an event the load emits (`world:load`) or a module's `afterLoad` that throws. Both go
  through the error tiers (`engine.dev.error` in dev and in release, code `save-part-threw` / `save-load-threw`; dev freezes the game on it).
- A rollback that cannot put a part back (no restorable `save()`, one whose `save()` threw, no new-game state, or a content `undo` that throws) warns `rollback-incomplete`: reload the page.
- One replacement at a time: `saves.apply`, `saves.load` and `session.newGame` / `load` / `quit` wait their turn in the order asked, so the end state is
  always one whole save, and a load that fails rolls back to the whole state before it. Idle, a save with only synchronous parts applies at once. While
  a replacement runs ops return `'loading'`.
- A `load()` or `afterLoad` may change level or load a pack, before or after an await. It is handed the turn of its replacement; pass it on, and the call goes at once:
  `async load(d, turn) { await fetchRoute(d); await engine.level.load(d.level, { turn }); }`. Without the turn the call counts as an outside request and waits for this load to end, so awaiting
  it would wait for itself (dev says so after 3 s, `save-nested`). A new `saves.apply` / `load` / `save` or `session.*` starts after the running one: ask for it without awaiting it, or from a
  `save:loaded` or `session:start` listener.
- A part registered while a load runs gets its data right after that load, whole, unless a newer load replaced the state first; idle it gets it before `register` returns.
- A save edited by hand or damaged: a `null` part makes it `'corrupt'` (a `save()` returning `null` is simply left out); a world record whose
  position is not three finite numbers is refused and rolled back (`save-bad-record`, no gameplay error); a bad number of the clock, time
  channels, random state or item counts is clamped or dropped with one `save-value` warning per part, and the rest loads.
- Deleting wins: `saves.erase(slot)` while a save of that slot is still waiting for its turn or taking its parts (a live save, over a few frames) leaves the slot gone, and that save resolves `false` without a toast.
- Slot names are case-sensitive on every host: on 3dog.native a slot is a file whose name escapes uppercase letters and `_` (`Hero` -> `%48ero.json`), so `Hero` and `hero` are two saves on Windows too; saves an earlier build wrote under the old names are renamed on the first start.
- Two tabs of one game: a tab overwrites a slot only while it holds the copy it last read, wrote or loaded. A save over a newer one another tab
  wrote returns `false` (toast, `save-stale`); that tab then lists the newer save, and loading it lets it save there again.
- `engine.saves.versions` lists the version of every part this build reads (`{ world: 5, clock: 1, ... }`); raise a part's `version` with a `migrate`
  step when its data changes shape.
- Import is offline and checked: `saves.import(text)` and `saves.importFile(file)` refuse anything that is not a save, and attachments must be `data:` URLs (nothing is fetched). With a store that keeps no attachments (the localStorage fallback, the native file store) the import still succeeds: the world save goes in, the attachments are dropped, and the player gets a `saves.noAttachments` toast (and a `save-import` warning).

## Save format
A save is one envelope; `engine.saves.collect()` returns it and `export` / `exportFile` carry it unchanged:
```js fragment
{ format: 1,  // the envelope's own version: a save with a higher format is refused as tooNew (none = 1)
  savedAt: 1730000000000,  // real time of the save
  versions: { world: 5, quests: 2, clock: 1 },  // each part's version (none = 1)
  parts: { world: {...}, quests: {...}, clock: {...}, vars: {...} } }  // each saves.define part's data, by key
```
- **Parts and versions**: each `engine.saves.define(key, { version, migrate, save, load })` owns one part. `load` takes one argument, the data: `load: data => …`, never `load(engine, data)`, the shape of a module hook (`npm run check` warns, rule R33). When `save()` changes shape, raise
  `version` by 1 and add `migrate[oldVersion] = data => newData`; load runs the steps in order on a copy, so `load` only sees the current shape.
  This is the only way a game's saved data migrates across releases: keep one saved file per released version, never edit it, and load each in a test with `engine.saves.apply(sample)`.
- **Parts nobody owns are kept**: a part in the loaded save whose module is not installed in this run (a feature turned off for a version) is written
  back unchanged on every save, and handed to the module if it registers later. Only a new game drops it.
- **Authored baseline + per-id diff**: everything placed in a level comes from content (props, template instances, pickups, NPCs, grid items in
  `props`, level-model nodes tagged `template` / `id`) with a stable id, and the world part stores only what play changed on top of it, keyed by id:
  `changed` (fields of an authored record that differ), `removed` (authored records removed), `records` (records created during play, such as
  `engine.content.spawn`, drops and built walls, saved whole), `owed` (seconds owed, only for kinds simulated with `far`). The same content gives the same
  world, and a new game's world part is empty: in dev, start warns about records that code created or changed before it, naming them.
- **Orphans are kept**: a saved change whose id the content no longer defines (an entry renamed or deleted) stays in the save and is written back, so reverting the content change gets the data back. Dev warns once with the closest id and the `content/renames.js` pair that would move it (a rename there moves the state to the new id, "Writing the ids, renaming them"); `describe().world.orphans` lists them. <!-- r18-ignore-line -->
- **Runtime ids**: records made during play are `<kind>#<n>`, so a runtime id never equals an authored one. A migrate step that needs another part gets the whole save as its second argument: `migrate: { 1: (data, save) => … }`. <!-- r18-ignore-line -->
- **Grid layers diff too**: cells authored in `content/grids.js` (`plot: { …, layers: { soil: [[i, j, { tilled: true }]] } }`) are the baseline; the `grids` part stores only changed cells (`set`) and emptied authored ones (`clear`), and keeps a diff for a grid the run does not have. <!-- r18-ignore-line -->
- **Stable ids, never positions**: saved data names things by stable ids. The player's vehicle is saved by `rigid.addWheeled(mesh, { id })`; quest
  progress by step ids (`steps: [{ id: 'talk-mayor', ... }]`, recipe 10). Content edits (a new step, a new prop) then never shift an old save.
- The export file wraps the envelope:
  `{ threedog: 'save', format: 1, game, slot, savedAt, data: <envelope>, files: [{ group, id, at, meta, type, url: 'data:...' }] }`.

## 7. Templates: reusable objects, definition vs instance state
Requires `world()` (in `openWorld()`); a template with `interact` needs `interactions({ ...presets.interactions.nearest })`, with `container` needs
`inventory()`.

A **template** describes one kind of object once: model, collision, interaction, container, sound, animation and the defaults of its saved state. Each
placed one is an **instance**: a world record whose `kind` is the template name, holding only its own state. No inheritance or variants: another look is
another template, `{ ...chest, model: 'iron-chest' }`.

## 8. Define a template: a prefab (a door) used many times
A whole chest (model, collision, lid, goods to the bag, save) as copyable files: recipe 10, "Chests".
`games/<game>/content/templates.js` (add it to `content/index.js`):
```js
export default {
  chest: {
    model: 'chest',  // an asset name (file or generator of an asset pack, the same name pickups and vegetation take); every chest clones one shared prototype
    collide: 'box',  // 'box' = the model's bounds; 'circle' = a cylinder on its base; omitted = does not block
    state: { opened: false },  // instance fields and their defaults, copied onto each record and saved
    interact: { label: rec => rec.opened ? 'Close' : 'Open', op: 'chest.toggle', radius: 2 },  // using it runs the op with { id }
    container: { capacity: 6, items: { berry: 2 } },  // each chest gets a container whose id is the record id; items = starting goods (placed once)
    sound: { use: 'chest' },  // engine.audio.playSfx after a successful use
    animate: (rec, obj, dt) => { obj.children[0].rotation.x = rec.opened ? -1.1 : 0; },  // per-frame look from the record, only while the model exists
  },
};
```
The action itself is an op in main.js (recipes/03-shared-ops.md), so every open is logged and testable:
```js
engine.ops.define('chest.toggle', { run: (e, { id }) => e.world.set(id, { opened: !e.world.get(id).opened }) });
```
`interact` fields: `op` (required), `label` (text, i18n key, or `(rec, engine) => text`), `radius` (default 2.5), `height`, `action`,
`enabled: (rec, engine) => boolean`.

`collide` forms (the same on a plain prop): `'box'` is the model's bounding box, for buildings and crates. `'circle'` is a cylinder on the model's **base**: the
geometry in the lowest fifth of its height above the ground, so a tree gets its trunk and a street lamp its pole, and a crown or an arm blocks nobody. Write the radius
yourself with `collide: { circle: 0.25 }` (model meters: it follows `scale`), still centred on the base; add `occluder: false` when the follow camera may pass it
(recipes/07-camera.md). A bush or a tree whose crown hangs below head height but above that fifth lets a character walk into the leaves: give it a larger `circle`.

## 9. Place instances
In `content/props.js`, an entry with `template` instead of `model` places an instance. It takes a position and a few explicit overrides:
```js
export default [
  { template: 'chest', id: 'chest-home', place: 'home', x: 3, z: 1 },
  { template: 'chest', id: 'chest-cave', place: 'cave', x: 0, z: 2, opened: true, items: { film: 2 }, rot: 1.6 },
];
```
Allowed per instance: `id`, `place` / `x` / `z`, `y` (height above the ground), `rot`, `scale`, `items` (replaces the starting goods) and the
template's **state fields**. Writing a definition field (`model`, `collide`, `interact`...) throws and says to define another template.

**Field descriptions.** Give a state field's range or allowed values in `fields` next to `state`. The default stays only in `state` (a `default` inside `fields` is an error); the type is taken from the state value when left out:
```js fragment
crop:   { model: 'crop', state: { stage: 0, sort: 'wheat' }, fields: { stage: { type: 'int', min: 0, max: 4 }, sort: { values: ['wheat', 'corn'] } } },
turret: { model: 'turret', state: { ammo: 30 }, fields: { ammo: { min: 0, max: 99, desc: 'rounds left' } } },
```
`npm run check` then reports a placement with `stage: 9`, `sort: 'rice'` or a misspelled `stagee` (with the closest name); dev `engine.content.spawn`
throws on the same. `engine.content.fields('crop')` returns the whole table (placement plus state fields, with defaults) in the `core/base/params.js` format; `fields('props')`, `fields('pickups')`, `fields('views')`, `fields('props.grid')` give the engine's own placement
fields, and a kind in `content/rules.js` can declare `fields` too. A state field may not be named `id`, `kind` or `position`.

**Ids.** An entry with state (a template with `state`, `container`, `interact` or `body`, every pickup, every grid item) gets a written id: saves find
its changes by id, and an index id (`<template>:<index>`, `pickup:<item>:<index>`) moves to another entry when one is inserted above it. Without one,
dev warns once per load and names the id to write. Pure decoration may keep its index id. Two entries with the same id in one load throw with the fix;
an authored id may not contain `#` or `/` (those are kept for records made during play and for level nodes). Places computed from the seed (a flat
spot near the river) stay in code and come in through `content.load(data, { places })`.

**Writing the ids, renaming them.** `threedog content ids [-w game]` lists each stateful entry that still relies on its index id with the id it
has now (`-`/`+` lines, dry run); `--write` writes them into the content files. Writing today's id changes nothing for old saves. To give an entry a
readable id later, change it and add the pair to `content/renames.js`: <!-- r18-ignore-line -->
```js
export default { 'chest:3': 'chest-home', 'prop:rock:12': null };  // old id -> new id; null = deleted on purpose
```
Loading a save then moves its changes, removal, owed time and container goods from `chest:3` to `chest-home` (save loaded before or after content),
and drops `prop:rock:12`'s data quietly. `npm run check` errors on a target no entry defines and on a source content still defines; dev warns about an
orphan near an existing id with the exact pair to add.

**Physics props.** `body: { shape: 'box' | 'ball' | 'hull', mass, friction?, restitution?, damping?, angularDamping? }` in a definition makes each
copy a rigid body (needs `rigid()`). The copy rests asleep until something hits it; then the record follows the body, and a save keeps its place, with turn, speed and sleep in the save part `rigid` under the record id (a load puts it back as it was, even mid-fall). A copy nothing has touched stays out of the save.
```js
// content/templates.js
export default { crate: { model: 'crate', body: { shape: 'box', mass: 2 } } };
```

**Grid items and level nodes.** A props entry `{ id: 'bed-home', grid: 'farm', item: 'bed', cell: [4, 4], rotation: 1 }` is the record `grid.place`
would make, as authored data (the grid comes from the content key `grids`, `{ farm: { cell: 1, origin: [0, 0], size: [16, 12] } }`, or
`engine.grids.add`). In a level model, a node tagged `template = 'door'` becomes an instance of that template and one tagged `id = true` a record of kind `levelNode`, with id
`<level file name>/<node name>` (recipe 19).

At runtime (inside an op or a fixed step), `engine.content.spawn(name, at, fields)` places a new instance and returns its record (without `fields.id`
the id is numbered `<template>#<n>`, for example `chest#3`):
```js
engine.ops.define('chest.build', {
  run: (e, { x, z }) => e.content.spawn('chest', { x, z }, { items: { stick: 3 } }).id,
});
```
Instances from `props.js` are initial records (a save stores only their changes); spawned ones are saved whole. Use `engine.world.get(id)`, `set`,
`move`, `remove` and `query({ kind: 'chest' })` as for any record (recipe 16). Removing a record does not remove its container (the game decides what
happens to the goods).

**Things that change over time: `stages`, `canGrow`, `update`.** A placeable that moves through named steps over game time (a crop, a turret warming up, a building under construction, a slow door) is still a template:
```js
// content/templates.js
export default {
  crop: {
    model: 'crop-seed', state: { watered: false },
    stages: [{ name: 'seed', duration: 600 }, { name: 'sprout', duration: 900, scale: 0.6 }, { name: 'ripe', model: 'crop-ripe' }],
    canGrow: rec => rec.watered,  // asked every step, near and far; false holds the stage and blocked time does not count
    interact: { label: 'Water', op: 'crop.water' },  // an interaction is always an op, run with { id }
  },
  turret: {
    model: 'turret', state: { heat: 0 },
    stages: [{ name: 'cold', duration: 5 }, { name: 'armed' }],
    update: (rec, dt, e) => { if (rec.stage === 1) rec.heat = Math.min(1, rec.heat + dt); },  // every fixed step while near
  },
};
```
- `duration` is calendar seconds (`engine.time.now('calendar')`) spent in a stage; only the last stage may leave it out (it stays there). `scale` multiplies the
  instance's scale; `model` is a model name shown from that stage on. Stages are data: content-check validates them with the engine's own rules.
- Each instance gets the state field `stage` (default 0, an int 0..n-1, so a placement may write `{ template: 'crop', stage: 2 }` and
  `content.fields('crop').stage` describes it) and `stageAt`, the clock time it entered. Both are on the world record and saved like any other field.
- Growth runs near and far. A far copy has no model but still grows, and after a load, a time skip or a long walk away it catches up through
  several stages at once. Each change fires `template:stage { id, template, stage, name }`. To jump a stage from an op, write the record:
  `e.world.set(id, { stage: 2, stageAt: e.time.now('calendar') })`.
- `update(rec, dt, engine)` is gameplay on the fixed step (a `world.define` near hook), near only. Write record fields directly or with
  `world.set`; both are saved. A far copy only grows.

**Many placements: split a kind into a folder.** Any content kind may be a folder instead of one file: `content/props/<area>.js`… (by area,
by theme, as you like). The parts are joined in file-name order; in `content/index.js` write `const props = contentParts(import.meta.glob('./props/*.js', { eager: true }));`
(`import { contentParts } from '@threedog/kits/rpg'`). An id must be unique across all parts (the content check names both files). The content check hints at splitting past
about 2000 entries in one file; it also writes `.threedog/content-index.json` (id -> file:line), so `threedog content set/add/remove` opens only the one part it edits. After a hand edit or a rename the next write rebuilds it first, and refuses while a content file does not load.
Add new entries at the end of a part with a written id: an entry without an id gets its position in the joined list, which an insert above it would shift.

## 10. What belongs to the definition, what to the instance
| | Definition (shared, read-only) | Instance (per object, saved) |
|---|---|---|
| Template | model, collide, static, interact, container capacity and starting goods, sound, animate, stages, canGrow, update, state defaults, body | world record: id, kind, position, rot, scale, state fields (`opened`, `stage`, `stageAt`) |
| Container | capacity, maxWeight | the goods in `engine.inventory.of(id)` |
| Item (`inventory.define`) | name, icon, stack, weight, use | count and per-piece `data` (durability, ammo): `add('sword', 1, { data: { durability: 40 } })` |
| Crop / enemy kind (your own table) | grow time, max hp, drops | `plantedAt`, `hp` on the record |

Definitions are frozen when registered (`content/templates.js`, `inventory.define`):
`engine.content.template('chest').state.opened = true` throws `Cannot assign to read only property`: keep the
value on the record (`engine.world.set(id, { opened: true })`). Read a definition with `engine.content.template(name)` or
`engine.inventory.item(id)`. Your own tables of kinds (enemy, crop types) follow the same split: table in content, `kind` plus the changing values on the record. <!-- r18-ignore-line -->

## 11. Point -> thing: what is under the mouse, where is it defined, is it saved
Runtime ops change only the session and its saves; to change the level, edit the content files or level model and reload. To find the entry:
```js
const t = engine.rays.pick(0, 0)?.thing;  // what is in the middle of the screen
// { id: 'chest-home', kind: 'chest', template: 'chest', definedAt: 'content/props.js:14', templateAt: 'content/templates.js:3', fields: { opened: false }, edit: 'defined in content/props.js:14: …' }
engine.world.origin('chest-home');  // the same source info for an id
```
`hit.thing` is on every `engine.rays.pick` / `engine.rays.cast` hit (a batched copy resolves to its original). `engine.dev.inspect(id).thing` and `engine.explain({ op, args: { id } })` say the same. A plain `engine.add` object gets `hit.thing` from the registry (id, `at` = file:line of the add, `saved`, `edit`). A record made during play shows the op and tick that spawned it (`spawned`), a level node its level and node name. Source lines exist in dev and test builds only. From a terminal or MCP: `threedog inspect pixel 480,270` (pixels from the canvas top-left) or the MCP tool `pick { x, y }`.

## 12. When to use a template
Game code keeps the rules (ops, `world.define` / `world.define`, conditions, UI). Something that appears during play is created inside an op with `engine.content.spawn`.

`npm run check` (rule R33) flags only what can break, in examples, templates and `games/*` alike. Warning, with `// runtime: <reason>` as the way to say it is fine (no saves, a new run only): `world.add` (without `{ save: false }`),
`engine.content.spawn` or `npcs.add` (and a pickup is a `world.add`) at module top level or in an `engine:ready` / `level:loaded` / `session:start`
handler, because those are saved whole and the startup code would make a second copy after every load. Error: `world.add(…, { initial: true })`
anywhere, which corrupts what saves compare against. Warning: code that `engine.add`s a `world.view(id)` model or writes its position / rotation / scale (world puts it back every frame).
The fix is a placement in content, or an op; a mesh built in code becomes a model by name (`engine.assets.manifest({ models: { cabin } })`) when you want it as a template.

## 13. A group of things
Several things that belong together (a market stall, a gun nest, a pit lane) stay flat entries around one place; one edit of the place moves the group. Full recipe: `16-world.md` §19.

## 14. Scene: what is in the world, where, who manages it, and what a save keeps (engine.thing)
The engine's outward concepts are **Scene** (what stands in the world and how you interact with it; content packs are its data form), **Assets** (`20-models-assets.md` §10) and **Picture** (`20-models-assets.md`). Ops and world records are its machinery (`03-shared-ops.md`, `16-world.md`).

Every root added with `engine.add` or `engine.scene.add` is registered: an id, where it was added (`main.js:50`, dev builds only), who manages it and how much a save
keeps. World records (template instances, props, pickups, NPCs, level nodes) share the same id space and the same query, so one question works for a
plain three.js mesh and for a template instance alike. Only `engine.add(obj, { id })` gives it a stable id.

## 15. Two doors into one scene: add a mesh the save remembers, or plain scene.add
A scene object comes in either of two ways, and both end up in the same scene:

- **Plain three.js.** Build a mesh or group, `engine.scene.add(obj)` (or `engine.add(obj)`, the same registration). Nothing else is required. This is the right way for anything your code rebuilds
  on every start. Add a stable id when its supported scene overrides must be saved (§20).
- **A template.** Define it in `content/templates.js`, place it in `content/props.js` with an `id`, or create it during play with
  `engine.content.spawn(name, at)`. Use this for declarative instances with shared behavior and content editing. Saving or making multiple copies alone does not require a template; ordinary Three.js objects and separately saved game state remain valid.

The same windmill, both ways. A, plain three.js built on every start: `THREE.md §"Example: a spinning windmill"` (with `engine.add(mill, { id: 'mill' })` for a stable id). B:
```js
// B. template: the definition is data; the model is a name in the asset manifest
// content/templates.js
export default { windmill: { model: 'windmill', collide: 'circle' } };
```
```js
// content/props.js
export default [{ id: 'windmill-hill', template: 'windmill', x: 20, z: -10 }];
```
```js fragment
// main.js: a code-built model registered by name
engine.assets.manifest({ models: { windmill: buildWindmill } });
```
Route B gives an id, a source line (`engine.world.origin('windmill-hill')`), a save record and an editor (F2, §7) write-back; route A is less ceremony and full three.js control.

## 16. What goes in content, what stays three.js
| Put it in content (templates, props, pickups, npcs, containers) | Write it as three.js (`engine.scene.add`, `engine.add(obj, { id })`) |
|---|---|
| Must come back after a load, or the player can change it and the change must be saved | Rebuilt by your code on every start: lights, decoration, effects, bullets |
| Should be editable without a code change (position, state, copies) | Procedural or per-frame: particles, trails, shaders, a spinning blade |
| Many copies of one definition | A one-off with custom geometry or material logic |
| Has a state worth reading with `world.get(id)` | Pure presentation |

R33 flags only calls that would run again after a load and duplicate saved data (§12); `engine.add`, `collision.*`, `rigid.*` are fine at startup.

## 17. Which state a save keeps
Every scene object is one of four tiers, judged in this order (`thing.saved`):

| Tier | When | A save keeps | A save loses |
|---|---|---|---|
| `record` | A world record's model (template instance, props entry, pickup, NPC, level node) | The record's fields and position (world part); the model is rebuilt from its template / present | The model object itself and direct edits to it; change the record instead (`world.set`) |
| `code` | Added by game code with a stable id (`engine.add(obj, { id })`) at setup (before `engine.ready`, or in a `session:start` listener) | Position, rotation, scale, visibility and removal made with `thing.set` / `thing.remove` (`scene` part) | Geometry and material changes, children added later, `userData`, closure state (inside an `onFrame` callback), writes like `mesh.position.x = 3` |
| `session` | No stable id, or added during play | Nothing: it exists only in this session | Everything; it does not come back after a load, and a load or new game removes it from the scene (if added in play) |
| `engine` | Owned by an engine module (water, sky, terrain) | Its module's business | Direct changes (the module rewrites them) |

`mesh.position.x = 3` works but is not saved or undoable; `code` objects keep only transform, visibility and removal (colours and materials are the picture's). To keep something made during play, make it a template and `engine.content.spawn(name, at)` it inside an op: a record is saved whole.

## 18. Give it an id
```js
const windmill = new THREE.Group();  // any Object3D
engine.add(windmill, { id: 'windmill' });  // at setup: thing.set / thing.remove changes to it are saved
engine.add(new THREE.Group());  // effects need no id: obj#7, this session only
engine.thing('windmill');
// { id: 'windmill', kind: 'Group', owner: 'game', at: 'main.js:50', phase: 'setup', saved: 'code',
//   keeps: ['position, rotation, scale, visibility and removal made with thing.set / thing.remove (scene save part)'],
//   loses: ['geometry and material changes', 'children added later', 'userData', ...], edit: 'added by code at main.js:50 (id ...)' }
engine.thing('windmill').object;  // the live Object3D (not enumerable, so the result stays JSON-able)
engine.rays.pick(0, 0)?.thing;  // any child resolves to its registered root
```
- The id is `{ id }`, else a session id `obj#n` (session tier: never saved). `obj.name` is not an id (GLB roots are all called `Scene`): it only helps `engine.thing(name)` find the object. An id is a non-empty string without `#`,
  unique across `engine.add` objects and world records: a clash throws (`thing-id`) from either side (`engine.add` or `world.add`) and says which one holds it.
- With several objects in one call (`engine.add(a, b)`) pass no id.
- `engine.thing(id | name | obj)` throws with the closest id when nothing matches. `engine.dev.inspect(id)` takes the same ids.
- `describe().scene` gives counts only: `{ game, code, session, world, engine, unsaved, conflicts, orphans }`. Objects of engine modules (particles,
  physics bodies, nav helpers, hlod, grid tiles, the level root, streamed objects) are counted under `engine` and never listed as the game's; `world` and
  `engine` count only what is in the scene now.
- `engine.remove(obj)` forgets the object in the registry too.

## 19. Change it: thing.set / thing.remove (ops, undoable)
```js
const args = { id: 'windmill', position: [5, 0, 2], rotation: 1.2 };  // rotation: a number is yaw, or [x, y, z]; scale: a number or [x, y, z]
const r = engine.ops.run('thing.set', args);
engine.ops.undo('thing.set', args, r.value);  // back where it was
const gone = engine.ops.run('thing.remove', { id: 'windmill' });  // detached and kept: undo puts it back
engine.ops.undo('thing.remove', { id: 'windmill' }, gone.value);
```
- A world record id turns into `world.set` / `world.move` (`rot` / `scale` are template instance fields) and `world.remove`; the model follows. `visible` is refused for a record (`recordVisible`): hide its model with `present({ show })` and a field.
- A `code` object gets its new values written and recorded as an override; a `session` object only changes in this session.
- Objects of engine modules are refused (`engineOwned`).

## 20. Saves: the `scene` part (version 1)
`{ set: { windmill: { position: [5, 0, 2] } }, removed: ['old-fence'] }`, only for `code` objects. A load first undoes the current overrides (a new game applies an empty part, so everything goes back to what the code built), then applies the save. An id the save names but no object has yet waits: the override applies the moment `engine.add(obj, { id })` runs. One that never comes is an orphan: kept in the save, listed in `describe().scene.orphans` and warned once (`thing-orphan`).

## 21. Moving from three.js to a template
Register its builder as a model (`assets.manifest({ models: { windmill: buildWindmill } })`), write a template, add a placement with an id, delete the `engine.add` line.

## 22. Verify and dev checks
`threedog check` flags the startup calls above; `engine.world.origin(id)` and `engine.rays.pick(x, y).thing` say where a record came from (`04-content-save.md` §11); `engine.world.query({ kind: 'windmill' })` lists the records a save would hold.
- `engine.add(obj, { save: true })` for an object that cannot be saved (no id, or during play) warns at once (`thing-unsaved`); objects added inside an op are listed by `saves.save()` and in `describe().scene.unsaved`.
- `engine.add` of a world model throws (`thing-owned`): world adds, places and tears down its models.
- Code that moves a `positionFrom: 'record'` world model outside its present `update` is warned once and listed in `describe().scene.conflicts`.
- Dev builds take a short stack for `at`, at most 2000 per session (`describe().scene.atCapped` after that).
