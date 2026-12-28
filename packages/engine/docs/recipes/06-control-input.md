# Control and input: who steers a character, keys, gamepad, rebinding

> **Covers:** who steers a character: the control slot, script moves, vehicles, your own mover; input: modules declare actions, the game binds keys, contexts, rebinding, local players.
> **Use when:** a quest, cutscene or vehicle takes over a character. Or: keys, mouse, gamepad or touch.
> **Shortest:** `engine.control.take(character, { owner, step })`. Or: `createEngine({ bindings: { attack: ['KeyJ', 'Mouse0'] } })`.
> **Sections:** Who takes what: who drives the · Control is not the body · Moved by script: ride a boat, · Vehicles · Saves · Advanced: your own mover (flight, swimming, · 1 Input: modules declare actions, the game · 2 Bind keys (the game) · 3 Contexts: the top one wins · 4 In a module: declare, read, leave · 5 What the engine tells you · 6 Rebinding (the player) · 7 Fullscreen and browser keys while playing · Local players on one screen · 8 Read a key while the world

Every engine character (the player, an NPC, a hand-built `Character`) has one control slot. Ordinary Three.js objects do not need this service. One owner is in charge of it at a time, and only that
owner moves the character. Take it, steer, give it back:

```js fragment
// a quest walks the guard to the gate; its schedule waits and carries on afterwards
const escort = engine.control.take(guard, { owner: 'escort', layer: 'script', step: (dt, ch) => ({ x: 0, z: 1 }) });
escort.remove();

// a roll: the keys pause for 0.4 play seconds, then come back
const roll = engine.control.take(engine.players.local.character, { owner: 'roll', layer: 'script', step: () => ({ x: 0, z: 1, run: true }) });
engine.time.after(0.4, () => roll.remove(), { channel: 'real' });

// no step: move it from your own code; move() does nothing while someone above holds it
const h = engine.control.take(drone, { owner: 'ai', layer: 'script' });
engine.onFixed(dt => h.move(dir.x, dir.z, false, dt));

engine.control.of(engine.players.local.character);  // { owner: 'timeline', layer: 'cutscene', waiting: [{ owner: 'walkTo', layer: 'script' }, { owner: 'player-input', layer: 'base' }] }
engine.describe().control;  // the same for every held character, by id
```

What to remember:
- **Layers, lowest first**: `base` (the character's own driver: the player's keys, an NPC's behaviour) < `script` (walkTo, quest scripts, AI
  orders; the default) < `cutscene` (timeline) < `physics` (a ragdoll: nothing can steer a limp body) < `net` (another machine drives it). The highest holder is in charge.
- **A higher holder pauses the lower one, it does not cancel it.** When the cutscene ends, the walk it interrupted goes on; when the walk
  arrives, the keys work again. Nobody has to remember what to restore.
- **One owner per layer.** Two different owners on the same layer is `[control-conflict]` in every build, naming both: end the old one first
  (`h.remove()`), or take another layer. The same owner taking again just replaces its own hold.
- **A held character moves only through its holder.** `character.move()` from anywhere else is `[control-bypass]` in development: the bug where
  keys, a walk and a cutscene all pushed one body in the same step and the last one won.
- **`step(dt, ch)`** returns `{ x, z, run }` (world direction, length 0-1 scales the speed), `null` (stand still: gravity and the idle pose go on)
  or `false` (do not move this step: you placed it yourself). `dt` is the character's time channel, so bullet time slows it too.
- **Inside a module** use `ctx.control.take(ch, { ... })`: the owner defaults to the module, and everything it holds is handed back when the
  module goes (unloaded, rolled back, replaced).

## Who takes what: who drives the player body
| Driver | Layer | Owner | Notes |
|---|---|---|---|
| `engine.players.add({ drive, body: {} })` | base | `'player-input'` | `drive(player, input, dt) => ({ x, z, run })`; left out it walks, jumps and leaves vehicles; yours owns all of that |
| NPC behaviour (schedule, wander, your own) | base | `'npcs'` | paused near and far while anything above holds the NPC; kept by NPC id, so it survives the model being rebuilt |
| `character.walkTo(target)` | script | `'walkTo'` | paused under a cutscene (no progress, no stuck clock), resumes after |
| `timeline.play(steps, { actors })` | cutscene | `'timeline'` | `actors` defaults to the local player; `[]` drives nobody; a `path` step adds its character. Resolves `{ ending, error? }`: `'finished'`, `'skipped'`, `'dropped'` (a load, new game or dispose took its state) or `'failed'`; `timeline:end` carries the same. While the player is an actor, the `'cutscene'` input context is up |
| `net()` | net | `'net'` | a client holds every character the host drives; the host holds each peer's avatar. Taking one is `[control-net]`: change it with an op the host runs |

Two cutscenes running at once are one owner (`'timeline'`), counted per character, so they never conflict; the slot goes back when the last
one using that character ends.

## Control is not the body
**Control** decides where to go. **The mover** (`character.mover = 'auto' | 'manual'`, or your own function) decides how the body gets there: integration,
collision, gravity. They never mix: a cutscene can take a character on the default mover, and a `'manual'` mover can be steered by the
player's input. `mover: 'manual'` is for a game that writes the position itself; it still needs someone in control to call `move()` each
step (a `control` function returning `null` does).

## Moved by script: ride a boat, a lift, an elevator, a ladder
Move the player by script in one of three ways. Pick by what the player may still do.

| Case | Use | The player |
|---|---|---|
| A floor that moves: lift, elevator, raft, moving platform | `characters.support(deck)` (recipe 15, Platforms) | keeps walking and jumping, is carried |
| A ride on a route: boat, cable car, being carried up stairs | `engine.control.take` with `step: () => false` | steers nothing, gravity is off, your code places it |
| Climbing: ladder, rope, wall | `mover: 'manual'` plus the `states` option | moves on the axis you write, the climb clip plays |

```js fragment
// a ride: keys and gravity stop while the hold lasts; the seat is a point in the boat's own space
const seat = new THREE.Vector3(0, 0.6, 0);
const ride = engine.control.take(engine.players.local.character, { owner: 'boat', layer: 'script', step: (dt, ch) => {
  boat.updateWorldMatrix(true, false);
  boat.localToWorld(ch.root.position.copy(seat));
  ch.syncRecord();
  return false;  // placed by hand this step
} });
```
To lock the player's input during a scripted ride, one line: `const lock = engine.input.push('ride');` and `lock.remove()` at the end.
Gravity comes back the moment the hold ends, so end a ride where the character can stand: `player.placeAt(pier)` then `ride.remove()`, both in a
fixed step or an op. The camera and saves follow the position as usual.

```js fragment
// a ladder (the landing point must be ground or a registered platform, engine.characters.support; anywhere else it drops to what is below): engine.players.add({ body: { clips: { climb: 'Climb' }, states: () => climbing ? 'climb' : null } }).character, then call this when the player uses the ladder
let climbing = false;
function climb(player, top) {  // top: { x, y, z }, where it steps off, on ground or a registered platform
  climbing = true; player.mover = 'manual';  // no gravity, the position is yours
  const h = engine.control.take(player, { owner: 'ladder', layer: 'script', step: (dt, ch) => {
    const up = (engine.input.down('moveForward') ? 1 : 0) - (engine.input.down('moveBack') ? 1 : 0);
    ch.root.position.y += up * 2 * dt;
    if (ch.root.position.y < top.y) return null;  // null: the mover runs, so states picks climb
    climbing = false; ch.mover = 'simple'; h.remove(); ch.placeAt(top);
    return false;
  } });
}
```

## Vehicles
Getting into a vehicle does not change who controls the character: the player's input (`'player-input'`) drives the car while seated. A
cutscene that takes the player while driving stops the steering; the rider stays on its seat.

Holding a car on the grid (a countdown, after the finish) is the same take, plus the brake, since a released pedal only rolls:
```js
const hold = engine.control.take(engine.players.local.character, { owner: 'race', layer: 'script', step: () => null });  // the keys stop driving
engine.onFixed(() => { if (hold.active) car.drive(0, 0, 1); });  // throttle, steer, brake
hold.remove();  // go
```

## Saves
Holds are not saved: they are running code (a walk, a cutscene, a quest step), and that code takes control again after a load. `walkTo` resolves
`'cancelled'` on whatever ends the walk: a load or new game, a level change, `placeAt`, a seat, physics taking the body, the character going. To go on, call it again.

## Advanced: your own mover (flight, swimming, wall running)
Only for a body the built-in movers cannot move. Most games stop at the sections above.

Control decides where to go, the mover decides how to move. A mover is `(character, engine) => ({ name, move(x, z, run, dt, y), dispose? })`; `y` is the up part of the direction (a control step returns `{ x, y, z }`, default 0, and `walkTo` and NPCs pass it towards the path's next point). It writes `character.root.position`.

```js fragment
const fly = (c, e) => ({ name: 'fly', move(x, z, run, dt, y) {
  const p = c.root.position, v = c.stat('speed') * dt;
  p.x += x * v; p.y += y * v; p.z += z * v;
  c.grounded = false; e.characters.kit.ownState(c, 'fly', v / dt);
} });
const held = engine.mod('character.mover', { owner: 'wings', id: 'player', set: fly });  // for a while: held.remove() puts back what was there
engine.players.local.character.mover = fly;  // or for good
```

A mover that keeps something in the physics world gives it a `leave()`: the engine calls it when another mover takes over, and `move` runs again when it is back. The default `'auto'` mover does this: it walks with the Rapier controller inside the physics region and with the grid walker outside (in at 40 m of a physics source, out at 48 m), so an NPC leaving it leaves no capsule behind.

Contact is opt-in: `engine.characters.kit` has `kit.beginMove`, `kit.groundAt`, `kit.endMove`, `kit.ownState`. Call `kit.beginMove` first and `kit.endMove` last to be carried by platforms and keep `safeGround` and the fall check. A mover that calls neither owns contact. The rule takes the built-in names too, and `false` means `'manual'`; it is not saved, take it again after a load. What a mover must have: `modules/characters/mover.contract.js`.

## 1. Input: modules declare actions, the game binds keys
- **A module declares** an action and the context it is read in, never a key: `ctx.input.define('choice1', { context: 'dialog' })`.
- **The game binds** keys: `createEngine({ bindings })`, `engine.input.bind(...)`, or a ready map from `presets.bindings`.
- **The player rebinds** in the settings menu, which calls `engine.input.bind(action, keys, { layer: 'settings' })` and saves it.

Only the basics have default keys: WASD / arrows move (`moveForward` ...), `confirm` (Space / Enter / pad A),
`cancel` (Esc / pad B) and the UI cursor (`uiUp` ...). Every other key in your game is a line you wrote.

## 2. Bind keys (the game)
```js
import { createEngine } from 'threedog';
import { presets } from '@threedog/kits/presets';
const engine = createEngine({ canvas, bindings: {
  attack: ['KeyJ', 'Mouse0', 'PadX'],  // keyboard, mouse buttons (Mouse0 / 1 / 2) and gamepad buttons go in one list
  ...presets.bindings.dialogNumbers,  // 1-9 pick dialogue choices
  ...presets.bindings.debug,  // F3 debug panel, F4 trigger wireframes
} });
engine.input.bind('dodge', ['ShiftLeft']);  // later, in code; returns a handle, remove() takes the keys away
engine.input.bind(presets.bindings.rtsRotate);  // a whole map at once: rotateLeft Q, rotateRight R
engine.input.define('brake', { context: 'vehicle', label: 'Brake', keys: ['KeyB'] });  // your own action with a context and a label for the menu
engine.onFixed(() => { if (engine.input.pressed('attack')) swing(); });  // gameplay keys are read in the fixed step
```
`presets.bindings`: `walk` (run / jump), `interact`, `inventory`, `quests`, `photo`, `gridRotate` (rotate), `brake`, `dialogNumbers` (choice1..9),
`rtsRotate` (rotateLeft / rotateRight), `cutsceneSkip` (skip: Backspace; cancel always skips), `debug` (debugPanel F3, triggersDebug F4). Spread one
and override a key like any object: `{ ...presets.bindings.rtsRotate, rotateLeft: ['KeyZ'] }`. No module takes a keys option: a module only declares
its actions (gone with the module), the game binds them; `[]` is deliberately no key. Fullscreen key and first-click fullscreen: §7.

**Analog: `input.value(action)`** is 0..1: a held key reads 1, a gamepad trigger reads how far it is pulled, the most over all the action's keys. Bind both and a throttle works on keyboard and pad: `bindings: { accelerate: ['KeyW', 'PadRT'] }`, `car.throttle = engine.input.value('accelerate')` in `onFixed` (a snapshot of the step, like `down`; contexts, gates and seats work the same, `seat.value(action)`). The trigger's pull starts after the dead zone, the shared value `pad.triggerDeadzone` (default 0.1; `engine.mod('pad.triggerDeadzone', { owner, set })`) and runs to 1 at full pull. `down` / `pressed` on a trigger key fire from half way, the same on every pad. Sticks are not actions: they are `engine.input.axis` and look.

## 3. Contexts: the top one wins
Every action belongs to one context. The stack starts with `walk`; a module or the game pushes others: `vehicle` (pass: unrelated `walk` actions
keep working), `dialog`, `menu`, `cutscene` (opaque: nothing below reads). The top context wins a key both bind. A local-player seat (`addSeat`) is judged by its own keys: a pass-through context shadows a seat's action only where that seat's keys collide.
```js
const car = engine.input.push('vehicle', { pass: true, owner: 'car' });  // brake (context vehicle) reads now; car.remove() pops it
engine.describe().input  // { stack: ['walk', 'vehicle(owner: car)'], unbound: [], rebound: { attack: ['KeyK'] } }
```
Details of switching (next fixed step, no stuck keys, focus loss): recipe 05 §4.

## 4. In a module: declare, read, leave
```js
const sprint = () => ({ name: 'sprint', type: 'rules', install(e, ctx) {
  ctx.input.define('sprint', { label: 'sprint.action' });  // no keys: the game binds 'sprint'
  ctx.input.define('sprintHud', { label: 'sprint.hud', optional: true });  // optional: reading it unbound is silent
}, fixed(dt, e) { if (e.input.down('sprint')) boost(e.players.local.character); } });
```
Everything a module declares or binds through `ctx.input` leaves with it (rollback, `replaces`, dispose).

## 5. What the engine tells you
- **`input-unbound`** (dev, once per action): a module needs an action nobody bound. The message names the action, its context and the bind line.
  `engine.input.isUnbound('interact')` asks the same thing: true for no key at all, false for any key, an optional action or `[]` (no key on purpose).
- **`interaction-no-key`** (dev warning, once per action): interactions were added to an action with no key (rule R51 warns in `check` too). A click-only or touch-only game is right: `engine.input.bind('interact', [])` says so and ends the warning.
- **`input-bound-twice`** (dev throws; release: the later wins): two owners bind one action, e.g. the game's `createEngine({ bindings })` and a
  module's `ctx.input.bind` for the same action. Keep one. The same owner binding again only replaces its keys.
- **`input-action-context`**: two owners declare one action in different contexts. Rename one, or use the same context to share it.
- `describe().shared['input.keys[attack]']` says who bound the keys now in effect (writer `game`, `settings` for the player's choice, or a module).

## 6. Rebinding (the player)
`engine.input.bind('attack', ['KeyK'], { layer: 'settings' })` is the player's choice, on top of the game's keys; `engine.input.bind('attack', null, { layer: 'settings' })` gives the game's back (one action; `engine.settings.reset('bindings')` gives back all).
`engine.input.describe().rebound` lists them (the settings menu saves exactly that and restores it at start, even before the module declaring an action is
installed). The settings menu's key page, its reset button and its save all go through `bind` with `layer: 'settings'`.
A gamepad whose `mapping` is not `'standard'` (cheap USB pads, some browsers on Linux) has its buttons in another order: the engine still reads them by index, so the player's rebinding fixes it. It says so once: the event `input:padMapping` ({ id, mapping }) for a settings screen to show a hint, `describe().input.nonStandardPads`, and the dev warning `input-pad-mapping`. SDL's pads (native) are always standard.

Bindings store the key's place (`KeyW`), hints show the letter printed there: `engine.input.label('jump')` and every on-screen prompt read the player's layout, so an AZERTY player bound to `KeyW` sees "Z". The browser asks `navigator.keyboard.getLayoutMap()` (Chromium; elsewhere it learns a key's letter from the player pressing it), native asks SDL's keymap; both update when the layout changes. A game never converts keys itself.

## 7. Fullscreen and browser keys while playing
`createEngine({ autoFullscreen: true, bindings: { fullscreen: ['KeyF'] } })`: the first click or key press enters fullscreen once, F switches (the action has no default key).
`engine.page.setFullscreen(on)` (`!engine.page.fullscreen` toggles) (inside a click or key handler) resolve `false` when refused, the reason in `describe().page.fullscreenError`;
`engine.page.fullscreen`, event `page:fullscreen`. The canvas's parent goes fullscreen, so menus come along. Menus and text fields keep the key. The settings graphics tab has a
switch and the stored `autoFullscreen` preference.

Playing (no menu or dialogue context, not paused) stops the browser acting on any key the game binds, modifiers included (Ctrl+S, F1, `/`, Backspace);
menus, pause and text fields get them back. `createEngine({ blockBrowserKeys: false })` turns it off. In dev, F5, Ctrl+R, F12 and Ctrl+Shift+I stay the browser's.
Limits: outside fullscreen Ctrl+W/T/N and Alt+F4 cannot be blocked; Esc always leaves fullscreen and pointer lock. In fullscreen on Chromium only, Keyboard Lock
captures the bound keys (Ctrl+W too; Esc then needs a long press), with no call of your own.
A desktop wrapper (Electron) can block all.

## Local players on one screen
A seat is one player's own keys and gamepad. It reads like `engine.input` (`axis`, `down`, `pressed`, `released`), so a control function works on either.

```js
const two = engine.input.addSeat({ pad: 1, keys: { moveForward: 'KeyI', moveBack: 'KeyK', moveLeft: 'KeyJ', moveRight: 'KeyL', jump: 'KeyU' } });
const p2 = engine.players.add({ id: 'two', input: two, body: { spawn: [4, 0, 0] } }).character;
```

The seat's pad leaves `engine.input` and answers the game's pad bindings on this seat alone, so `bind('jump', ['PadA'])` works for it as written. A seat's keys are its own list: keep them out of the first player's bindings. Two seats on one pad or key, or one seat on two players, throw `input-seat`.

`engine.players.local.character` stays the first player; `p2` has its own saved world record; `players.get('two').remove()` takes it away. One screen, one camera. A seat's `interact` key acts as its own player (`ctx.actor`); the prompt shows the local player's choice alone.

## 8. Read a key while the world is frozen: a menu's own keys (`pressedRaw`, `toggleOnKey`)
A menu reads its keys with `engine.input.pressedRaw(action)` in an `engine.onFrame` hook (it ignores input contexts). To open and close a window on one key, call `toggleOnKey(engine, win, 'menu')` there once per frame.
