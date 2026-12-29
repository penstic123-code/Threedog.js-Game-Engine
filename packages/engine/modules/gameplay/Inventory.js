// Inventory module: define items first, then change counts. The game's key (createEngine({ bindings: presets.bindings.inventory }) or its own; none built in) opens the window (the 'inventory' UI part).
// Items lying on the ground are the separate pickups() module (pickups.js): it puts what is picked up into the picker's container.
//
// Every actor has its own container, the one whose id is the actor id ('player' locally, each net peer's actor id, an NPC's id): inventory.of(actor).
// "The player inventory" is the container of the local player (inventory.of()); change / count / has / list / get / trade / setData are the container's.
// inventory.define('fish', { name: 'Carp', icon: '🐟', iconUrl: '/textures/fish.png', desc: 'Caught in the river', stack: 20, weight: 0.5 });
// inventory.of().change('fish', 2);  inventory.of().has('fish', 1);  inventory.of().change('fish', -1);   // the local user's bag (the local player's container)
// inventory.of(ctx.actor).change('fish', 1);                                             // inside an op: the bag of whoever runs it (a net peer, an NPC)
// One piece with its own data: const { key } = inventory.of().change('sword', 1, { data: { durability: 80 } });   // 'sword#1'; count('sword') counts every sword
// Chest / corpse / shelf: inventory.of('chest-1', { capacity: 8 }).change('fish', 1);  inventory.transfer('chest-1', 'player', 'fish', 2);
// Player actions with items are ops: inventory.transfer / inventory.use / inventory.drop (inventoryOps.js).
//
// Picture:
// window UI part 'inventory' (engine.ui.set('inventory', false | { drop: true } | yourPart)); body via ui.templates.inventory(data, { esc, t, icon })
//   list styling   CSS classes .threedog-win-inventory .threedog-row ... (override in ui.css)
import { keepTable } from '../../core/base/sections.js';
/** @import { Container } from './Container.js' */
import { checkOptions, warnMissing, freezeDef } from '../../core/base/validate.js';
import { readParams } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { Container as BaseContainer } from './Container.js';
import { Containers, validContainerId } from './Containers.js';
import { followRuntimeIds } from '../../core/saves/saveIds.js';
import { refuseSave } from '../../core/base/saveValues.js';
import { isPlainObject } from '../../core/base/util.js';
import { uiFocus } from '../../ui/Focus.js';
import { inventoryWindow, windowData, defineInventoryOps, INVENTORY_STRINGS } from './inventoryOps.js';

// Only a counter beyond the last safe integer uses a decimal string in JSON.
const overflowSeq = v => typeof v === 'string' && /^[1-9]\d{15,}$/.test(v) && Number(v) > Number.MAX_SAFE_INTEGER;

export class Inventory {
  /** @internal track: the module's ctx.track */
  constructor(engine, { action, capacity = Infinity, maxWeight = Infinity, defaultStack } = {}, ctx) {
    const { track } = ctx;
    this.engine = engine;
    this.defs = new Map();
    this.defaultStack = defaultStack;
    // the local user's home bag: the container 'player' (each machine calls its own avatar 'player', net/sync.js), with the module's limits, saved as the
    // 'inventory' part. Other actors' bags are plain containers (net creates one per peer).
    // this engine's own subclass: engine.wrap lands on its prototype, so one engine's wrap never reaches another engine on the same page (the base class is shared by all)
    // and dispose of one engine cannot un-wrap another. The name stays 'Container' (describe().wraps key)
    /** @internal */ this._Container = class Container extends BaseContainer {};
    /** @internal */ this.home = new this._Container(this, 'player', { capacity, maxWeight });
    this._containers = new Containers(this, this.home);
    /** @internal start items of packs loaded after start(), given again at each new game */ this._lateStart = new Set();
    this.action = action;
    /** @type {number | string} */ this._seq = 0;   // entry key counter ('sword#7'), saved so keys never repeat
    engine.i18n.set(INVENTORY_STRINGS);
    // declared only: the game binds the key (presets.bindings.inventory or its own; [] = no key), so every key in a game comes from one bindings table
    track(engine.input.define(action, { label: 'inventory.action', owner: 'inventory' }));
    if (engine.input.keysOf(action).length) track(engine.input.addTouchButton(action, 'inventory.action'));
    ctx.ui.define('inventory', inventoryWindow, { modal: { cancel: e => e.ui.close('inventory'), freeze: () => this.pauseGame, data: () => windowData(this) } });
    for (const ev of ['i18n:change', 'input:rebind']) track(engine.events.on(ev, () => this._refresh()));
    // version 1 is the current shape; raise it with a migrate step when it changes. seq: the numbering of entry keys (sword#3); a save without it continues
    // after the highest key it holds
    ctx.saves?.define('inventory', { atomic: true, initial: { seq: 0, items: [] }, version: 1, save: () => ({ seq: this._seq, items: this.home._counts ? [] : this.home._save() }), load: d => {
      if (d != null && !(isPlainObject(d) && (d.items == null || Array.isArray(d.items)))) refuseSave('inventory', 'the part', 'must be { seq, items: [{ id, count }] }', d);
      if (this.home._counts) this.home._counts.checkSave(d?.items);
      else this.home._load(d?.items);
      this._seq = (Number.isSafeInteger(d?.seq) && d.seq > 0) || overflowSeq(d?.seq) ? d.seq : 0;
      for (const c of this._containers.map.values()) for (const x of c._entries) this._reserveKey(x.key);
      this._containers._touch(this.home.id);
      this._refresh();
    } });
    // version 2: container ids that are runtime record ids (a spawned chest) follow the world part's `kind-n` -> `kind#n` rename (world/persist.js)
    ctx.saves?.define('containers', { atomic: true, initial: {}, version: 2, migrate: { 1: followRuntimeIds }, save: () => this._containers.save(), load: d => this._containers.load(d) });
  }

  /** @internal start items into the bag, written outside ops like the load they stand for; late: every new game gives them again */
  giveStart(d, late = false) { this.engine.ops.allow(() => { for (const [id, n] of Object.entries(d)) this.of().change(id, n, { silent: true }); }); if (late) this._lateStart.add(d); }
  /** @internal the pack that gave them left */
  forgetStart(d) { this._lateStart.delete(d); }
  /**
   * The container of an actor or any id (chest, corpse, shelf, shop...), created empty on first use. An actor's bag is the one whose id is the actor id: a player stands for
   * its id, the bag follows the person, not the body. Default: the local player's. Inside an op pass ctx.actor, so a net peer or an NPC running it uses its own bag, never the
   * local player's. All containers have change / count / has / get / list / room / trade / setData / on with the same rules. Contents are saved; far chests have no model but
   * keep contents; a container created first by a load gets its limits by calling this again with opts.
   * Containers are not removed when their world record is (the game decides whether to keep a searched corpse): `engine.events.on('world:remove', ({ id }) =>
   * engine.inventory.removeContainer(id))`.
   * Limits are optional and off by default: capacity (slots, an entry uses ceil(count / stack)) and maxWeight (item weight × count). Locks and prices are game
   * rules checked in its ops.
   * @example engine.ops.define('fish.catch', { net: 'peer', run: (e, a, ctx) => e.inventory.of(ctx.actor).change('fish', 1) });
   * @example
   * const chest = engine.inventory.of('chest-1', { capacity: 8 });   // a second call returns the same one
   * chest.change('bandage', 2);
   * // with starting contents: placed only when this container is first created (if the save already has it, the save wins; not refilled after being emptied and loaded)
   * engine.inventory.of('pack', { maxWeight: 30, items: { bandage: 2 } });
   * engine.inventory.transfer(chest, 'player', 'bandage', 1);   // returns how many were actually moved
   * @example
   * // Bind once to existing quantities. Save state in the game's atomic save part.
   * engine.inventory.of('player', { counts: () => state.bag });
   * @param {string | { id: string }} [actor] an id, or a player
   * @param {{ capacity?: number, maxWeight?: number, items?: Record<string, number>, counts?: () => Record<string, number> }} [opts] capacity = slots, maxWeight = weight limit, both default Infinity; items = starting
   * contents { itemId: count } (placed only the first time). counts returns game-owned writable quantities instead. Bind before use and load, omit items and per-piece data.
   * @returns {BaseContainer}
   */
  of(actor = this.engine.players.localId, opts) { return this._containers.get(typeof actor === 'string' ? actor : actor.id, opts); }
  /**
   * This engine's Container class: every bag, chest and shelf is one (a subclass per engine, so a wrap here never touches another engine on the page).
   * To refuse or adjust writes wrap its prototype: engine.wrap(engine.inventory.Container.prototype, 'change' | 'trade', function (next, ...a) { ... }). Moving goods
   * between containers is `engine.inventory.transfer`, which does not call change: wrap `engine.inventory` 'transfer' for that rule too.
   * @returns {typeof BaseContainer}
   */
  get Container() { return this._Container; }

  /**
   * @internal Content renames (content/renames.js): containers saved under an old authored id move to the new one (content.load calls it before adding containers)
   * @param {Record<string, string | null>} map
   * @returns {() => void} what puts the containers back, for a failed load
   */
  renameIds(map) { return this._containers.rename(map); }
  /**
   * @internal A failed content load puts defs, containers and goods back (core/base/sections.js undo): the function that does it
   * @returns {() => void}
   */
  undoPoint() {
    const boxes = this._containers, seq = this._seq, tables = [this.defs, boxes.map, boxes.renames].map(keepTable);
    const stores = [...boxes.map.values()].filter(c => c._counts).map(c => [c._counts, { ...c._counts.get() }]);
    const was = [...boxes.map.values()].map(c => [c, { id: c.id, capacity: c.capacity, maxWeight: c.maxWeight, seeded: c.seeded,
      _start: c._start, _entries: c._entries.map(x => ({ ...x })), _counts: c._counts }]);
    return () => { for (const fn of tables) fn(); for (const [c, v] of was) Object.assign(c, v); for (const [store, data] of stores) store.restore(data); this._seq = seq; boxes._touchAll(); };
  }
  /**
   * Move n (default 1) of an item, or of one entry by key, between containers (container or id; an actor's bag has the actor's id). Pieces keep their data and key.
   * Moves fewer if the target is full, returns how many moved (0 = none). Players moving items run the op instead: engine.ops.run('inventory.transfer', { from,
   * to, item, n }).
   * @example engine.inventory.transfer('player', 'chest-1', 'sword#3')   // exactly that sword
   * @param {Container | string} from
   * @param {Container | string} to
   * @param {string} item  item id or entry key
   * @param {number} [n]
   * @returns {number}
   */
  transfer(from, to, item, n = 1) { return this._containers.transfer(from, to, item, n); }
  /** @internal Undo an authored placement. Only a new container gets goods;
   * an existing one keeps its contents and can only acquire limits and a seed. */
  undoBox(id) {
    const boxes = this._containers, box = boxes.map.get(id);
    if (!box) return () => { if (boxes.map.delete(id)) boxes._touch(id); };
    const { capacity, maxWeight, _start, _counts } = box;
    return () => { Object.assign(box, { capacity, maxWeight, _start, _counts }); };
  }
  /** Delete a container with its contents (the home bag 'player' cannot be deleted); returns whether one was deleted. */
  removeContainer(id) { return this._containers.remove(id); }
  /**
   * Every container's items as plain data, the player bag included: { [containerId]: entries } (the shape setContents takes).
   * With setContents, what a sync (net) or a mirror reads and writes, so it never touches the containers' internals.
   * @returns {Record<string, any[]>}
   */
  contents() { const out = {}; for (const [id, c] of this._containers.map) out[id] = c._save(); return out; }
  /**
   * @internal Replace containers' items with plain data from contents() (another machine's); silent like a save load, the inventory window redraws once.
   * A null entry empties that container if it exists (gone on the other side). only: true also empties every container not in `data`.
   * @param {Record<string, any[] | null>} data
   * @param {{ only?: boolean }} [opts]
   * @returns {void}
   */
  setContents(data, { only = false } = {}) {
    const boxes = this._containers, rows = new Map(Object.entries(data ?? {})), staged = [], owners = new Map();
    if (only) for (const id of boxes.map.keys()) if (!rows.has(id)) rows.set(id, null);
    // Validate the mirror before creating or emptying any other bag.
    for (const [id, list] of rows) {
      const store = boxes.map.get(id)?._counts;
      if (store) staged.push(store.stage(list === null ? [] : list, owners));
      else if (!validContainerId(id) || (list !== null && !Array.isArray(list)))
        throw codedError('container', `inventory.setContents: invalid container '${id}'. Use a non-empty ID other than __proto__ with an array of entries or null.`);
    }
    // After a load an unchanged bag can alias a record written by this diff.
    if (!only && owners.size) for (const [id, c] of boxes.map) {
      if (!rows.has(id)) c._counts?.checkOwner(owners);
    }
    for (const [id, list] of rows) {
      const c = list ? this.of(id) : boxes.map.get(id);
      if (c && !c._counts) c._load(list ?? []);
    }
    for (const apply of staged) apply();
    if (only) boxes._touchAll(); else for (const id of rows.keys()) if (boxes.map.has(id)) boxes._touch(id);
    this._refresh();
  }
  /** @internal Subscribe to container mutations for incremental sync (zero overhead when unwatched) */
  trackDirty() { return this._containers.trackDirty(); }

  /**
   * Define an item. stack = pieces per slot (default 99); weight counts against maxWeight; use(e, { actor, item, key, data }) makes it usable with the
   * inventory.use op (canUse returns true or a reason, consume: true removes one first; use answers { ok: false, code } or throws: the item stays and no item:use). Games may add their own fields (price...).
   * The definition is shared by every piece and frozen; per-piece state (durability, ammo) goes in entry data: of().change('sword', 1, { data: { durability: 40 } }).
   * @example engine.inventory.define('potion', { name: 'Potion', icon: '🧪', weight: 0.2, consume: true, use: (e, { actor }) => heal(actor, 30) })
   * @param {string} id
   * @param {Record<string, any>} def
   * @returns {{ name: string, remove(): void }} remove() drops the definition (the items in bags stay)
   */
  define(id, def) {
    if (id.includes('#')) throw codedError('inventory-misuse', `inventory.define('${id}'): '#' is reserved for entry keys (sword#3); pick an id without it`);
    checkOptions(`inventory.define('${id}')`, def, ['name', 'icon', 'iconUrl', 'desc', 'stack', 'color', 'weight', 'use', 'canUse', 'consume', 'model'], { loose: true });   // only near-miss spellings warn
    const stack = def?.stack ?? this.defaultStack;
    if (!Number.isSafeInteger(stack) || stack < 1) throw codedError('inventory-misuse', `inventory.define('${id}'): stack must be a positive integer, got ${stack}`);
    /** @type {Record<string, any> & { name: string, stack: number }} */
    const item = { name: id, ...def, stack };
    if (item.weight != null && (!Number.isFinite(item.weight) || item.weight < 0))
      throw codedError('inventory-misuse', `inventory.define('${id}'): weight must be a finite non-negative number, got ${item.weight}`);
    const frozen = freezeDef(item);   // shared by every entry of this item: read-only
    this.defs.set(id, frozen);
    // remove() drops the definition only; goods already in bags stay (an undefined id reads as a bare { name, stack } and warns on use), so defining it again finds them
    return { name: id, remove: () => { if (this.defs.get(id) === frozen) this.defs.delete(id); } };
  }
  // using an undefined item: warn when other items are defined (none defined means the game doesn't use define)
  _known(id) { if (this.defs.size && !this.defs.has(id)) warnMissing('item', id, [...this.defs.keys()]); }
  /** An item definition by id (a bare { name, stack } for an unknown id) */
  item(id) { return this.defs.get(id) || { name: id, stack: this.defaultStack }; }
  /** @internal All bags share the same counter, including incremental network imports. */
  _reserveKey(key) {
    const suffix = key.split('#')[1], n = Number(suffix);
    if (Number.isSafeInteger(n)) {
      if (typeof this._seq === 'number' && n > this._seq) this._seq = n;
    } else if (overflowSeq(suffix) && BigInt(suffix) > BigInt(this._seq)) this._seq = suffix;
  }
  /** Next entry key for an item with data @internal */
  _newKey(id) {
    if (typeof this._seq === 'number' && this._seq < Number.MAX_SAFE_INTEGER) return `${id}#${++this._seq}`;
    this._seq = String(BigInt(this._seq) + 1n);
    return `${id}#${this._seq}`;
  }
  /** Redraw the inventory part if it is open @internal */
  _refresh() { const ui = this.engine.ui; if (ui.isOpen('inventory')) ui.get('inventory')?.update(windowData(this)); }
}

const INVENTORY_PARAMS = {
  action: { type: 'string', default: 'inventory', desc: 'input action that opens the bag' },
  capacity: { type: 'number', optional: true, min: 0, desc: 'slot limit of the player inventory (default Infinity = no limit)' },
  maxWeight: { type: 'number', optional: true, min: 0, desc: 'weight limit of the player inventory (default Infinity = no limit)' },
  defaultStack: { type: 'int', default: 99, min: 1, desc: 'stack limit of items that set none' },
  pauseGame: { type: 'bool', optional: true, desc: 'true: gameplay freezes while the window is open (default false)' },
};

/** The item sections of content data. Containers hold their goods only the first time: the save wins, an emptied chest does not refill on reload */
const keepBag = (d, { engine: e }) => e.inventory.undoPoint();
const INVENTORY_CONTENT = {
  items: { desc: 'items (id -> name, icon, description); also export startItems for starting items', undo: keepBag, commit(d, { engine: e }) { for (const [id, def] of Object.entries(d)) e.inventory.define(id, def); } },
  startItems: {
    desc: 'starting items (exported from items.js)', once: true,
    undo(d, c) { const back = keepBag(d, c); return () => { back(); c.engine.inventory.forgetStart(d); }; },
    references: d => Object.keys(d).map(id => ({ section: 'items', id, at: 'startItems' })),
    commit(d, { engine: e }) { e.inventory.giveStart(d, e.session.captured); },   // after start() the new-game state has no such items
  },
  containers: {
    desc: 'chests / shelves (container id -> { capacity, maxWeight, items: starting goods }; starting goods are placed only the first time, then saved)', undo: keepBag,
    references: d => Object.entries(d).flatMap(([box, c]) => Object.keys(c.items ?? {}).map(id => ({ section: 'items', id, at: `containers.${box}` }))),
    validate(d, { ids }) { for (const id of Object.keys(d)) ids.claim(id, `containers.${id}`); },
    commit(d, { engine: e }) { for (const [id, c] of Object.entries(d)) e.inventory.of(id, { capacity: c.capacity, maxWeight: c.maxWeight, items: c.items }); },
  },
};

/**
 * Inventory module. Installs engine.inventory, the 'inventory' UI part and the ops inventory.transfer / use / drop / trade (drop needs pickups()); items
 * on the ground are the pickups() module.
 * Options: action (the open action; the game binds it: presets.bindings.inventory has I / gamepad Y, [] for no key), capacity / maxWeight / defaultStack (bag
 * limits of the home bag 'player'),
 * pauseGame (default false): true freezes gameplay while the window is open (monsters, timers and the game clock stop; the picture and UI stay alive).
 * @example engine.use(inventory({ pauseGame: true }))   // with createEngine({ bindings: presets.bindings.inventory }): opening the bag with I stops the world until it closes
 */
export function inventory(opts = {}) {
  const o = readParams('inventory', INVENTORY_PARAMS, opts);
  let inv = null;
  return {
    content: INVENTORY_CONTENT,
    name: 'inventory', requires: ['@gameplay', '@state'], skipKind: 'none', type: 'rules', provides: ['inventory'], label: 'Inventory', params: INVENTORY_PARAMS, options: o, noSkip: 'no timers or spatial state',
    install(e, ctx) {
      inv = new Inventory(e, o, ctx);   // o: the schema defaults are filled in, the class repeats none
      // pauseGame: true freezes gameplay (engine.time.freeze('ui-inventory'), the part's own owner; the same mechanism flow's 'paused' and settings({ freezeWorld }) use) while the window is open.
      // Rendering and UI go on; the freeze is released when the window closes or the inventory is turned off with engine.ui.set('inventory', false).
      inv.pauseGame = !!opts.pauseGame;   // also settable at runtime: engine.inventory.pauseGame = true
      defineInventoryOps(e, ctx, inv);
      return inv;
    },
    // a pack loaded after start() stays for the next playthrough with its props and definitions, and its start items with them
    sessionStart(e, { kind }) { if (kind === 'new') for (const d of inv._lateStart) inv.giveStart(d); },
    frame(dt, e) {   // the inventory key toggles the part; while open the part holds the input lock, so the close press is read raw only when on top of uiFocus
      const open = e.ui.isOpen('inventory');
      if (open) { if (e.input.pressedRaw(inv.action) && uiFocus(e).top === 'ui-inventory') e.ui.close('inventory'); }
      else if (e.input.pressed(inv.action)) e.ui.open('inventory');   // session-scope: the player's bag window ends with the playthrough
    },
    describe(e) {
      const show = c => Object.fromEntries(c._rows.map(x => [x.key, x.data === undefined ? x.count : { count: x.count, data: x.data }]));
      const boxes = Object.fromEntries([...inv._containers.map].filter(([, c]) => c !== inv.of() && c._rows.length).map(([id, c]) => [id, show(c)]));
      const noRecord = Object.keys(boxes).filter(id => !e.world?.get(id));
      return { items: show(inv.of()), slots: inv.of().capacity === Infinity ? `${inv.of().slotsUsed}` : `${inv.of().slotsUsed}/${inv.of().capacity}`, ...(inv.of().weight && { weight: `${inv.of().weight}/${inv.of().maxWeight}` }), ...(Object.keys(boxes).length && { containers: boxes }),
        // a container outlives its record on purpose (the game decides whether a searched corpse keeps its goods): listed (with goods, no world record of that id) so a leftover is not invisible
        ...(e.world && noRecord.length && { noRecord }) };
    },
  };
}

// Why detect by behaviour, not declaration: a bag is often a field of a state object ({ bag: [] }, S.bag.push(...)); matching only `const bag = []` missed it.
// Two signals needed: (1) the name is set to an empty collection (variable, this.x or object field) or used as a list (push, splice, unshift, reduce);
// (2) within 3 lines it is compared to a named capacity limit (< RULES.capacity, >= this.maxSlots, > limit): refusing to add when full is what a bag is.
// Numeric literal limits do not count (in a falling-block game `if (bag.length < 7) bag.push(...)` is one round of pieces); count / weight alone do not count (ammo, gravity).
// Known limit: (2) is tied to (1) by adjacency, not by the same name, since a regex cannot match names across lines; remaining false positives go in the known list.
export const handRolled = [{ kind: 'inventory', seen: 'a hand-made inventory (items kept in your own array / object)', use: 'the inventory module: engine.use(inventory()), engine.inventory.of().change / has (counts, containers, events, saved with the game)', quiet: /\b(engine|e|eng)\.inventory\b|\binventory\(\s*[{)]/, code: /\b(?:inventory|backpack|bag|pockets|inv)(?:Items|Slots|List|Contents|Data|Map|Counts?|s)?\s*(?:[=:]\s*\(?\s*(?:\[\s*\]|\{\s*\}|new Map\b|new Set\b)|\.(?:push|splice|unshift|reduce)\()/i, near: [{ re: /[<>]=?\s*(?:[\w$]+\.)*[\w$]*(?:capacity|cap|max|slots?|limit)\w*\b(?!\s*\()|\b(?:sell|gold|coins?|shop)\w*|\bprice\w*\s*:|\{[^};]*\bprice\w*\b[^};]*\}/i, lines: 6, on: 'code' }], tags: false }];
