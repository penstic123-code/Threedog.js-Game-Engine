# Combat: rays, picking, lock-on, action games, many bullets

> **Covers:** a ray from the screen center or the pointer: shooting, selecting, tapping; an action game's own rules: health, attacks, guns, enemy AI, drops, win and lose; swarm: thousands of shots, crowds, pickups or debris in one draw.
> **Use when:** the player aims, clicks or taps at something in the scene. Or: combat on top of the engine's systems. Or: very many simple moving things.
> **Shortest:** `engine.rays.pick(x, y)` or `engine.rays`. Or: the working example `examples/action/` (§5 says what goes where). Or: `engine.use(swarm())`, then `engine.swarm({ name, capacity, geometry, material })`.
> **Sections:** 1 A first-person shooting range (copy it · 2 What happens after a hit · 3 Testing · 4 Action game wiring: hp, attacks, guns, · 5 What goes where · 6 Rules that keep it replayable · 7 Guns: hitscan shots, spread, recoil · 8 Mouse attack and pointer lock · 9 Movement: jumps, speed effects, bullet time, · 10 Swarm: shots, crowds, pickups, debris by · Which tool for many things · The id rule: handles and rows · Hits: `near` · The same thing in other games · Drawing · Time, saves, limits · Pure picture: GPU compute

Works with any camera (`follow`, `firstPerson`, `rts`, `fixed`): strategy selection, tile taps and shooters use the same ray. The example is first person; a score display needs `hud()`.
`engine.rays.pick(ndcX, ndcY, opts)`: screen coordinates -1..1 (0, 0 is the center, the first-person crosshair); returns the nearest hit `{ point, distance, object, ... }` or null. **To hit only your own targets, pass `targets: [objects]`; no registration needed.**

## 1. A first-person shooting range (copy it and it runs)
```js
import { createEngine, THREE } from 'threedog';
import { hud } from '@threedog/kits/rpg';
import { openWorld } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { createPicture } from './picture/index.js';  // the game's own picture, plain three.js (recipe 21)
import { terrainPreset } from '@threedog/terrain-noise';

const engine = createEngine({ canvas: document.getElementById('view'), lights: false, saveKey: 'range' });
engine.use(openWorld({ seed: 7, terrain: terrainPreset(), camera: 'firstPerson' }), hud());  // camera (required): 'follow' | 'firstPerson' | 'topDown' | 'fixed', or pass a rig factory like firstPersonRig({ height: 1.7 })
engine.use(createPicture());
const { picture } = engine;
engine.input.define('shoot', { label: 'Shoot', keys: ['Mouse0', 'KeyF'] });  // the left mouse button is a key too (Mouse0 / Mouse1 / Mouse2); either it or KeyF works
engine.players.add({ body: { ...presets.player.aim, spawn: engine.characters.findSpawn([0, 0, 0], { minH: 3, maxH: 14 }) } });
Object.assign(window, { engine, picture });
await engine.start();  // place targets after the terrain is generated

// Targets: ordinary three.js objects. Put your own data in target.userData; managing them with a Map / Set is faster than traversing the scene
const targets = [];
function addTarget(x, z) {
  const t = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.1, 16), new THREE.MeshLambertMaterial({ color: 0xd9534f }));
  t.rotation.x = Math.PI / 2;
  t.position.set(x, engine.ground.height(x, z) + 1.5, z);
  engine.add(t); targets.push(t);
}
const p0 = engine.players.local.character.position;
for (let i = 0; i < 6; i++) addTarget(p0.x + (i - 2.5) * 3, p0.z - 15);

let score = 0;
const scoreHud = engine.hud.add({ kind: 'counter', id: 'score', label: 'Hits', value: 0 });
engine.describe.add('range', () => ({ score, targets: targets.length }));  // dev bridge: threedog describe range; in code the part sits under its name: engine.describe('range').range.score

const shotOrigin = new THREE.Vector3(), shotDirection = new THREE.Vector3();
engine.onFixed(() => {  // consume each shoot press in a fixed step
  if (!engine.input.pressed('shoot')) return;  // "just pressed" from the fixed-step snapshot; one click counts once
  const rig = engine.cameras.live().rig;  // this example uses firstPersonRig
  shotOrigin.copy(engine.players.local.character.position); shotOrigin.y += rig.height;
  const cp = Math.cos(rig.pitch);
  shotDirection.set(-Math.sin(rig.yaw) * cp, Math.sin(rig.pitch), -Math.cos(rig.yaw) * cp);
  const hit = engine.rays.cast(shotOrigin, shotDirection, { targets });  // current body and aim, without camera smoothing or head bob
  const t = hit && targets.find(x => x === hit.object || x.getObjectById(hit.object.id));
  if (!t) return;
  engine.remove(t); targets.splice(targets.indexOf(t), 1);
  scoreHud.set({ value: ++score });  // set() updates the element the handle owns
});
```
- **Aim timing:** this example reads the live rig's angles. A deterministic replay must also record or update aim on its fixed timeline; fixed-step firing alone does not make frame-sampled mouse input deterministic.
- **Where fire and reload live**: the engine has no weapon system. In a game with ammo they are the game's ops (`engine.ops.define('weapon.fire', ...)`, recipe 03), so a key, a test and the dev bridge run one path; the fixed step above only calls `engine.ops.run`.
- **Finding the target again**: for a multi-mesh target `hit.object` is the piece hit: set `userData.target = true` on the root, then `let o = hit.object; while (o && !o.userData.target) o = o.parent;`.
- **Not `pointer.clicked`**: it is true for one frame only and a fixed step can miss it. Keep `clicked` for UI and ground clicks (onFrame); bind firing to a `Mouse0` action and read `pressed` in onFixed.
- **Picking instead of shooting**: for the mouse position use `engine.rays.pick(engine.input.pointer.ndcX, engine.input.pointer.ndcY, { targets })`; with
  the mouse locked in first person use `(0, 0)`. To click the ground (move, place) use `screenToGround(engine, ndcX, ndcY)`.
- **The first click**: first person needs one click on the canvas to lock the mouse; that press is not delivered as `Mouse0` or a click (the same after Esc and a re-lock). `swallowLockClick: false` on the camera delivers it.
- **Gamepad**: `keys: ['Mouse0', 'KeyF', 'PadRT']` (names feed the settings table and prompts). A touch tap is not `Mouse0`: `engine.input.addTouchButton('shoot', 'Shoot')`.
- To hit terrain / houses / registered static objects, don't pass `targets` (the default hits what was registered with `rays.addStatic`); to hit rigid
  bodies too, pass `targets: 'all'`.

## 2. What happens after a hit
- Hit-point effect: `engine.gfx.particles.emit(name, hit.point)` (install `particles()` first, recipe 25).
- For bullets with flight time (arcs, enemies dodging): don't use a ray; write `world.add({ kind: 'bullet', ... })` + `world.define`, see `16-world.md`.
- Distance limit: `engine.rays.pick(0, 0, { targets, far: 60 })`.
- Recoil: `pick` casts from the camera as last drawn, so a `rig.yaw` / `rig.pitch` write reaches it on the next drawn step. For several shots in one step with recoil between them, build the direction from the rig's angles and use `engine.rays.cast`.
- Score, ammo: `hud.add({ kind: 'counter' | 'bar' })`; saved numbers go in `engine.vars` (`engine.vars.change('score')`); call the handle's `set()` to sync the display.

## 3. Testing
```js fragment
engine.dev.halt();
engine.input.simulate('shoot'); engine.dev.step(0.1); engine.input.simulate('shoot', false);  // simulate a click on the action bound to Mouse0 (use your action name)
// To hit a specific target: first aim the camera at it with engine.cameras.live().rig.lookAt(target) (first person), then click
```
From the command line: `threedog press Mouse0` (the same as pressing a keyboard key), then look at `describe range`:
```
threedog press Mouse0
threedog describe range
```

## 4. Action game wiring: hp, attacks, guns, enemy AI, drops, death, win and lose without engine combat rules
The engine has no health, damage, hit detection or death: the game writes them on existing systems. Example: `examples/action/` (page `/action.html`, rules in `main.js`, room in `content/`).

## 5. What goes where: sword (melee) combat, enemy hit points, damage, AI
| Piece | Built on | In the example |
|---|---|---|
| The room, the enemy and its stats (hp, damage, drop) | content `templates` + `props` with ids (recipe 04) | `content/templates.js` `slime: { model, static: false, state: { hp, maxHp, damage, cooldown, drop } }` |
| Player hp, attack cooldown, game over | plain object + `engine.describe.add` + `engine.saves.define` | `const game = fresh()` |
| Attack, damage, enemy hit, death | ops with `can` / `run` (recipe 03), so keys, the dev bridge, MCP, tests and the AI run one rule | `player.attack`, `enemy.damage`, `enemy.attack`, `player.die` |
| Enemy AI (chase, face, strike) | `engine.world.define(kind, { simulate: { near, channel? } })` (channel: bullet time reaches it, section 4), a fixed step per near record; it strikes with `ops.run(..., { actor: rec.id })` | `world.define('slime', { simulate: ... })` |
| Gameplay keys | content `actions` (`attack: { keys: ['Mouse0', 'KeyF'] }`), read with `input.pressed` in `onFixed` | `onFixed` runs `player.attack` |
| Drop | `engine.world.add({ kind: 'pickup', position: at, id, pickup: { give: item } })` inside the death op; E picks it up through `interactions`, into the bag of whoever presses | `${id}-drop` |
| HUD, death screen, retry, save keys | `onFrame`: a `hud.add` bar's `set()`, `toast`, `engine.session.newGame()` | the frame hook |

## 6. Rules that keep it replayable
- Damage, cooldowns and AI run in fixed steps or ops only (`onFixed`, `world.define`, `ops.run`), never in `onFrame`, so the result is the same at
  any frame rate and a save loads bit-identical.
- An enemy that dies is `world.remove(id)`: the save remembers it is gone. A per-step value (the enemy's cooldown) is written straight onto the record
  inside `simulate` or an op; a discrete one (its hp) goes through `world.set`.
- Hit detection is the game's: the example tests distance and angle against the record's `facing`; swords on bones would raycast or test shapes (§7).
- `player.die` decides what death does: `respawn` (`player.placeAt(spawn)`, full hp), `restart` and `gameover` (both `engine.session.newGame()`, async, so from the frame hook, not the op).
- What a fight sets up, falling undoes: `respawn` leaves a closed gate, blocked area, locked camera or boss phase in place, and a spawn point may be unwalkable. Keep one function that undoes the fight; call it from `player.die` and on a win.
- A blow that ends a contact ends it for both sides: a stomp, a dash through or a parry needs a short window in which that enemy cannot hurt the player, or its touch damage lands the step after. Each of these gets a scenario that loses and one that wins (recipe 28 section 2b).
- Win and lose are the game's rule too: one state field, judged last in the fixed step so it sees this step's hits. The end screen is a `createWindow`
  with `closable: false` (recipe 11).

## 7. Guns: hitscan shots, spread, recoil
A hitscan weapon fires a ray, not a projectile (many real bullets in flight are `engine.swarm`, recipe 15). The shot is an op, so a key, a test and the dev bridge fire the same one.
- **The ray**: `engine.rays.cast(origin, direction, { far: range })` gives the nearest level or registered static mesh; `{ targets: 'all' }` adds rigid bodies.
  An enemy that is neither: test its shape along the same ray and keep the nearer hit, so walls stop shots.
- **Aim**: build the direction from the live rig's `yaw` / `pitch` (`engine.cameras.live().rig`), not from `engine.camera`: the camera's matrix is only written on a drawn frame, so a fixed step or a test would read an old aim.
- **Spread**: bend the direction with `engine.random`, so a replay fires the same shots.
- **Recoil**: in the op, add to the rig's `pitch` and `yaw`, and let the view settle back in `onFixed`; the next shot's aim sees the climb. A first-person rig looks up with positive pitch, the follow camera with negative. The gun model's kick and the muzzle flash read the shot from an event in `onFrame`: they show, they change no rule.

## 8. Mouse attack and pointer lock
`followRig({ ...presets.camera.overShoulder })` locks the mouse on a click. While locked, mouse buttons still arrive as `Mouse0`..`Mouse4` keys, so
`attack: { keys: ['Mouse0'] }` works in both states. The click that takes the lock is swallowed, so it does not swing; `swallowLockClick: false` delivers it.
`presets.player.aim` turns the player toward where the camera
looks, so a swing goes where you aim. The rules do not need the picture: `?picture=none` runs them under the engine's placeholder lights; the whole picture is
`examples/action/picture/`.

## 9. Movement: jumps, speed effects, bullet time, platforms, falling
```js fragment
engine.players.add({ body: { ...presets.player.thirdPerson, maxJumps: 2 } });  // double jump: the same jump key twice
engine.players.local.character.launch(16, { owner: 'pad' });  // a jump pad / spring
engine.mod('move.speed', { owner: 'haste', id: 'player', mul: 1.2, for: 5 });  // haste for 5 s; no id = every character (mud, wind)
engine.time.channel('enemies');  // once, before anything uses it: a channel of your own
engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35, for: 2 });  // bullet time: enemies on channel 'enemies' at 35%
engine.world.define('slime', { simulate: { near: chase, channel: 'enemies' } });  // world records (the enemy AI above) get the slowed dt
engine.onFixed(dt => moveShots(dt), { channel: 'enemies' });  // your own enemy logic on the same slowed dt
engine.characters.support(liftMesh);  // a moving platform: move liftMesh any way, riders follow
engine.players.local.character.mover = 'manual'; /* a cutscene, your own physics */ engine.players.local.character.mover = 'auto';  // take over, give back
```
- **Jumps**: `jump()` is buffered for `jumpBuffer` s (default 0.12) and uses coyote time (`coyoteTime`); in the air it is an
  air jump while `maxJumps` allows, at `airJumpSpeed` (default `jumpSpeed`). `jump({ air: false })` = ground only. `addJumps(n)` / `resetJumps()` for
  pickups and wall touches, `launch(speed, { owner })` for jump pads (emits `character:launch`), `jumpState()` reads `{ grounded, coyoteLeft,
  bufferLeft, jumpsUsed, jumpsLeft, vy }`. `character:jump` carries `{ air, index }`. Writing `player.vy` yourself is fine: it is an impulse.
- **Speed, gravity, jump height, can-jump**: the fields (`player.speed = 6`) are the game's base values; effects go through `engine.mod('move.speed' |
  'move.runSpeed' | 'move.gravity' | 'move.jumpSpeed' | 'move.canJump', { owner, id?, set | add | mul | clamp, for? })`, so stamina (run = walk), haste
  x1.2 and mud x0.6 combine and end in any order. `player.stat('speed')` reads the result. A stun: `engine.mod('move.canJump', { owner: 'stun', id:
  'player', set: 0, for: 0.8 })`. `move()` takes no speed argument; the direction's length (0-1) scales the speed.
- **Bullet time / time channels**: a character the engine drives moves and animates on `character.channel` (player `'player'`, NPCs `'world'`), so
  `engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35 })` slows NPCs added with `npcs.add({ channel: 'enemies' })` (far ones too) and
  `onFixed(fn, { channel: 'enemies' })` code; world records follow only with `world.define(kind, { simulate: { near, channel: 'enemies' } })` (without it they
  keep the 'world' pace while everything else slows); `time.after(1, 'poison:tick', { data, channel: 'enemies' })` slows a timer with them. The player keeps
  full speed unless you mod `'time.player'`. Your own `player.move(x, z, run, dt)` uses the dt you pass. Effects end in any order (recipe 02).
- **Platforms**: `characters.support(object, { id?, safe?, carry?: 'position' | 'position+yaw', inherit? })` returns `{ id, remove() }`. The rider
  compares the platform's matrix with the one it recorded, so it does not matter whether the platform moves in your `onFixed` before or after the
  player, in a timeline or in physics. `player.support` says what it stands on (`kind: 'ground' | 'platform' | 'collider' | 'water' | null`, the
  platform's `velocity`); jumping off keeps the platform's speed until landing. With `mover: 'rapier'` give the platform a collider as well.
  **What it needs**: the standing height is the top of the bounding box of every mesh under the object you pass, over its footprint. Pass the floor mesh, not the whole model (a mast's top would be the floor, and the character passes under it). A character gets on when its feet are at most `stepHeight` below the top, or falls or is placed onto it (`placeAt`).
  ```js fragment
  const raft = new THREE.Group(), deck = new THREE.Mesh(new THREE.BoxGeometry(3, 0.2, 2), wood);
  raft.add(deck, mast); engine.scene.add(raft);
  engine.characters.support(deck, { id: 'raft' });  // the deck, not the raft with its mast
  engine.onFixed(dt => { raft.position.x += 1.5 * dt; });  // the player on it is carried
  ```
  A ride the player does not steer is `engine.control` instead (recipe 06, Moved by script).
- **Falling out**: `engine.players.add({ body: { ..., fall: { belowY: -20 } } }).character` fires `character:fall { character, safe }` once. Take hp in the listener. The rule `fall` decides what happens: `engine.mod('fall', { owner: 'game', set: 'rescue' })` (or `characters({ fall: 'rescue' })`; `openWorld` and the game templates choose it) puts the player back on `player.safeGround`, the last spot it stood still on safe, unmoving ground (saved); `set: false` handles it yourself, a function `(facts, engine) => 'rescue' | false` decides per fall (`facts.kind` is `'character'` or `'body'`), and without `id` it covers everything that falls, rigid bodies below y = -200 too.
- **Your own controller**: `mover: 'manual'` = you write the position; `move()` then only updates `grounded`, `support` (platforms still carry),
  `safeGround` and the fall check. Switch at any time (`player.mover = 'manual'` / `'simple'`): a cutscene, a grapple, a ladder.
- **Knockback / dashes**: `player.push(vx, vz, seconds)`. Writing `player.velocity` or `player.vy` is an impulse: the mover keeps integrating from
  it next step (horizontal velocity is then steered back toward the input), so it never fights you; for full control use `mover: 'manual'`.

## 10. Swarm: shots, crowds, pickups, debris by the thousand
```js
import * as THREE from 'three';
import { swarm } from 'threedog';
engine.use(swarm());
const bullets = engine.swarm({
  name: 'bullets', capacity: 4096,
  geometry: new THREE.SphereGeometry(0.1, 6, 4),
  material: new THREE.MeshBasicMaterial({ color: 0xffffff }),
  fields: ['vx', 'vz', 'life'],  // your own number columns, beside x, y, z
});
bullets.onStep((d, i, dt) => {  // set once; runs every fixed step, for each live object
  d.x[i] += d.vx[i] * dt;
  d.z[i] += d.vz[i] * dt;
  return (d.life[i] -= dt) > 0;  // false removes it; anything else keeps it
});
engine.onFixed(() => {
  if (engine.input.pressed('fire')) bullets.spawn({ x: 0, y: 1, z: 0, vx: 20, life: 2 });
});
```
One swarm is a set of same-kind objects that the game plays with: they spawn, die, move, collide and get asked about. Their data sits in typed arrays, one
array per field, and they draw as one plain `THREE.InstancedMesh`: one draw call, nothing allocated per object. The geometry and material are yours and work
on WebGL and WebGPU alike. There is no framework behind it: a game that does not call `engine.use(swarm())` pays nothing.

## Which tool for many things: bullets, a crowd, a huge flock
| The things | Use | Why |
|---|---|---|
| Hit, are hit, get counted, saved or asked about: bullets, enemies in a horde, coins, crops | `engine.swarm` | spawn, die, move and query, on the fixed step |
| Only seen, short-lived, no rules: dust, sparks, smoke | `engine.gfx.particles` (recipe 25) | emitters, fades and sizes over a lifetime |
| Placed once, do not move: fences, rocks, a crop field's scenery | `engine.gfx.batching` or `props` (recipe 20) | no per-frame work at all |
| Only seen, a very great number, and the game runs on WebGPU: snow, ash, star fields | GPU compute, last section | the CPU never touches them |
| A few dozen that each need their own logic, animation or a skeleton | one object each (`engine.characters`, plain meshes) | a swarm is same-kind objects, one geometry, no skeleton |

The test: if game rules read the thing, it is a swarm; if only eyes do, it is one of the visual tools.

## The id rule: handles and rows
Two numbers, never mixed up.

- A **handle** is what `spawn` returns and what `d.id[i]` holds. It names one object for as long as it lives and never names another afterwards. Keep these, in a variable or in a
  field of any swarm: a turret's target, a homing missile's prey. A handle in a save stays good after loading that save.
- A **row** `i` is the object's slot: what `onStep`, `near` and `each` pass, what `d.x[i]` reads. It does not move while the object lives. After the object dies the
  row goes to the next object spawned, so a stored row can end up naming a stranger: store handles, and use a row only while you know the object is alive.

`swarm.row(handle)` turns a handle into its row, -1 when it is gone. `free` takes a handle; given a row by mistake it throws `[swarm-handle]`.
```js
const enemies = engine.swarm({ name: 'enemies', capacity: 2000, fields: ['hp'] });
let target = enemies.spawn({ x: 5, z: 2, hp: 3 });  // a handle: safe to keep
engine.onFixed(() => {
  const i = enemies.row(target);  // its row, -1 once it died
  if (i < 0) return;
  enemies.data.hp[i] -= 1;
  if (enemies.data.hp[i] <= 0) enemies.free(target);
});
```
Inside `onStep`, `near` and `each` you may `free` and `spawn` freely. A freed object counts as gone at once (`row`, `near` and `each` skip it, `count` drops), and nothing is
skipped or run twice. An object spawned during a walk first moves in the next step. To walk every object outside a callback use `swarm.each((d, i) => { ... })`
(slot order, return `false` to stop). Do not loop `i < s.count` over `s.data`: free slots sit between live ones, so rows run up to the highest slot ever used, not to `count`.

## Hits: `near`
```js
const shots = engine.swarm({ name: 'shots', capacity: 1024, fields: ['vx', 'vz'] });
const crowd = engine.swarm({ name: 'crowd', capacity: 8000, cell: 2, fields: ['hp'] });
shots.onStep((d, i, dt) => {
  d.x[i] += d.vx[i] * dt;
  d.z[i] += d.vz[i] * dt;
  let hit = false;
  crowd.near(d.x[i], d.z[i], 0.6, (c, j) => {
    hit = true;
    if ((c.hp[j] -= 1) <= 0) crowd.free(c.id[j]);
    return false;  // false stops the query: this shot is spent
  });
  return !hit;
});
```
`near(x, z, r, cb)` calls `cb(d, i, dist2)` for each live object within `r` meters on the ground plane; height is ignored, so a game that needs it compares `d.y[i]`
itself. It returns how many it visited, and the order is the same every run. The grid behind it is built on the first query after things moved, once per step
when you only ask at one point in the step, and not at all if nobody asks. `cell` is about your usual query radius.

Inside `onStep`, `near` on the same swarm sees cells from the start of the step, with live positions for the distance. Fine for crowds keeping apart; for exact
answers query after the step (`engine.onFixed(fn, { phase: 'late' })`). A bullet faster than its radius per step can jump over a target: use a radius of at least
speed x dt / 2, or check along the path yourself. Rays: `engine.rays` does not hit instances; three's `Raycaster` on `swarm.mesh` gives `instanceId`, which is a row (the instance of a freed slot is a zero-size point and is never hit).

## The same thing in other games
Tower defence: enemies walk a path, each tower holds one handle and keeps it until `row` says -1.
```js
const creeps = engine.swarm({ name: 'creeps', capacity: 500, fields: ['along', 'hp', 'yaw'] });
const towers = [{ x: 4, z: 4, target: -1 }];
engine.onFixed(() => {
  for (const t of towers) {
    if (creeps.row(t.target) >= 0) continue;  // still alive: keep shooting it
    t.target = -1;
    creeps.near(t.x, t.z, 8, (d, i) => { t.target = d.id[i]; return false; });
  }
});
```
Farm game: crops grow slowly, stay where they are, and belong in the save.
```js
const crops = engine.swarm({ name: 'crops', capacity: 5000, fields: ['age', 'scale'], save: true, color: true });
crops.spawn({ x: 2, z: 3, scale: 0.2, color: 0x88cc44 });
crops.onStep((d, i, dt) => {
  d.age[i] += dt;
  d.scale[i] = Math.min(1, 0.2 + d.age[i] / 300);
});
```

## Drawing
- Matrices are written once per rendered frame, between the last two fixed steps (`engine.time.stepBlend`), so motion stays smooth at any frame rate. Writing `d.x[i]` from
  `onFixed` is smoothed the same way.
- Fields named `yaw`, `pitch`, `roll` (radians, three's order `'YXZ'`) and `scale` are drawn when you list them. Without them only the position is written, which is cheapest.
- `color: true` adds columns `r`, `g`, `b` (linear) and the spawn key `color: 0xff8800`. Your material's colour multiplies it.
- `swarm.mesh` is plain three.js: set `castShadow`, `layers`, `renderOrder` on it. The instance index is the row. `mesh.count` is the highest slot ever used plus one, not the live count: free slots in between are drawn as zero-size points that cover no pixel.
- A transparent swarm draws in row order: three sorts objects, not the instances inside one, so overlapping see-through objects can blend in the wrong order.
- Bounds are kept up to date while matrices are written, so culling is right for the whole swarm; it is one object to the camera, so it is drawn whole or not at all.
- Leave out `geometry` and `material` for a swarm that only holds data, and draw it your own way from `swarm.data`.

## Time, saves, limits
- `onStep`'s function runs on the fixed step with the `dt` of the swarm's time channel, default `'world'`; `{ channel: 'enemies' }` joins bullet time (recipe 02). It does not run while
  frozen, or while that channel stands still. `engine.time.skip` does not run it either: nothing in a swarm ages during a skip.
- `{ save: true }` keeps a swarm in saves, handles included. Any swarm without it is emptied by a load or a new game, so last round's bullets do not stay on the field. A saved
  swarm with objects at start returns to them on `engine.session.newGame()`. A saved field added in a later game version starts at its default.
- Saves write every number of every object: fine for crops, wasteful for 50,000 bullets, which is why it is opt-in.
- `capacity` is fixed and all memory is taken at once. A full swarm refuses the spawn: `spawn` returns -1, `dropped` counts it, one `[swarm-full]` warning names it, and `free(-1)` is
  harmless. `describe().swarm`, `engine.explain({ swarm: 'name' })` and `engine.dev.counts().swarm` show the numbers. Your own `fields` are `Float64Array`, so a handle kept in one stays exact. `x`, `y`, `z` and `r`, `g`, `b` are `Float32Array`: fine for a position or a colour, not for a handle.
- `swarm.dispose()` removes the mesh and its GPU buffers; so do `engine.unuse('swarm')` and `engine.dispose()`. Geometry and material stay yours to dispose.
- A swarm is for one shape. Three enemy kinds are three swarms, or one swarm when they differ only in colour and scale.
- A data world (the native host's) takes any number of components. A system on the gpu binds one storage buffer per column its code touches, one for the
  first 30 components defined and one more for each further group of 32 it uses; past the device's limit (8 on low-end devices) it throws `[storage-bindings]` naming the
  system: split it, or define the components it needs among the first 30.

## Pure picture: GPU compute
When nothing in the rules reads the things, and the game runs on WebGPU, they need not touch the CPU at all. This is plain three.js with no engine API. It needs a real
WebGPU device to be worth it: without one, use `engine.gfx.particles` or a swarm. Pick it over a swarm when the count is far past what the CPU should write per frame and no game
code needs an answer back: reading a GPU buffer takes frames, so `near` and hits are out.
Build it with three's TSL as in three's own compute examples (an `instancedArray` buffer, compute nodes, a `SpriteNodeMaterial` reading the buffer through `positionNode`). What the engine adds is where each call goes:
```js fragment
const gpu = /** @type {any} */ (engine.renderer);  // a WebGPURenderer: the engine's type also covers WebGL
await gpu.computeAsync(seed);  // once, to fill the buffer
engine.onFrame(d => { uDt.value = engine.time.frozen ? 0 : d; });  // time as a uniform set here, so a freeze stops the snow
engine.onRender(() => { gpu.compute(fall); });  // the shader here, so it runs once per drawn frame
snow.frustumCulled = false;  // the sprite's own bounds know nothing of the flakes
```

Many instances, most of them off screen: `gpuCull(mesh, engine.camera)` from `threedog/tsl` keeps the draw to what the camera sees. The InstancedMesh holds the full count; the GPU
tests every instance against the frustum and draws only the visible ones.
```js fragment
import { gpuCull } from 'threedog/tsl';
// forest: an InstancedMesh with all its matrices already set; castShadow, so name the lights that draw its shadows
const cull = gpuCull(forest, engine.camera, { shadowLights: [engine.gfx.lights.sun] });
engine.onRender(() => { cull.update(/** @type {any} */ (engine.renderer)); });  // once per drawn frame, before the draw
```
It needs the WebGPU backend: on WebGL2 `update` throws `[gpu-cull-webgpu]`, and there the plain InstancedMesh is the answer. Shadows: the shadow pass draws the same kept set,
so a `castShadow` mesh also keeps every instance whose shadow can fall into the view (a directional light: the instance swept along the light; a point or spot light: within its
range). That is why `shadowLights` is required for a `castShadow` mesh (`[gpu-cull-shadow-lights]` otherwise; `[]` when no light casts on it); lights with `castShadow` off, or a
renderer with `shadowMap.enabled` off, add nothing. Instances kept only for their shadow are also vertex-shaded in the main pass: a low sun keeps a long band behind the view.
The lights are fixed when `gpuCull` is made: to cast from a different light, `dispose()` and make it again (a light's place and `castShadow` may change any frame).
A kept shadow (`engine.gfx.shadows.add({ kind: 'cache' })`) never keeps a `gpuCull` mesh: what it draws follows the camera, so it draws with the moving things every shadow frame.
Use one handle per mesh. It copies the geometry for its indirect draw and snapshots the instance matrices. Move the mesh or its parents freely.
For per-instance colors, morphs or custom instance attributes, keep the ordinary instanced draw. Disposal restores the original geometry, matrices and culling mode.
While active it replaces `instanceMatrix` with a GPU buffer, so a CPU `Raycaster` cannot pick these instances. `readVisibleCount(renderer)` reads the kept count back (a GPU read,
for tests and tools). Swarm does not use it; a swarm teaches picking.
