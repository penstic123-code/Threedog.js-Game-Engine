# Items, pickups, shops, quests, objective markers

> **Covers:** items, pickups, the inventory, equipping (slots, use only when worn), a chest in the level (model, collision, lid, goods, save), single pieces, containers and shelves; gold as an item, buying and selling as two ops, a gold counter, saving; quests as data or code, progress, objective markers.
> **Use when:** things the player picks up, carries, equips, uses or stores; an openable chest. Or: a shop, a trader, a currency. Or: goals the player follows and checks off.
> **Shortest:** items as data in `content/items.js` and `content/pickups.js` (§1). Or: a thing pressed with E that only counts (no bag): a template whose `interact` runs an op (first section). Or: `gold: { name: 'Gold', stack: 99999 }` in the items content. Or: a quest entry in content data with `quests()` installed (§11).
> **Sections:** Pick and count: take or mine · Items and pickups · 1 Write data (recommended) · 2 In code (dynamic drops, custom models, · Single pieces: unique items with their · Limits: a backpack with a weight · Using and dropping (ops) · The inventory window (UI part `inventory`) · Chests / corpses / shelves (multiple · 3 Verify · 4 Shop and gold: buy, sell / · 5 Where to keep gold (pick one) · 6 Data · 7 Buy, sell / consign (two ops · 8 Gold HUD · 9 Saving · 10 Adding quests (with HUD objective markers) · 11 Write data (recommended) · 12 In code (complex conditions, or when · 13 Verify · Reading and moving progress from code

## Pick and count: take or mine a thing when the player is near it (an `interact` part), no bag
Shells, flowers, letters: things the player takes and a number goes up. `interactions()`, `hud()` and a key (`createEngine({ bindings: presets.bindings.interact })`: E) are enough. A thing placed in the level is a template with an `interact` (recipe 04 §8), placed in `content/props.js` with an id per spot; the press runs an op:
```js fragment
const shellsHud = engine.hud.add({ kind: 'counter', id: 'shells', label: 'Shells', value: 0, max: 4 });  // at setup, not on session:start
engine.onFrame(() => shellsHud.set({ value: engine.vars.get('shells') ?? 0 }));  // derive the display after pickups, loads and new games
engine.ops.define('shell.take', {
  can: (e, { id }) => e.world.get(id)?.kind === 'shell' || 'missingShell',
  run: (e, { id }) => {
    e.world.remove(id);  // an authored record stays removed after a load
    e.vars.change('shells', 1); e.audio.playSfx('pick');
  },
});
// content/templates.js: shell: { model: 'shell', interact: { label: 'Pick up', op: 'shell.take' } }
// content/props.js: { id: 'shell-0', template: 'shell', x: 3, z: -2 }, one entry per spot (a loop in the file is fine)
```
The interact part checks reach before invoking the op; the op also rejects a removed or wrong-kind record. If another caller may invoke it directly, enforce that caller's reach rules too. The total is yours: keep it in `engine.vars` and show it with a `hud.add({ kind: 'counter' })` handle's `set()`. A thing made during play (a drop) is a `world.define(kind, { present, parts: { interact: { once: true, onUse } } })` kind plus a `world.add` inside an op: `once` marks the record `interact.spent` after a use (`onUse` returning `{ ok: false }` leaves it; an async `onUse` is judged when it settles, and a throw leaves it too), `present.show: rec => !rec.interact?.spent` makes the model vanish. Never write `world.add(…, { initial: true })` in game code (check errors: authored records come only from content).

| Use | When |
|---|---|
| a record with `parts: { interact: { once, onUse } }` | a thing you already have, a number on screen, nothing to carry or spend |
| `world.add({ kind: 'pickup', pickup })` (below) | it goes in a bag, respawns, is taken by walking into it (`auto`), is laid out in `content/`, or a net host must decide who got it |

## Items and pickups: coins and loot on the ground
Modules: `inventory()` (window = UI part `inventory`; open key is the game's: `presets.bindings.inventory` is I / gamepad Y, `inventory: []` none) + `pickups()` (needs `world()`, which `openWorld()` includes) + `interactions({ ...presets.interactions.nearest })` (walk up, press E). Picked-up / regrow state is world data, saved with the game.

**Every actor has its own bag**: the container whose id is the actor's id (`inventory.of(actor)`): `'player'` for the local user, a net peer's actor id on the host, an NPC's id. `inventory.of()` with no argument is the local player's bag (the local player can change, so do not keep what it returns across that). Whoever takes a pickup gets it in their bag; inside an op use `inventory.of(ctx.actor)`, never a fixed `'player'`. A pickup can instead give an instant effect (`give: (e, { actor }) => ...`), no inventory needed.

### Use an existing inventory of item counts

Enable state and gameplay. Bind once before loading, on an empty container.

```js fragment
import { inventory } from '@threedog/kits/rpg';
engine.use(inventory());
const state = { bag: { herb: 2, fish: 0 } };
engine.saves.define('round', { state, atomic: true });
const bag = engine.inventory.of('player', { counts: () => state.bag });
engine.ops.define('herb.gather', { run: () => bag.change('herb', 1) });
```

The getter follows replaced records. Each bag needs its own extensible plain object of writable non-negative safe integers. Zero means empty. Omit `items`. Migrate existing saved entries first. Use a regular container for per-piece data. The atomic game part owns saves and rollback. Direct edits bypass limits, events, UI and incremental sync. Replicate quantities only once.

## 1. Write data (recommended)
`games/<game>/content/items.js`:
```js
// Items: id -> name, icon, description. stack = how many fit in one slot (default 99; more spill into further slots), weight (optional), color = color when dropped on the ground
export default {
  mushroom: { name: 'Mushroom', icon: '🍄', desc: 'Found in the woods', color: 0xc0504d },
  coin: { name: 'Coin', icon: '🪙', stack: 99999 },  // currency: one slot however much you carry; full buying/selling in recipe 10
};
export const startItems = { coin: 3 };  // what the inventory holds at the start (optional)
```
`content/pickups.js` (a list):
```js
export default [
  { item: 'mushroom', place: 'home', x: 8, z: 3, respawn: 120 },  // respawn: after how many calendar seconds it grows back (omitted = never again)
  { item: 'coin', x: 40, z: -12, count: 5, auto: true },  // without place it is a world coordinate; count = how many at once; auto = taken by walking into it
  { item: 'sword', x: 12, z: 4, data: { durability: 60 } },  // data = this piece's own data (see "Single pieces"); radius = reach in meters (default 2)
];
```
Remember to `import items, { startItems } from './items.js'` and `import pickups from './pickups.js'` in `content/index.js` and put them in the exported object.

**Data and stable ids**: each pickup is a `kind: 'pickup'` record in `engine.world`; its model exists only near the player. Write an `id`; without one it is `pickup:<item>:<index>`, which moves when an entry is inserted above it (recipe 04, "Ids"). The record carries the part field `pickup: { give, count, respawn, auto, radius }`. A picked-up record is removed; one with `respawn` stays with `pickup.gone: true` and a saved timer `<id>/respawn` (calendar seconds), has no model while waiting and returns to the ground at its full `count` when the timer is up (also when far away, and after a save, a load or `time.skip`). Content pickups are initial data, like props (recipe 16 §4). `engine.world.remove(id)` deletes one directly.

## 2. In code (dynamic drops, custom models, instant effects)
An item that a content file names (`pickups.js`, a dialogue's `give`) is written in `content/items.js`: `inventory.define` in code runs, but `threedog check` does not read it and reports the item as missing. Use `inventory.define` for items only code creates.
```js fragment
engine.inventory.define('gem', { name: 'Gem', icon: '💎', color: 0x66ccff });  // shape: model: 'gemModel' (an asset name on the record), else an asset named 'pickup:gem' / 'pickup', else a gray box (a kind of your own, world.define, draws itself)
const gem = engine.world.add({ kind: 'pickup', position: engine.players.local.character.position, pickup: { give: 'gem', count: 1 } });  // returns a handle; gem.remove() deletes data and model together
// id: 'gem-1' writes a stable id (adding the same id twice throws)
engine.inventory.of().change('coin', 2);  // the local bag (inside an op: `of(ctx.actor)`); { ok: true, key: 'coin', added: 2 }, or { ok: false, code: 'full' } if none fit
engine.world.add({ kind: 'pickup', position: [8, 0, 2], pickup: { give: 'ammo', count: 30, auto: true, radius: 1.2 } });  // taken on touch by whoever touches it (pickups.takers), no key, no prompt
engine.world.define('medkit', { present: () => medkitMesh(), parts: { pickup: { give: (e, { actor }) => e.ops.run('hp.heal', { n: 25 }, { actor }) } } });  // a function cannot be saved: it lives in the kind
engine.world.add({ kind: 'medkit', position: p, name: 'Medkit', pickup: { auto: true } });  // instant effect, no inventory needed; the prompt of a key pickup of your own kind comes with the interact part
engine.events.on('pickup:take', ({ actor, x, z }) => engine.has('particles') && engine.gfx.particles.emit('dust', { x, y: engine.ground.height(x, z), z }, { count: 10 }));  // also item:add / item:remove (with container, actor) / item:use
```
> **Toast note:** When the local player picks up an item pickup, `pickups()` calls `inventory.of(actor).change(...)` without `silent`, so the engine automatically shows an `inventory.got` toast (or `inventory.full` when full). Pickup items themselves have no `silent` option. If you also emit a toast in a `pickup:take` listener, players will see double toasts—either rely on the default toast, or call `inventory.of(actor).change(item, n, { silent: true })` in a custom `give` function / code grant.
The default reach is `pickups({ radius: 2 })`; each pickup can set its own `radius`. Reach is a sphere around the pickup, so a coin on a ledge less than `radius` above the player is taken from under it: give it a smaller `radius`. Taking one is the op `pickup.take { id }` (net: `'peer'`): the
interact key, auto pickups, a net client's press (sent to the host, which puts the item into that peer's bag) and tests all run it as `ctx.actor`.
A give function is not saved data: code that spawns one spawns it again on load (content and setup code do); a runtime drop gives an item id.

## Single pieces: unique items with their own data (`setData`): durability, upgrade level, affix rolls, ammo, freshness
An item can carry its own data (a plain object). Pieces with different data never mix; stackable pieces with equal data share an entry; a `stack: 1`
item with data is one entry per piece.
Each entry has a **key**: the item id for plain items (`'arrow'`), `'<item>#<n>'` for pieces with data (`'sword#3'`). Every call that takes an item
also takes a key.
```js
const I = engine.inventory;
I.define('sword', { name: 'Sword', stack: 1 });
const { key } = I.of().change('sword', 1, { data: { durability: 80, level: 3 } });  // 'sword#7' (change returns { ok: false, code: 'full' } when it does not fit)
// change it inside an op or fixed step (data objects are frozen: always pass a new one; the key stays the same)
const s = I.of().get(key); I.of().setData(key, { ...s.data, durability: s.data.durability - 1 });
I.of('chest-1', { capacity: 8 });
I.transfer('player', 'chest-1', key);  // exactly this sword; it keeps its data and key
I.of('chest-1').change(key, -1);  // exactly this one; I.of().change('sword', -1) takes plain ones first, then the oldest
I.define('tomato', { name: 'Tomato' });
const t = I.of().change('tomato', 5, { data: { quality: 2 } });  // stackable: equal data joins the same entry
I.of().setData(t.key, { quality: 1 }, 2);  // only 2 of that stack change: they split off under a new key (returned)
```
Data and keys are saved with the container. Which piece a player means is chosen by key (a click on a row of `list()`), so ops take `item` as an id or a key.

## Limits: a backpack with a weight limit (all optional, none by default)
`inventory({ capacity, maxWeight })` for the player (`engine.inventory`) and `inventory.of(id, { capacity, maxWeight })` for others:
`capacity` = slots (an entry uses `ceil(count / stack)`), `maxWeight` = sum of item `weight` × count.

## Using and dropping (ops)
```js
I.define('potion', { name: 'Potion', consume: true, use: (e, { actor, key, data }) => heal(actor, 30), canUse: (e, { actor }) => hp(actor) < 100 || 'full' });
engine.ops.run('inventory.use', { item: 'potion' });  // runs canUse / use; consume removes one first; emits item:use
engine.ops.run('inventory.drop', { item: 'sword#7' });  // a pickup at the actor's feet, keeps its data
```
Both act on `ctx.actor`'s container (`'player'` by default).

**Replace an item when the bag is full**: `inventory.trade` takes A and gives B as one all-or-nothing step (it checks that B fits once A is gone), and
can be undone.
```js fragment
const r = engine.ops.run('inventory.trade', { take: 'rusty_key', give: 'gold_key' });  // also takeN / giveN; take may be an entry key ('sword#3')
if (!r.ok) say(r.code);  // 'notEnough' (A missing) | 'full' (B does not fit even after A leaves)
engine.ops.undo('inventory.trade', { take: 'rusty_key', give: 'gold_key' }, r.value);  // gives A back (with its data), takes B away
engine.inventory.of().trade('rusty_key', 'gold_key');  // the same from code; a container has .trade() too
```
**Why a pickup failed**: a pickup that does not fit fails `interaction.use` with code `full` (the item stays on the ground):
`const r = engine.ops.run('interaction.use'); if (!r.ok) say(r.code);   // 'full'`.

## Equip: pick up, equip, use
There is no equipment module: what is worn is one saved value per slot in `engine.vars` (`equip.hand`), and the bag keeps the goods (equipping removes nothing). The item says what `use` does and refuses it while it is not worn (`canUse` returns `true` or a code); one op equips, one unequips; a pickup in `content/pickups.js` puts the item in the bag.
<!-- copy equip -->
```js
// content/items.js
export default {
  lamp: { name: 'Lamp', icon: '🪔', stack: 1,
    canUse: e => e.vars.get('equip.hand') === 'lamp' || 'notEquipped',   // true, or a code that explains the refusal
    use: e => { e.vars.set('lamp.lit', !e.vars.get('lamp.lit')); } },   // inventory.use runs this: the lamp toggles lit / unlit
};
```
<!-- copy equip -->
```js
// content/pickups.js
export default [{ id: 'path-lamp', item: 'lamp', x: 0, z: 3 }];   // E near it puts the lamp in the bag
```
<!-- copy equip -->
```js
// content/index.js
import items from './items.js';
import pickups from './pickups.js';
export default { items, pickups };
```
<!-- copy equip -->
```js
// game/gear.js
const SLOT = { lamp: 'hand' };   // item -> the slot it goes in
export function createGear(engine) {
  engine.ops.define('gear.equip', { run: (e, { item }, ctx) => {
    if (!SLOT[item]) return { ok: false, code: 'notGear' };
    if (!e.inventory.of(ctx.actor).count(item)) return { ok: false, code: 'notCarried' };
    e.vars.set(`equip.${SLOT[item]}`, item);   // replaces what the slot held
  } });
  engine.ops.define('gear.unequip', { run: (e, { slot }) => { e.vars.set(`equip.${slot}`, null); } });
  // an item that leaves the bag (dropped, sold, traded) leaves its slot too
  engine.events.on('item:remove', ({ id }) => {
    const slot = SLOT[id];
    if (slot && engine.vars.get(`equip.${slot}`) === id && !engine.inventory.of().count(id)) engine.vars.set(`equip.${slot}`, null);
  });
}
```
`main.js` imports and calls `createGear(engine)` before `engine.start()`, and needs `inventory()`, `pickups()` and `interactions({ ...presets.interactions.nearest })` in `engine.use` and `engine.content.load(data)`. Buttons or keys run `engine.ops.run('gear.equip', { item: 'lamp' })` and `engine.ops.run('inventory.use', { item: 'lamp' })`; a damage or speed rule reads `engine.vars.get('equip.hand')`. A test: <!-- r18-ignore-line -->
```js fragment
engine.ops.run('inventory.use', { item: 'lamp' });  // { ok: false, code: 'notEquipped' } until equipped
engine.ops.run('gear.equip', { item: 'lamp' });
engine.ops.run('inventory.use', { item: 'lamp' });  // lit now: engine.vars.get('lamp.lit') === true; a save keeps the slot, the bag and the lamp state
```

## The inventory window (UI part `inventory`)
`inventory({ pauseGame: true })` freezes gameplay (`engine.time.freeze`) while it is open; default `false`; runtime: `engine.inventory.pauseGame = true`. The window is a UI part (recipe 11): the engine opens and closes it (the bound `inventory` key, Esc, input lock); the part only draws `{ title, hint, items: list(), capacity, used, weight, maxWeight }`.
```js
engine.ui.set('inventory', false);  // no window at all (the key does nothing, no DOM)
engine.ui.set('inventory', { drop: true });  // default window plus a Drop button per row (Use appears for items with use)
engine.ui.set('inventory', (engine) => {  // your own: grid, drag and drop, anything; buttons run ops with an entry's key
  const el = document.createElement('div'); engine.ui.root.appendChild(el);
  el.onclick = ev => { const key = ev.target.dataset.key; if (key) engine.ops.run('inventory.use', { item: key }); };
  const draw = d => { el.innerHTML = d.items.map(i => `<button data-key="${i.key}">${i.def.name} ×${i.count}</button>`).join(''); };
  return { show: d => { el.hidden = false; draw(d); }, update: draw, hide: () => { el.hidden = true; }, dispose: () => el.remove() };
});
engine.ui.open('inventory'); engine.ui.close('inventory');  // open / close from code
```
The shape of an item on the ground is a model name from an asset pack, built through the same path as content props (recipe 20 §1): the item's `model`,
else a model named `pickup:<item id>`, else one named `pickup`, else a neutral gray box. A generator that returns bare geometry is drawn with
`engine.pickups.material` in the item's own `color`.
```js
engine.use(world(), pickups({ color: 0xd8c070, size: 0.3, lift: 0.5 }));  // default color, placeholder box, height above the ground
engine.pickups.material = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.3 });  // metal is 1, not in between (Filament "Metallic"); roughness from the reference; swaps every box and geometry-only model; used as given
```
An item with its own `color`, or a vertex-colored geometry, draws with a copy of that material carrying the color. For one object of the game's own pass `{ mesh }` (not saved: after loading it falls back to the item's model). Content effect words: `{ give: { coin: 2 } }`, `{ take: { mushroom: 3 } }`; conditions: `{ has: { mushroom: 3 } }`, `{ lacks: { coin: 1 } }`.

## Chests: open a chest in the level; corpses and shelves (multiple containers)
**A chest in the level** (a model you can see, a lid that opens, goods that go to the bag once, saved): a template with a `container` and an `interact` (recipe 04 §8-9 has the template fields), a model in `assets.js`, a placement in `content/props.js`, and one op that moves the goods. Items it holds are defined in `content/items.js` (`gem` below).
<!-- copy chest -->
```js
// assets.js
import { THREE } from 'threedog';
const wood = new THREE.MeshStandardMaterial({ color: 0x8a5a2b });
const chest = () => {
  const lid = new THREE.Mesh(new THREE.BoxGeometry(1, 0.2, 0.7).translate(0, 0, 0.35), wood);   // hinge on its back edge
  lid.position.set(0, 0.6, -0.35);
  const body = new THREE.Mesh(new THREE.BoxGeometry(1, 0.6, 0.7).translate(0, 0.3, 0), wood);
  return new THREE.Group().add(lid, body);   // children[0] is the lid: the template's animate turns it
};
export default [{ name: 'chests', models: { chest } }];
```
<!-- copy chest -->
```js
// content/items.js
export default { gem: { name: 'Gem', icon: '💎' } };
```
<!-- copy chest -->
```js
// content/templates.js
export default {
  chest: {
    model: 'chest', collide: 'box',   // blocks the player: the model's bounds
    state: { opened: false },   // saved with the record
    interact: { label: rec => rec.opened ? 'Empty' : 'Open', op: 'chest.open', radius: 2 },   // E runs the op with { id }
    container: { capacity: 6, items: { gem: 2 } },   // the container's id is the record id; the goods are placed once, and a save wins after that
    animate: (rec, obj) => { obj.children[0].rotation.x = rec.opened ? -1.1 : 0; },   // the lid follows the record: right after a load too
  },
};
```
<!-- copy chest -->
```js
// content/props.js
export default [{ id: 'chest-home', template: 'chest', x: 3, z: 1 }];
```
<!-- copy chest -->
```js
// content/index.js
import items from './items.js';
import templates from './templates.js';
import props from './props.js';
export default { items, templates, props };
```
<!-- copy chest -->
```js
// game/chest.js
export function createChest(engine) {
  engine.ops.define('chest.open', { run: (e, { id }, ctx) => {
    if (e.world.get(id)?.opened) return { ok: false, code: 'empty' };
    const box = e.inventory.of(id);
    for (const it of box.list()) e.inventory.transfer(box, ctx.actor, it.key, it.count);   // moves fewer when the bag is full: the rest stays in the chest
    if (!box.list().length) e.world.set(id, { opened: true });
  } });
}
```
In `main.js`: `import { createChest } from './game/chest.js'`, `createChest(engine)` before `engine.start()`, `engine.use(world(), colliders(), inventory(), interactions({ ...presets.interactions.nearest }))`, `engine.assets.manifest(assets)` and `engine.content.load(data)`. Check it: `engine.ops.run('chest.open', { id: 'chest-home' })` then `engine.inventory.of().count('gem')` is 2 and a second run answers `empty`; after save and load the record is still `opened`, the lid still open, the goods are not given again. <!-- r18-ignore-line -->

**Other containers** (corpses, shelves, ammo boxes, a chest made during play): the methods below.
The player inventory is one container. Chests, corpses, shelves and ammo boxes use `inventory.of(id, { capacity })` (gets or creates; same id, same one) with the inventory's methods plus `room(id)` and `on('add' | 'remove', fn)`.
```js
const I = engine.inventory;
const chest = I.of('chest-1', { capacity: 8 });
chest.change('bandage', 2);  // { ok: false, code: 'full' } if none fit; if part fits, that part goes in and `added` says how many
I.transfer(chest, 'player', 'bandage', 1);  // a container or a container id both work; returns how many were actually moved (fewer / 0 if the inventory is full)
I.transfer('player', chest, 'coin', 5);  // shelves and money boxes work the same way
chest.on('remove', ({ id, count, actor }) => console.log(actor, 'took', id, count));  // every container emits item:add / item:remove with { container, actor, id, key, count, total }
```
- **Relation to world**: a container id can be a world record's id (`'prop:chest:3'`, a zombie's id). Containers do not depend on models: a far chest has no model but its contents exist and are saved (non-empty ones and those given initial goods). Loading creates containers first; a later `container(id, { capacity })` just fills in the slot count.
- **Deleting a world record does not delete its container automatically** (whether to keep a searched corpse is up to the game). To clear both:
  `engine.events.on('world:remove', ({ id }) => I.removeContainer(id))`.
- **Pre-filled contents**: goods are placed only the **first** time; on load the save wins, and a searched-empty container is not refilled. Write
  `content/containers.js` (`export default { 'chest-1': { capacity: 8, items: { bandage: 2 } } }`, exported from `content/index.js`), or in code
  `I.of('chest-1', { capacity: 8, items: { bandage: 2 } })`. Don't fill with `of(id).change(..., 1)` at startup: a container with nothing in it is
  not saved, so after a refresh it would be treated as new and filled again.
- **UI**: only the player window is built in; for a chest draw `chest.list()` yourself and run `engine.ops.run('inventory.transfer', { from: 'chest-1', to: 'player', item: entry.key })` on click.
- Non-empty containers appear in `describe()` under `inventory.containers`.

## 3. Verify
- `npm run check`: an undefined item id in pickups or a missing place name is an error. After `npm run map`, GAMEMAP.md has the item table and the pickup count.
- Find the pickups on the ground, found even when far: `engine.world.query({ where: r => r.pickup?.give === 'berry' && !r.pickup.gone })`; a quest step with `target: { nearest: 'berry' }` points at the nearest.
- `describe()`: `inventory.items` (key -> count, or `{ count, data }` for pieces with data), `inventory.slots`; items still on the ground appear in
  `nearby` with `kind: 'pickup'` and `id`.
- In tests: `engine.players.local.character.placeAt({ x, z })` next to the item, `engine.dev.step(0.2)`, `engine.ops.run('interaction.use')` (no id = nearest), then `engine.inventory.of().count(id)`. Auto pickups need only the step with the player inside the radius.

## 4. Shop and gold: buy, sell / consign, gold HUD, saving
Needs `inventory()` + `dialogue()` + `content()` (gold HUD: `hud()`). There is no shop module: gold is an item, a shelf a container, buying and selling two small ops run by dialogue choices (or your own window).

## 5. Where to keep gold (pick one)
| Form | Fits | Trade-off |
|---|---|---|
| **A. An item `gold` (recommended)** | Most games | `has / take / give` in content work directly; dialogue choice `if`, quest rewards, pickups and chests all understand it; saved with the inventory; **write `stack: 99999`** so it stays in one slot (by default 99 per slot; more spill into further slots, which only matters when the bag has a `capacity`) |
| B. A counter in `engine.vars` | Very large amounts, no slot wanted, must not be stolen / dropped | `vars.change('gold', 50)` adds, `(vars.get('gold') ?? 0)` reads, saved with the game; the content `counter` condition can check "enough?", but the content `bump` effect only does +1, so charge money inside an op (`vars.change('gold', -5)` in its `run`); it cannot be `transfer`red and does not appear in the inventory window |

The rest is written for A.

## 6. Data
`content/items.js`:
```js
export default {
  gold: { name: 'Gold', icon: '🪙', stack: 99999 },  // currency: one slot however much
  medkit: { name: 'Medkit', price: 5 },  // price: read by the shop ops below
};
export const startItems = { gold: 12 };
```
`content/containers.js` (the shelf. `items` is the initial stock, placed only the first time; a shelf that was emptied by looting / selling stays
empty after loading, see recipe 10):
```js
export default { 'shop-trader': { capacity: 6, items: { medkit: 3 } } };
```
Import it in `content/index.js` and put it in the exported object (`containers`).

## 7. Buy, sell / consign (two ops + dialogue choices)
Buying and selling are things the player decides to do, so they are ops (`recipes/03-shared-ops.md`): define them once in `main.js`, and every caller
(dialogue choice, a shop window button, the dev bridge, a test) runs the same `can` / `run`. A trade is one whole step, so both are `atomic: true` (recipe 03 section 12): `run` frees room
first, and when the other side cannot take its part it returns `{ ok: false, code }` and the engine puts the bag and the shelf back. **Buy** needs stock on the shelf and the money.
**Consign**: the player puts something on the shelf, and the shelf pays when it accepts it.
```js
// main.js (after engine.use(...inventory()...))
const price = (e, item) => e.inventory.item(item).price ?? 1;
const payout = (e, item) => Math.max(1, Math.floor(price(e, item) * 0.6));  // add and remove take 1 or more, never 0
engine.ops.define('shop.buy', {
  atomic: true,
  args: { shop: 'string', item: 'string' },
  can(e, { shop, item }, ctx) {
    if (!e.inventory.of(shop).has(item)) return 'soldOut';
    if (!e.inventory.of(ctx.actor).has('gold', price(e, item))) return 'noMoney';
    return true;
  },
  run(e, { shop, item }, ctx) {
    e.inventory.of(ctx.actor).change('gold', -price(e, item));  // first: the last coins free their slot for the goods
    return e.inventory.transfer(shop, ctx.actor, item, 1) || { ok: false, code: 'bagFull' };
  },
  reasons: { soldOut: 'Shelf is empty', noMoney: 'Not enough gold', bagFull: 'No room in the bag' },
});
engine.ops.define('shop.sell', {
  atomic: true,
  args: { shop: 'string', item: 'string' },
  can(e, { shop, item }, ctx) {
    if (!e.inventory.of(ctx.actor).has(item)) return 'notInBag';
    return e.inventory.of(shop).room(item) > 0 || 'shelfFull';
  },
  run(e, { shop, item }, ctx) {
    const bag = e.inventory.of(ctx.actor), pay = payout(e, item);
    e.inventory.transfer(ctx.actor, shop, item, 1);  // first: the last piece frees its slot for the gold
    if (bag.room('gold') < pay) return { ok: false, code: 'bagFull' };
    bag.change('gold', pay, { silent: true });
    return 1;
  },
  reasons: { notInBag: 'Nothing to sell', shelfFull: 'The shelf is full', bagFull: 'No room for the gold' },
});
```
In the dialogue, `if: { can: [...] }` shows a choice only when `can` passes, and `do: { op: [...] }` runs it. `bagFull` comes back from `run`
(`r.code`), not `can`: it is only known once the goods have moved:
```js
// content/dialogues.js
const buyKit = ['shop.buy', { shop: 'shop-trader', item: 'medkit' }];
const sellKit = ['shop.sell', { shop: 'shop-trader', item: 'medkit' }];
export default {
  trader: {
    speaker: 'Trader',
    nodes: {
      start: {
        text: 'What do you need?',
        choices: [
          { text: 'Buy a medkit (5 gold)', next: 'start', if: { can: buyKit }, do: { op: buyKit } },
          { text: 'Sell a medkit (3 gold)', next: 'start', if: { can: sellKit }, do: { op: sellKit } },
          { text: 'Bye', next: 'end' },
        ],
      },
    },
  },
};
```
- The shelf id (`'shop-trader'`) is any string; shelf contents are saved. A shop window is your own UI from `shelf.list()`; buttons call `engine.ops.run('shop.buy', { shop, item })` and grey out with `engine.ops.can(...)`.
- Prices live on the item (`price` in items.js above), read with `e.inventory.item('medkit').price`; an item without one costs 1 here. A price is a whole number of 1 or more.
- Items with data (a used sword, recipe 10): pass the entry key as `item` (`'sword#3'`, from `shelf.list()[i].key`); `transfer` moves exactly that piece, and `e.inventory.of(shop).get(item)` reads its data for a price (`def.price * data.durability / 100`).
- Show a failure reason through your own i18n string (`e.i18n.t('shop.' + r.code)`); the engine shows nothing.
- `threedog op` lists what can be bought right now if you add `offers` (see recipe 03); `threedog op shop.buy shop=shop-trader item=medkit`
  buys from the terminal.

## 8. Gold HUD
`hud.add` once at boot, then the handle's `set()` (cheap every frame, the DOM is left alone when nothing changed):
```js
const goldHud = engine.hud.add({ kind: 'counter', id: 'gold', icon: '🪙', label: 'Gold' });
engine.onFrame(() => goldHud.set({ value: engine.inventory.of().count('gold') }));
```
Refreshing every frame follows a loaded save; no listener needed.

## 9. Saving
The inventory (gold included) and every container with contents are saved automatically; a sold-out shelf is remembered (`{}`) and not restocked on load.

## 10. Adding quests (with HUD objective markers)
Modules: `quests()` (log; the game binds its `quests` action: `presets.bindings.quests` is J / gamepad Select, `quests: []` none) and `hud()` for markers; neither is in openWorld: `engine.use(openWorld({ camera: 'follow', ...}), quests(), hud())`.
A quest is a list of steps completed in order, each with one completion condition (or parallel goals), checked every half second; it may also fail. A step `target` gets a marker with distance, and an edge arrow off-screen.

## 11. Write data (recommended)
`games/<game>/content/quests.js`:
```js
export default {
  'restore-power': {
    title: 'Restore power',
    desc: 'The engineer needs three fuses to restart the relay.',
    startOn: 'engine:ready',  // the event that starts it automatically (or use { startQuest: 'restore-power' } in a dialogue)
    steps: [
      { id: 'talk', text: 'Talk to the engineer', done: { flag: 'metEngineer' }, target: { npc: 'engineer' } },  // the marker follows the NPC
      { id: 'gather', text: 'Find 3 fuses', done: { has: { fuse: 3 } }, target: 'storage' },  // a place name
      { id: 'return', text: 'Fit them at the relay', done: { flag: 'relayOn' }, target: { place: 'home', x: 0, z: 3 } },
    ],
    reward: [{ take: { fuse: 3 } }, { give: { coin: 5 } }, { toast: 'Power restored!' }],
  },
};
```
`target` forms: a place name (its coordinates come from `content/places.js`, `engine.content.load(data, { places })` or a level marker, recipe 01), `{ place, x, z }`, `{ x, z }` (world coordinates; any of these may add `floor` / `y` for a storey on multi-layer ground,
as in props), `{ npc: 'id in npcs.js' }`, `{ nearest: 'itemId' }` (the closest not-yet-picked-up pickup of that kind to the player; hidden
automatically once picked up).
In code `target` may be a function `() => target or null` (every frame).
Give every step (and parallel part) a stable `id`: saves store progress by it, so reordering steps after release moves nobody's progress (without ids the position is the id). A save naming a step id the quest no longer has restarts that quest from step 1, with a dev warning (`quest-step`).
Conditions use the condition words (flag has counter...); to count, `engine.vars.change('name')` in code and `{ counter: { name: 3 } }`.
To test another quest's progress (a dialogue choice `if`, a step `done`, a trigger): `{ questActive: id }`, `{ questDone: id }`, `{ questFailed: id }` (read from `engine.quests.state(id)`; false for a quest not started).

### Parallel goals, optional goals, failing
Not every quest is a straight line. A step can hold several goals done in any order (`all`); a goal marked `optional` never holds the step back;
`fail` ends the quest early:
```js fragment
'defend-camp': {
  title: 'Hold the camp',
  startOn: 'engine:ready',
  steps: [
    { text: 'Reach the camp', done: { flag: 'atCamp' }, target: 'camp' },
    { all: [  // text defaults to the required goals: "Hold the north gate / Hold the south gate"
      { text: 'Hold the north gate', done: { counter: { northWaves: 3 } }, target: 'northGate' },
      { text: 'Hold the south gate', done: { counter: { southWaves: 3 } }, target: 'southGate' },
      { text: 'No ally hurt', done: { notFlag: 'allyHurt' }, optional: true },  // a bonus: never blocks, shown done if met in time
    ] },
  ],
  fail: { flag: 'campBurned' },  // checked while the quest is active
  onFail: [{ toast: 'The camp has fallen' }, { setFlag: 'mayRetryCamp' }],
  reward: { give: { coin: 20 } },
},
```
- hud marks every unfinished goal of the current parallel step; `quests.list()` gives that step `parts: [{ text, target, optional, done }]`.
- Events: `quest:part` `{ id, step, part }` when one goal is met (give a bonus for an optional goal here), `quest:fail` `{ id }`.
- A failed quest is not active (`isFailed(id)`); `quests.start(id)` (or `{ startQuest }`) takes it again from step 1 — daily orders, retries.

## 12. In code (complex conditions, or when you need functions)
```js
engine.quests.define('slimes3', {
  title: 'Clear the cellar',
  steps: [{ text: 'Defeat 3 slimes', done: e => (e.vars.get('slimes') ?? 0) >= 3, target: () => engine.characters.npcs.get('engineer')?.position }],  // the function returns a position every frame: when the NPC is far away and has no model, root is null, so read position from the data
  reward: e => e.inventory.of().change('coin', 3),
});
engine.quests.start('slimes3');
engine.vars.change('slimes');  // each time one is defeated
engine.events.on('quest:done', ({ id }) => { /* quest completed */ });  // there are also quest:start, quest:step, quest:part and quest:fail
```
A failed reward (full bag, refused `{ op }`, a function returning `{ ok: false, code }`) still finishes the quest and fires `quest:unpaid`. Items that did not fit stay owed (`quests.list()`, saved) until there is room, unless the game decides itself with `onUnpaid` (effect words, or `(e, answer) => ...`).

To turn off automatic markers: `hud({ questMarkers: false })`. A marker by hand: the `marker` part of a world record (`world.add({ ..., marker: { label: 'Gate' } })`) follows it; for a place or object, `engine.hud.add({ kind: 'marker', id, target: 'gate', label })`;
content effects can add them too: `{ marker: 'gate' }` / `{ clearMarker: 'gate' }`. A counter in the screen corner:
`engine.hud.add({ kind: 'counter', id: 'slimes', label: 'Slimes', value: 2, max: 3 })`, then `.set({ value: 3 })` on the handle; `anchor: 'top-right'` (or `top`, `bottom`, `bottom-left`...) puts a counter
or bar in that screen column. A one-line feedback that goes away by itself: `engine.hud.add({ kind: 'counter', id: 'cast', label: 'Disaster cast', anchor: 'bottom', ttl: 4, fade: 0.6 })`
(`ttl` / `fade` in seconds, also on a hint; it fades, then is removed like the handle's `remove()`; a `set()` restarts it). An id on screen throws; an element added in play ends with the playthrough (add it again on `session:start`).

## 13. Verify
- `npm run check`: a wrong item / flag / place name / NPC id in a step is an error; "flag is only checked but never set" is a warning. After
  `npm run map`, GAMEMAP.md has the quest step table.
- `describe().quests`: `active: [{ id, title, step: current step text }]`, `done: number completed`, `failed: number failed` (in describe.text it is a
  `quests: {...}` line).
  In more detail: `engine.quests.list()` (each step has `current/done/target`), `engine.quests.isActive(id)`; story flags in `engine.vars.values`.
- Objective markers: `describe().hud.markers` has `{ label: quest title, distance: meters, onScreen, visible, screen: [x, y] }`; counters are in `describe().hud.counters`.
- After advancing a condition you don't have to wait: `engine.quests.check()` checks immediately.

## Reading and moving progress from code
A step the game finishes from its own code (a cutscene ended, a fight was won) can skip its condition: `engine.quests.advance(id)` moves to the next step
and completes the quest after the last one (reward, `quest:done`); call it from an op or a fixed step. A replacement quests module meets
`modules/gameplay/quests.contract.js` (define / start / advance / state / list, events quest:start / quest:step / quest:done, save key quests).
