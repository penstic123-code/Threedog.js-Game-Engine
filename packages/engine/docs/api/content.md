# engine.content — content()

Content loading (content() module)


## Methods and properties
- `content.load(data?: ContentPack | ContentPack[], opts?: ContentLoadOptions) → Promise<void>` — Load content (items, pickups, vegetation, NPCs, dialogue, quests, keys, trigger zones, props, the game vocabulary rules): one pack, or a list of packs loaded together in order; an id defined by two packs of one call is an error naming both (a later separate load overrides by name instead). Bad data throws on the line. The Promise answers for this load: it resolves when the pack committed, and rejects when it failed, after the old level and registrations are back (err.notRestored lists what could not be). A load nobody awaits is reported all the same. Example: `await engine.content.load([baseContent, forestDlc], { places: { home } })`
- `content.condition(name: string, def: ContentConditionDef)` — Register a custom condition, e.g. condition('timeAfter', { ref: 'clock', test: (e, t) => e.calendar.timeOfDay >= t })
- `content.test(cond: any, opts?: { actor?: string }) → boolean` — Whether a condition holds (object, array or function (e, { actor })); actor = whose bag has / lacks look in (default the running op's actor, else engine.players.local.id)
- `content.run(effect: any, opts?: { actor?: string }) → { ok: true } | { ok, code, facts, nextActions }` — Run an effect (object, array or function (e, { actor })); actor = whose bag give / take change (default the running op's actor, else engine.players.local.id)
- `content.placeOf(name: string) → XZ | null` — Place name -> position (load's places first, then level markers), null if none
- `content.where(p: { place?, x?, z? }) → XZ` — Position form in content { place?, x?, z? } -> world coordinates
- `content.template(name: string) → Readonly<ContentTemplate>` — The shared, frozen definition of a content template (content/templates.js); instance state lives on the world record. e.g. template('chest').container.capacity
- `content.fields(name: string) → Record<string, ContentField>` — The fields one content entry may have (core/base/params.js spec format): what an editor panel lists and what content-check validates against. name: a template name (placement fields plus its state fields, default = the value in state), an engine entry shape ('props', 'props.template', 'props.grid', 'pickups', 'views'), a game kind that declares fields (content/rules.js kinds), or a world record id. Unknown names throw. Example: `engine.content.fields('crop').stage   // { type: 'int', optional: true, default: 0, min: 0, max: 4 }`
- `content.spawn(name: string, at: any, fields?: { id?, rot?, scale?, y?, items?, … }) → WorldRecord` — Place a new runtime instance of a content template (inside an op or a fixed step), saved whole; returns the world record (kind = template name, id `<template>#<n>` unless fields.id is given). fields: id, rot, scale, y (height above ground), items (container start goods), state fields (stage too, for a template with stages). Example: `engine.ops.define('chest.build', { run: (e, { x, z }) => e.content.spawn('chest', { x, z }, { items: { stick: 3 } }).id })`
- Properties:
  - `ready: boolean` All vegetation models are fetched and the models of world data such as nearby props are built (world.ready)
  - `markers: Map<string, HudHandle | undefined>` Markers added by the marker effect: id -> marker

## Data structures
- **ContentConditionDef** Custom condition: test(e, value) says whether it holds; ref/desc/describe are for the validator and the game map
  - `ref?: ContentRef` How the value is written, e.g. 'clock'
  - `desc?: string` One-line description
  - `test(e: Engine, value: any, raw?: any, ctx?: { actor: string }) → boolean` — Whether it holds: value is the value converted by ref, raw is the form written in the content, ctx.actor = who is asking (content.test's actor)
  - `describe(value: any) → string` — Write the value as human-readable text (for the game map)

## Condition words / effect words in content files (generated from modules/content/rules.js)
Conditions are used in quest step done, dialogue option if and line variant if; effects in dialogue do, quest reward and trigger zone onEnter / onExit. Several entries in one object = all must hold / run in order; an array works too. A game's own condition words go in content/rules.js (or content.condition); a game's own actions are ops, called with { op: [...] } (recipes/03-shared-ops.md). The format of actions.js and how to write loading are in recipes/04-content-save.md.
- Condition words:
  - `flag` value is a flag name, e.g. 'metFisher': story flag is set
  - `notFlag` value is a flag name, e.g. 'metFisher': story flag is not set
  - `has` value is { itemId: count }, e.g. { berry: 3 }: inventory has at least
  - `lacks` value is { itemId: count }, e.g. { berry: 3 }: inventory has fewer than
  - `counter` value is { counterName: count }, e.g. { sunsetPhotos: 1 }: counter is at least
  - `can` value is ['noun.verb', { args }], e.g. ['shop.buy', { shop: 'bakery', item: 'bread' }]: an op would succeed now (engine.ops.can)
  - `questActive` value is a quest id: the quest has started and is neither done nor failed
  - `questDone` value is a quest id: the quest is completed
  - `questFailed` value is a quest id: the quest has failed
- Effect words:
  - `setFlag` value is a flag name, e.g. 'metFisher': set a story flag
  - `give` value is { itemId: count }, e.g. { berry: 3 }: give items
  - `take` value is { itemId: count }, e.g. { berry: 3 }: take items
  - `bump` value is a counter name, e.g. 'sunsetPhotos': counter +1
  - `toast` value is text: show a toast
  - `particles` value is { name, at: [x, y, z], count }: play particles
  - `marker` value is a place name, or { place, x, z } / { x, z }: add an objective marker (hud module)
  - `clearMarker` value is a place name, or { place, x, z } / { x, z }: remove an objective marker
  - `op` value is ['noun.verb', { args }], e.g. ['shop.buy', { shop: 'bakery', item: 'bread' }]: run a game op (engine.ops.run); the game's own actions are ops
  - `startQuest` value is a quest id: start a quest
- Files content/ recognizes:
  - `actions.js` own key actions of the game (action name -> default key, label)
  - `audio.js` sounds by asset name, ambience and music rules as data, footsteps (sounds, ambience, music: { tracks, rules }, footsteps)
  - `containers.js` chests / shelves (container id -> { capacity, maxWeight, items: starting goods }; starting goods are placed only the first time, then saved)
  - `dialogues.js` dialogues (id -> speaker, nodes)
  - `gen.js` designer overrides of generated things (list of { id: 'kind:cx,cz:anchor', set: { fields } } or { id, remove: true }); the generator applies them with ctx.apply
  - `grids.js` placement grids (name -> { cell, origin, size, zone?, flat? }); layout rules, not saved
  - `items.js` items (id -> name, icon, description); also export startItems for starting items
  - `level.js` level markers (spawn point, NPCs, trigger zones) of a code-built level: for the tools (content checks, GAMEMAP); load() reads no markers from it. A file or asset name here switches level, as engine.level.load does
  - `npcs.js` NPCs (id -> name, schedule, interact)
  - `pickups.js` pickups on the ground (list)
  - `places.js` place names (name -> { x, z, y?, rot? }; rot turns everything placed there about Y; coordinates may be computed at runtime in main.js)
  - `props.js` props (list: model, position, facing, collision; or { template, x, z } = an instance of a template; or { id, grid, item, cell } = a grid item), streamed in on demand
  - `quests.js` quests (id -> title, steps, reward; a step can have a target position)
  - `renames.js` renamed or deleted authored ids (old id -> new id, or null = deleted on purpose): the player's saved changes follow the new id
  - `rules.js` condition words and data kinds added by the game ({ conditions, kinds }); actions are ops, not effect words
  - `startItems.js` starting items (exported from items.js)
  - `templates.js` reusable objects (name -> model, collide, interact, container, sound, animate, state defaults, physics body); shared read-only definitions
  - `triggers.js` trigger zones (tag -> position / from level, enter/exit effects)
  - `vegetation.js` vegetation (name -> model, growth rule)
  - any other `<name>.js` the game registers in content/rules.js as kinds: { name: { desc, load?(e, data), check?, map? } } (enemies, recipes, loot tables…)
<!-- Generated by apidoc.mjs: content.md -->
