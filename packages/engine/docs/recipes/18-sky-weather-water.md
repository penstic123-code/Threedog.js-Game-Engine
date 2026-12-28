# Sky, time of day, weather, water

> **Covers:** weather, sky colors, sun and stars, clouds, sky layers, a flat backdrop; water (depth color, foam, reflections) and rain or snow hooks.
> **Use when:** the sky or the weather should change. Or: a game has water or weather on surfaces.
> **Shortest:** `engine.use(sky({ clouds: { coverage: 0.6 } }), weather())`. Or: `engine.use(water({ level: 2 }))`.
> **Sections:** 1 Switching weather: rain, clouds and automatic weather (main.js) · 2 The game's own weather table (example: · 3 Change the sky colors, sun glow · 4 Time and brightness (game code) · 5 Verify · 6 Day and night in game logic · 7 Wet roads and puddles after rain · 8 Clouds: `sky({ clouds })` & 3D volumetric clouds (@threedog/shaders/clouds) · 9 Extra sky layers: rainbow, aurora, color · 10 Flat backdrop: no horizon at all · 11 Water and rain/snow: depth color, foam, · Water: material and uniforms (sea, lake · Water: depth color and crest foam · Water: custom surface shading (TSL) · Water: normal map · Water: your own material (reflections, refraction) · Water: your own meshes (three's `Water` · Weather particles: rain and snow parameters · Weather particles: custom TSL particle system · Snow that settles: `weather({ snow: { · Lightning picture · Particles of the game's own weather

Modules: `sky()` (the physical light environment: from `engine.calendar`'s time it draws the dome, writes the sun's `DirectionalLight` colour and intensity (`engine.gfx.lights.sun`), builds `scene.environment` (replacing the engine's default ambient map) and computes the signals; fog is not written; auto exposure is on by default; the time itself is `calendar()`, recipe 02), `weather()` (the game's weather types, smooth transitions, rain and snow;
their picture is `weather({ rain, snow })`, recipe 18). Without this module, lighting depends on the entry and its options: the Native `runGame` entry from `threedog-native/core` with default options supplies daylight and a sun-responsive environment, while low-level Native `createEngine({})` adds no lights. Author-supplied lights and environments have their own ownership rules.

**Normalized PBR by default (`mode: 'stylized'`), physical atmosphere opt-in (`mode: 'physical'`).** Default `sky()` uses an analytic 3-band + Mie gradient in normalized `0..4` PBR space so normal `THREE.PointLight` intensities (2..8), `emissiveIntensity` (1..3), and `bloom({ threshold: 1.05 })` work out of the box. Override palette/night knobs at startup (`sky({ zenith, mid, horizon, glow, mie, sunIntensity, ambient, starDensity, clouds: { kind: 'volumetric' } })`) or live via `engine.gfx.sky.set({ ... })` (`null` restores the time-of-day curve). Opt into Hillaire 2020 physical atmosphere (`UNIT = 1000 lux`) with `sky({ mode: 'physical' })` or `sky({ atmosphere })`. Use `engine.gfx.sky.override({ name, sun, sky, radiance, keyframes })` for custom overrides (`handle.remove()` restores); `engine.describe().sky` lists sources. Direct writes to `engine.gfx.lights.sun` or `scene.environment` take ownership (`describe().owned`); under `createEngine({ lights: false })`, call `engine.gfx.sky.addEnvironment({ into: engine.scene })` when you want the sky map.

```js fragment
engine.use(sky({ time: '17:15', clouds: { kind: 'volumetric', coverage: 0.5 }, dim: { stars: false } }));  // default normalized PBR sky + built-in 3D volumetric clouds
engine.gfx.sky.set({ zenith: 0x0a1020, mid: 0x18253a, horizon: 0x2a3b52, starDensity: 0.008 });  // live palette/star/moon tuning (pass null to restore automatic curve)
// Alternative at startup: engine.use(sky({ mode: 'physical', time: '12:00' }));  // 1000 lux per unit
const custom = engine.gfx.sky.override({ name: 'custom', sun: { color: 0xffe0b0, illuminance: 3 }, sky: { gain: 0.6 } });  // override sun/sky; custom.remove() gives it back
engine.gfx.sky.uniforms.uCloudCover.value = 0.8;  // live dome uniforms: uCloudCover uMoonSize uMoonBrightness uMoonColor uStars uStarScale uSkyCurve uSkyCloudScale uSkyCloudSpeed uCloudOpacity uCloudSoft uCloudColor uCloudShade
engine.gfx.sky.backdrop = 0x335577;  // one flat color in place of the dome; null gives the dome back
engine.gfx.sky.clouds({ tsl });  // your cloud function; null = the built-in kind
engine.gfx.sky.layer('aurora', { tsl, blend: 'add' });  // a named dome layer; null removes it
const mySky = new THREE.Mesh(skyGeometry, skyMaterial);  // or a skybox name, a Texture
engine.gfx.sky.replace(mySky);  // skybox name | Texture | CubeTexture | Object3D, never written; null gives the dome back, false draws no sky
mySky.material.colorNode = mix(color(0x0b1a33), color(0x87b5e0), engine.gfx.uniforms.uDaylight);
bulb.colorNode = engine.gfx.sky.radianceColor(0xffd27a, { mode: 'emissive' });  // unlit TSL bulb follows the horizon
```

The sky dome is a TSL node material (recipe 22). Hooks take `{ tsl: (ctx) => vec4 }` ([21](21-picture-code.md#tsl-forms)); a hook without `tsl` throws `[sky-option]`. Own sky: three's `SkyMesh` via `engine.gfx.sky.replace`, or a dome of your own with a `MeshBasicNodeMaterial` (`side: THREE.BackSide`, `fog: false`, `depthWrite: false`, `depthTest: false`) and a `colorNode` built on the view direction (`positionWorld.sub(cameraPosition).normalize()`), on a sphere that follows the camera.

The sky's contract: **inputs** time, weather, season; **outputs** the dome and the background, the shared `engine.gfx.uniforms` (recipe 21 §3) and events
(`day:start`, `season:change`, `weather:change`). `engine.gfx.sky.replace` swaps the dome and everything else keeps running; the whole module: `engine.use(mySky(), { replaces: 'sky' })`.

### Your own sky object: what `engine.gfx.sky.replace(obj)` does with it
The engine hides its dome, adds `obj` to the scene root when it has no parent yet (and removes it on `replace(null)` only then), and **never moves, scales or
writes it**: no camera follow, no far-plane scaling, no culling exemption. So a dome of your own must:

- **contain the camera and stay inside the far plane**: either a fixed sphere big enough for everywhere the camera goes (radius < `camera.far`,
  which the engine pulls in to the view range unless you take it: `engine.view.manual('far')`), or one that follows the camera; or skip
  depth altogether as below, so the radius no longer matters;
- **compute the view direction per pixel from world space**: interpolate `worldPosition - cameraPosition` (linear) and do every non-linear step (normalize,
  `atan`, cloud-plane projection, noise) per pixel; a direction from the local `position` or computed per vertex bends arcs and shows seams at the sphere's face corners;
- draw behind everything, as the block below does.

```js
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { positionWorld, cameraPosition, normalize, mix, smoothstep, color } from 'three/tsl';

const mat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false });
const dir = normalize(positionWorld.sub(cameraPosition));
mat.colorNode = mix(color('#cfe3f2'), color('#3b6fb6'), smoothstep(0.0, 0.6, dir.y));
const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
sky.frustumCulled = false; sky.renderOrder = -1000;
sky.onBeforeRender = (r, s, cam) => { sky.position.copy(cam.position); sky.updateMatrixWorld(); };  // centred on the camera: any radius works
engine.gfx.sky.replace(sky);
```
Time of day still reaches it through `engine.gfx.uniforms` (`uSunDir`, `uDaylight`, `uTimeOfDay` ...), TSL nodes put into `mat` as they are.

## 1. Switching weather: rain, clouds and automatic weather (main.js)

For custom rain or simulation only, import `weatherState` from `@threedog/kits/weather-state` and call `engine.use(weatherState({ types: { clear: {}, wet: { rain: 1 } } }))` in place of `weather()`. Transitions, saves and weather signals still work. No particle renderer is imported by this entry. Use `engine.unuse('weather')` to stop it.
```js
engine.weather.set('rain', { seconds: 20 });  // transition to rain over 20 seconds (a type of the game's table, see 2)
engine.weather.set('storm', { seconds: 0 });  // at once: the full storm before the next step (a screenshot or test right after the call)
engine.weather.auto = true;  // change weather at random (openWorld({ camera: 'follow', autoWeather: true }) also works)
engine.events.on('weather:change', ({ from, to }) => { /* once per change of name, when the blend starts; set() with the same name again does not fire */ });
```

## 2. The game's own weather table (example: a desert)
`weather({ types })` is the whole list of the game's weather; without it there is only a calm `clear` (the engine assumes no climate). Seven temperate
ones (clear cloudy overcast rain storm snow fog) are an opt-in preset: `weather(presets.weather.temperate)`; extend with
`types: { ...presets.weather.temperate.types, dust: {...} }`.
The preset supplies types and an `autoPool`; the weather changes by itself only with `auto: true` (or `engine.weather.auto = true`). To pin one
for a picture: `engine.weather.set('clear')`, or a shot's `--weather clear` (it also turns `auto` off); a shot prints the weather under the picture.
Left-out fields are calm (no cloud, rain, snow, grey; sun, fog, wind 1). There is no patch option for one field
of a preset type: spread that one type, `const T = presets.weather.temperate.types; weather({ types: { ...T, rain: { ...T.rain, fog: 0.5 } } })`.
```js
import { createEngine } from 'threedog';
import { sky, weather } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
engine.use(sky(), weather({
  types: { clear: { cloud: 0.1 }, dust: { cloud: 0.5, sun: 0.6, fog: 0.35, wind: 2.2, grey: 0.4, heat: 1 } },  // heat: a field of the game's own, blends too
  autoPool: ['clear', 'clear', 'dust'],  // candidates for automatic weather (repeats = higher probability; default: each type once)
}));
engine.weather.set('dust', { seconds: 15 });  engine.weather.current.heat;  // 0..1 during the change
```
Fields: `cloud` cloud cover 0-1, `sun` sunlight multiplier, `fog` fog distance multiplier (smaller = denser fog), `wind` wind strength, `rain`/`snow`
0-1, `grey` how gray the sky turns. A table where nothing rains or snows builds no particles.
With openWorld the weather module is already installed; pass its options through the preset: `openWorld({ camera: 'follow', weather: { types, autoPool } })`.

## 3. Change the sky colors, stars and the horizon fog band: the day and night sky
The default sky is the atmosphere (top of this page); to restyle it put an override over it: `engine.gfx.sky.override({ name, sun, sky, radiance, keyframes })`, every part optional, newer overrides win per value, `h.remove()` gives the model back.
- `sun: { color, illuminance }`: a value, or a function `({ dir, elevation, model }) => value` called each frame (your own day cycle; a function that returns a bad value throws at the call).
- The sky's colours, one of two ways (the newest override that has either draws the sky): `radiance`, a TSL function of the view direction in scene units, or `keyframes`, rows
  `[time 0-1, zenith color, horizon color (= fog color), sun color, ambient intensity]` interpolated by time. Rows are sorted and run from time 0 to time 1, else the call throws (both ends are midnight: give the
  last row the first row's values, or the colors jump there). The colours are linear scene-unit radiance like the model's (a hex number is read as sRGB and converted). Rows bring the sun colour too, and the ambient column scales the sky light
  and dims a skybox and the weather's sky tint. A `radiance` function is shader code: `describe().sky.skyIrradiance.value` is `null` for it (the environment map carries its light), while rows are read on the CPU as
  pi x (horizon / 3 + 2 zenith / 3) x ambient.
- `describe().sky` names the source of every value (`model` or `override:<name>`). The sun's disc is always the physical one (its angular size and its cap are in `modules/sky/light.js`);
  also `starDensity clouds` (defaults and ranges there too; the fog band at the horizon is recipe 23; `hoursPerDay` is timing, so it is a `calendar()` option, not a sky key). `clouds`, `backdrop`, `starDensity` are `sky({ ... })` start values; at run time use the entries at the top of this page.
- A stylized sky with no physical value in it: `override({ radiance, sun })` with your own tiers (noon, dusk, night). Materials that read the environment map (three's Toon node materials included) take the sky's ambient light through the engine's `environment-diffuse` patch (`docs/THREE.md`), so their shaded side and the night are not black.
**Day and night brightness** comes from the sky: it writes the sun light (`engine.gfx.lights.sun`: direction, colour, illuminance), the background and the environment map, the sky's ambient light, which darkens by itself at night (it replaces the engine's default ambient map). Check with `shot --time 12:00` and
`--time 22:00`. **With `createEngine({ lights: false })` the engine builds no sun and no environment map**: the game writes its own lights and calls `engine.gfx.sky.addEnvironment({ into: engine.scene })` itself to get the sky's ambient light (recipe 23); a game that keeps its own lights and no environment map gets no sky ambient and its toon / Lambert surfaces go dark at night.

### Sky color for my shader (horizon color, zenith color)
A shader of your own that should meet the sky (a sea fading to the horizon, distant cards) reads the colors the sky draws this frame,
the nodes `engine.gfx.uniforms.uSkyHorizon` and `uSkyTop` (linear: `engine.gfx.sky.set({ zenith, horizon })`, keyframes, the weather's grey tint; with a
backdrop the horizon is its color). A fog of yours copies `engine.gfx.uniforms.uSkyHorizon.value` in `engine.onRender`
(recipe 23), not `onFrame`, which runs before the sky updates.
```js
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { mix, color, normalWorld, positionWorld, cameraPosition, normalize, dot, pow } from 'three/tsl';

const u = engine.gfx.uniforms;
const sea = new MeshStandardNodeMaterial({ roughness: 0.2 });  // still water is near 0 (physicallybased.info); the waves' blur is a look, from the reference
const viewDir = normalize(cameraPosition.sub(positionWorld));
const fresnel = pow(dot(normalWorld, viewDir).clamp(0, 1).oneMinus(), 4);
sea.colorNode = mix(color(0x16425b), u.uSkyHorizon, fresnel);
engine.gfx.uniforms.uSkyHorizon.value.getHexString();  // read it in JS too (game logic, a HUD swatch)
```

## 4. Time and brightness (game code)
```js
await engine.time.skip({ to: '19:30' });  // jump forward to a time: timers, calendar.add, day:start fire on the way (needs a calendar dayLength; recipe 02)
engine.mod('time.rate', { owner: 'game', set: 0 });  // the calendar and calendar seconds stop together, so the sky stops moving (set: 2 = double speed; remove() undoes it)
```
Automatic weather (`weather.auto`) skips by segments between its changes: the same random draws at the same steps as stepping (floats differ by rounding only), and the cost follows the number of changes, not the length of the sleep.
**The sky draws the calendar's time; it does not own it.** Day, time of day, seasons and day length are the `calendar()` module (recipe 02 "The time table").
Without a calendar, `sky({ time: '18:30' })` draws that one fixed time; with one, `sky({ time })` warns and goes unused (start the day with `calendar({ time })`).
A game with its own sky, or indoors with none, keeps the calendar.
Fixed dusk in an open world: `openWorld({ time: 18.5 / 24, ... })` (a 0-1 fraction of the day; goes to the calendar) and do not pass
`calendar: presets.calendar.cycle` (the template does; the cycle is what moves the clock). `engine.gfx.sky.isDay` is `sunHeight > 0` with `sunHeight = sin((timeOfDay - 0.25) * 2π)`: true strictly between timeOfDay 0.25 and 0.75 (06:00 to 18:00 on the default 24-hour face; with `hoursPerDay: H` the same fractions, 0.25H to 0.75H), false at exactly 06:00 and 18:00, so 18:30 already reads as "night" in `describe().time.isDay`. `daylight` = `max(0, sunHeight)`. Keyframes only change colors, not this flip.
`engine.calendar.isDay` / `daylight` / `sunHeight` are the same function from the clock (they work with no sky); the sky's are what it draws (its fixed time without a calendar).
The sun follows the place and the season when asked: `calendar({ latitude: 60, axisTilt: 23.44, seasons: [...] })` gives long summer days and short winter ones (at 60 degrees the winter sun is up under 6 hours), for the rules and the drawn sun alike. `engine.calendar.latitude` and `engine.calendar.axisTilt` read and set them at run time (a ship sailing north). The defaults (`latitude: 0`, `axisTilt: 0`) are the plain sine above. The first season starts at the equinox; seasons are what place the sun in the year, so without `seasons` the tilt does nothing.
An audio rule's `time` condition (from the calendar) takes `'day'`, `'night'` or a range `['18:00', '06:00']`; anything else warns once.
Seasons are off by default (`engine.calendar.season` is `null`, no `season:change`); name them to turn them on, `calendar({ seasons: [...] })` or `presets.calendar.fourSeasons` (recipe 02).
`engine.dev.state.apply({ season: 'winter' })` (or `?season=winter`) jumps `calendar.day` to that season's first day, time of day kept; it needs
`calendar({ seasons })`, and a wrong name throws with the calendar's list.

The lights and the fog are your own three.js objects, so nothing overwrites them. To darken or tint everything (a cave, a horror segment), your `picture/` code reads one signal of yours and multiplies
it in with the weather's (`uWeatherLight`, `uWeatherFog`); the sky color has its own shared points, which stack with the weather's without overwriting it ([recipe 02](03-shared-ops.md#picture-points-follow-the-same-rule)):
```js
const cave = engine.mod('sky.tint', { owner: 'cave', value: { color: 0x402030, amount: 0.5 } });  // amount = zenith, horizon: = horizon
cave.remove();  // leave the cave
```
`sky.flash` adds, `sky.tint` / `ground.cover` entries blend weighted by their amount, `{ for: 3 }` ends one by itself. A tint color dims with the sky's own light unless `engine.gfx.sky.dim.tint = false`.

## 5. Verify
- Text: `npm run shot -- / --time 19:30 --weather dust --wait 2 --describe-only`, then look for "Time: 19:30..." and "Weather: dust (rain 0, snow 0, fog 0.35)".

## 6. Day and night in game logic
Gameplay reads `engine.calendar.isDay` and fades with `engine.calendar.daylight` (0-1), with or without a sky, never the clock text; things that follow the hour use `engine.calendar.add({ between })` (`api/calendar.md`).

## 7. Wet roads and puddles after rain
The engine gives the rain (`engine.weather.current.rain`, 0-1), not the wet look: what gets wet, how fast it dries and where puddles collect are the game's. Water fills the pores of a rough surface, so wet reads as darker and glossier together (lower `color`
and `roughness`); darker alone reads as dirt or shadow. Gloss only shows when there is something bright to reflect: the sky by day, at night
the lamps and windows as long streaks. A puddle needs a soft-rimmed mask; a hard cut-off makes opaque discs that read as holes. Judge it at noon and at night, in rain and after. One way to compare with: `threedog lib pull wet-road`.

For a moving reflection of nearby objects see the planar mirror below. In Native inspect `npm.cmd run --silent schema -- material.reflection`. Share one view across coplanar patches at the same height. It costs another scene draw. For highlights alone use `material.finish`.

## 8. Clouds: `sky({ clouds })`
Keys and defaults are `SkyCloudOptions` in `types/world.d.ts`; at run time the numbers are the `engine.gfx.sky.uniforms` of the block at the top of this page.
`coverage` multiplies the weather's cloud amount. A `sky()` without `clouds` starts with the cover at 0: write `uCloudCover` to show any.

`kind: 'plane'` crowds small clouds at the horizon (the projection divides by height) and looks sparse overhead; for a sky full of big clouds use
`kind: 'cumulus'`, or raise `horizon` and lower `scale`. Cost: both are one 2D pass over the dome (no ray marching); cumulus does about
2.7x the noise work of plane on the cloudy pixels (pixels below the horizon or with no cloud cover skip it). Cloud shadows on the ground
(the signal `engine.gfx.uniforms.uCloudShadow`, a separate setting, off until written) follow the same weather cover, so more clouds still means more shadow.
Their two-noise shape is fixed; strength, scale and speed are `uCloudShadow`, `uCloudShadowScale`, `uCloudShadowSpeed`.
The term takes only direct sunlight, on the materials that carry it (`applyEffects`, terrain, vegetation); on the native ray path it also darkens what reflections and bounce light see of them. A game's own term (`engine.gfx.terms.overrideCloudShadow`), `cloudShadow` in its own node material, or a darkening in `scene.fogNode` stays on screen only: ray reflections and bounce do not see it. Cloud shade as a colour grade over the frame is wrong: it also darkens lamps, emissive surfaces and the sky.

```js fragment
sky: { clouds: { kind: 'cumulus', coverage: 1, scale: 0.45, color: 0xfff4e4, shade: 0x8a9cb8, speed: [0.003, 0.001] } }
```

### Your own cloud function
`engine.gfx.sky.clouds({ tsl, uniforms })` is the one way in (a `tsl` or `uniforms` key in `sky({ clouds })` throws and names it); `tsl` is `(ctx) => vec4 node` (21 [tsl forms](21-picture-code.md#tsl-forms)). It recompiles the dome once, so call it at a scene change. The dome calls it for every upper-hemisphere pixel with cover above 0.01, then does `mix(sky, rgb, a)`.
`ctx.dir` is the unit view direction (`dir.y > 0`), `sunDir` points at the sun (the moon is opposite), `night` runs 0 to 1, `lit` / `shade` are `clouds.color` / `clouds.shade`, `cover` is the weather's cloud amount times `clouds.coverage`, `clouds` is what the built-in kind draws. Return the final color (dim it at night yourself) and the opacity (apply your own horizon fade).
In scope: `ctx.tsl` (three/tsl: `mx_noise_float(vec2, 1, 0.5)` is smooth noise 0 to 1, `hash(seed)` a random number from an integer seed), `ctx.fx` (the engine's functions), `ctx.uniforms` (the built-in cloud uniforms `uSkyCloudScale`, `uSkyCloudSpeed`, `uCloudHorizon`, `uCloudFade`... and the patch's own `uniforms`: number, `THREE.Color`, `THREE.Vector2/3/4`, array of 2-4 numbers, or `THREE.Texture`). Change one later
with `engine.gfx.sky.uniforms.uEdge.value = 0.1`. A bad `kind`, a `tsl` that is not a function, or an unsupported uniform value throws with the fix.
Declare each custom uniform once across clouds and layers. Other hooks can read it through `ctx.uniforms`. Remove those readers before removing the provider. Replacing the same layer keeps its uniform handles. Built-in names are reserved.
Flat painted cloud blobs with a hard edge, multiplied by a texture:
```js fragment
// sky({ clouds: { color: 0xfff1dc, shade: 0x9aa8c4 } }) gives lit and shade; the function goes through the hook
engine.gfx.sky.clouds({ uniforms: { uEdge: 0.06 },  // paperTexture: any THREE.Texture, repeat wrapping, read from here
  tsl: ({ dir, time, sunDir, night, lit, shade, cover, uniforms, fx, tsl: T }) => {
    const p = dir.xz.div(dir.y.add(0.5)).mul(0.4).add(T.vec2(0.004, 0.002).mul(time));
    const n = T.mx_noise_float(p, 1, 0.5).mul(0.65).add(T.mx_noise_float(p.mul(2.3).add(5), 1, 0.5).mul(0.35));
    const a = T.smoothstep(T.float(1).sub(cover), T.float(1).sub(cover).add(uniforms.uEdge), n);  // hard edge
    const up = T.clamp(n.sub(T.mx_noise_float(p.add(sunDir.xz.mul(0.1)), 1, 0.5)).mul(6).add(0.5), 0, 1);  // sun side
    const c = T.mix(shade, lit, up).mul(T.texture(paperTexture, p.mul(3)).rgb).mul(T.float(1).sub(night).mul(0.65).add(0.35));
    return T.vec4(c, a.mul(T.smoothstep(0, 0.1, dir.y)));
  } });
```

### Volumetric 3D clouds: built-in `sky({ clouds: { kind: 'volumetric' } })` vs `@threedog/shaders/clouds`
- **Default:** `sky({ clouds: { kind: 'volumetric', coverage: 0.5, altitude: 340, thickness: 210, silverLining: 0.75, shadow: 0.58 } })` renders 3D clouds and drives `uCloudShadow` with zero extra imports.
- **Custom TSL (`@threedog/shaders/clouds`):** import `volumetricCloudsNode`, `beerCloudShadowNode`, or `attachVolumetricClouds` only for custom raymarch step counts or standalone ground shadow shaders:
```js fragment
import { attachVolumetricClouds, volumetricCloudsNode, beerCloudShadowNode } from '@threedog/shaders/clouds';

const clouds = attachVolumetricClouds(engine, { steps: 24, coverage: 0.55, shadowStrength: 0.7 });
clouds.uniforms.uCloudDensity.value = 1.1;  // live uniform tuning; clouds.shadowAt(pos) or beerCloudShadowNode()
clouds.remove();  // restores the built-in dome clouds and cloud shadow term
```

## 9. Extra sky layers: rainbow, aurora, color bands
`engine.gfx.sky.layer(name, spec)`, drawn on the dome after clouds and stars; none by default:

```js
engine.gfx.sky.layer('aurora', { blend: 'add', uniforms: { uAurora: [0.2, 1, 0.6] }, tsl: ({ dir, time, night, uniforms, fx, tsl: T }) => {
  const band = T.smoothstep(0.25, 0.45, dir.y).mul(T.float(1).sub(T.smoothstep(0.55, 0.8, dir.y)));
  const n = T.mx_noise_float(T.vec2(dir.x.mul(4).add(time.mul(0.05)), dir.z.mul(2)), 1, 0.5);
  return T.vec4(uniforms.uAurora, band.mul(n).mul(night));
} });
```
The layer's `tsl` returns vec4 (rgb, amount); `dir` covers the whole sphere, so `dir.y` goes below 0. `blend: 'mix'` (default) or `'add'`;
`order` sorts layers (smaller first); `uniforms` work like the cloud function's.

## 10. Flat backdrop: no horizon at all
For a scene that should have no horizon (a menu stage, a board game, a diorama):
```js fragment
sky({ backdrop: 0xefebe4 });  // one color
engine.gfx.sky.backdrop = engine.gfx.sky.isDay ? 0xefebe4 : 0x2c3346;  // live, from your own frame code; null gives the dome back
```
- Hides the dome (no gradient, horizon line, sun / moon disk, stars or clouds) and sets `scene.background` to the color. A plain background
  color is not tone mapped, so what you write is what shows.
- Keyframes (an override) still drive the signals (`uSunDir`, `uDaylight`), and `uSkyHorizon` reports the backdrop, so a fog that copies it fades far things into the backdrop.
- It takes a color, not a function (a function throws). A color that follows something is a write from your frame code: to fade toward gray in snow,
  `engine.gfx.sky.backdrop.lerpColors(dry, gray, engine.weather.current.snow * 0.3)` changes the `THREE.Color` in place (reuse the Color objects; it runs every frame).
- While a backdrop is on it wins over a skybox given to `engine.gfx.sky.replace`: set it to `null` first.

## 11. Water and rain/snow: depth color, foam, reflections, particles, snow cover
Assign your own Three material to `engine.gfx.water.material`. Set it to `null` to restore the original surface. The project owns the replacement.

```js
engine.use(water({ level: 2 }));
engine.gfx.water.material.color.set(0x3070a0);  // the water's picture is a plain three.js material
engine.gfx.water.material.opacity = 0.7;
engine.gfx.water.uniforms.uWave.value = 1.5;  // live: uWave uWaveScale uWaveSpeed uFresnel
engine.gfx.water.setShader({ foam: true, depthColor: { shallow: 0x55ddcc, deep: 0x082040 } });
engine.gfx.water.normalMap('water-n', { scale: 0.4, repeat: 0.05, speed: [0.01, 0.006] });
```

For an AI that wants water or weather particles to look a way the defaults do not. `water()` takes the structure only (`sea`, `level`, `flat`, `size`,
`segments`); the water is neutral gray until your `picture/` code writes it. Lights and fog are in `23-lighting.md`, the sky in `18-sky-weather-water.md`. Water that uses
none of `depthColor`, `foam` keeps the plain shader and pays nothing. Three exits: a material write, a
uniform, or your own material.

## Water: material and uniforms (sea, lake or river around an island: `engine.gfx.water`)
All water meshes share `engine.gfx.water.material`. The default `MeshPhysicalMaterial` uses IOR 1.333 and roughness 0.18.
Edit its Three properties directly. For `shininess` and `specular` assign a Phong material (below). `engine.gfx.water.uniforms` are `{ value }` objects:
`uWave` multiplies the wave function (0 = flat), `uWaveScale` scales the world position fed to it, `uWaveSpeed` the time; all three default to 1. A game's own wave function should use time rates that are multiples of 0.1 because the wave phase wraps every 20 pi (about 63 s at speed 1), and any other rate jumps once per wrap. Without a scene environment or a material envMap, `uFresnel` (default 0.5, 0 = off) blends grazing angles toward the fog color, or the sky's horizon with no fog.
- **Interactive ripples**: `engine.gfx.water.ripple(position, { strength: 1, speed: 2.6, duration: 2.2 })` spawns an expanding concentric ring packet across the sea and water bodies (both renderers, 8 pooled slots). While `water({ ripples: true })` (default) is on, wading characters and rain (`uRain`) emit wakes automatically.

## Water: depth color and crest foam
```js fragment
engine.gfx.water.setShader({ depthColor: { shallow: 0x55ddcc, deep: 0x082040 } });  // by 'view' (default): shallow looking down, deep at grazing angles
engine.gfx.water.setShader({ depthColor: { shallow: 0x7fe0d0, deep: 0x0a3050, by: 'wave', curve: 1.5 } });  // shallow on the crests, deep in the troughs
engine.gfx.water.setShader({ depthColor: { by: 'scene', shallow: 0x7fe0d0, deep: 0x0a3050, maxDistance: 4 } });
engine.gfx.water.setShader({ foam: { color: 0xffffff, start: 0.55, end: 0.85, opacity: 1 } });  // white on the wave tops; foam: true = these defaults
```
- `setShader()` decides which shader parts exist, so each call is one recompile: a scene change, not a frame. What it keeps and refreshes: `../api/water.md`.
- `depthColor` replaces the material color (opacity stays). `'view'` is a fresnel-style blend by the view angle, `'wave'` blends by the wave height; neither
  needs a depth texture. `curve` bends the blend (above 1 keeps more of the shallow color). A color left out is a neutral gray (light for
  `shallow`, dark for `deep`): the engine picks no water color, so set both.
- `foam` uses the same wave height as the vertices: `start` / `end` are fractions of the peak height (`waveMax` of the `wave` function, default 0.29) where
  foam begins and is full. Foam is opaque even on transparent water. All numbers are uniforms (`engine.gfx.water.uniforms.uFoamStart.value`).
- **Shore foam is not built in.** A foam line where water meets land needs the distance to the ground under each pixel, so an extra depth pass or a height lookup per pixel.
  Do it with your own material: render the scene's depth to a target before the water draws (`material.onBeforeRender`), pass it as a uniform, and compare it with this fragment's depth, both in meters through three's
  `perspectiveDepthToViewZ` (`#include <packing>`). A cheap fake: `engine.ground.addWater` lakes have known radii, so a patch of your own can foam the
  ring `length(worldPos.xz - center) > radius - 1.0`.
- `by: 'scene'` tints by distance in meters along the current camera ray from the water surface to the depth drawn behind it. `maxDistance` defaults to 4 and sets where the deep color is reached. Clear pixels use the deep color. Use transparent water with depth writing disabled to keep surfaces out of each other's samples. Use `engine.ground.height(x, z)` when your project needs vertical depth or off-screen terrain data.

## Water: custom surface shading (TSL)
```js
engine.gfx.water.setShader({
  depthColor: { shallow: 0x55ddcc, deep: 0x082040, curve: 1.4 },
  foam: { color: 0xffffff, start: 0.55, end: 0.85, opacity: 0.9 },
});
```
- Built-in waves, `depthColor` (`'view'`, `'wave'` or `'scene'`) and `foam` all run as TSL patches on WebGPURenderer; every number is a live uniform in `engine.gfx.water.uniforms`.
- For a completely custom wave or surface shader, assign your own `THREE.MeshStandardNodeMaterial` / `MeshPhysicalNodeMaterial` to `engine.gfx.water.material` (next section) and optionally carry `engine.gfx.water.patches` with `applyEffects(mat, { patches: engine.gfx.water.patches })`.

## Water: normal map
`engine.gfx.water.normalMap(name, { scale, repeat, speed })` goes on the engine's material only (keys in `../api/water.md`). A material of your own takes the texture itself
(`myMaterial.normalMap = engine.gfx.water.normalTexture`); the tiling and the scroll run whatever material draws.

## Water: your own material (reflections, refraction)
```js fragment
engine.gfx.water.material = applyEffects(new THREE.MeshPhongMaterial({ color: 0x3070a0, shininess: 90, specular: 0xaaaaaa, transparent: true, opacity: 0.85 }),
  { patches: engine.gfx.water.patches });  // keep the waves, the surface, the ripples and the fresnel
engine.gfx.water.material = myNodeMaterial;  // or a TSL *NodeMaterial of your own (recipe 22)
```
Setting `engine.gfx.water.material` swaps it on every water mesh, now and later, and draws it as given: the engine adds no patch, so `patches` is how waves
stay (pick from the list by `name` for only some: `waves`, `waterSurface`, `waterRipples`, `fresnel`; `waterSurface` needs `waves` before it). After a later `setShader()` call
patch your material again; the engine only rebuilds its own. Your material can read `engine.gfx.water.uniforms` (or `waterWave` / `waterSurface` / `waterRipple` / `waterFresnel` from `threedog/tsl`), and the engine still
builds the meshes, snaps the sea to the focus and scrolls the normal map. Reflections and refraction are not built in (each one renders the scene a
second time). Classic `Reflector` / `Refractor` addons use `ShaderMaterial` and fail on `WebGPURenderer`; use three's `reflector` node (`three/tsl`) instead. It draws the scene into a texture the material samples by screen position, so the mesh
geometry does not matter. The mirror is the XY plane of `target` (normal +Z): turn it flat, put it at the water level. Native checks horizontal mirrors with moving geometry and reversed depth.

```js
import * as THREE from 'three/webgpu';
import { reflector, mix, color } from 'three/tsl';

const mirror = reflector({ resolutionScale: 0.5 });  // half width and height
mirror.target.rotateX(-Math.PI / 2);  // XY plane -> flat, normal up
mirror.target.position.y = 0;  // the water level
engine.scene.add(mirror.target);  // must be in the scene
const m = new THREE.MeshBasicNodeMaterial();
m.colorNode = mix(color(0x2a5a7a), mirror, 0.6);  // 0 = water color, 1 = pure reflection
engine.gfx.water.material = m;   // when retired, remove mirror.target and dispose mirror and m
```
- Cost: the whole scene drawn once more per frame per water mesh at `resolutionScale` (shadows are not re-rendered). Use a smaller scale on phones; at the `low` level of your own water row keep the default material instead (`engine.gfx.quality.get('water')`, followed with `watchRunning`).
- One mirror plane: the material is shared, so water bodies at other levels need `water({ sea: false })` or their own mirror. To add waves or fog, build on `MeshStandardNodeMaterial` with `applyEffects(m, { patches: engine.gfx.water.patches })`.

### Native mirror worlds and reflection layers

Use the same mirror node as above. Keep its target in the main scene. A second scene supplies its own objects, lights and environment.

```js
import { setReflectionView } from 'threedog-native';
const layers = new THREE.Layers();  // starts with layer 0
layers.enable(1);
const exclude = new Set();
setReflectionView(mirror, { scene: echo, layers, exclude });
exclude.add(group);    // skip this whole subtree in the reflection
exclude.delete(group);
setReflectionView(mirror);  // reset to the current frame scene and camera layers
```

Each call replaces the options. Omit any field to use its default. The layer mask and exclusion set are read on the next draw.
Changing the main camera layers also updates cached mirror cameras unless you supply separate layers.
An exclusion uses the standard recursive projection path in the built-in Native drawing pipeline. Prefer layers for large scenes.
Exclusion works on draw objects, so use a separate mesh if only part of a batch should disappear. It does not remove baked lighting or shadows.
The game owns the alternate scene and its resources. Reset before retiring a borrowed scene, then dispose the mirror as usual.

## Water: your own meshes (three's `Water` addon, your own geometry)
The water module's material is yours to swap, its meshes are not. For water drawn entirely your way, leave `water()` out and draw it in plain
three.js: the water data stays in the engine without the module. `engine.ground.water(x, z)` gives the surface height (water bodies first, then
`engine.ground.waterLevel`), `engine.ground.waterBodies` lists the lakes and ponds (`{ x, z, radius | hw, hd, level }`), and `water:add` / `water:remove` tell
you when one comes or goes, so swimming, buoyancy and anything else reading the water keep working.

## Weather particles: rain and snow parameters
`weather({ rain, snow })` (left-out keys keep the built-in picture):

```js fragment
weather({ types,
  rain: { color: 0xa8b8d0, opacity: 0.6, length: 1.2, speed: 26, slant: 1.5, density: a => a * a },  // streaks; sparse in a drizzle
  // rain: { shape: 'soft', size: 10, maxSize: 6, sway: 0.3 },  // drops as soft sprites instead of streaks
  snow: { shape: 'soft', size: 28, maxSize: 7, speed: 1, sway: 3, count: 4000 },
  // snow: { texture: 'flake' },  // a sprite image replaces the shape
});
```
The keys and defaults are `WeatherParticles` in `types/world.d.ts`. `density` decides how many particles show at a weather amount; opacity follows the amount as well. Coverage is `weather({ area })`. Holding `weather.enabled` off (`engine.mod('weather.enabled', { owner: 'game', set: false })`) hides rain/snow particles only while keeping weather state, `sky.tint`, and audio conditions active (to remove weather completely, call `engine.unuse('weatherDraw')` then `engine.unuse('weather')`).

**Roofs stop the weather.** Rain, snow and every `defineField` system stop at the first static surface overhead: a streak goes once its lower tip reaches a roof, an eave, a bridge or a trunk, a flake under one is not drawn, so none falls inside a house and a doorway still shows the rain outside. What counts is what the sun's shadow sees: static meshes with `castShadow` (the same height map as the fog's sky cover and the GI's cover, `render/heightField.js`); leaf cards (`alphaTest`), characters, instanced crowds and ground vegetation do not stop it. The map is 256 x 256 texels over the particle box plus a margin (64 m at the default `area: 40`, a quarter metre a texel), drawn when the camera moves `area / 2` metres, when a static caster enters or leaves the scene inside it, and when the weather shows again; nothing while no weather shows. `engine.describe().weatherDraw.overhead` gives its size, centre, draws and the last draw's CPU ms. A static mesh moved or hidden in place shows only at the next draw.

At run time each system is in `engine.gfx.weather.systems` (a Map by field), and every number is a plain write, live. `systems.get('rain')` exists only when the weather table has a `rain` field (`'snow'` likewise); with a table of your own, check it for undefined:
```js
import { LineBasicNodeMaterial } from 'three/webgpu';
import { vec4 } from 'three/tsl';

const rain = engine.gfx.weather.systems.get('rain');
rain.spec.speed = 30; rain.spec.opacity = 0.3; rain.spec.slant = 2;  // read each frame; density too
rain.uniforms.uColor.value.set(0xa8b8d0); rain.uniforms.uLen.value = 1.2;  // sprites: uPx (size), uMaxPx (maxSize), uSwayAmp (sway)
const myRainMat = new LineBasicNodeMaterial({ transparent: true, depthWrite: false });
myRainMat.positionNode = rain.material.positionNode;  // reuse the built-in fall + camera-wrap position node
myRainMat.colorNode = vec4(0.7, 0.8, 1.0, 0.4);
rain.material = myRainMat;  // drawn as given; null gives the engine's back
engine.weather.overcastColor.set(0x667788);
```
The fall and the follow-the-camera wrap live in `positionNode`, so a material of your own can reuse `rain.material.positionNode` (or build its own from `render/fx/particles.tsl.js`).

## Weather particles: custom TSL particle system
For a fully custom weather effect (petals, ash, sparks) the game adds its own Object3D with a TSL node material and reads `engine.weather.current[field]` from its frame code (see `render/fx/particles.tsl.js` for how the built-in rain and snow node materials wrap around the camera); the engine owns no hook for it.

## Snow that settles: `weather({ snow: { cover } })`
```js fragment
weather({ types, snow: { size: 18, cover: { foliage: 0xf2f4f6, ground: 0xeef0f2, strength: 0.8 } } });
```
- While the weather's `snow` amount rises (any type with `snow > 0`), the foliage / ground season tint moves `strength` of the way toward
  these colors, and melts back as it falls. It reuses the season patch uniforms (`uFoliageTint/Mix`, `uGroundTint/Mix`): vegetation, terrain
  and any material with `applyEffects(m, { season: 'ground' })` follow; no extra shader pass. It needs `sky()`, which holds the point the cover goes through.
- Over a `mode: 'mix'` season the two blend into one mix; a `'multiply'` season gives way while snow lies (use `'mix'` for smooth fades).
- Leave a part out to keep its season color (`cover: { foliage: 0xffffff }` whitens trees only). Leave `cover` out and snow is particles only.
- The cover is a tint of the ground and foliage materials, everywhere at once: it does not whiten roofs, and it does not know what is under one (terrain under an open barn whitens too).
- Ash, frost or anything else: `engine.mod('ground.cover', { owner: 'ash', value: { ground: 0x555555, amount: 0.6 } })` (one entry per owner, the handle's `remove()` ends it).

## Particles of the game's own weather
A field of the game's own weather table (`ash`, `petals`, `sparks`) gets particles with `engine.gfx.weather.defineField(field, spec)`; the amount is
`engine.weather.current[field]`, so they fade in and out with the weather. The spec takes the rain / snow keys above (default: drifting
round sprites). A system of your own is plain three.js: add the Object3D and follow the amount yourself:

```js
const engine = createEngine({ canvas });
engine.use(sky(), weather({ types: { clear: {}, shower: { rain: 1 }, ashfall: { ash: 1, grey: 0.5, sun: 0.6 } } }));
engine.gfx.weather.defineField('ash', { shape: 'soft', color: 0x555555, size: 14, speed: 0.8, sway: 3 });
// your own rain: add the object, show it with the amount, and give the built-in rain no particles (weather({ rain: { count: 1 } }) or a type without rain)
const drops = engine.add(new THREE.InstancedMesh(new THREE.SphereGeometry(0.03), new THREE.MeshBasicMaterial({ color: 0x99bbff }), 4000));
// in your frame code: drops.visible = engine.weather.current.rain > 0.02; move the instances
```
A field no type has throws with the table's fields. `defineField(field, null)` gives rain and snow back and removes any other field. Rain and snow are built
only when a type rains or snows, so a desert pays nothing.
