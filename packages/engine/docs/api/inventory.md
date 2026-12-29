# engine.inventory — inventory(opts?: InventoryOptions)

Inventory (inventory() module). Items, counts and containers, saved with the game. Install: engine.use(inventory()); undefined until installed. add() answers { ok }, read .ok

- Options `InventoryOptions`:
  - `action?: string` Action name that opens the inventory, default 'inventory'
  - `pauseGame?: boolean` true: gameplay freezes (engine.time.freeze) while the inventory window is open, default false. Also settable at runtime: engine.inventory.pauseGame
  - `capacity?: number` Slot limit of the player inventory, default Infinity (no limit)
  - `maxWeight?: number` Weight limit of the player inventory, default Infinity
  - `defaultStack?: number` (experimental) Default stack limit, default 99

## Methods and properties
- `inventory.of(actor?: string | { id: string }, opts?: { capacity?, maxWeight?, items?, counts? }) → Container` — The container of an actor or any id (chest, corpse, shelf...), created empty on first use; the id can be the id of a world record, and the contents are saved. A second call returns the same one; deleting the world record does not delete the container automatically. Default actor: the local player; inside an op pass ctx.actor. opts set limits (capacity in slots, maxWeight) and starting contents (items, placed only when first created)
- `inventory.define(id: string, def: ItemDef) → { name: string; remove(): void }` — Define an item; the handle's remove() drops the definition (the items in bags stay)
- `inventory.item(id: string) → ItemDef` — Get an item definition
- `inventory.transfer(from: Container | string, to: Container | string, item: string, n?: number) → number` — Move n (default 1) of an item or one entry key between containers (pieces keep data and key); moves fewer if the target cannot hold them all, returns how many were actually moved
- `inventory.removeContainer(id: string) → boolean` — Delete a container together with its contents ('player' cannot be deleted), returns whether one was deleted
- `inventory.contents() → Record<string, any[]>` — (experimental) Every container's items as plain data, the player bag included: { [containerId]: entries } (what setContents takes; net syncs through these two)
- Properties:
  - `pauseGame: boolean` true: gameplay freezes while the inventory window is open (set from inventory({ pauseGame }) or at runtime)
  - `Container: { readonly prototype: Container }` This engine's Container class (one subclass per engine): wrap its prototype to refuse or adjust writes of goods (pickups, quest rewards, ops): engine.wrap(engine.inventory.Container.prototype, 'change' / 'trade', function (next, ...a) { ... }). Moving goods between containers does not call change: wrap 'transfer' on engine.inventory for that

## Data structures
- **ItemDef** Item definition
  - `name?: string` Display name
  - `icon?: string` Icon (text or emoji)
  - `iconUrl?: string` Icon image path
  - `desc?: string` Description
  - `stack?: number` Pieces per slot, default 99 (an entry of 150 uses 2 slots); 1 = every piece with data is its own entry
  - `weight?: number` Weight of one piece, counted against a container's maxWeight (default 0)
  - `use?: (e: any, info: ItemUseEvent) => void` Makes the item usable with the inventory.use op
  - `canUse?: (e: any, info: ItemUseEvent) => true | string` Whether it can be used now: true or a reason string (checked by the op's can)
  - `consume?: boolean` inventory.use removes one piece before calling use
  - `color?: ColorLike` Color of the pickup on the ground
  - `model?: string` Shape on the ground: a model name from an asset pack (file or generator; default: a model named 'pickup:<item id>', else 'pickup', else a gray box)
- **PickupPart** The `pickup` field of a world record (a part: plain saved data): engine.world.add({ kind: 'pickup', position, pickup: { give: 'berry', count: 2 } }). Kind 'pickup' draws it (record.name / model / color); a kind of the game's own (world.define(kind, { present, parts: { pickup: { give } } })) draws itself
  - `give?: string` An item id: goes into the picker's container (inventory.of(actor); needs inventory()). Omitted: the kind's give function (world.define parts.pickup.give, (e, { actor, pickup }) => result; { ok: false, code } leaves it on the ground)
  - `count?: number` How many you get, default 1; the definition, restored when it respawns
  - `data?: Record<string, any>` The piece's own data (a dropped sword keeps its durability)
  - `respawn?: number` Calendar seconds until it reappears at its full count, 0 or omitted = never (a saved timer `<id>/respawn`)
  - `auto?: boolean` Taken by walking into it (no key press, no prompt), by every actor in pickups.takers
  - `radius?: number` Reach in meters, default pickups({ radius }) (2)
  - `bob?: boolean` Bob up and down and rotate, default true
  - `left?: number` State: what is left after a bag took only part of it (count is the definition)
  - `gone?: boolean` State: taken and waiting to respawn
<!-- Generated by apidoc.mjs: inventory.md -->
