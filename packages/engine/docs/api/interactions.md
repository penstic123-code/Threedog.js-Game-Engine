# engine.interactions — interactions(opts?: InteractionsOptions)

Interaction prompts (interactions() module). Press a key near a thing. Install: engine.use(world(), interactions()); undefined until installed. onUse returning { ok: false, code } fails the use and spends nothing

- Options `InteractionsOptions`:
  - `action?: string` Default action name, default 'interact'
  - `promptHeight?: number` How high the prompt floats (meters)
  - `radius?: number` Default reach in meters, default 2.5
  - `pick: InteractionPick` Required, no default: how the interaction in front of the actor is chosen. presets.interactions.* fill it. Example: `interactions({ pick: 'aim', keys: ['KeyE'], radius: 2 }) // first person`

## Methods and properties
- Properties:
  - `pickMode: InteractionPick` How the one in front of the actor is chosen; can be changed at runtime
  - `current: any` The interaction the prompt shows right now (null if none)
  - `options: { action: string; id: string; label: string }[]` One best interaction per key action this frame, for a prompt that lists several keys
  - `holding: { id, action, seconds, progress } | null` The hold in progress (progress 0-1), null when none

## Data structures
- **InteractPart** The `interact` field of a world record (a part: plain saved data): engine.world.add({ id: 'door-1', kind: 'door', position, interact: { radius: 2.5, once: true } }). Every field overrides what the kind's definition (InteractKindPart) says for this one record. null opts a record whose kind defines the part out
  - `radius?: number | 'any'` How close the actor must be (meters), measured from the record's position in 3D, not its edge, so a large object (a boat, a house) needs a larger radius. 'any': from anywhere, usually with approach. Default the kind's, else interactions({ radius }) = 2.5
  - `action?: string` Key action name, default 'interact' (E key). Give one spot a second verb by adding another record with another action
  - `label?: string` Prompt text for this record (a function goes in the kind). Default the kind's label, else the record's name
  - `height?: number` How high the prompt floats above the record (meters)
  - `hold?: number` Seconds the key must stay down before the use runs (0 = a press). The engine counts it and interrupts it on release, leaving reach, enabled() false or locked input (interaction:hold / interaction:interrupt); the prompt gets progress 0-1. The op interaction.use itself is the completed use
  - `approach?: boolean` Walk the player there first (walkTo, stops 1.2 m away), then use it; with radius: 'any' it can be used from anywhere (point-and-click)
  - `once?: boolean` No second use after one that went through (onUse returning { ok: false } leaves it). State: `spent` is written on the record, so the save has it; a model that should vanish says so in its kind's show
  - `spent?: boolean` State: a once record that was used
- **InteractKindPart** What a kind says about the interact part: world.define('door', { present, parts: { interact: { label, onUse } } }). The plain settings of InteractPart may be given here as defaults, each a value or rec => value
  - `label?: string | ((rec, ctx) => string)` Prompt text, or a function (rec, { actor }) returning text; actor = world record id of who looks at it
  - `onUse?: (rec: WorldRecord, ctx: { actor: string }) => any` Called when used, with who uses it (ctx.actor of interaction.use: the local user, a net peer, an NPC). Its return value is the op's value; { ok: false, code } fails the op with that code
  - `enabled?: (rec: WorldRecord, ctx: { actor: string }) => boolean` When this returns false the whole prompt disappears (to show a state such as "growing", don't use enabled: have the label function return different text by state and decide in onUse whether it can be used)
  - `radius?: number | 'any' | ((rec: WorldRecord) => number | 'any')`
  - `action?: string | ((rec: WorldRecord) => string)`
  - `height?: number | ((rec: WorldRecord) => number)`
  - `hold?: number | ((rec: WorldRecord) => number)`
  - `approach?: boolean | ((rec: WorldRecord) => boolean)`
  - `once?: boolean | ((rec: WorldRecord) => boolean)`
