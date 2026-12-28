# Camera: `engine.cameras`, the rigs, priority, taking it over

> **Covers:** virtual cameras with priority (follow, first person, top-down, fixed shots, a still shot), switching, framing, limits, taking the view over.
> **Use when:** choosing or tuning how the player sees the game.
> **Shortest:** place your existing Three.js camera directly, or add a rig with `engine.cameras.add(firstPersonRig())` (import `firstPersonRig` from `threedog`). If already using the optional world preset, `openWorld({ camera: 'firstPerson' })` installs it for you.
> **Sections:** 1 Press V to switch between first and third person · 2 What the engine does for you · 3 Other common things · 4 Over the shoulder, lock-on framing, mouse · 5 Looking up, ground and walls, driving the view · 6 Chase camera behind a car · 7 Take over the player · 8 Orthographic view, and placing the camera yourself · 9 Screen shake and other camera offsets · 10 Your own camera · Parts you can use alone

A camera is a **rig on a stack**: `const h = engine.cameras.add(followRig({ distance: 10 }), { priority })` puts one on, `h.remove()` takes it off, and the highest priority is the live one
(the latest among equals). One service, one list of cameras: nothing is installed as a module and there is no "switch kind" call.
The rig factories: `followRig()` third-person follow · `firstPersonRig()` first person · `topDownRig()` top-down strategy · `fixedRig({ shots })` fixed shots · `shotRig({ position, lookAt })` one still shot.
`openWorld({ camera: 'firstPerson' })` (or `'follow'` / `'topDown'` / `'fixed'`, a factory such as `followRig({ shoulder: 0.7 })`, or `false`) adds one for you at priority 0 and removes it on dispose.

| Priority | Who adds it | Why |
|---|---|---|
| 0 | the game (`openWorld({ camera })` or `cameras.add`) | the everyday view |
| 10 | a vehicle that declares `camera: { distance, height }`, a ragdoll | above the everyday view while it lasts |
| 100 | `engine.timeline` camera steps (`shotRig`) | a cutscene |
| 200 | `engine.photo.addCamera()` | photo mode (a `shotRig`) |
| 1000 | `engine.dev.pose()` | a debugging view |
| `Infinity` | a game that writes `engine.camera` itself, or `view.manual('camera')` | the service leaves the camera alone (and says so once) |

`handle.set({ priority, blend })` changes either without removing the camera; `cameras.blend` is the default blend in seconds (0.5). `cameras.live()` is the handle in charge (or `null`),
`cameras.list()` every camera, and `describe().cameras` shows the stack. `handle.rig` is the live rig instance: its options are plain properties you can read and write.

## 1. Press V to switch between first and third person (copy it)
```js
import { followRig, firstPersonRig } from 'threedog';
engine.cameras.add(followRig(), { priority: 0 });
const first = engine.cameras.add(firstPersonRig(), { priority: -1 });   // lower: it waits on the stack
engine.input.define('toggleView', { label: 'Switch view', keys: ['KeyV'] });
engine.onFrame(() => {  // UI-type actions read pressed in onFrame
  if (!engine.input.pressed('toggleView')) return;
  first.set({ priority: engine.cameras.live() === first ? -1 : 1 });  // 1 puts it above the follow camera; -1 sends it back down
});
```
Both cameras exist all the time, so each keeps its own zoom and pitch; the change blends over `blend` seconds.

## 2. What the engine does for you when the live camera changes
- **The facing carries on between the follow, first-person and top-down rigs** (their `yaw` is copied when one becomes live); pitch and distance stay each rig's own.
- **First person hides the body but keeps the shadow**: the model moves to `hideLayer` (default 30), which the shadow camera still sees; a model loaded later too. A light the player carries (within one body width of the body) leaves the hidden body out of its shadow: recipe 23.
- **Mouse lock**: a `pointerLock` rig locks the mouse while live; Esc leaves. No lock on phones.
- **Field of view**: a live rig with a `fov` asks the shared base fov (`view.fov.base`); the settings slider writes the same value.
- **Sensitivity, inverted look, pad dead zone are shared values** (`look.sensitivity`, radians per pixel; `look.invertY`; `pad.deadzone`, radial) for every rig; the settings menu writes them, a game owns one with `engine.mod('look.sensitivity', { owner: 'my-aim', set: 0.002 })`.

## 3. Other common things
- **Which way yaw points**: first person and follow, yaw 0 looks toward -z, `Math.PI / 2` toward -x, `Math.PI` toward +z (forward = -(sin yaw, cos yaw)). Facing +z: `cam.rig.yaw = Math.PI` (recipe 01 §13); the options `yaw` / `pitch` set the start.
- **A fixed camera needs shots first**: `engine.cameras.add(fixedRig({ shots: { hall: { position: [0, 6, 12], lookAt: [0, 0, 0] } }, start: 'hall' }))`. A shot stays where it was placed; a view that pans at a fixed angle is the follow rig (section 8).
- **Rig-specific methods** are on `handle.rig`, typed by the factory: `lookAt(position)` (first person; call it after `await engine.stream.teleport(p)`), `cut('name')` / `blend('name')` (fixed), `moveTo(position)` (top-down), `frame(target)` / `setView({ yaw, pitch, distance })` (follow). `cameras.screenToGround(ndcX, ndcY)`: the ground point under a screen point.
- **Which way is up the screen**: `cameras.forward()` / `cameras.right()` are unit (x, z) directions of the picture the player sees; walking, targeting and click-to-move use them.
- **Saves and new games**: a camera with a `name` (`cameras.add(rig, { name: 'main' })`) has its view saved and restored on load. A new playthrough builds every rig again from its factory; the handle stays, `h.rig` is the new instance (read it again). The new rig is built once the save's parts are in and before any `afterLoad`, and it sets `engine.view.focus` then, so what builds for the new playthrough (the world's nearby models) builds around where the new game looks; a load that rolls back drops it, and the focus goes back.

## 4. Over the shoulder, lock-on framing, mouse lock (follow rig)
```js fragment
const cam = engine.cameras.add(followRig({ distance: 3, shoulder: 0.7, pitch: 0.15, pointerLock: true }));  // shooter / action-adventure view
cam.rig.shoulder = -0.7;  // switch shoulders at any time (plain property)
cam.rig.frame(enemy.root);  // lock-on: turn to "behind the player, looking at the enemy"; frame(null) lets go
```
- **`shoulder`**: meters the aim point (and so the camera) moves to the right of the target; negative = left, 0 = centered (default).
- **`pointerLock`** (default false): a click on the canvas locks the mouse, so moving it turns the view with no dragging; Esc releases, and `engine.page.releaseLock()` releases from code without opening the pause menu. Not on phones. If the browser refuses, the camera falls back to dragging; `describe().camera.pointerLock` says why (`state`, `covered`, `lastFailure`).
  The press that locks is swallowed (no `Mouse0`, no click) so it cannot attack or fire; `swallowLockClick: false` delivers it.
  Leave it off when the mouse buttons are for UI or clicking the ground.
- **`yaw` is which side of the player the camera is on**: `camera = focus + (sin yaw, cos yaw) * distance`, looking along `-(sin yaw, cos yaw)`; prefer `frame(target)` to computing it.
- **`frame(target, { strength = 6 })`**: `target` is an Object3D or `{ x, z }`; call it once when the lock starts, not every frame. While framing,
  mouse / stick yaw is ignored and a `yaw` you write directly is pulled back, because `frame()` owns the heading; `frame(null)` hands it back.
  `cameras.forward()` turns with it, so camera-relative movement strafes around the target.
- Only the follow rig has `frame` and `shoulder`; the first-person rig has `pointerLock` too.

## 5. Looking up, ground and walls, driving the view yourself (follow rig)
```js
import { followRig } from 'threedog';
import { presets } from '@threedog/kits/presets';
engine.cameras.add(followRig(presets.camera.thirdPersonAction));  // locked mouse, look up ~60° and down, ground shortens the arm, walls pull in
engine.cameras.add(followRig({ minPitch: -0.9, ground: 'shorten' }), { priority: 5 });  // or the same idea on your own options
```
- **Pitch sign**: positive = the camera is above the look point looking down; **negative = looking up**. Looking up needs `minPitch < 0`.
- **`ground`** decides what happens when the camera would go below the ground:
  `'shorten'` slides it along the arm toward the player (the view direction is kept, so you really look up);
  `'raise'` lifts it straight up (the view direction changes: from flat ground you cannot look up);
  `'none'` leaves it; a function `facts => position | null` gets `{ position, lookPoint, dir, arm, distance, groundY, clearance, surface, rig }`.
  Default: `'shorten'` when `minPitch < 0`, otherwise `'raise'`.
- **Walls** (with `colliders()` installed) pull the arm in at once and let it out slowly; the shortest arm is `colliders({ cameraMin })` (default 1.5 m).
  **What blocks by default**: every `colliders.add` circle / box / segment collider, over its footprint and up to its height, and every mesh registered
  with `engine.rays.addStatic(mesh, { occluder: true })` (`level()` registers its buildings and `col_` meshes). A mesh alone blocks nothing (a crown or eave past its collider lets the camera in): registering it stops the arm without a gameplay collider (it does
  join `engine.rays.cast`). `colliders({ cameraOcclusion: 'colliders' })` tests colliders only.
  A content prop or template with `collide` blocks with its whole mesh, crown and eaves included, with no game code. A hand-written mesh stays opt-in: `addStatic(mesh, { occluder: true })`. In a level, `userData.occluder = false` on a node (or a parent) stops it blocking; a hidden mesh does not block (`col_` meshes do). `addStatic` skips `InstancedMesh` and `SkinnedMesh` (dev warns once; rays do not hit them): give them a collider or a plain stand-in mesh.
  Give the colliders the camera may pass through `occluder: false`
  (`engine.colliders.add({ shape: 'circle', position: tree, radius: 0.4, occluder: false })`, or `collide: { circle: 0.4, occluder: false }` / `occluder: false` on a content prop or template): walkers are still stopped, the arm ignores them. A dense forest of
  blocking trunks collapses the camera onto the player; `colliders({ canopyHeight })` covers only the terrain's own trees.
- **Floors overhead** (a cellar, a room with a storey over it, under a bridge deck): the arm is pulled in like by a wall, so the camera stays `ceilingClearance` (default 0.5 m)
  below the walk surface of any floor above the player's own; no collider is needed, the layered ground says where the floors are. The ground knows walk surfaces, not slab
  thickness: `ceilingClearance` covers the floor's thickness plus the near plane, so raise it for floors thicker than about 0.3 m. Where the arm leaves the floor's footprint
  below it (out past a bridge's edge) it keeps its full length.
- **Close-up**: when the camera ends up nearer than `hideTargetNear` (default 0.9 m) to the look point, the followed object is hidden from the
  camera (shadow stays, layer `hideLayer`); `hideTargetNear: 0` turns it off.
- **Follow only some axes**: `followRig({ follow: { y: false, z: false } })` follows the body's x and keeps the height and depth it had when the rig took it (a brawler's side camera that does not bob when the hero walks toward the back; the held values are saved with the view, once the rig has a body: a save taken before that, such as the new-game baseline when the player is made in `engine:ready`, holds nothing and the body gives the value). The rig reads the body as it is drawn this frame, so it is as smooth at 144 Hz as at 60; do not drive a camera from a stand-in object moved in `onFrame`, which reads the last fixed step and steps.
- **Drive the view from game code**: `cam.rig.setView({ yaw, pitch, distance })` (clamped to the pitch / zoom ranges) and
  `getView()` → `{ yaw, pitch, distance, arm, lookPoint, look }` (`look` is the 3D view direction, `arm` the actual length this frame).
  With `mouseLook: false` the built-in mouse / stick look and wheel zoom are off and the game owns yaw and pitch (call `setView` every frame from `onFrame`).

## 6. Chase camera behind a car
A vehicle that declares `camera: { distance, height }` gets a follow camera of its own while seated (priority 10), but the camera keeps its own yaw, so nothing swings the view behind the car. A racing view is a few lines of game code with `followRig({ mouseLook: false })`:
```js fragment
const chase = engine.cameras.add(followRig({ mouseLook: false }), { priority: 20 });
let yaw = null;
engine.onFrame(dt => {
  const q = car.body.rotation();  // car: what addWheeled returned
  const want = Math.atan2(2 * (q.x * q.z + q.w * q.y), 1 - 2 * (q.x * q.x + q.y * q.y)) + Math.PI;  // a car drives along its +z; the view looks along -z at yaw 0
  yaw ??= want;
  yaw += Math.atan2(Math.sin(want - yaw), Math.cos(want - yaw)) * Math.min(1, 5 * dt);  // the shortest way round, catching up at 5 per second
  chase.rig.setView({ yaw });
});
```

## 7. Take over the player: your own movement, facing and lock-on
The engine picks no feel for the body: `players.add({ body })` takes a preset such as `presets.player.thirdPerson`; the default drive walks relative to the camera (Shift
run, Space jump) and `drive` replaces it. Each piece below replaces one part and keeps the rest (world record, saving,
`describe().player`).
```js fragment
import { pickTarget, switchTarget } from 'threedog';

// how the input steers the player: 'camera' (keys relative to the camera) | (player, input, dt) => ({ x, z, run? }) | null (stand still)
let lock = null, hitStun = 0, knockX = 0, knockZ = 0;
const player = engine.players.add({ drive: steer, body: { faceMode: 'manual' } }).character;  // moveInput().run reads the bound 'run' action
const cam = engine.cameras.add(followRig({ pointerLock: true }));  // the camera follows the body of the player it belongs to
engine.input.bind({ lockOn: ['KeyQ'], switchTarget: ['KeyR'] });  // no module binds a key by itself
const enemies = () => engine.world.query({ kind: 'enemy', near: player.position, radius: 20 });

function steer(player, input, dt) {  // called once per fixed step while the input is in charge of the player
  const m = engine.characters.moveInput();  // the 'camera' key direction as a value, relative to the camera (a reused object: copy x / z if you keep it)
  if (engine.input.pressed('lockOn')) {  // pick what is in view; press again to let go
    lock = lock ? null : pickTarget(player, engine.cameras.forward(), enemies(), { radius: 15 });
    cam.rig.frame(lock ? engine.world.view(lock.id) : null);
  }
  if (lock && engine.input.pressed('switchTarget')) lock = switchTarget(player, engine.cameras.forward(), lock, enemies(), 1) ?? lock;
  player.faceMode = lock ? 'target' : 'move';  // 'move' toward velocity | 'camera' along the camera | 'target' toward faceTarget | 'manual' only face() turns it
  player.faceTarget = lock ? engine.world.view(lock.id) : null;
  if (hitStun > 0) { hitStun -= dt; player.push(knockX, knockZ, dt); return null; }  // knockback / roll: fixed velocity, never turns
  return m;  // the engine calls player.move() with it (one move per step)
}
```
- **`drive`** is how the input steers the body: left out it walks (camera-relative keys, jump, leaving a vehicle); a function replaces all of that and owns jump too
  (`player.jump()`; a side-scroller returns `{ x: input.axis.x, z: 0 }`, or use `presets.drive.sideScroller`); to wrap the camera-relative keys use
  `drive: (p, input) => busy ? null : engine.characters.moveInput()`. It is given once; for a while-it-lasts takeover (a scripted walk, a
  roll, a tutorial) take the player's control instead: `engine.control.take(player, { owner: 'roll', layer: 'script', step })`, then
  `h.remove()` gives the keys back (recipe 06). Leaving
  `body` out throws.
- **Which body a camera follows**: with no `target`, the body of the camera's player (the handle's `player`, the local player by default); it is found again after a vehicle and on a new session. A `target: object` (or a function returning one) follows something else, for example a point the game moves (section 8).
- **`faceMode`** is a plain property of every Character (NPCs too), change it per state. `player.face(angle)` turns at once (0 = +Z, PI / 2 = +X),
  `face(target)` toward a point; with `'manual'` that is the only thing that turns it.
- **`push(vx, vz, seconds)`** moves at a fixed velocity for that long, ignoring the direction given to `move()`; gravity and collision still apply.
  When you push again every fixed step, pass `dt`.
- **`pickTarget` / `switchTarget`** are pure functions: they return the candidate itself (anything with a `position`) or null. The game keeps the
  current target and its own rules, such as "let go beyond 20 m" or "target died, pick the next".
- The engine already calls `player.animate(dt)` every frame; a module with its own loop over characters must skip the player, or the walk cycle runs
  twice as fast.

## 8. Orthographic view, and placing the camera yourself (a title background camera)
**Orthographic (isometric / 2.5D) with the built-in rigs.** `size` (world units of view height) on the fixed and follow rigs makes them orthographic; left out they are perspective.
On resize the height stays `size`, the width follows the aspect.

```js fragment
// one fixed isometric shot (shorthand for a single shot named 'main')
engine.cameras.add(fixedRig({ position: [14, 14, 14], lookAt: [0, 0, 0], size: 16 }));
// follow the player from a fixed angle
engine.cameras.add(followRig({ pitch: 0.6, yaw: 0.8, distance: 20, size: 14, mouseLook: false, ground: 'none' }));
```

**A view that pans at a fixed angle** (isometric, tactics, city builders) is that follow rig, not a fixed shot. `mouseLook: false` stops the drag and the wheel from moving the view, and `ground: 'none'` stops hills from tilting it. It follows any object the game moves, so no player is needed:
```js fragment
const view = new THREE.Object3D();  // the point the view is centered on
engine.cameras.add(followRig({ pitch: 0.6, yaw: 0.8, size: 14, mouseLook: false, ground: 'none', target: view }));
engine.onFrame(dt => { view.position.x += engine.input.axis.x * 12 * dt; view.position.z -= engine.input.axis.y * 12 * dt; });
```

- Every rig owns its own three.js camera (`handle.rig.camera`); the service copies the live pose into `engine.camera`, and an orthographic live rig becomes `engine.camera` itself (the next perspective rig brings the first back). Read `engine.camera` where you use it; keep no copy across a change of the live rig.
- Blends between two orthographic shots blend `size`; a perspective/orthographic mix switches to the target's mode at once.
- Limits: on the follow rig the mouse wheel changes `size` (clamped to the `minDistance`/`maxDistance` ratio of the starting `distance`).
  Cascaded shadows, `dof` and `outline` handle orthographic depth; a custom post pass that assumes perspective depth must do the same.

**Placing the camera yourself (cutscene, photo mode, your own rig).** Add a `shotRig` above the rest and move it: `engine.cameras.add(shotRig({ position, lookAt }), { priority: 100 })`. `remove()` gives the view back. `h.rig.set({ position, lookAt, fov })` moves the shot (do it from `onFrame`); the world keeps loading around what it looks at, or around `h.rig.focusAt` when you set one.

```js fragment
let t = 0;
const cam = engine.cameras.add(shotRig({ position: [12, 8, 0], lookAt: [0, 1, 0] }), { priority: 100 });
const frame = engine.onFrame(dt => {
  t += dt; cam.rig.set({ position: [Math.cos(t) * 12, 8, Math.sin(t) * 12] });
});
// done: frame.remove(); cam.remove();  // the camera under it resumes from its own state
```

To draw through your own three.js camera, assign it: a real `THREE.PerspectiveCamera` or `THREE.OrthographicCamera` is taken as it is, any other class is refused. With a camera on the stack, a write to `engine.camera` is a manual camera at priority `Infinity`: the rigs stop writing and a dev warning says so once; `engine.view.manual('camera', false)` gives the view back.

```js fragment
const original = engine.camera;
const ortho = new THREE.OrthographicCamera(-16, 16, 9, -9, 0.1, 500);
ortho.position.set(10, 10, 10); ortho.lookAt(0, 0, 0);
engine.camera = ortho;  // rendering, post, picking, shadows and audio go on with it
// give it back: engine.camera = original;
```

The aspect follows the canvas on assignment and every resize (orthographic keeps its height); `engine.view.manual('aspect')` before assigning keeps your own frustum. `far` and `fov` of a real orthographic camera are left alone.
`pixelSnap` writes the height it needs. A chain taken with `engine.gfx.post.take()` is yours to point at the new camera; a `pixelGrid` you made keeps the camera you gave it.

**Side view (side-scroller).** `presets.player.sideScroller` moves the player along world X only (A / D, `z` stays) and turns it toward the move. Face the camera along -Z with `yaw: 0`, so +X is screen right (`yaw: Math.PI` looks from the far side and flips left and right), on `followRig`:
```js fragment
engine.cameras.add(followRig({ size: 15, yaw: 0, pitch: 0, lockPitch: true, distance: 40, ground: 'none', mouseLook: false }));
```
A side-scroller on a Tiled tile map, with a platformer hero and parallax hills, is a starter example: `threedog init games/my-game --example side2d` (recipe 01 §14); seen at an angle, `--example oblique2d`; a blank 2D start, `--2d`.

## 9. Screen shake and other camera offsets (the camera keeps following)
A direct camera write takes the camera (recipe 21); a shake is an offset on the drawn frame only:
```js fragment
const pose = new THREE.Vector3(); let shake = 0;  // yours: raise it on a hit, let it fall in onFrame
engine.onRender(({ camera }) => { pose.copy(camera.position); camera.position.y += (Math.random() - 0.5) * shake; });  // presentation: an offset on the drawn frame only
engine.onRender(({ camera }) => { camera.position.copy(pose); camera.updateMatrixWorld(); }, { when: 'after' });  // back: no warning, picking sees the real pose
```
Recoil that should climb is the rig's `pitch` (recipe 15).

## 10. Your own camera
A camera of your own is a rig (the engine API: [cameras](../api/cameras.md)): a plain object `{ camera, update(dt, { input, player, engine }), focus?(out), listener?(out), heading?(), enter?(), exit?(), save?(), load?(d) }` whose `camera` is a
THREE.PerspectiveCamera or OrthographicCamera it owns. `engine.cameras.add(rig, { priority })` puts it on the stack; the engine writes the live rig's pose into `engine.camera`, so walking, targeting and click-to-move work with it unchanged. `listener(out)` sets `out.position` and `out.quaternion` where sounds are heard from (default: the camera): the built-in rigs hear from the body or the ground focus, so the view distance does not change the volume of what the player does. During a blend a declared listener moves with the picture, so sound does not jump when the handle switches. `focus(out)` is the display centre: the world (terrain, models) loads around it, and each live camera is a stream source whose `cover` is the ground its view reaches, so a camera 200 m up still shows the NPCs below; the camera that is leaving keeps its source until the blend ends. A player with no body is simulated at its camera's focus (recipe 16 §11).

## Parts you can use alone
**When it does not fit:** the built-in rigs keep world Y as up. A camera around a planet is yours: a whole rig is an object as in §10 (the player, the default drive and click-to-move keep working); one shot over the built-in rigs is a `shotRig` (§8).
