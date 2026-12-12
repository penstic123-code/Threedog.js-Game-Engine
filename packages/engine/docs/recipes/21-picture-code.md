# The whole picture in plain three.js: signals in, picture out

> **Covers:** the whole picture as plain three.js in `picture/`: signals in, picture out, parts, a stylized look, pixel art; passing in your own `WebGPURenderer` instead of the one the engine makes, and who writes which value.
> **Use when:** writing or changing how the game looks. Or: the game must own the renderer (shared canvas, editor). Or: finding who set a picture value.
> **Shortest:** the generated `picture/` folder (§1). Or: `createEngine({ renderer })`.
> **Sections:** 1 The `picture/` folder · 2 Setup · 3 The signals · 4 The hook: `onRender` · 5 Rules · 6 Wiring parts · 7 Library · 8 Several parts, one value · 9 Picture parts from different sources · 10 A flat illustration · 11 Pixel art · 12 What the engine still does · 13 Check the picture · 14 Your own renderer · 15 Around the picture · Atmosphere · Surfaces · Who writes it · Parts you can use alone

Any picture (flat, painterly, realistic) can be plain three.js in one folder of the game: its own lights, materials, fog, sky colors and post
passes. The engine hands it signals (time of day, weather), keeps the engineering (streaming, shadows, saves, tests) and writes none of its values.
Working example: `examples/plain-picture/` (page `/plain-picture.html`). Every value has one writer, a line in your code. Light strengths and colors in the examples below show the calls, not a look: they come from physics or the reference picture ([recipe 26](26-judge-picture.md) "Physical anchors" and its loop); the eight look principles every picture is judged by: [LOOK.md](../LOOK.md).

## 1. The `picture/` folder: where all picture code goes
`threedog init` generates `picture/index.js`: neutral studio-daylight surfaces under physical light (no style); it is yours to restyle or delete (deleting `createPicture()` leaves the engine's default sun and sky-ground ambient map active). As `DESIGN.md` grows, split it one file per job so the picture never piles up in one place:
```
picture/
  index.js       the picture module (engine.use(createPicture()), then engine.picture); starts as one neutral baseline, or wires the parts below
  palette.js     colors and key values for the whole game, each with how to judge it in a shot
  lights.js      the key light from the signals, and the environment fill (scene.environment)
  sky.js         background, and fog in the horizon color when the game has a sky()
  post.js        tone curve, exposure, AO and bloom (@threedog/post-effects; one line each)
  materials.js   materials by name; other code asks for picture.materials.wall and never builds its own
  shaders/       your shader code: TSL .js
  areas/<name>.js a large game's overrides for one area (a cave, an interior): only what differs
```
To add a part, write a file that returns `{ update(signals) }` and call it from `index.js`, handing it the module's `ctx` so what it adds leaves with the picture:
```js
// picture/grain.js: engine.gfx.post.add keeps the chain in order (recipe 24); grain() runs on both renderers
import { grain } from '@threedog/post-effects';
export function createGrain(engine, ctx) {
  const fx = engine.gfx.post.add(grain());
  ctx.track(fx);
  return { update(s) { fx.set({ amount: 0.02 + 0.06 * s.uNight.value }); } };  // amounts: judged in shots, not a rule
}
```
Gameplay and level code use material names and signals only.

## 2. Setup: the engine's placeholder lights off
```js
const engine = createEngine({ canvas, lights: false });  // no placeholder sun / ambient map
engine.use(calendar({ time: '22:00' }),
  sky(),  // the physical light environment: writes the sun light, the dome, scene.environment and the signals; no fog
  weather({ types: { clear: {}, rain: { rain: 1, cloud: 0.8 } } }));
engine.renderer.toneMapping = THREE.AgXToneMapping;  // a choice: the engine's renderer starts on Neutral (recipe 23 "Exposure")
if (engine.gfx.sky) engine.gfx.sky.dome.visible = false;  // when you draw your own sky (a gradient sphere, a skybox)
```
Without `calendar` and `sky()` `uDaylight` stays 1 and `uSunDir` straight up; with only `calendar` the daylight moves but the sun stays up. Keep both for a day cycle, even when you draw everything yourself.

## 3. The signals (`engine.gfx.uniforms`, each a TSL uniform node)
| Signal | Range | From |
|---|---|---|
| `uDaylight` | 0 night .. 1 noon (the sun's height) | calendar, else the sky |
| `uNight` | 0 by day .. 1 at night: the curve `lightPool` `dusk` lamps fade on, for lit windows and signs | calendar or sky |
| `uSunDir` | unit `Vector3` toward the sun | sky |
| `uSunColor` | `Color` of the sun now, luminance 1 (the atmosphere's, or an override's): `sun.color.copy(...)` | sky |
| `uTimeOfDay` | 0-1 (0 midnight, 0.5 noon) | calendar, else the sky's fixed time |
| `uRain`, `uSnow`, `uWeatherCloud` | 0-1 | weather state |
| `uWind` | wind multiplier (1 = calm) | weather state |
| `uWeatherLight`, `uWeatherFog` | multipliers (1 = clear): apply them to your own light and fog distance | weather state |
| `uViewDistance` | how far the world is meant to be seen, meters (default 600): your fog's far; the stream radius without terrain | `terrain({ viewFog: true })` |
| `uFoliageTint`, `uGroundTint`, `uGroundCover` | season tints, snow cover | sky + calendar |
| `uSkyTop`, `uSkyHorizon` | the sky's colors in scene units (recipe 23 §units): the atmosphere's zenith and horizon, or the keyframes' / the game's | sky |

Read `.value` in JS, or put the node into node code as it is (`mat.emissiveNode = color(0xffcc66).mul(engine.gfx.uniforms.uNight)`). The sky colors are the engine dome's
picture, not physics: a styled game mixes them in only if it wants. Gameplay that changes the picture (a cutscene dims the world) goes through a signal
of your own that the picture code reads.

A sun on a path of your own: `engine.view.manual('sunDir')` once, then write `engine.gfx.uniforms.uSunDir.value` in the picture's `onRender` before the lights read it; the dome's sun follows.

Written every frame: `uSkyTop` and `uSkyHorizon` take `engine.gfx.sky.top` / `engine.gfx.sky.horizon`, `uDaylight` and `uTimeOfDay` take a `daylight` / `timeOfDay` measure; a direct write made before the engine's pass (onFrame, a fixed step) is lost and warns once (`signal-overwritten`); one made in `onRender` is drawn as written. `uSunDir` (the same vector as `engine.gfx.sky.sunDir`) and `camera.aspect` stay as written: `engine.view.manual('sunDir', false)` gives one back.

## 4. The hook: `engine.onRender`, not `onFrame`
```js fragment
const SUN = 2.2, RAIN_DIM = 0.6;  // from your reference shots (recipe 26), in picture/palette.js
const sun = new THREE.DirectionalLight(0xffffff, SUN), hemi = new THREE.HemisphereLight();  // made once in picture/lights.js
engine.onRender(() => {
  const day = engine.gfx.uniforms.uDaylight.value, rain = engine.gfx.uniforms.uRain.value;
  sun.position.copy(engine.gfx.uniforms.uSunDir.value).multiplyScalar(100);
  sun.intensity = SUN * day * (1 - rain * RAIN_DIM);
  hemi.color.copy(NIGHT.sky).lerp(DAY.sky, day);  // your palette, your rule
  for (const m of walls) m.emissiveIntensity = 0.2 * (1 - day);  // 0.2: a placeholder, judged on a night shot; flat look: the wall keeps its own color at night
});
```
`onRender` (default `'before'`) runs once per drawn frame after every module updated; `onFrame` runs before them and would read last frame's values (noon on the first frame).

## 5. Rules that keep the folder working in a bigger game
- **One object's state goes through a name `picture/` exports.** Signals are global, but one street lamp shot out or one flickering sign is not. Gameplay calls
  a name of your own and never touches the light or the material:
  ```js fragment
  // picture/index.js
  export const picture = { lights, materials, lamp: id => ({ off() { lamps.get(id).intensity = 0; } }) };
  // gameplay
  picture.lamp(hit.id).off();
  ```
- **`picture/` shaders are TSL** (recipe 22); `ShaderMaterial` and `onBeforeCompile` do not run, and a GLSL material
  stops at start and names itself.
- **The picture follows the quality levels.** Every effect has a precision point `'gfx.<name>'` (`engine.gfx.quality.get('shadows')`) that a preset, the player or auto quality
  changes while running, so size what costs from the level and follow it: `engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel())`, again in
  `engine.gfx.quality.watchRunning('gfx.shadows', fn)` (it returns a handle: `ctx.track(...)`). The generated `lights.js` does this.

## 6. Wiring `picture/` parts
- **One `engine.onRender`, in `picture/index.js`.** It calls each part's `update(signals)` and holds no values. A part never adds its own hook: two hooks hide the order.
- **Order is the call order.** Put what others read first (`palette`, a part that computes this frame's mood from signals), then lights, sky, materials, post.
- **Who may write what:** one part owns each value (`lights.js` the lights, `sky.js` fog and background, `materials.js` the materials, `post.js` tone and exposure);
  another part changes a signal of its own that the owner reads.
- **Several steps in one function are fine** (`fog.color.copy(a); fog.color.lerp(b, t);`), and so is one game state taking over a value another state wrote earlier.

Under the dev server (`npm run dev`, `threedog shot --live`) the engine records which line last changed each value:
```js fragment
engine.describe('picture').picture.writers  // the state at a glance, every value at once: { values: { 'fog.far': { at: 'picture/sky.js:12', framesAgo: 3 }, 'light:sun.intensity': ... }, conflicts: [...] }
engine.explain({ value: 'fog.far' })  // who wrote it, its last writers with frames (detail.history), a fight if one was seen, and the fix
engine.dev.watch('boss.hp', boss, 'hp')  // any other value, by a name you choose; a Color, Vector or rotation is watched inside
```
Names are `renderer.toneMapping`, `renderer.toneMappingExposure`, `scene.fog`, `scene.fogNode`, `fog.near | far | density | color`, `scene.environment`, `scene.environmentIntensity`,
`scene.background`, `scene.backgroundIntensity`, `light:<name>.intensity | color | groundColor | position`, `material:<name>.color | emissive | opacity | emissiveIntensity`,
every id in `describe().owned` (when the engine yields, the warning and `writtenAt` name the line that took the value; an id with no plain property, like `view.pixelRatio`, answers `not tracked`), and any shared point's name.
`framesAgo` is how old the answer is (a value written every frame is sampled about twice a second; `writtenSince: true`: it moved since). A value set before it entered the scene,
a console write or a bundled build (`threedog shot`, `npm test`) answers `not tracked` with the reason. Nothing is blocked, and an unchanged write is not seen, so no conflict is not proof of none.

**A conflict hint** is one line: `fog.far: two writers in one frame, picture/sky.js:14 and picture/rival.js:3; the last write stands`, and `engine.explain({ value: 'fog.far' })` has the history and the fix.
Two writers that never share a frame but keep overwriting each other read `taking turns across frames` (one state handing a value to another does not count). Fix: one part owns the value; delete the other write or make it a signal or shared value the owner reads. Warns once per value; writes through a shared helper count as the helper's line.

## 7. Save to the library, pull it out
A part of the picture that worked can go into your library (outside the repo, `~/.threedog/library`) and come back in the next game:
```
threedog lib add picture/flat-materials.js --kind picture --summary "Flat material family, emissive rises at night"
threedog lib list flat                                       # next game: look before writing your own
threedog lib pull flat-materials                             # lands in picture/
```
A picture entry is **one plain three.js file that exports a function**: `lib add` refuses a file that imports its siblings (`./palette.js`) and names them. Take the numbers as parameters:
```js fragment
/** Flat materials by name: a flat color plus an emissive copy of it that rises at night.
 *  @param {object} THREE three.js  @param {Record<string, number>} palette name → hex  @param {number} nightGlow emissive at full night */
export function flatMaterials(THREE, palette, nightGlow = 0.2) {
  const mat = {};
  for (const [k, hex] of Object.entries(palette)) mat[k] = new THREE.MeshLambertMaterial({ color: hex, emissive: hex, emissiveIntensity: 0 });
  return { mat, update(signals) {
    const night = 1 - Math.min(1, signals.uDaylight.value * 4);
    for (const m of Object.values(mat)) m.emissiveIntensity = nightGlow * night;
  } };
}
```
The pulled copy is yours to adapt.

## 8. Several parts change one picture value
A sunset and a cutscene both dim the sun. If each writes the light, the second one's end brings back a value that is already wrong. Make the value a shared point
(recipe 03): everyone changes it with `engine.mod`, and one place in `picture/` reads the result and writes three.js once.
```js fragment
// picture/lights.js: the one writer
const level = engine.mod.define('sun.level', { base: 1, min: 0, save: false });
const SUN = 2.2;  // your scene's light scale, from the reference
const sun = new THREE.DirectionalLight(0xffffff, SUN);
engine.onRender(() => { sun.intensity = SUN * engine.gfx.uniforms.uDaylight.value * level.value(); });

// anywhere else: nobody touches the light
const dusk = engine.mod('sun.level', { owner: 'sunset', mul: 0.6 });
const hold = engine.mod('sun.level', { owner: 'cutscene', mul: 0.3, for: 4 });  // 0.18 while both are on
dusk.remove();  // they end in any order
```
An amount that moves takes one entry and changes it: `const wet = ctx.mod('sun.level', { mul: 1 });` once in the install, then `wet.change(1 - 0.5 * rain)` each frame (a `ctx.mod` per frame piles up entries). In a module use `ctx.mod`: it goes with the module.
`describe().shared` shows who holds it and why it reads what it reads. A value only one part writes needs none of this: write the light.

## 9. Picture parts: three.js code from different sources in one game
The `picture/` folder of §1 is one part holding the whole look, with slot `picture`. Use smaller parts when code lives beside code you did not write (a library entry,
another agent's sky). A part is an ordinary module with `type: 'picture'`, plain three.js inside.
Fog is not a part's job: it is the `fog()` module (recipe 23), set through `engine.gfx.fog`.
```js fragment
// picture/harbor-lights.js
import * as THREE from 'three';

export const harborLights = ({ dim = 0.6 } = {}) => ({
  name: 'harborLights', type: 'picture',
  install(e, ctx) {
    ctx.borrow(e.scene, { environmentIntensity: dim });  // given back when the part goes
    const flare = new THREE.PointLight(0xffaa66, 2, 30);  // candela; color and strength are placeholders for the reference
    e.scene.add(flare);
    ctx.track(e.onRender(() => {  // reads signals, writes three.js
      flare.intensity = 2 * (1 - e.gfx.uniforms.uDaylight.value);
    }));
    ctx.track({ remove() { e.scene.remove(flare); flare.dispose(); } });  // what it added goes with it
  },
});
```
`ctx.borrow(obj, values)` writes properties on something the part does not own (`scene.environmentIntensity`, `renderer.toneMapping`, the engine dome's `visible`) and restores them when the part goes, is disabled after an error, or on the handle's `remove()`. A value goes back only while this borrow holds it and it is what the borrow wrote, so a value the game set meanwhile stands. One property has one holder (a second borrow is refused): a value several parts want goes on a shared point (`engine.mod`).
`engine.use(harborLights())` adds it, `engine.unuse('harborLights')` removes it. A part that is a whole fog of its own takes the slot with `engine.use(myFog(), { replaces: 'fog' })`. A part may use its own hooks (the single `onRender` of §6 is for one author's folder).

**A value is one of three kinds, and each has one rule:**
| Kind | Example | Rule | On a collision |
|---|---|---|---|
| Only one can exist | the fog, the tone curve, the main light | take a slot: `provides: ['fog']` | a second claim stops at install (`shared-taken`); `{ replaces: 'fog' }` swaps on purpose |
| Several parties change it | rain and a cutscene both dim the sun | a shared value: `engine.mod.define` and `engine.mod` (§8), one place writes three.js | combined by the formula |
| Just more things | another lamp, another mesh | add it | none, it only costs budget |

**The slot names**, so two sources spell a claim the same way (`PICTURE_SLOTS`, type `PictureSlot`). Slot names are free text, and a near miss of these in a picture module is warned about:
| Slot | Covers |
|---|---|
| `sky` | the sky behind everything; the engine's `sky()` holds it, so a sky of your own says `{ replaces: 'sky' }` or leaves `sky()` out |
| `fog` | `scene.fog`, `scene.fogNode`, `fog.near / far / density / color`; the engine's `fog()` holds it, so a fog of your own says `{ replaces: 'fog' }` or leaves `fog()` out |
| `tone` | `renderer.toneMapping`, `renderer.toneMappingExposure` |
| `environment` | `scene.environment`, `scene.environmentIntensity` |
| `background` | `scene.background`, `scene.backgroundIntensity` (a sky drawn this way takes `sky` and `background`) |
| `sun` | the light named `'sun'`: name your main light so, because the name is how another source and this table find it. Add `lights: false` to `createEngine`, or the placeholder sun shines as well |

A part that needs another one says `requires: ['sun']`. A shared value a part defines has to survive a reinstall: `e.mod.has(n) ? e.mod.get(n) : e.mod.define(n, { base: 1, save: false })`.

**What the dev server reports** (`npm run dev`, `threedog shot --live`). It observes and blocks nothing; a bundled build has none of it. `describe('picture').picture.slots` shows who holds what, in every build.
- `picture-held`: a value in a held slot was written by anyone else, in any frame. It names the holder, the writer and both lines. Fix: delete the write, swap the holder, or make it a shared value.
  In `picture.writers.values`, a held value says `writer: 'holder'` or `writer: 'stray'`; `picture.writers.held` lists the strays.
- `picture-conflict`: two places wrote one value in one frame or kept taking turns (§6), with the part names when they are parts.
- `picture-leftover`: a part went and left lights, objects, post effects, frame callbacks, or the fog, environment or background it wrote. It names each with its line; `picture.writers.leftovers` lists them.
  `ctx.track` only removes what it was handed, so anything else needs a `remove()` or the part's `dispose()`.

**What this cannot catch:** code that never runs, a write before the holder took its slot, a write of the same value, a thing added under another object than the scene root, a main light
not named `'sun'`, and taste (a warm lamp against a cold sea): that takes a screenshot and the look principles ([LOOK.md](../LOOK.md)).

**When not to bother:** one author, one game, a `picture/` folder that works. Turn a file into a part when another source arrives, not before.

**Switching the whole look at run time.** Keep each look as a module holding `picture` and whatever other slots it writes (`provides: ['picture', 'tone', 'fog', 'sun']`), then:
```js fragment
engine.use(duskPicture(), { replaces: 'picture' });  // the old look's lights, hooks, post effects and borrowed values go first
for (const m of myMeshes) m.material = engine.picture.materials[m.userData.surface];
```
The old materials are disposed and the engine cannot know which of your meshes hold them: **a mesh holding an old look's material must take the new one**, by name as above. What the look added through `ctx` leaves with it.

## 10. A flat illustration (one way among many)
Light alone turns a warm wall under a cool night fill into mud. An illustrator keeps each surface its own color and only shifts it:
- `MeshLambertMaterial({ color: c, emissive: c, emissiveIntensity: 0 })`: raise the emissive copy at night, so faces
  keep their hue; or `MeshBasicMaterial` and pick each face's shade yourself (vertex colors by normal); or `MeshToonMaterial` with a `gradientMap`.
- The night's fill hue from the reference, not blue by habit: the night can read from the sky, the windows and the lamps instead of from tinting every wall.
- `NoToneMapping` so the colors come out as written.
- Lamp pools painted (an additive disc on the ground) plus a few real `PointLight`s for the spill near the camera.

**Shadow sides darker than expected?** With no environment map, the ambient you write is all the fill there is. A hemisphere value copied from a scene that also had an
environment map comes out too dark on faces away from the sun: raise the ambient, add an `AmbientLight`, or generate an environment (`engine.gfx.sky.addEnvironment()`).
`uWeatherLight` is sized for the sun: multiplying ambient by it as well darkens rain more than the sun alone does, so give ambient a share of it.

## 11. Pixel art: low-resolution rendering with sharp scaling
A ready pixel-art start with a tile map and a hero: recipe 01 section 14.
One option does the screen side (draw fewer pixels, keep every edge hard when enlarged):
- **`createEngine({ pixelSize: k })`, or `engine.view.setPixelSize(k)` during play.** One art pixel is k real screen pixels at any display scale, through a page zoom or a move to another display. The canvas gets `image-rendering: pixelated`, and `antialias` defaults to off (it blends hard edges; creation-time only: `antialias: true` warns). Fewer than k real pixels at the right and bottom stay empty and show the page behind. `engine.view.setPixelSize(null)` turns it off.
- **Nothing else changes the size while it is on.** Adaptive resolution stops; the device preset and the player's renderScale leave the ratio alone. `engine.view.setPixelRatio` throws `pixel-conflict`, and so does `createEngine` given `pixelRatio` or `adaptiveResolution: true` as well. `engine.photo.take()` keeps the art pixels (the drawing buffer's size, whatever its `scale`). A direct `renderer.setPixelRatio` still wins, as in three.js: the engine stops fitting the canvas (recipe 21).
- **The menu follows.** The settings menu has no render scale or adaptive row, and no preset or stored value moves the ratio. Drop the anti-aliasing row: `settings({ sections: [{ id: 'graphics', omit: ['antialias'] }, 'audio', 'controls', 'language', 'saves'] })` (an omitted row keeps your value).
- **Sample sharply.** `engine.assets.texture(name, { pixelated: true })` sets `NearestFilter` for enlarging and `NearestMipmapNearestFilter` for shrinking. On a texture of
  your own, set `magFilter` and `minFilter` to `THREE.NearestFilter`.
```js
const engine = createEngine({ canvas: document.querySelector('canvas'), pixelSize: 3 });
```
Judge each post effect and tone curve (section 4) by eye: whatever blends neighbouring pixels works against the look. UI under `engine.ui.root` stays at screen resolution. Sub-pixel motion shimmers: `pixelSnap` and `pixelSprite` below fix that. `describe().render.scale.pixelSize` reports k.

**A pixel-perfect camera.** `pixelSnap` on `followRig` or `fixedRig` rounds the camera to the art grid on the screen's own axes, so a turned or isometric view works. It is orthographic only. A perspective camera throws `camera-option`.
```js fragment
const cam = engine.cameras.add(followRig({ yaw: Math.PI / 4, pitch: 0.6, lockPitch: true, mouseLook: false,
  pixelSnap: { pixelsPerMeter: 32, bounds: { minX: -20, maxX: 20, minZ: -20, maxZ: 20 } } }));   // pixelSnap makes the camera orthographic
```
- **`pixelsPerMeter` decides the view height.** The view must show buffer height / `pixelsPerMeter` world units, so `pixelSnap` sets it, also after a resize. `size` with `pixelSnap` throws `pixel-conflict`; on `fixedRig` every shot is orthographic and has no `size`. The wheel does not zoom: `engine.view.setPixelSize(k)` is the zoom that keeps art pixels whole. If the game writes `camera.zoom` or `orthoSize` itself, a `pixel-conflict` warning says so, rounding stops, and `describe().camera.pixelSnap.agrees` reads `false` until it is put back.
- **`bounds`** is a world rectangle (`minY` and `maxY` are optional, 0 by default). The camera does not show past it. It is projected on the screen's axes and rounded inward; the true position is clamped, then rounded, so sliding along a bound stays on whole art pixels. Where the level is smaller than the view, the camera centers. At 45 degrees of yaw the screen rectangle is a box around a diamond and shows empty corners: fill them, or keep yaw near a multiple of 90 degrees.
- **Turns.** The grid is read fresh each frame, so a turn or new `pixelSize` needs no reset; nothing holds still on a grid that is turning (a `track: true` shot on `fixedRig` always turns). A cutscene shot (`shotRig`) is not rounded.
- **The leftover.** `cam.rig.pixelSnap.error` is the last rounding in art pixels on each screen axis, for a game that wants to slide the final image for smooth scrolling (the engine does not).

**The grid on its own.** `threedog/pixel` is math and plain three.js objects, no look of its own. `cam.rig.pixelSnap.grid` is the camera's grid; `pixelGrid({ camera, pixelsPerMeter })` makes one for a camera of yours. `snap(world)` rounds a point on the screen's axes and keeps its depth, `error(world)` says by how much, `toScreen` and `toWorld` convert, and `axes()` gives right, up and forward. Round a drawn position with these, never what physics or a save reads.

**Sprites in a 3D view: `pixelSprite`.** It returns a plain `THREE.Mesh` with your material: a vertical plane that turns around Y with the camera's forward direction. Its height is stretched by `1 / cos(pitch)` of the camera, which the view's tilt takes back: one texel is one art pixel. Upright tile layers use the same factor (recipe 16 §13).
```js fragment
import { pixelSprite, spriteFrame } from 'threedog/pixel';
const hero = pixelSprite({ grid: cam.rig.pixelSnap.grid, material, width: 16, height: 24, columns: 4, rows: 3, anchor: [0.5, 0], snap: 'followed' });
spriteFrame(hero, 5, true);  // frame 5 of the sheet, mirrored
```
- Frames count left to right, top to bottom, and `width` and `height` are one frame in texels. The material is yours: `alphaTest` for hard edges, a nearest filter on its texture. The mesh goes in the scene or to a character as its `model` (recipe 08 section 3c). `mesh.position` stays exact; only the drawn matrix is rounded.
- `snap: 'world'` (the default) rounds the drawn position to the grid: use it for anything that stands or walks on its own. `snap: 'followed'` is for the one object the camera follows (rounding both separately steps them on different frames: a one-pixel shake), so it takes the camera's rounding; on anything else it would creep against the ground.
- Standing upright keeps a head out of the wall behind it: the whole figure has the depth of its feet, no shader needed (a plane tilted toward the camera would lean back through the wall). One case still cuts: a wall not parallel to the sprite, with the feet nearer to it than `(sprite width / 2) * |sin(angle between them)|`. Keep the collision radius above that.

**Parallax: `parallax`.** An orthographic view draws near and far at one scale, so a far layer scrolls with the world. `parallax(object, { grid, factor })` makes it travel `factor` times as far on screen as the world does when the camera moves: `1` with the world, `0` pinned to the screen (a sky), `0.3` far hills. `factor` is `[right, up]` on the screen axes.
```js fragment
import { parallax } from 'threedog/pixel';
const hills = parallax(hillsMesh, { grid: cam.rig.pixelSnap.grid, factor: [0.3, 1] });  // a group works too: every mesh under it now
hills.factor[0] = 0.4;  // read each frame; hills.remove() puts the mesh back as it was
```
- Only the drawn matrix moves, rounded to whole art pixels, so a slow layer steps one pixel at a time instead of shimmering. `object.position` stays where you put it: `origin` (default the world origin) is where the camera stands for the layer to show there.
- Hooked meshes are not frustum culled (three.js would cull them by their unshifted place). A mesh added to the group later needs its own call.
- A perspective camera throws `camera-option`: it has real parallax already. Nothing that collides should get it: the picture slides, the collider does not. A Tiled map's `parallaxx` / `parallaxy` layers and image layers go through this same call (`grids.loadTiled`).
- Cut-out art uses `alphaTest`, not `transparent`: the depth buffer decides what hides what, no sorting.

**What to leave out at pixel scale.** AO and bloom smear across hard pixel edges when one art pixel covers several screen pixels: leave them out of `picture/post.js` (add one back if the art wants it). (The antialias settings row: see "The menu follows" above.)

**Lighting a sprite from its silhouette.** A flat plane lights flat. A normal map made from the sprite's outline rounds its edge with no drawing work: height is the distance from each texel to the nearest transparent one, blurred; the normal is its slope. A painted one goes in the same slot.
```js fragment
// picture/spriteNormals.js
import * as THREE from 'three';
export function silhouetteNormals(image, frameWidth, frameHeight, { strength = 1.5, blur = 1 } = {}) {
  const W = image.width, H = image.height, ctx = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  const alpha = ctx.getImageData(0, 0, W, H).data, out = new Uint8Array(W * H * 4), w = frameWidth, h = frameHeight;
  for (let fy = 0; fy < H; fy += h) for (let fx = 0; fx < W; fx += w) {  // each frame alone: neighbouring frames must not change its outline
    const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h && alpha[((fy + y) * W + fx + x) * 4 + 3] > 127;
    const d = new Float32Array(w * h), at = (a, x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : a[y * w + x]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = inside(x, y) ? 1e6 : 0;
    const pass = (x, y, s) => {  // two sweeps of a chamfer distance: plenty for sprite-sized frames
      const v = Math.min(d[y * w + x], at(d, x - s, y) + 1, at(d, x, y - s) + 1, at(d, x - s, y - s) + 1.414, at(d, x + s, y - s) + 1.414);
      d[y * w + x] = v;
    };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) pass(x, y, 1);
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) pass(x, y, -1);
    let height = d;
    for (let i = 0; i < blur; i++) {
      const next = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) sum += at(height, x + k, y + j);
        next[y * w + x] = sum / 9;
      }
      height = next;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const dx = (at(height, x + 1, y) - at(height, x - 1, y)) * strength, dy = (at(height, x, y - 1) - at(height, x, y + 1)) * strength;  // y: rows run down, a normal's y runs up
      const l = Math.hypot(dx, dy, 1), o = ((H - 1 - fy - y) * W + fx + x) * 4;  // a DataTexture's first row is the bottom
      out.set([(-dx / l * 0.5 + 0.5) * 255, (-dy / l * 0.5 + 0.5) * 255, (1 / l * 0.5 + 0.5) * 255, 255], o);
    }
  }
  const t = new THREE.DataTexture(out, W, H);
  t.magFilter = t.minFilter = THREE.NearestFilter;  // hard art pixels, and no mipmaps: they would mix neighbouring frames
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;  // numbers, not colours: an sRGB read would bend every normal
  t.needsUpdate = true;
  return t;
}
```
Give it to the sprite's material as `normalMap`, on a lit material such as `MeshStandardMaterial`, next to the sheet it was made from. Measured on WebGL and WebGPU: a side light brightens the near half about twice as much as the far half. A sprite mirrored with `spriteFrame` lights the right way round (three.js takes the tangent from the UVs). A light straight overhead is the weak case. The plane's normal is horizontal, so without a normal map the sprite goes black, and with one only its upper half lights: add an ambient or hemisphere light, or keep the main light in front of the view.

## 12. What the engine still does with all of this off
- `scene.background` starts as a neutral gray: write your own color or sky.
- `renderer.shadowMap.enabled` is on; nothing casts until your lights do.
- Your materials are never patched unasked: `applyEffects(mat)` gives one the cloud shadow, which `engine.gfx.uniforms.uCloudShadow` then deepens.
- The page-wide changes to three.js are listed in `describe().threePatches` (`THREE.md`).

## 13. Check the picture
`threedog shot <page> --time 22:00` (and `--weather rain`): the picture hints measure your lights and glowing materials as they are (the probe's renders do not
run your `onRender`), name the key and fill lights, and report fog that covers most of the picture, a black frame and its material, a shader in view that ignores
fog or tone curve, a light layout that changed during play, and transparent meshes whose pixels depend on draw order. How to judge: `recipes/26-judge-picture.md`.

## 14. Bring your own renderer: `createEngine({ renderer })`
Pass a ready three.js `WebGPURenderer` when the game must own it (shared canvas, an editor, a custom context). Passing a classic `WebGLRenderer` throws `[renderer-webgl-removed]`.

```js
import { WebGPURenderer } from 'three/webgpu';
import { createEngine } from 'threedog';

const renderer = new WebGPURenderer({ canvas, antialias: true });
const engine = createEngine({ renderer });  // canvas defaults to renderer.domElement
```

- The engine configures only a renderer it created itself. With yours it sets nothing: pixel ratio (unless `pixelRatio` is given), size, tone mapping, exposure and shadow map stay as you left them, so set them yourself on the renderer. MSAA follows your renderer's `antialias` too (unless `createEngine({ antialias })` says otherwise; a value that differs from the renderer's runs the post chain's MSAA targets every frame).
- **WebGPURenderer (with automatic WebGL2 backend).** Materials, patches and post effects use their node / TSL forms (recipe 22); use `new WebGPURenderer({ canvas, forceWebGL: true })` to force the WebGL2 backend. Everything else (scene, modules, input, saves, ops) does not depend on the renderer.
- Changing the renderer, lights or post effects is yours to do at any time; the engine never warns. `engine.describe().render` (CLI: `describe render`) lists the current values; `describe().picture.writers` says which line wrote each on the dev server.
- **A transparent canvas** (the page shows through where nothing is drawn) is this same route; createEngine has no option for it. On `WebGPURenderer`, `alpha` is on by default (`alpha: true` to be explicit). Set `renderer.setClearColor(0x000000, 0)` and keep `engine.scene.background` null (any colour or texture background is opaque). Post effects keep the alpha (tested on both WebGPU and WebGL2 backends with vignette).

## 15. Around the picture: reading it back, the post chain, who writes what
What sits around the `picture/` code: reading the picture back, trying a value out, and the engine pieces it talks to.

```js
engine.describe('picture').picture;  // tone, exposure, fog, environment, background, every light, shadows: what three.js holds now
const h = engine.dev.override('me', engine.renderer, 'toneMappingExposure', 3);  // try a value on any three.js object; held above your picture/ code
h.remove();  // back to what your code writes (engine.dev.clear('me') takes every override of that owner)
engine.dev.catalog('post');  // a capability's entries and what it holds now; also 'shadows'
```

Which knob changes what on screen, and how to judge it for your picture: [recipe 26](26-judge-picture.md). Where picture code sits among the other ways to customize: `../CONVENTIONS.md` "Customization ladder".

- The picture is not saved: after a load, your `picture/` code draws it again from your own state.
- How bright a lit color comes out (three.js light units, exposure 1): a diffuse surface facing up receives `sun.intensity × sin(sun elevation) + hemi.intensity` (the hemisphere's sky color,
  since it faces up), and three's Lambert term divides by π (`BRDF_Lambert`), so a total near π shows an albedo at its own value before the tone curve. The default Neutral curve leaves values under 0.76 as they are
  (Khronos PBR Neutral); AgX darkens light colors and pales saturated ones, so under AgX a pale or vivid palette needs more light, or exposure. Auto exposure (recipe 23) rescales all of it toward middle gray. Walls and faces away from the sun get only their `N·L` share, and the environment (`scene.environment`) adds on top for Standard / Physical materials.

## Atmosphere: fog, sky, view distance and field of view
Fog and the placeholder lights: [recipe 23](23-lighting.md). The sky: plain values and calls on `engine.gfx.sky`, [recipe 18](18-sky-weather-water.md). Shadows: `engine.gfx.shadows` and three.js, recipe 23. Water and weather: recipe 18.

<a id="tsl-forms"></a>**tsl forms** (`renderer: 'webgpu'`): the hooks `engine.gfx.sky.clouds` and `engine.gfx.sky.layer` take `{ tsl, uniforms? }`; a missing `tsl` throws by name (`[sky-option]`). `tsl: (ctx) => vec4 node`, ctx = `dir`, `time`, `sunDir`, `night` (and for clouds `lit`, `shade`, `cover`) as nodes plus the value so far (`ctx.clouds` the built-in kind, `ctx.color` the sky under a layer, `ctx.fog` what the fog kind alone draws), `ctx.uniforms` (the dome's, yours included), `ctx.fx` (the `threedog/tsl` functions, `ctx.tsl.mx_noise_float` and `hash` among them) and `ctx.tsl` (three/tsl):
`engine.gfx.sky.layer('glow', { tsl: ({ dir, tsl }) => tsl.vec4(1, 0.6, 0.3, tsl.smoothstep(0.3, 0.8, dir.y).mul(0.4)), blend: 'add' })`.

## Surfaces: ground, plants, cloud shadow, season
```js fragment
engine.gfx.terrain.material = myGroundMaterial;  // plain three.js on the module; terrain({ colors, shading, detail }) are its start values (recipe 17)
engine.gfx.uniforms.uWindFreq.value = 1.5; engine.gfx.uniforms.uWindAmp.value = 0.5;  // signals: live on every plant, planted ones too
engine.vegetation.define('grass', { geometry, wind: { amplitude: 0.05, tsl } });  // your own sway: tsl: (ctx) => moved position (recipe 17)
engine.gfx.vegetation.setColor({ tsl: c => c.color.mul(0.8) });  // code in the color slot, live on planted species
engine.gfx.terms.overrideCloudShadow({ tsl: c => ({ directDiffuse: c.directDiffuse.mul(myShadeNode) }) });
engine.gfx.terms.overrideCloudShadow(false);  // no engine cloud shadow anywhere: draw your own
engine.gfx.terms.overrideSeason(kind => ({ tsl: c => myTint(c, kind) }));  // your own season / snow tint
```

- Wind is signals: `engine.gfx.uniforms.uWind` (weather), `uWindFreq`, `uWindAmp`. A three.js material of yours sways with `applyEffects(mat, { wind: 0.03 })`; your own shader calls `wind(position, origin, amplitude)` (`threedog/tsl`).
- The whole plant picture is replaced as a module: `engine.use(myPlants, { replaces: 'vegetation-draw' })`.
- `engine.gfx.terms.overrideCloudShadow(spec)` and `engine.gfx.terms.overrideSeason(spec)` put your own patch (`{ tsl, uniforms?, slot? }`, slot `lighting` / `color` by default) in place of the engine's on every material that carries the term, including ones built earlier; `false` removes the term; the handle's `remove()` gives the engine's back. The signals stay bound: `uWeatherCloud, uCloudShadow*` (and `cloudShadow(worldPos)` from `threedog/tsl`); `uFoliageTint` / `uGroundTint` / `uFoliageMix` / `uGroundMix`, `uGroundCover` (cover amount alone, x foliage, y ground) and `season(color, kind)` from `threedog/tsl`. `season` also takes `kind => spec` (`'foliage'` | `'ground'`).
- Cloud shadow values are signals: `engine.gfx.uniforms.uCloudShadow` (darkest, 0 = none), `uCloudShadowScale`, `uCloudShadowSpeed`. The term sits on engine materials and on what you pass to `applyEffects(mat)`; your own shader calls `cloudShadow(positionWorld)` (`threedog/tsl`). The engine adds it to no other material.

## Who writes it: the ownership table
Some three.js values the engine writes **on its own**, every frame or on a timer: the camera module places the camera, a sky keeps the shadow box around the focus. Fog and your own lights are not among them: `picture/` code is their one writer.
Each of them is registered once (`core/ops/owned.js`), and every one behaves the same way:

- **Engine** (default): the engine writes it. Adjust it while the engine keeps driving: the `set` call in the table.
- **Taken** (`manual`): `engine.view.manual('far' | 'fov' | 'pixelRatio')` stops the engine writing it; the three.js value is yours.
  `manual(key, false)` (or the handle's `remove()`) gives it back. No module option starts a value taken over.
- **Written directly** without `manual`: the engine **stops writing it and keeps your value**, in release builds too, and warns once (dev) with the `manual` and hand-back calls.
- A `timeline.tween` on an object is a temporary takeover of that object only: no warning, no hand-over (other objects stay checked).

`engine.describe().owned` lists every value and its `writer` (`engine`, `manual:game`, `three (engine yielded)`).

| id | part | written when | take it | adjust while the engine drives |
|---|---|---|---|---|
| `toneMapping` | tone | once at creation (Neutral); never after | `engine.renderer.toneMapping = THREE.ACESFilmicToneMapping`; own curve: a post stage, `slot: 'tone'` | - |
| `background` | sky | sky: a backdrop color or skybox every frame; with the dome the dome hides when you take it | `scene.background = x` (the dome hides; `null` is no background, the dome stays); whole sky: `engine.gfx.sky.replace(texture \| object3D)` | `engine.gfx.sky.backdrop = '#335577'` |
| `sky.sunLight` | view | `sky()`: the sun light's color, intensity, place | `engine.view.manual('sunLight')` | - |
| `sky.sunLight.position` | view | its place | same | - |
| `shadow.lights` | view | `castShadow` / `shadow.autoUpdate` of your point and spot lights (the `low` lightShadows level, intensity 0) | `engine.view.manual('shadowLights')` | - |
| `view.aspect` | view | every resize | `engine.view.manual('aspect')` | - |
| `sky.sunDir` | view | `sky()` each frame, from the time and `engine.gfx.sky.orbit` (the same vector as `uSunDir`) | `engine.view.manual('sunDir')` | - |
| `sky.environment` | sky | the map in the `into` you gave `engine.gfx.sky.addEnvironment({ into })`, rebuilt after its interval when the sky changed (never without that call) | `scene.environment = x` or `engine.gfx.sky.addEnvironment().remove()`; `engine.gfx.sky.addEnvironment({ into })` again gives it back | `engine.gfx.sky.addEnvironment({ interval })` |
| `view.far` | view | shared `view.far.base`: base = creation far, terrain = engine layer, your entry above | `engine.view.manual('far')` | `engine.mod('view.far.base', { owner: 'my-far', set: 5000 })` |
| `view.fov` | view | the shared base fov `view.fov.base`: camera modules (engine layer: first person / rts fov, back to the install fov on a switch), the settings fov slider (settings layer, above the game), your own `engine.mod('view.fov.base', { owner, set: 60 })` (game layer); a fixed shot's fov is a layer over it | `engine.view.manual('fov')` | `engine.mod('view.fov.base', { owner: 'zoom', set: 60 })` |
| `view.pixelRatio` | view | adaptive resolution, about once a second while slow, under the shared `render.pixelRatio` (its base is the device's ratio times the running preset's `renderScale` share; the player's `renderScale` is a share of the whole) | `engine.view.manual('pixelRatio')` | `engine.view.setPixelRatio(1.5)` |
| `camera` (position, rotation) | view | the live camera rig, every frame | `const h = engine.cameras.add(shotRig({ position, lookAt }), { priority: 100 })` (`h.remove()` gives it back) | shake / offset: recipe 07 §9 |
| `post.chain` | post | whenever the effect list changes (add / remove / on / off, MSAA): the engine rebuilds `pipeline.outputNode` | `engine.gfx.post.take()`: the built chain stays as you left it in `engine.gfx.post.object()`; `own(false)` rebuilds it from the list. A write to `object()` without `own()` does not yield: the next chain change replaces it | `engine.gfx.post.get('bloom').set({ strength: 0.6 })` |
| `shadow.csm` | shadow | while cascades are on: three's `CSMShadowNode` lives on `light.shadow.shadowNode` (no material is patched) | `handle.remove()` | - |

Not in this table (written once, not kept): automatic batching (moves engine-placed meshes to layer 31, says so once and in `describe().perf.batching`; per object `userData.batch = false`, see [20-models-assets.md](20-models-assets.md) §4) and `castShadow` on generator props (set when the model is made; change it on the object afterwards).

## Drawing everything yourself
`createEngine({ picture: false })`: no placeholder lights or environment, no grey `scene.background`, no `autoExposure` or FXAA; loop, input, saves stay; `describe().render.picture` is `'game'`. `lights: false` is its light-only part. Calling `renderer.render` on the whole canvas takes the frame (`describe().render.frame` is `'game'`).
## Parts you can use alone
**When it does not fit:** a game that draws its whole world itself still adds each pass alone, `engine.gfx.post.add(bloom())` (or `ao`, `lut`, `outline`, `dof`); none reads terrain or vegetation. A pass the player turns off: a `limits` row, recipe 11 §6.
