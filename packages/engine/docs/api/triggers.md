# engine.triggers — triggers(opts?: TriggersOptions)

Trigger zones (triggers() module)

- Options `TriggersOptions`:
  - `action?: string` Action name that toggles the debug view 'triggers' (engine.dev.viewMode), default 'triggersDebug'
  - `debugColor?: ColorLike` Line color of the debug view 'triggers', default neutral gray
  - `debugOpacity?: number` Line opacity of the debug view 'triggers', default 0.8

## Methods and properties

## Data structures
- **TriggerPart** The `trigger` field of a world record (a part: plain saved data): engine.world.add({ id: 'trap-1', kind: 'trap', position, trigger: { shape: 'box', size: [3, 3, 2], once: true } }). The zone is centered on the record's position (plus offset) and moves with it; for box and cylinder the record's y is the bottom of the zone. Code goes in the kind (TriggerKindPart)
  - `shape?: 'cylinder' | 'sphere' | 'box'` Shape: 'cylinder' upright cylinder (default) / 'sphere' / 'box' cuboid
  - `radius?: number` Sphere/cylinder radius (meters), default 1.5
  - `size?: number[]` Box size [width, height, depth] (meters), default [2, 2, 2]
  - `height?: number` Cylinder height (meters), default 3
  - `offset?: number[]` [x, y, z] from the record's position to the zone
  - `rotation?: number` Box rotation around the Y axis (radians)
  - `onEnter?: string | Record<string, unknown> | unknown[] | null` What happens when the zone is entered / left: an event name (emitted with { zone, tag, who, actor }) or effect data ({ setFlag }, { op }, an array: what content uses, run by content.run for whoever crossed); a function goes in the kind. None named: the content triggers section's effect for the tag
  - `onExit?: string | Record<string, unknown> | unknown[] | null`
  - `once?: boolean` Fire on the first enter only (exit follows at once); `used` is then true on the record, so the save has it and a new playthrough re-arms it
  - `enabled?: boolean` false pauses detection
  - `tag?: string` Name (carried in events, and the audio rule condition { zone: tag })
  - `who?: string | string[]` Who can trigger it: engine.players.local.id (and the seats) by default; or an actor id or a list of them. A function goes in the kind
  - `cooldown?: number` Seconds after leaving during which enter will not fire again; the saved timer `<record id>/trigger` (engine.time.left) counts it, so it survives save, load and time.skip
  - `occupancy?: 'zone' | 'each'` 'zone' (default): one enter when the first actor arrives, one exit when the last leaves. 'each': an enter, stay and exit per actor (a door counting entrants)
  - `used?: boolean` State: a once zone that already fired
- **TriggerKindPart** What a kind says about the trigger part: world.define('trap', { parts: { trigger: { onEnter } } }). who is the position that entered (null when the zone emptied by removal or a load), actor its world record id (null for a bare position)
  - `onEnter?: (rec, ctx) => void`
  - `onExit?: (rec, ctx) => void`
  - `onStay?: (rec, ctx) => void` Called every fixed step while inside (dt in seconds)
  - `who?: (rec) => (string | Vector3 | Object3D | …)[]` Your own list of who counts: actor ids, positions or objects (the zone is then checked every step)
  - `volume?: { contains } | ((rec) => { contains })` Your own region instead of a shape: the plain volume addWaterBody takes (or a function of the record returning it); checked every step
