# Time: frame hooks, time channels, timers, events, skipping time

> **Covers:** timers on game time, the time table, smooth movement between steps, skipping time, time channels, the fixed-step order.
> **Use when:** something happens later, repeatedly, or at an hour of the day.
> **Shortest:** `engine.time.after(seconds, fn, { channel: 'real' })` for a delay in play seconds (stops while frozen). Omit `channel` only for calendar seconds, which follow `time.rate`; use a named channel for bullet-time delays.
> **Sections:** Changing how fast time runs: `engine.mod`; · The time table: read the current · 1 Timers, events and calendar actions · 2 Smooth movement between fixed steps: `engine.time.stepBlend` · 3 Skipping time (sleep until morning, wait · 4 Verify · Time channels · Fixed-step order: `onFixed(fn, { phase })`

## Changing how fast time runs: `engine.mod`; does a timed modifier (`for: seconds`) keep running while frozen
```js
engine.time.channel('enemies');  // once: a channel of your own (world and player are built in)
const bt = engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35, for: 2 });  // bullet time: enemies at 35% for 2 real seconds
engine.mod('time.player', { owner: 'haste', mul: 1.2, for: 5 });  // haste on the player
engine.mod('freeze', { owner: 'pause-menu' });  // pause menu (= engine.time.freeze('pause-menu'))
engine.onFixed(dt => moveEnemies(dt), { channel: 'enemies' });  // this dt is already scaled; plain onFixed dt stays 1/60
```
`engine.mod(target, { owner, mul | add | set | clamp, for, clock })` is the one entry for every quantity several systems share (time channels,
`'time.rate'`, `'freeze'`, your own from `engine.mod.define(name, { base })`). It returns `{ remove() }`; `remove()` ends only this owner's entry.
Details, only when you need them:
- One entry per owner, layers and conflicts: `03-shared-ops.md`.
- `for: seconds` ends it by itself, counted on `clock`: `'real'` (default; real seconds, which stop while frozen, so a pause menu does not use up a
  bullet time) or a channel name (`clock: 'enemies'`: slowed by bullet time too). Each end emits `mod:end`
  `{ target, owner, id }`. Saved with the time left; `engine.time.skip` ends them at the right point of the jump.
- One record only: `engine.mod('time.local', { owner: 'stopwatch', id: 'slime_3', set: 0, layer: 'effect' })` (its speed = channel x local).
  `world.remove(id)` drops that record's entries.
- Reading: `engine.time.scale(ch, id?)`, `engine.time.now(ch)`; `describe().time.channels` lists speeds and holders. Saved: entries below `'system'`; `system` / `debug` ones (menus, debug panel) are screen state and are taken again after a load.

## The time table: read the current game time, and the time of day: morning, noon, night (`engine.time.now`; the single source, other docs link here)
**One time source.** `engine.time` counts one thing, `engine.time.tick` (fixed steps run). Every other time is a
read-only view of it, moved only by the engine, and always together: a fixed step, `engine.time.skip` and a new playthrough move or reset all of them.
Read any view with `engine.time.now(name)`: `'real'`, `'ambient'`, `'calendar'` or a channel (`'world'`, `'player'`, your own).
`'ambient'` (= `engine.gfx.uniforms.uTime`: wind, water, clouds) is the one view that keeps moving while gameplay is frozen, unless the freeze is a full still (`{ still: true }`, which also stops skeletal animation and particles; `engine.time.still` says so, for your own frame code).

Three rulers, always named: **real seconds** (`engine.time.now('real')` = tick / 60; the `dt` of a plain `onFixed` / module `fixed` / `world.define`, the N of
`engine.dev.step(N)`; never scaled), **channel seconds** (`engine.time.now(ch)`, the `dt` of
`onFixed(fn, { channel })`: real seconds x the channel's speed) and **calendar seconds** (`engine.time.now('calendar')` = world-channel seconds x
`engine.time.rate`). "Game time" is not a unit: always say one of them. **Time of day** (`engine.calendar.timeOfDay`, 0-1, the `calendar()` module) is derived
from calendar seconds: one day = `calendar.dayLength` calendar seconds. **Frame seconds** (the `dt` of `onFrame` / module `frame`) are for presentation only.

| Use it for | Time to use | Paused / frozen | `time.rate` 2 (one real second at 60 Hz) |
|---|---|---|---|
| Movement, camera follow, AI steering | real seconds, or channel seconds for things bullet time should slow (`onFixed(fn, { channel })`) | stops | unchanged: speed in m/s stays the same |
| Physics (Rapier) | the `world` channel, so `engine.mod('time.world', ...)` slows bodies and speed 0 holds them; a mod on another channel leaves them alone | stops | unchanged |
| Action judgement and action timelines (hit windows, invulnerability, "finish the swing"), cooldowns, hit-stop | a `mod` with `for` (hit-stop: `engine.mod('time.world', { owner: 'hitstop', set: 0, layer: 'system', for: 0.06 })`), or accumulate `dt` in `onFixed` | stops | unchanged: a 0.6 s swing is still 0.6 s |
| `world.define` near / far, dialogue typing, cutscenes, `engine.dev.step(N)` | real seconds | stops | unchanged |
| Poison ticks, status effects, projectiles that bullet time should slow | channel seconds (`time.after(s, 'ev', { data, channel })`, `for` + `clock: '<channel>'`) | stops | unchanged |
| Crop / template stage growth, vegetation and pickup respawn, "ripe after 10 minutes" | calendar seconds (`time.now('calendar')`, `time.after / every`; saved) | stops | twice as fast: growth that needs 600 calendar seconds is ripe after 300 real seconds |
| Calendar, day, season, clock hours, lamps and shop doors (`calendar.add({ at | between }) / onSeason`) | time of day (`engine.calendar`, derived from calendar seconds) | stops | twice as fast: with `dayLength = 360` one hour (15 calendar seconds) passes in 7.5 real seconds |
| UI animation and effects that follow the game (bobbing, sway) | `engine.time.now('real')` | stops | unchanged |
| Shader motion that should not stop behind a pause menu (wind, water) | `engine.time.now('ambient')` / `uniforms.uTime` | keeps running (unless `freeze(owner, { still: true })`) | unchanged |
| Menu / HUD animation that must keep running while paused | frame seconds (`onFrame` `dt`) | keeps running | unchanged |
| Toast and loading fade-out, music volume fades | wall-clock time (they never affect gameplay) | keeps running | unchanged |
| `saves.autosave(minutes)` | real seconds of play (only while a playthrough runs: not on the title screen, not during newGame / load) | stops | unchanged |

Rules that follow: gameplay timing is in real or channel seconds, except what the world does by itself over days (growth, respawn, calendar): calendar seconds. With `engine.mod('time.rate', { owner: 'game', set: 0 })` calendar seconds stop (no `time.after` fires, crops stop),
but movement and cooldowns still run; a game that freezes the time of day that way must not use `time.after` for gameplay delays (use a channel
timer or a `for`). Conversion: 1 hour = `dayLength / hoursPerDay` calendar seconds (`presets.calendar.cycle`: `dayLength = 360`, 24 hours: 15 s). With `time.rate` 10, `step(10)` advances 100 calendar seconds = 6.7 hours.
Tick, real and ambient seconds are not saved (a new game or a session load starts them at 0, like a fresh page); channels and the calendar are; to keep a cooldown across a save, use a `mod` with `for` (saved with its time left) or store it in a
world record. Don't use `setTimeout` / `setInterval` / `performance.now()` (they ignore pause, are not saved, and can't be tested with fast-forward).
"After how long / every how long" uses `engine.time` (part of the core; one timer queue for every view: `{ channel: 'real' | '<channel>' }`, default calendar seconds); "at what time every day / within a time window / when the season changes"
uses `engine.calendar` (the `calendar()` module with a `dayLength`; at a fixed time of day these never fire).

**The calendar is gameplay, the sky is a picture.** `calendar()` owns the time of day, the day, seasons, the timers below and their save; NPC schedules,
content `clock` conditions, audio rules `{ time }` / `{ daylight }`, `engine.time.skip({ to })` and the debug panel read it. `sky()` only reads it to draw
the sun, moon, colors and season tint. So each kind of game installs what it needs:
- an outdoor day-night game: `calendar(presets.calendar.cycle), sky()` (`openWorld()` installs both; its `calendar` / `time` / `dayLength` go to the calendar);
- an indoor shop, office or dungeon with opening hours and NPC shifts: `calendar({ dayLength: 600, hoursPerDay: 24 })` and no sky at all;
- a management sim on a painted backdrop or a game with its own sky dome: `calendar()` and the game's own drawing reading `engine.calendar.timeOfDay`
  (or `engine.gfx.uniforms.uTimeOfDay`, which the calendar writes even with no sky);
- a survival game with a short brutal day and long seasons: `calendar({ dayLength: 240, seasons: [{ name: 'thaw', days: 3 }, { name: 'frost', days: 9 }] })`;
- an arena or a level at one frozen hour: `sky({ time: '18:30' })` alone (no calendar: the sky draws that fixed time; nothing has a schedule).
A game's own calendar (turns, a lunar calendar) replaces the module by meeting `modules/calendar/contract.js` (recipe 03 "Replacing a module").

## 1. Timers, events and calendar actions
Run a callback after a delay with `engine.time.after` in your game code. Use a named event if the timer should survive a save. Choose the clock from the table above.

```js
import { parseClock, formatClock } from 'threedog';
const lamp = new THREE.PointLight();

// Time-window switch: lamps on from 18:00 to 06:00 (crosses midnight). On registration, at start, after loading a save, dev.state.apply, or turning the time back, it aligns to the current time immediately (returns a handle; lampHours.remove() cancels)
const lampHours = engine.calendar.add({ between: ['18:00', '06:00'], on: () => lamp.visible = true, off: () => lamp.visible = false });

// An event when a clock time is crossed (an "action" once per day): open the market at 12:00
engine.calendar.add({ at: '12:00', run: day => engine.vars.change('marketDays'), days: [1, 3, 5] });  // only on days 1, 3, 5; a function also works: day => day % 7 === 6

// After how long: pass an event name to make it saveable (still fires after loading a save); a function cannot be saved
engine.time.after(120, 'bread:ready', { data: { oven: 1 } });
engine.events.on('bread:ready', ({ oven }) => engine.vars.change('bread'));

engine.time.every(30, () => engine.vars.change('birds'));  // every 30 calendar seconds (not 30 clock seconds)
engine.calendar.add({ at: 0, run: day => console.log('day', day) });  // every day at 00:00
engine.calendar.onSeason('winter', () => engine.weather?.set('snow', { seconds: 20 }));  // needs seasons (presets.calendar.fourSeasons) and a 'snow' weather (presets.weather.temperate)

// Clock conversion: 'HH:MM' <-> fraction of a day 0-1
engine.calendar.timeOfDay = parseClock('17:30');  // jump straight to 17:30 (see the catch-up rules below)
formatClock(engine.calendar.timeOfDay);  // '17:30' (engine.calendar.clock is the same text)
```
**Use between for states, at for actions.** A lamp on, a shop open, an NPC home are states: `between` checks the time every step, so no time jump leaves them wrong.
`at` is an event for "crossing a clock time", with these catch-up rules:
- It fires only when time moves **forward** across the time: walking naturally, `step` fast-forward, or setting `calendar.timeOfDay` later (17:00 -> 19:00
  on the same day). When several trigger points are crossed at once, `catchUp` decides: `'once'` fires once (default), `'all'` fires them all,
  `'skip'` fires none.
- Turning time **back** does not fire; it only resets the baseline: `dev.state.apply({ time })` to an earlier time, or lowering `calendar.timeOfDay` (19:00 ->
  05:50 is going back within the same day, not "a night passed").
- Loading a save does not fire; it only resets the baseline (trigger points between the save and the load are not made up).
So after "dev.state.apply back to 17:50" an `at`-driven lamp will not switch itself off: use `between`.
Length of a day: `openWorld({ camera: 'follow', dayLength: 600 })` / `calendar({ dayLength })` (calendar seconds; without it the time of day never moves,
`presets.calendar.cycle` is 360); `engine.mod('time.rate', { owner: 'game', set: 10 })` speeds things up temporarily (`remove()` on its handle undoes it; see the table above).
For "has this been done" in a story, use `engine.vars.change / set` (saved automatically).

## 2. Smooth movement between fixed steps: `engine.time.stepBlend`
Most frames fall between two fixed steps, so something moved in `onFixed` and drawn at its latest position stutters, more on a fast screen. Keep where it was before the step and draw between: `engine.time.stepBlend` is how far this frame is from the last step to the next, 0 to 1:
```js fragment
const body = { x: 0, lastX: 0 };
engine.onFixed(dt => { body.lastX = body.x; body.x += speed * dt; });  // the rules read body.x
engine.onFrame(() => { mesh.position.x = body.lastX + (body.x - body.lastX) * engine.time.stepBlend; });  // the picture only
```
The picture runs at most one step behind; rules read the fixed-step value, never the drawn one. After a teleport set `lastX` to `x` too. While frozen `stepBlend` holds still. `engine.swarm` does this by itself (recipe 15).

## 3. Skipping time (sleep until morning, wait an hour)
`engine.time.skip` moves calendar seconds and the calendar clock forward without running every fixed step, so even a game with a real-length day can sleep through
the night instantly.
```js
await engine.time.skip({ to: '06:00' });  // until the calendar clock next reads 06:00 (at 06:00 exactly: a full day; throws without a calendar dayLength)
engine.time.skip({ seconds: 600 });  // 600 calendar seconds
await engine.time.skip({ to: '06:00', fade: 0.6, save: 'auto' }); // fade out, jump, save, fade in (through flow.transition when flow is installed)
engine.events.on('time:skip', ({ seconds }) => engine.vars.change('restSeconds', seconds));  // after the jump
```
What catches up, and how:
- `time.after / every`, `calendar.add`, `day:start`, `season:change` fire **in time order, once per crossing, as if stepped** (a 3-day
  sleep fires `daily` 3 times; `catchUp` does not apply). Inside a callback `time.now('calendar')` and `calendar.timeOfDay` already read the callback's own moment.
- World records with `far` catch up the whole span in **one** `far(rec, dt)` at the end (dt in real seconds = calendar seconds / `time.speed`, the rate x the world channel's speed), near ones
  included; kinds with only `near` are not made up. Growth and respawns measured with `time.now('calendar')` (template stages, pickups, vegetation, the crop example in
  recipe 16) are exact; a far function that accumulates dt matches stepping within one far turn (`world.farEvery`); schedule NPCs end at the same
  place within one far turn of walking.
- Not run while skipping: `onFixed`, module `fixed` hooks, physics, near simulation. Every time view moves exactly as if stepped (tick, real,
  ambient, each channel by the skipped real seconds x its speed, the calendar), so timers on any channel fire and `mod`s with `for` end in order (`mod:end` as often as when stepping). So anything that must advance during a sleep is measured in calendar seconds (`time.now('calendar')`) or lives in a world record with `far`.
- A function `every` does not cut the jump into a segment per turn: it is caught up in one go at the end of each segment (the turns owed worked out by arithmetic), so a week with `every(5)` is cheap. Its callback reads the clock of the segment end, not of its own turn.
- Input is locked and gameplay frozen for the whole skip (keys pressed during the fade do nothing). With `fade: 0` (default) the time has moved when
  `skip` returns; with a fade the jump is an `engine.jobs` job spread over the frames behind the black screen, and the Promise resolves after the fade in, which needs frames (in a halted test keep calling `engine.dev.step`).
- The data world (the one a native host gives the engine) joins a skip through `world.system(name, { ..., skip(dt, done) }, fn)`; a system without that hook warns once at skip time.
- A stopped calendar (`time.rate` 0) skips as if at 1x. The jump itself is the op `time.skip { seconds }` (logged and replayable; it refuses `seconds <= 0`).
- A module that keeps its own time implements the hook `skip` (recipe 29, item 3).

### Order inside one frame
Each rendered frame runs: input poll -> the fixed steps due (`commits` applied first, then `onFixed`, module `fixed` hooks, `onFixed` `{ phase: 'late' }`, clock timers) -> `onFrame`
callbacks **in the order they were registered** -> animators (every `engine.assets.animate` model and a Character's clips) -> module `frame` hooks -> stream / jobs / batching -> render -> `afterRender` hooks.
Animators run after the whole `onFrame` list, whoever registered first: an `anim.sync / go / set` from `onFrame` shows this frame, and `onFrame` reads last frame's pose.
To read or override a pose after animation, use `character.onPose` (recipe 08) or a module `frame` hook.
When a game has several systems, a default that keeps this order in one place: one `engine.onFixed(dt => { weapons.step(dt); enemies.step(dt); })` in `main.js` instead of one registration per system (`{ phase: 'late' }` for code that reads this step's results; a game module with `before` / `after`: recipe 29).

## 4. Verify
- Without waiting real time: in a test or the console, `engine.calendar.timeOfDay = parseClock('17:59'); engine.dev.step(5)`, then look at the result (`step`
  returns the describe).
  Time-window switch: after `await engine.dev.state.apply({ time: '17:50' })` read the state immediately (between has already aligned), then
  `engine.dev.step(...)` across the boundary.
- Is skip the same as living through it? `const r = await engine.dev.checkSkip(600)` skips 600 calendar seconds, rewinds, steps the same span and compares the saved state: `{ ok, diffs: [{ path, a, b }] }`
  (a = skip, b = step; `{ ignore: ['parts.world', 'parts.rigid', 'parts.random'] }` drops paths; it refuses while frozen or with the clock stopped). Skip runs no near simulation, so a moving player/NPC
  or a settling physics body always differs: ignore those parts and read the rest. It leaves the world at the stepped state, so run it on a scratch playthrough or in a test. A diff usually means a
  module with its own time lacks a `skip` hook. `await engine.dev.checkSave()` does the same for save -> load (a diff names a save part whose `load` does not restore what `save` wrote).
- Why did it fire (or not)? `engine.events.traceSize = 200` records each event with the event or op that caused it: `events.trace('item:add').at(-1).chain`. Failed ops, sight queries and NPC state changes are entries too (with `code`); `events.note(name, { obj, code, data })` adds your own and `events.traceFocus(id)` makes one object verbose (the ring is bounded; size 0 costs nothing). Details: recipe 03 section 12.

## Time channels
- `engine.onFixed(dt => moveEnemies(dt), { channel: 'enemies' })`: dt is that channel's scaled dt. Without `channel` dt is real (1/60): cooldowns
  and UI timers are not slowed by bullet time by accident.
- `engine.players.add` drives the player on channel `'player'`; `new Character(engine, { channel })` picks one for other characters.
- `engine.world.define('slime', { simulate: { near, far, channel: 'enemies' } })`: near and far dt follow the channel too (NPCs: their own channel).
- `engine.time.rate` is the calendar speed (fast-forward a day), separate from the channels.
- One time source: `engine.time.tick` is the only counter; `engine.time.now('real' | 'ambient' | 'calendar' | channel)` are read-only views of it
  (recipe 02 "The time table"). Passing time is `engine.time.skip({ seconds })`: every view moves as if stepped, timers fire in order, far NPCs and
  the calendar catch up. Writing `engine.time.now('calendar')` throws (it is a view).
- Timers: `engine.time.after(s, fnOrEvent, { data, channel, name })` (`name`: one timer per name, the same name again restarts it, `engine.time.left(name)` reads the seconds left, 0 = ready; a named event timer is saved, so a cooldown survives load and skip) / `time.every(s, fn, { channel })` on any view (default `'calendar'`; `'real'`
  ignores bullet time; `'enemies'` slows with it). One queue: `remove()` takes effect at once, even later in the same step.

## Fixed-step order: `onFixed(fn, { phase })`
`'early'` (default) runs before every module (the player has not moved yet this step); `'late'` runs after all modules and before the clock (hit
checks that need this step's player position). The order never depends on which line registered first.
