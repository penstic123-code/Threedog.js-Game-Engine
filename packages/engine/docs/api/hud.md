# engine.hud — hud(opts?: HudOptions)

Objective markers, counters, progress bars (hud() module)

- Options `HudOptions`:
  - `questMarkers?: boolean` Show a marker automatically when the current quest step has a target, default true

## Methods and properties
- `hud.add(spec: HudCounterSpec | HudBarSpec | HudButtonSpec | …) → HudHandle` — Put one element on the HUD and return its handle. One id is one element: an id on screen throws (hud-duplicate), change it with set(), take it off with remove(). Added after boot, it ends with the playthrough (newGame / load / quit), so add it again on 'session:start'

## Data structures
- **HudCounterSpec** hud.add({ kind: 'counter', ... }): a number or text status; `ttl` seconds it stays, then it fades out over `fade` (default 0.5) and is removed; a set() shows it again
  - `kind: 'counter'`
  - `id: string`
  - `label?: string`
  - `icon?: string`
  - `value?: number | string`
  - `max?: number`
  - `anchor?: HudAnchor`
  - `ttl?: number`
  - `fade?: number`
- **HudBarSpec** hud.add({ kind: 'bar', ... }): progress bar, value / max (max default 1)
  - `kind: 'bar'`
  - `id: string`
  - `value?: number`
  - `max?: number`
  - `label?: string`
  - `anchor?: HudAnchor`
- **HudButtonSpec** hud.add({ kind: 'button', ... }): clickable button; label is text or an i18n key, run() is called on a click / tap; the press never reaches the game and focus goes back to it
  - `kind: 'button'`
  - `id: string`
  - `label?: string`
  - `run: () => void`
  - `icon?: string`
  - `anchor?: HudAnchor`
  - `action?: string`
- **HudHintSpec** (experimental) hud.add({ kind: 'hint', ... }): key hint "E · Talk"; the key text is engine.input.label(action), so it follows rebinding and keyboard / pad switching
  - `kind: 'hint'`
  - `id: string`
  - `action: string`
  - `label?: string`
  - `anchor?: HudAnchor`
  - `ttl?: number`
  - `fade?: number`
- **HudMarkerSpec** (extends HudMarkerOptions) hud.add({ kind: 'marker', ... }): an objective marker for a target that is no record (a place name, an object, { x, z }, { nearest: itemId }, a function); set({ target }) retargets it. A world record's marker is its `marker` part (MarkerPart)
  - `kind: 'marker'`
  - `id: string`
  - `target: HudTarget`
- **HudMarkerOptions** Objective marker parameters
  - `label?: string | (() => string)` Text
  - `icon?: string` Icon (text or image URL)
  - `offscreen?: 'arrow' | 'hide'` When the target is off screen: 'arrow' an arrow at the screen edge (default) / 'hide' not shown
  - `distance?: boolean` Show the distance, default true
  - `height?: number` How high the marker floats above the target (meters)
- **MarkerPart** (extends Omit<HudMarkerOptions, 'label'>) The `marker` field of a world record (a part: plain saved data): engine.world.add({ id: 'shop', kind: 'shop', position, marker: { label: '店主' } }). It follows the record, is saved with it and goes when the record or the field goes
  - `label?: string`
- **HudHandle** What hud.add returns: set(patch) changes what it shows (a call that changes nothing leaves the DOM alone), remove() takes it off; both do nothing once it is gone (ttl, the playthrough ended)
  - `id: string`
  - `kind: 'counter' | 'bar' | 'button' | 'hint' | 'marker'`
  - `set(patch: Record<string, any>)`
  - `remove()`
- **HudAnchor** = `'top-left' | 'top' | 'top-right' | 'left' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right'` — Screen corner / edge a counter or bar column sits at (default 'top-left'); each anchor stacks its own column
