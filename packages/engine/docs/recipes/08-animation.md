# Animation: skeleton clips, IK, mask layers

> **Covers:** skeletal animation: clips mapped to game actions, 8-way 2D blend spaces, override/additive bone-mask layers, IK (aim, slope feet, limb, FABRIK chains, spring bones), morph targets and root motion.
> **Use when:** a model should move its body.
> **Shortest:** `engine.assets.animate(model, config)`.
> **Sections:** 1 The model · 2 Mapping: game action names -> whatever · 3 A character with a skinned model · 4 Procedural bodies are assets too (`model: · 5 Sprite characters: a 2D billboard or · 6 Which modules need an engine character, · 7 IK: heads that look, feet on · 8 Root motion (`rootMotion`, `rootDelta`) · 9 Bone-mask layers (`anim.addLayer`) · 10 Non-character objects (a dog, a windmill, · 11 Gameplay controls progress: `sync(state, t)` · 12 Verify · 13 VRM avatars (@threedog/characters-ext)

For engine-managed animation, `engine.assets.animate(model, config)` returns an Animator advanced by the engine; do not also update that mixer's time. An AnimationMixer you create yourself remains yours to update and dispose.
For characters (player, NPCs), passing `model` builds the Animator automatically and switches clips by character state (idle walk run swim jump fall drive).

## 1. The model
Export a glTF with animations from Blender, put it in `art/models/` -> `npm run assets -- optimize` -> `public/optimized/hero.glb`. Register it and fetch a copy (the
skeleton is cloned correctly; clips are in `model.animations`, three's own place, so `model.clone()` animates too):
```js
engine.assets.manifest({ models: { hero: '/models/hero.glb', dog: '/models/dog.glb' } });
const hero = await engine.assets.model('hero');
```

## 2. Mapping: game action names -> whatever the asset calls its clips
States are the mapping. The left side is what your game says (`idle`, `attack`, `hurt`), the right side is the clip name in the file, so a new model
only changes the right side:
```js fragment
states: { idle: { clip: 'Idle_Sword' }, attack: { clip: 'Sword_Slash', loop: false }, hurt: { clip: 'HitRecieve', loop: false }, death: { clip: 'Death', loop: false } }
```
**Keep the mapping as data, on the model's manifest entry** (it describes the file, so it travels with it in an asset pack). `assets.animate(model)`
and characters start from it; config passed in code adds states and wins per state. Swapping the model then only edits its manifest entry:
```js fragment
engine.assets.manifest({ name: 'heroes', models: { hero: { url: '/models/hero.glb', animation: {
  fade: 0.2,
  states: { idle: { clip: 'Idle_Sword' }, walk: { clip: 'Walk' }, attack: { clip: 'Sword_Slash', loop: false, timing: 0.62 }, hurt: { clip: 'HitRecieve', loop: false } },
} } } });
engine.players.add({ body: { ...presets.player.thirdPerson, model: 'hero' } });  // no clips / animation in code
await engine.players.local.character.whenReady;
engine.assets.mapping(engine.players.local.character.anim.root);  // the entry's mapping, or null
```
A character's default names (`Idle`, `Walk`...) never shadow a mapped state, and the entry's `fade` beats `characters({ animation })`.

- A clip name also matches the part after the last `|`: Blender / FBX2glTF exports `CharacterArmature|Idle`, you write `Idle`.
- Dev checks: a state whose clip is not in the model warns at `assets.animate()` with the available clip names and where to fix it
  (`state "attack" maps to a missing clip ... Fix the clip name in manifest "heroes" models.hero.animation.states.attack`); unknown keys
  (`loops: false`) warn ``did you mean `loop`?``; `go('atack')` / `sync('atack')` warn ``did you mean `attack`?`` and return null.
- **Check the actions the game plays**, once after building (a test, the console): `anim.check(['idle', 'walk', 'attack', 'hurt'])` returns `[]`, or
  one line per problem with its fix
  (`action "hurt" has no state. Add it to manifest "heroes" models.hero.animation.states.hurt: { clip: '<name>' } (clips in the model: ...)`). A model
  with no clips says so.
- Several states may share one clip (they share one AnimationAction, so switching between them does not cross-fade).
- Bone names: GLTFLoader drops dots, so `Wrist.R` becomes `WristR` in `model.getObjectByName`.
- **Offline rigged character checklist** (exports from MPFB2, UniRig, Mesh2Motion, or Blender into `art/models/*.glb`): keep scale at `1 unit = 1 m`, origin at the feet (`y = 0`), facing `+Z`; use standard humanoid names (`Hips`/`Pelvis`, `Spine`, `Chest`, `Neck`, `Head`, `UpperArm.L/R`, `LowerArm.L/R`, `Wrist.R`/`Hand.R`, `UpperLeg.L/R`, `LowerLeg.L/R`, `Foot.L/R`, `Toe.L/R`) so `addFeet()`, `addLayer('upper')`, and `rootMotion` auto-detect them. Run `threedog assets check` to validate skin count, dotted/clashing bone names, declared manifest `animation.states` clips, grounding, and facing before optimizing.

## 3. A character with a skinned model (most common)
```js
engine.players.add({ body: { ...presets.player.thirdPerson, model: hero, clips: { idle: 'Idle', walk: 'Walk', run: 'Run', jump: 'Jump' } } });  // state -> clip name in the glTF; a state left out uses the capitalised name if the model has that clip
engine.players.local.character.playAction('Wave');  // one-shot clip (skipped if the clip doesn't exist); returns to the previous state when done
engine.players.local.character.anim.state;  // current state name
```
**The game's own states** (crouch, climb, glide, dash, roll) go on top of the built-in ones through the `states` option, without taking the mover
over: it runs after the mover's state each step and returns a state name or null (keep the built-in `facts.base`); the clip comes from `clips`
like any other state, a speed change stays `engine.mod('move.speed')`. A state only names the pose: climbing also needs someone to move the body
(recipe 06, Moved by script, has a ladder).
```js
engine.players.add({ body: { ...presets.player.thirdPerson, model: hero, clips: { crouch: 'Crouch', glide: 'Glide' }, states: (c, f) => f.grounded && engine.input.down('crouch') ? 'crouch' : !f.grounded && f.vy < 0 && gliding ? 'glide' : null } });
```
Deep water follows `water`: `'swim'` (default), `'block'` (never enters), `'wade'` (walks the bottom), or `(c, { depth }) => mode` per spot;
`character:water { in, mode, depth }` fires on each change.
For smooth walk/run blending, use `animation` instead of `clips` and write a `move` blend tree (when the model has no walk/run states, move is used
automatically; the `speed` parameter is in m/s):
```js
engine.players.add({ body: { ...presets.player.thirdPerson, model: hero, animation: { states: {
  idle: { clip: 'Idle' },
  move: { blend: [{ clip: 'Walk', at: 1.5 }, { clip: 'Run', at: 6 }], param: 'speed', sync: true },  // sync: align footsteps
  jump: { clip: 'Jump', loop: false },
} } } });
```
For **8-directional strafing** (`presets.player.lockOn` or `presets.player.aim`), use `blend2d` (`Character` updates `moveX` and `moveZ` in local space automatically, or spread `presets.animation.eightWay`):
```js fragment
move: { params: ['moveX', 'moveZ'], sync: true, blend2d: [
  { clip: 'Idle', at: [0, 0] }, { clip: 'Walk_F', at: [0, 1] }, { clip: 'Walk_B', at: [0, -1] },
  { clip: 'Walk_L', at: [-1, 0] }, { clip: 'Walk_R', at: [1, 0] },
  { clip: 'Walk_FL', at: [-0.707, 0.707] }, { clip: 'Walk_FR', at: [0.707, 0.707] },
  { clip: 'Walk_BL', at: [-0.707, -0.707] }, { clip: 'Walk_BR', at: [0.707, -0.707] },
] }
```
The default transition time for every character is `characters({ animation: { fade: 0.15 } })`; a model's manifest mapping and the character's own
`animation` win over it.

**The placeholder capsule.** A character without a model draws with `engine.characters.material`, one plain three.js material shared by every capsule:
`engine.characters.material = new THREE.MeshLambertMaterial({ color: 0xd9a066 })` swaps them all, as given; any three material works, including three's own `MeshToonMaterial`, with no engine helper. `colors: { body }` gives one character a copy in
that color. A model keeps its own materials.

**By asset name.** `model` also takes a registered model asset's name (file or builder). A file shows a gray capsule until the copy replaces it under the
same root (position, facing, state and collision stay); then `ready` turns true, `whenReady` settles and `character:model` is emitted. A name no model asset has throws with the registered
names; a failed load keeps the capsule and warns once; a character disposed before loading ends never gets the model. `p.anim` is set after `await p.whenReady` (unless the load failed).

## 4. Procedural bodies are assets too (`model: 'humanoid'`)
An asset pack can supply a code-built humanoid (box limbs the engine swings while walking, running, swimming, jumping); a builder is built at once, so its joints (`player.armL`, `legR`...) exist right after `players.add`.
```js fragment
import { assets } from './assets.js';  // an asset pack of yours (or a published one) with a 'humanoid' builder
engine.assets.manifest(assets);
engine.players.add({ body: { ...presets.player.thirdPerson, model: 'humanoid' } });
engine.characters.npcs.add({ id: 'fisher', model: 'humanoid', colors: { body: 0x4f6d8f } });  // per-character part colors
```
- **Colors**: a builder's materials are its own three.js materials, and colors shared by many bodies come from `this.palette` (recipe 20);
  `colors: { body, skin, legs, hair }` recolors one character's marked parts.
- **Your own procedural body**: a builder that returns an Object3D with `root.userData.rig = { body: 'hips', head: 'head', joints: ['armL'],
  limbs: [{ joint: 'legL', offset: 0, amp: 0.9, kind: 'leg' }] }` (object names, so it survives copies and baking) animates like the humanoid; mark
  meshes `userData.part = 'body'` for `colors`. A hand-built one-off passes `{ rig }` instead ([09-npc-dialogue](09-npc-dialogue.md)).
  Rig details (read from `modules/characters/proceduralRig.js`):
  - Frame: the root's origin is at the feet; facing 0 looks along +Z (`character.facing` in radians about Y). `body` is the node that bobs up and leans forward (`hips`), `head` counter-leans.
  - Pivots: each limb `joint` is a Group placed at the shoulder / hip with the limb mesh hanging down (-Y) from it; the engine only writes the joint's `rotation.x` (and an arm's `rotation.z`), so
    positive `rotation.x` swings the limb backward and the swing is about the joint's local X axis (the left-right axis).
  - `offset`: phase of the swing in radians: `0` or `Math.PI` (opposite limbs swing opposite ways, e.g. left leg `0`, right leg `Math.PI`). While airborne a non-zero offset also picks the other leg's pose.
  - `amp`: peak swing in radians while walking or running, scaled by speed (`min(1, speed / runSpeed + 0.35)`, so full amp only at run speed); about `0.5`-`1.0` is natural, `0.9` suits a leg, an arm about `0.6`-`0.8`. Idle: legs rest at 0, arms sway by about `0.04`.
  - `kind`: `'leg'` or `'arm'`; arms also take `side` (`-1` left, `1` right) which splays them out in swimming, jumping and idle.
  - `joints`: only the names listed there become properties of the character (`player.armL` for a pose of your own); limbs animate whether or not they are listed. A joint name that equals a Character field keeps the field (a warning says so).

## 5. Sprite characters: a 2D billboard or flat body in plain three.js
A 2D sprite character is a plain three.js object handed to `model`. `THREE.Sprite` always faces the camera; a `Mesh` with a `PlaneGeometry` turns with
`character.root`, takes light and can cast a shadow. Frames live in `picture/` (recipe 21); `onPose` gives them the character's state each frame:
```js fragment
// picture/sprites.js: a sheet of cols x rows frames; which row is which is your sheet's layout
const ROW = { idle: 0, walk: 1, run: 1, jump: 2, fall: 2 };
export function spriteBody(texture, cols, rows, framesPerSecond) {
  const map = texture.clone();  // offset lives on the texture, so one clone per character; the image stays shared
  map.needsUpdate = true;
  map.repeat.set(1 / cols, 1 / rows);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map }));
  sprite.center.set(0.5, 0);  // feet on the character's origin
  let t = 0;
  const animate = (c, dt) => {
    t += dt;
    map.offset.set(Math.floor(t * framesPerSecond) % cols / cols, 1 - ((ROW[c.state] ?? 0) + 1) / rows);
  };
  return { sprite, animate };
}
// main.js: the sheet is a name in assets.js like any texture
const hero = spriteBody(await engine.assets.texture('hero-sheet', { pixelated: true }), 4, 3, 8);
engine.players.add({ body: { ...presets.player.thirdPerson, model: hero.sprite } }).character.onPose(hero.animate);
```
**In an orthographic view of a 3D scene** use `pixelSprite` from `threedog/pixel` instead of a `Sprite` or a free plane (recipe 21 section 4b): a plain `Mesh` that stands upright, so walls behind it do not cut its head, and shows one texel per art pixel. `model` takes it as it is. It ignores the turn of `character.root`, and `onPose` picks the frame:
```js fragment
const hero = pixelSprite({ grid: cam.rig.pixelSnap.grid, material, width: 16, height: 24, columns: 4, rows: 3, snap: 'followed' });
const ch = engine.players.add({ body: { ...presets.player.thirdPerson, model: hero } }).character;
const right = cam.rig.pixelSnap.grid.axes().right;  // the same vector every frame
// no state machine here: which frame shows is the game's. Row = state, column = time (4 columns at 8 frames a second)
ch.onPose(c => spriteFrame(hero, ROW[c.state] * 4 + Math.floor(engine.time.now('real') * 8) % 4, Math.sin(c.facing) * right.x + Math.cos(c.facing) * right.z < 0));
```
`c.facing` is an angle in radians around Y (0 looks along +Z), so `c.facing < 0` is not "looks left": which way is left depends on how the camera is turned. Mirror when the heading `(sin, cos)` points against the screen's right axis, as above.
`character.root` and `hero.position` stay exact, so physics and saves see the true position. A one-off `new Character(engine, { model: hero })` still needs `engine.add(character.root)`, as in recipe 09.
- **What the engine still does**: everything but the drawing. The mover, ground and collision, `state`, `facing`, `walkTo`, the camera and the save work as for any body; `anim`
  has no clips to play. A one-off NPC is `new Character(engine, { model })` the same way ([09-npc-dialogue](09-npc-dialogue.md)).
- **Facing**: a `Sprite` ignores `root`'s turn and a negative scale. Pick a row from `c.facing`, or mirror with a negative `map.repeat.x` and the matching `offset`.
- **Edges**: `alphaTest` on the material gives hard edges and no sorting trouble between overlapping sprites. For a side or top-down view see recipe 07 section 6; for a pixel look, recipe 21 section 4b.

## 6. Which modules need an engine character, which take a sprite or any position
Tried with a `pixelSprite` mesh and a `Character` whose `model` is one. Each row below was run once in a real browser, in a few lines; "not run" means only the docs were read.
| Module | On a sprite / plain object / position | Result |
|---|---|---|
| `characters` (`players.add`, `new Character`, `walkTo`, `onPose`) | the sprite is the character's `model` | works: moves, collides, `state` and `facing` drive `onPose`; `walkTo` on an NPC character walked there |
| a world record with an `interact` part | any mesh or sprite, no character | works: E near the record, `once`, saved as used |
| `dialogue` | no object at all (a name and flags) | works: flags are in the save |
| a record with a `trigger` part | a position; `who` is the actor or an id | works: fired for the player character |
| `world.define(kind, { present, parts: { pickup: { give } } })` | a position and your own mesh; `give` as a function without `inventory()` | spawned with a sprite mesh; collecting: not run |
| `quests` | steps with `target` an object or `{ x, z }` and `done(e)` | works to start and report steps; a step moved on by a dialogue flag: not run past the flag |
| `colliders.add({ shape: 'field', fn })` | a function of x, z (the player was kept in the arena) | works |
| `characters.findPath` | positions | asked for a path (done gets it); a path query needs the `nav` module for a navmesh: without it A* answers |
| `audio.sfx`, `audio.tone`, `ambience.add` | no object | ran without error (no sound file named, so nothing audible was checked) |
| `weather.set`, `calendar.add({ at })`, `sky` | no object | installed and started; `weather.set('rain')` kept the name `clear` without a weather table (give the module one), `calendar.add({ at })` firing: not run |
| `createWindow(engine, opts)` | no object | created a window object (`open`, `toggle`, `remove`) |
Needs an engine character: `players.add`, `walkTo`, `onPose`, schedules, characters' collision and ground.

## 7. IK: heads that look, feet on the ground and slopes, hands that reach
Three layers after the clips (and after `addLayer`) on any Animator, off until added:
```js fragment
const look = npc.anim.addAim({ bones: ['Spine', 'Neck', 'Head'], weights: [0.2, 0.3, 0.5], target: engine.players.local.character.root, limit: 70 });
const feet = engine.players.local.character.anim.addFeet({ alignSlope: true, maxTilt: 35, footOffset: 0 });  // feet on stairs and slopes
const grip = engine.players.local.character.anim.addLimb({ limb: 'leftArm', target: weaponForegrip, alignRotation: true });
```
- `set({ weight })` fades over `fade` s; weight 0 leaves the animation pose exactly, `remove()` restores it at once; `target: null` fades out.
- `addAim`: `weights` splits the turn across spine/neck/head; `forward: [x, y, z]` overrides bind-pose forward.
- `addFeet`: tilts ankles onto sloped terrain within `maxTilt` degrees while rejecting stair drop-offs; `legs: [[upper, lower, foot], ...]` names custom rigs.
- `addLimb`: `limb: 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg'` or `bones: [upper, mid, end]`, optional `pole` and `alignRotation` (`true` matches target `Object3D` rotation).
- `addChain`: multi-bone FABRIK solver for N >= 2 bones (tails, tentacles, spines, robotic arms) with optional `pole`, `iterations` (default `8`) and `tolerance` (default `0.005` m).
- `addSpring`: Verlet damped spring-bone dynamics for hair, capes and ribbons (`stiffness`, `damping`, `gravity`, `drag`, `maxAngle`); `reset()` snaps tips back after teleports and `hold()` pauses updates cleanly.
```js fragment
const tail = npc.anim.addChain({ bones: ['Tail.001', 'Tail.002', 'Tail.003', 'Tail.004'], target: [0.5, 1.2, 0.5] });
const cape = npc.anim.addSpring({ bones: ['Cape.001', 'Cape.002', 'Cape.003'], stiffness: 20, damping: 0.35, maxAngle: 55 });
tail.set({ weight: 0.5 }); cape.reset();
```

Many animated models (a crowd, animals): `animate(model, { lod: { near: 30, far: 80 } })` is the default: beyond `near` metres the mixer runs 30 times a second, beyond `far` 15, an undrawn model 7.5, each time with the summed dt (clip time stays exact). The rate is per second, so 30 and 144 fps look and cost alike; the metres are on the default 50° lens, so a zoomed-in camera keeps a far model at the near rate (the same measure as `assets.lod`). `lod: false` keeps every frame; `describe().animLod` shows the models per tier and the seconds between updates (`intervals`).

## 8. Root motion (`rootMotion`, `rootDelta`)
For rolls, lunges or swings whose distance comes from the clip, set `rootMotion: true` (or a bone name / `{ bone, y: true }`) on a state or `AnimatorOptions`: the root/hips bone's horizontal offset is pinned to bind pose each frame, and `anim.rootDelta(state, fromT, toT, opts?)` analytically integrates keyframe displacement in fixed steps (deterministic even with `render: false`).
```js fragment
Object.assign(engine.players.local.character.anim.states, { roll: { clip: 'Roll', loop: false, timing: 0.6, rootMotion: true } });
let t = 0;
const hold = engine.control.take(engine.players.local.character, {
  owner: 'roll', layer: 'script',
  step(dt, ch) {
    const prev = t; t += dt;
    ch.anim.sync('roll', t);
    const d = ch.anim.rootDelta('roll', prev, t, { yaw: ch.facing });
    if (t >= 0.6) { ch.anim.sync(null); hold.remove(); }
    return { dx: d.x, dz: d.z };
  },
});
```
Options: `{ local: true }` for bone-local delta, `{ out }` to reuse a `{ x, y, z }`. Returning `{ dx, dz, dy? }` from `control.take` `step` moves through collision and ground alignment while skipping `walkSpeed` clamping and auto-facing.

## 9. Bone-mask layers (`anim.addLayer`)
Play upper-body attacks, aiming, reload or wave clips while the legs continue running or strafing without diluting lower-body stride:
```js fragment
const upper = engine.players.local.character.anim.addLayer({
  ...presets.animation.upperBody,   // mask: 'upper', fade: 0.15
  states: { aim: { clip: 'Rifle_Aim' }, slash: { clip: 'Sword_Slash', loop: false, timing: 0.55 } },
});
upper.go('aim');          // loop on upper body; upper.go(null) crossfades back to base locomotion
upper.action('slash');    // one-shot on upper body (or upper.sync('slash', t) from onFixed)
upper.remove();           // restores unmasked pose cleanly
```
`mask` accepts `'upper'`, `'lower'`, a bone name / array of names (includes their subtree by default), or `{ include, exclude, subtree }`. Pass `blendMode: 'additive'` to stack bind-relative rotation/position deltas (breathing, recoil, hit flinch) on top of base locomotion without overriding it. Layers run after base locomotion and before IK, so `addAim` / `addLimb` / `addChain` / `addSpring` compose on top of the masked pose.

**Morph targets (facial expressions / blendshapes):** drive matching meshes under the model by name with smooth fades, release back to clip/baseline with `null`, and inspect available names with `morphNames()`:
```js fragment
const recoil = engine.players.local.character.anim.addLayer({ mask: ['Spine'], blendMode: 'additive', states: { kick: { clip: 'Recoil', loop: false } } });
recoil.action('kick');
engine.players.local.character.anim.setMorph('smile', 0.8, { fade: 0.2 });
engine.players.local.character.anim.getMorph('smile');
engine.players.local.character.anim.morphNames();
engine.players.local.character.anim.setMorph('smile', null);
```

## 10. Non-character objects (a dog, a windmill, a door)
```js
const dog = await engine.assets.model('dog'); engine.add(dog);
const anim = engine.assets.animate(dog, {
  fade: 0.25,
  states: {
    idle: { clip: 'Idle' },
    move: { blend: [{ clip: 'Walk', at: 1 }, { clip: 'Run', at: 5 }], param: 'speed' },
    bark: { clip: 'Bark', loop: false, then: 'idle', lock: true },  // one-shot; lock: go() doesn't interrupt it while it plays
  },
  transitions: { '*>idle': 0.4 },  // transition seconds for specific switches
});
anim.go('idle');
anim.set('speed', 3); anim.go('move');  // just set the speed every frame
anim.action('bark');
engine.events.on('anim:end', ({ root, state }) => { if (root === dog) console.log(state, 'finished'); });
// Later, on teardown: anim.dispose() stops its per-frame updates.
// engine.remove(dog) also disposes the Animator registered for that model.
```
**Gameplay timing never reads the animation**: the mixer advances per frame and `anim:end` is emitted per frame, so dropped frames, fast-forward
(step's frameEvery) and a model being torn down when it is far away all make it drift from game time. When an attack lands, cooldowns, recovery and
"finish the swing before moving" are timed in fixed steps:
```js
engine.input.define('attack', { label: 'Attack', keys: ['KeyF', 'Mouse0'] });  // no module binds it for you
let t = -1;  // seconds since the swing started (-1 = not swinging); put it in a world record if it must be saved
engine.onFixed(dt => {
  if (t < 0) { if (!engine.input.pressed('attack')) return; t = 0; }
  const before = t; t += dt;
  if (before < 0.3 && t >= 0.3) hitEnemiesInFront();  // hit check at 0.3 s
  if (t >= 0.6) t = -1;  // can swing again after 0.6 s
  engine.players.local.character.anim.sync(t < 0 ? null : 'attack', t);  // the animation follows t (the attack state of section 5)
});
```

## 11. Gameplay controls progress: `sync(state, t)`
Who owns the clock: **gameplay**. An action timeline counts `t` in fixed-step seconds (recipe 02) and decides hit windows, i-frames and when the
action ends; the animation only shows `t`.
`anim.sync(state, t)` poses `state` at gameplay time `t`: the clip does not advance or end by itself (no `anim:end`), and `go()` / `action()` leave it
alone, so a character's per-frame locomotion cannot override it. `sync(null)` hands control back; the next `go()` switches as usual. Entering a synced
state cross-fades like `go()` (the `transitions` table applies).
`timing` on the state maps gameplay seconds to clip seconds:
```js fragment
const anim = engine.players.local.character.anim;  // or engine.assets.animate(model, {...})
Object.assign(anim.states, {
  // gameplay: windup 0-0.16, hit 0.16-0.28, recovery 0.28-0.62. The clip raises the sword until 0.24 s and brings it down by 0.5 s:
  attack: { clip: 'Sword_Slash', loop: false, timing: [[0, 0], [0.16, 0.24], [0.28, 0.5], [0.62, 1]] },  // piecewise linear
  roll: { clip: 'Roll', loop: false, timing: 0.62 },  // a number: stretch the whole clip over 0.62 gameplay seconds
  hurt: { clip: 'HitRecieve', loop: false, timing: 0.45 },
  death: { clip: 'Death', loop: false },  // no timing: clip seconds = t (clamped at the last frame)
});
engine.onFixed(() => {  // one call site: whatever gameplay is doing decides the pose
  if (f.dead) anim.sync('death', f.deadT);
  else if (f.stun > 0) anim.sync('hurt', f.stunMax - f.stun);
  else if (f.act) anim.sync(f.act.id, f.act.t);
  else anim.sync(null);  // free: locomotion (idle / walk / run) takes over
});
```
- Calibrate `timing` once by looking: sync the raw clip (no timing) at a few `t` and watch the weapon hand (`describe()` or a bone's world position);
  put the down-swing inside the hit phase.
- Pause, fast-forward, hit-stop (t stays still), loading mid-action and replays all line up, because the pose is a pure function of `t`.
- Looping states wrap `t`, one-shots clamp it to the clip.

Use `anim:end` only for presentation (change an expression, play the next clip). Native objects: `anim.mixer` (AnimationMixer), `anim.actions` (clip
name -> AnimationAction). Things without a skeleton that only move/rotate as a whole use `engine.timeline.tween`, not an Animator.

Footsteps: `engine.events.on('character:step', ({ character }) => ...)` hears each foot come down (`character.groundType()` is what it stepped on), and `character:land` each landing; the engine's own footstep sound listens the same way, so yours adds to it. Bones after the pose: `const h = player.onPose((c, dt) => { sword.position.copy(hand.getWorldPosition(v)); })` runs every frame right after the character's pose (IK included: a bone written here keeps the game's value) is
applied (clips or procedural rig); `h.remove()` stops it. Presentation only.

## 12. Verify
- `anim.describe()` -> `{ state, clip, time, progress, driven, t, weights }` (clip seconds, 0-1 progress, whether sync drives it, the last gameplay t,
  each fading state's share); the player's is in `describe().player.anim`.
- In a test: `engine.dev.halt(); anim.go('move'); engine.dev.step(0.4)`, then look at `anim.state` and `anim.actions.get('Walk').getEffectiveWeight()` (all
  clip weights sum to 1).
- Characters: `describe().player.state` (idle/walk/run...) matches `engine.players.local.character.anim.state`.
- `anim.check([...actions])` is `[]`.

## 13. VRM avatars (@threedog/characters-ext)
`@threedog/characters-ext` (workspace pkg; external: `npm i @threedog/characters-ext`) loads VRM 0.x/1.0 avatars with WebGPU-native `MToonNodeMaterial` (`loadVrm`, bridging `Animator`, facial expressions, `VRMSpringBone`, and `lookAtTarget` with zero GLSL `ShaderMaterial`). For original bodies use the procedural route in section 4.
```js fragment
import { loadVrm } from '@threedog/characters-ext';

const avatar = await loadVrm('/models/hero.vrm', { engine, position: [0, 0, 0], castShadow: true });
avatar.setExpression('happy', 0.8);
avatar.lookAtTarget(engine.camera);
```
