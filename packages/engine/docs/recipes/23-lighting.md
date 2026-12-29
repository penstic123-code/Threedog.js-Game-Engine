# Lighting: environment light, probes, lightmaps, cascaded shadows, `lightPool`

> **Covers:** lights, street lamps and stalls (`lightPool`), fog, exposure, environment maps, probes, lightmaps, light you can see in the air (light beams, shafts); shadows: cascades, the box, budget, cache, the master switch, filtering.
> **Use when:** lighting a scene or making its light change. Or: shadows look wrong, cost too much or must follow the view.
> **Shortest:** your own `THREE.DirectionalLight` added in `picture/`. Or: `sun.castShadow = true` on your own light.
> **Sections:** Lights · A light the player carries · Fog · Exposure · Environment maps · Light probes · Lightmaps · Temporal antialiasing · Reflections · Reflection probes · Light you can see in the air · Soft shadows, area lights · Occlusion culling · 1 Shadows (cascades, box, cache, budget, switch, filter) · 2 Lights and stalls (`lightPool`, night glow)

You can supply ordinary Three lights and choose exposure ([recipe 21](21-picture-code.md)). When installed, `sky()` also updates the engine sun and its environment until those values are taken over; fog is a separate optional module (below). The sky itself is `18-sky-weather-water.md`.

**Numbers on this page.** Example light values only show the call; real ones come from the physical anchors in [recipe 26](26-judge-picture.md) "Physical anchors" or are matched to the reference in its loop. Judging the lit shot beyond numbers: [LOOK.md](../LOOK.md).

## Lights: the placeholders, and your own

WebGPU starts with placeholder lights. To replace them, turn them off at creation.
The engine has one directional light (`engine.gfx.lights.sun`) and, without a sky, one ambient source: a neutral sky-ground map baked once on `scene.environment` (white sky over a `#606060` ground; an upward surface gets 0.95, a wall 0.53, a downward face 0.11, as a hemisphere light of those colours at 0.95 would give; `environmentIntensity` stays 1). Both are white placeholders (sun 1.85 at (45, 75, 35) with soft shadows; picked, not measured) so a scene with no picture code is gray, not black, and diffuse fill and reflections come from the one map as under a sky. Without a sky module or project updates these placeholder values stay fixed; scale the fill with `scene.environmentIntensity`. A sky module replaces the map with its own; your own `scene.environment` set before `engine.start()` means it is never baked.

### Browser WebGPU: place lights and add a point light to lit materials

In `picture/index.js`, use a surface that responds to light, such as `THREE.MeshStandardMaterial`. A `THREE.MeshBasicMaterial` stays unlit. To keep the default sun, copy only the two torch lines into your existing setup. To replace the lights, set `lights: false` where you create the engine in `main.js`.

```js
const engine = createEngine({ canvas, lights: false });  // the placeholders stay out of the scene
const SUN = 2;  // the scale of your scene's light: set it against the reference (recipe 26), the sky fill follows from it
const sun = new THREE.DirectionalLight(0xffffff, SUN); engine.scene.add(sun, sun.target);  // add your own lights before engine.start()
engine.onRender(() => { sun.position.copy(engine.gfx.uniforms.uSunDir.value).multiplyScalar(100); sun.intensity = SUN * engine.gfx.uniforms.uDaylight.value * engine.gfx.uniforms.uWeatherLight.value; });
const torch = new THREE.PointLight(0xffa040, 6, 12); engine.add(torch);  // candela; judged on a night shot against the sun's scale
torch.position.set(2, 2, 1);
```

- `lights: false`: `engine.gfx.lights.sun` stays as a detached object so nothing reads `undefined`, and no ambient map is baked. With a sky module installed, such a game also gets no environment map (the sky's ambient light): call `engine.gfx.sky.addEnvironment({ into: engine.scene })` once to have it (recipe 18), or light the world fully by hand; without it toon / Lambert surfaces are lit only by your own lights.
- Shadows: the engine sun carries the engine's cascades (§1). Your own `castShadow` lights work as in three.js (one shadow pass each); `engine.gfx.shadows` (§1 below) takes those you hand in, and `engine.gfx.shadows.enabled = false` turns every shadow off.
- Add or remove lights before `engine.start()`; what a change costs mid-play, and many lamps with `lightPool`: §2.

## Native daylight and lighting inspection

Native `runGame` starts with managed daylight. For a moving sun use `import { sky } from '@threedog/kits/open-world'` and `engine.use(sky({time:'17:30'}))` in setup. Change `engine.gfx.sky.fixedTime = hour / 24` for the time. Optional `renderProfile: {fog:{near:50,far:500}}` follows the horizon. Give the fog a color to keep it independent. Compare a neutral wall in sun and shade before adding warm tints to the sun, texture and atmosphere. Bare Native `createEngine` without a lighting profile has no default lights. Check the entry point and profile before adding fill.

If a lit Native scene suddenly goes dark, run `npm.cmd run --silent schema -- lighting.inspect` for the Native inspection call. After drawing, check the light sources, exposure owner and `path.rayUse`. Native defaults to raster. DDGI probes can use rays even with per-pixel RT off. For gaps in cutout shadows compare the sun, AO and indirect contribution separately. See `npm.cmd run --silent schema -- quality.ddgi` before changing project-wide switches.

With `lights: false`, a sky without a sun warns once (`sky-no-sun`). A custom shadow-casting `DirectionalLight` can still use cascades (§1).

## A light the player carries (headlamp, lantern, flashlight): one spot that follows, with a shadow
One plain three.js `SpotLight`, moved with the view each frame (also a car's beam). `lightPool` (§2) is for many cheap lights sharing a few real ones, not for this.
```js
const beam = new THREE.SpotLight(0xffd8a0, 80, 18, 0.6, 0.5, 2);  // color, intensity (candela), distance, angle, penumbra, decay
beam.castShadow = true; beam.shadow.mapSize.set(1024, 1024); beam.shadow.camera.near = 0.2;
engine.scene.add(beam, beam.target);   // add before engine.start(), like any light
const ahead = new THREE.Vector3();
engine.onRender(() => {   // after the camera moved this frame: the light never lags the view
  const cam = engine.camera; beam.position.copy(cam.position);
  beam.target.position.copy(cam.getWorldDirection(ahead)).multiplyScalar(4).add(cam.position);
});
```
- **Intensity is candela** (decay 2). Real lamps: recipe 26 anchors; otherwise scale the lamp to your sun and judge it in a shot of the darkest place.
- **Shadow cost**: one extra caster render per frame (a point light: six). Keep `distance` short (it bounds the shadow camera) and `mapSize` modest. For a hand or shoulder, use that object's `getWorldPosition` or parent the light to the player.
- **The body's own shadow**: while the camera hides the body (first person, a follow close-up), a shadow-casting point or spot light within one body width of the body is not shadowed by it, on both renderers, so the lamp pool has no black wedge; the sun and the other lights still cast the body's shadow. A seen body (third person) shadows every light, as in three.js. The lamp's own fixture mesh is yours: give it `castShadow = false`, or it shadows its own light.

## Fog: the fog module (haze and mist in the distance)
```js
import { fog } from '@threedog/kits/open-world';
engine.use(fog({ density: 0.02, height: 0, falloff: 0.1, anisotropy: 0.6, aerialPerspective: 0.55, lampScatter: 1 }));  // directional sky haze + volumetric light shafts & lamp scattering
engine.gfx.fog.density = 0.05;                      // the base density, before the weather (the shared value fogDensity)
engine.gfx.fog.set({ falloff: 0, albedo: 0xffffff, ambient: 1, aerialPerspective: 0.5, lampScatter: 0.3, end: 400 });
// Per-light volumetric fog override: pointLight.userData.volumetricFogEnergy = 0 (no mist halo) or 2.0 (strong mist halo)
```
The module owns `scene.fogNode`, so opaque and transparent draws, particles, water and the sky dome read one fog. It is exponential and thins with height (`density * e^(-falloff * (y - height))` above `height`), lit by the sun (`anisotropy` 0.6+ glows toward it) and by the sky (sky colours, else a hemisphere light and the engine's ambient map, times `ambient`). The volumetric draw is on by default (the graphics row turns it off; a game holds it off with `engine.mod('fog.enabled', { owner: 'game', set: false })`). On the high preset with WebGPU with shadows it cuts shafts with the sun's shadow maps (its cascades, picked per point as the ground's shadows pick them, or its one map) out to `distance`; past it the analytic fog's sun is dimmed by the maps' mean visibility along the ray out to the cascades' `maxFar`, so a valley behind a ridge stays dark without sharp shafts; else the same fog without shafts (`describe().fog.why`). Inside the volume the sky light is scaled per cell by the share of sky the air sees, read from a height map of the static shadow casters seen from above (`describe().fog.volume.skyCover`; `render/heightField.js`, drawn the same on WebGPU, WebGL2 and native: ground vegetation, alphaTest leaf cards, skinned bodies and anything marked `userData.static = false` do not count as a roof; buildings drawn through `engine.gfx.batching` count through their originals, which batching keeps on the engine's reserved layer 31, so do not put moving things on that layer yourself): a room's air gets no sky its roof hides, open ground is unchanged. A tall ridge far up the sun's ray needs a larger cascade `lightMargin`, or the near cascades miss its shadow. Each cell samples a new point every frame and keeps 0.9 of its reprojected history: a still view settles in about 20 frames, a moving camera keeps its shafts (the history is turned to the new view angle and read Catmull-Rom; 16 px cells still soften the edges a little); a cut (`camera:shot`, a new `engine.camera`) starts it again, and a sun or sky jump over 30% (lightning) shows at once.

- `end` (where the sky's fog and the far tail stop) follows `camera.far` when left out, so it moves with the view range (terrain's `viewDistance`, or `engine.mod('view.far.base', ...)`); `set({ end })` pins it. The volume's history fades by time, `e^(-dt / 0.16 s)` per update, so it settles in the same time at any frame rate and update interval.
- The weather thickens it on its own: the shader multiplies the density by `1 / max(uWeatherFog, 0.1)` (fog weather 0.25: four times; the floor stops a signal of 0 from dividing by zero). Do not multiply it again.
- `fogDensity` is a shared value (`engine.mod('fogDensity', { owner: 'cutscene', layer: 'system', mul: 2 })`); the graphics row limits `fog.enabled`. Note: `fog.enabled` only switches volumetric light shafts off (analytic height fog and `scene.fogNode` keep running); set `engine.gfx.fog.density = 0` or call `engine.unuse('fog')` to remove fog completely.
- `engine.gfx.fog.color` is a read-only `THREE.Color`; the water's grazing colour and the horizon check follow it. The sky dome gets the fog as a dome layer built on `engine.gfx.fog.toEnd(dir)` (a TSL node: `.rgb` scattered light, `.a` transmittance to `end`); a background node of your own calls it the same way: `const f = engine.gfx.fog.toEnd(dir); colorNode = sky.mul(f.a).add(f.rgb)`. `scene.background` alone gets no fog.
- With the module installed three draws only its `scene.fogNode`; a write to `scene.fog` or `scene.fogNode` is reported (`picture-held`). A fog of your own is `engine.use(myFog(), { replaces: 'fog' })`; without the module `scene.fog = new THREE.Fog(...)` is plain three.js.
- Additive materials (`lightShaft`, glow particles) only lose light to the fog. After changing a material's `blending` set `material.needsUpdate = true`: the branch is chosen at compile. Materials with their own `outputNode` and non-colour MRT channels are not fogged; bloom shines through, as with three's.
- Installing or removing the module (or a backend change) recompiles materials once. `engine.describe().fog` and `describe('picture').picture.fog` show what is drawn; `threedog shot` says how much of the picture is fog.

## Exposure and the tone curve
```js
engine.renderer.toneMappingExposure = 1;  // a trim on top of auto exposure (below), or the sole exposure when exposure is 'fixed'
engine.gfx.post.get('autoExposure')?.set({ compensation: -0.3, keepDark: 0.65, min: 0.3, max: 3 });  // live exposure tuning (or min: 1, max: 1 to pin)
engine.renderer.toneMapping = THREE.AgXToneMapping;  // default in 'pbr-daylight'; switch to ACESFilmic / Neutral / NoToneMapping anytime
```
The renderer starts on `THREE.AgXToneMapping` (`renderProfile: 'pbr-daylight'` default: smooth highlight rolloff with natural hue preservation across stylized and photorealistic scenes). Write another curve directly on `engine.renderer.toneMapping` or pass `createEngine({ renderProfile: { toneMapping: 'neutral' | 'aces' | 'none', exposure: 'fixed' | 'auto', compensation: 0 } })`; a custom curve is a post effect in the `'tone'` slot (recipe 21).

`autoExposure` is **on by default**. It samples 64×64 log luminances (−12 to +16 EV), favours the centre and downweights clear-depth backgrounds. A 128-bin histogram trims each outer tenth by weight while retaining within-bin luminance. Large bright surfaces can still influence the result. A compensation curve then turns that average into the picture's target: a dark scene is lifted only part of the way (`keepDark` 0.55: a night stays a night, never grey) and a bright one pulled down only part of the way (`keepBright` 0.2: a sunny scene stays bright), where a flat meter would put every scene on `key` (0.18, middle grey) and turn a candle-lit room into daylight. `pivot` (0.18) is the average luminance of a scene that needs no lift; `compensation` adds EV stops directly to the target. Exposure eases toward the target in log steps, with separate rates for recovering shadow detail and reducing highlights. With a stable target, the defaults close 95% of the gap in about 0.50 s when the picture gets darker (`speedUp` 6) and 0.75 s when it gets brighter (`speedDown` 4). It multiplies after all added light, before tone mapping (`toneMappingExposure` applies on top).

It meters reflected light, and only where something was drawn: a pixel the scene's depth leaves at the clear value (the background colour or a sky) counts 1/1024 as much, so a near-white backdrop behind a small grey subject stays near white and the subject sets the exposure; a view with nothing drawn meters as one backdrop. Surface colour is not divided out (a wet road, water, fog and emissive surfaces would be metered wrong), so a white wall that fills the screen is exposed towards grey, held up by `keepBright`; lift a place like that with an exposure area's `compensation`.

The histogram is two small draws (each of the 128 bin pixels adds up the samples in its bin), not a compute pass, so the same code runs on WebGPU, the WebGL2 fallback and 3dog.native. `min` / `max` default to 2^-8 .. 2^8: wide on purpose, because the scene's unit is yours (a physically lit villa needs far below 1); narrow them for an authored look.

Tune it with `engine.gfx.post.get('autoExposure').set({ min: 0.25, max: 4 })`; turn it off with `.enabled = false` (or `.remove()`), or start without it: `createEngine({ autoExposure: false })`. Where a picture must not depend on the clock (comparisons, tests), pin it: `.set({ min: 1, max: 1 })` (exposure is then exactly 1); it adapts by `engine.time`'s ambient seconds, so a stepped run is the same on every machine. Bloom runs after it by default (`order` 810 against 800), so its `threshold` is a share of what the screen shows; a glow you order before it (below 800) cuts at an absolute scene luminance (the `bloom-before-exposure` note in `describe()`).

**Exposure by place: areas.** A look that belongs to a room or a courtyard is data, not code in your frame loop: `const room = engine.gfx.areas.add({ name: 'room', box: { min: [x0, 0, z0], max: [x1, h, z1] }, blend: 0.5, exposure: { compensation: 0.5, min: 0.05, max: 8 }, ambient: 0.1 })`. The camera blends in over `blend` metres inside the edge (0 switches immediately). Later areas take priority. `room.weight` reports the blend, `room.set({ ... })` edits it and `room.remove()` removes it. `exposure.compensation` is stops added to the picture's target, `exposure.min` / `max` bound the gain immediately, even during adaptation. A conflicting single bound moves the inherited opposite limit with it. Both blend in log steps. `ambient` is one factor on the sky light that leaks through walls: `scene.environmentIntensity` (the engine's ambient map included) and the hemisphere or ambient lights you hand to `engine.gfx.areas.scale(light)`. Your intensity at the time is the 1.0 value, and a later write of yours becomes the new one. With no area nothing is written. Native uses these areas automatically with auto exposure. Fixed EV100 bypasses metering. `examples/techniques/interior-light` uses it for a room.

## Indirect light by default: sky environment, sun shadows, AO
With nothing set, every preset uses three's standard path: `scene.environment` is a PMREM of the engine's sky, the sun casts soft shadows, and the post effect `ao` (GTAO, indirect light only) is on. No probe grid is placed for you: smooth, never blotched, but a roofed room is lit by the open sky (too bright and blue); indoors put a GI volume in each room (next section) or add an exposure area: `engine.gfx.areas.add({ box, exposure, ambient })` ("Exposure by place", section "Exposure and the tone curve" above), the way to make a room look different from outside as the player walks in.
- Tiers change precision only: PMREM face 256 (low) / 512, AO half resolution on low, sun map 1024 / 2048.
- AO off: `engine.gfx.post.get('ao').enabled = false` or `createEngine({ ao: false })`; `.set({ radius })` tunes it. Your own `scene.environment` makes the sky yield (`describe().owned`).
- Check: `describe().render.gi` (`method`, `from`: 'default' | 'game', `environment`, `ao`, `sunShadow`, `volumes`).

## GI volumes (indoor bounce light)
Open ground needs nothing; each roofed room needs probes. Today the game adds a volume per room (`npx threedog inspect gi` names the room in view that lacks one and prints a `fit` / `box` to paste). Automatic tiling exists but is off by default (turn it on for a game with interiors; for a large streamed open world measure first: the town hitches once about a minute after load and its GI CPU is over budget, see decisions.md 12-12): `engine.gfx.gi.set({ auto: true })` lays bricks wherever a probe has a roof over it, most-covered and closest first until the pool is full; `gi.add({ kind: 'exclude', box | fit })` holds a region out (a handle, `h.remove()`). On 3dog.native's ray path no brick is laid: the rays trace the bounce per pixel. What counts is the path that runs, not what `render.rayTracing` asks: a card without ray hardware or DLSS Ray Reconstruction runs the raster path and gets the bricks (`describe().render.gi.pool.auto.off` says why they are off). A probe buried in solid (a thick ground slab, a foundation, a hill) is no candidate: per probe point the engine counts the faces below it, a downward face +1 and an upward face -1, and a sum above 0 means inside a solid (`render/heightField.js` `solidCount`, drawn with the height maps only while auto is on; `describe().render.gi.pool.cover.buried` counts the probes left out, `.auto.candidates` the cells before the pool limit). A solid without a bottom face (top and sides only) is missed and counts as before; an open mesh (a single wall board) under a probe can tip the sum by one. With auto on, the loading screen waits for the first pass of the bricks in the camera's view within 24 m only; the rest bake after play starts, a few ms per frame (a roofed cell not baked yet reads the darker fallback below, then fades in). Off for now: on, the first bake in a big building still holds the loading screen many seconds (the showcase inn: about 20 s, most of it building the capture's shader pipelines the first time), and in the showcase inn's upstairs corridor and rooms the ceiling blotch and wall-foot leak are worse than the plain-sky baseline (a game volume there reads the same, so it is not the automatic placement). With auto on, a roofed pixel in a cell without a brick yet (pending, or dropped from a full pool) gets the default sky light x its sky share (darker, the safe side); with auto off, outside the volumes the picture is three's own light, as before any volume. `describe().render.gi.pool.auto` (bricks, baked, pending, dropped with the reason) and `.probes` (resident, captured: a brick captures only the probes it uses: for automatic bricks the covered and eave ones plus the open ones that share a cell with a covered probe, so a pixel just outside a door or window reads real outdoor light; for a volume's, those within a spacing of the box). The bake's stand-in sun (one shadow map over every resident brick) has at least 24 texels per probe spacing (about 4 cm on high), finer than a thin wall.
```js fragment
const hall = engine.gfx.gi.add({ kind: 'volume', fit: hallGroup });   // box fitted to the inner walls; or box: { min, max }
await hall.whenReady; hall.set({ bounce: 1.2 }); hall.refresh(); hall.remove();
```
- The box is laid on a world grid of probe bricks (5 x 5 x 5 probes, preset spacing: high 1 m, low 1.5 m; probes sit at half a spacing off whole metres, so walls on whole metres fall between two probe rows; a probe on the far side of a wall or floor from a roomed neighbour is snapped to the room side, 0.1 spacing off the face, and the reader weights by the snapped coordinates, so a floor by a window is not extrapolated from one probe: `info().snap` counts snapped probes and thin-wall ties), all in one pool read by one light: 10 volumes cost the lit materials what 1 does. Bricks are baked from the lit scene a few ms/frame (a bounce per pass until < 2% change, `info().passes`; re-bakes a brick when a light that reaches it changes: its emitted light by 2%, its position by half a probe spacing, its direction by about 1° (less for a narrow spot), its range or beam; a point or spot light wakes only the bricks its old or new range and cone reach, a directional, rect area or hemisphere light and the environment wake all; `refresh()` after a door or furniture moves). A light that moves all the time and wakes bricks every pass shares the bake with the rest: every fourth batch serves the work that waited longest. A light with `userData.static = false` (on it or a parent, as on characters: the lightmap's convention) lights the picture directly and casts its shadows but takes no part in the GI bake: no re-bake when it moves, no bounce light from it; for a carried torch or a flashlight that turns all the time, read with probe visibility. `bounce` scales only the picture; glossy floors mirror only the sky the volume sees.
- Indoors and outdoors are separate layers: a height map of the static shadow-casting world from above and below decides per probe and per pixel "under a roof" (a roof above, a floor below, the roof at most 40 m over the point; thick foundations, hills and seabeds count: only the lowest face and the roof matter) or "open". A pixel reads only the probes of its own layer, so the probe row just outside a wall (it sees the whole sky) never lights the room. A probe under an eave (the height map says roofed, but it sees the outside horizontally in three adjacent directions and has a wall right behind it) is an eave probe: open pixels read it as open, and a roofed pixel that sees none of its own probes (the outer wall and the floor under the eave, whose roofed probes are all inside the wall) reads the eave probes it sees instead of the dimmed sky light. In automatically placed bricks (open probes only beside covered ones) eave probes are only lent to roofed pixels, so open ground past the drip line keeps the default sky light. At a doorway, an open walkway or a drip line the layer changes over one height-map texel (a quarter of the probe spacing): the pixel mixes the two layers linearly there instead of switching. Per pixel: confidence x volume + the rest x the default sky light (environment diffuse, hemisphere, ambient), and under a roof that rest is dimmed by the share of sky the pixel sees; confidence is 1 while a probe of its layer sees the pixel. `info().layers` counts covered / open probes and how many were flipped to eave probes by the eave rule (`eaveFlips`, counted in open) or left open for being over 40 m below the roof (`overGuard`); `describe().render.gi.pool.cover` sums them. Snapping is decided at the visibility bake from the layer map of that moment (a roof added later re-layers but does not re-snap); a thin wall between two rooms snaps toward its -axis side, the room on the other side keeps skipping that probe. Known limits: a probe in front of a window or door under an eave, and one in the square past a wall corner, keeps the height map's layer; a room shallower than about 2.6 probe spacings can have its probes in front of a big opening flipped open.
- Options: `spacing` (picks the level: the preset's spacing or twice it; finer is placed at the preset's spacing, `info().spacingNote`), `bounce` 1, `priority` 0 (overlap: higher wins, then the later volume). Presets scale only spacing, pool size and ms per frame. `describe().render.gi.pool`: capacity, used, `lastBatch` (ms per brick), `memoryMB` / `cpuMB` (CPU: the height maps plus every brick's SH arrays: shown, target, the last single capture, the refined mean; the brick storage, the SH sets and depth moments, is allocated with the first brick and freed with the last, `stored`: with no brick only the height maps stay, which automatic tiling reads to find roofs), `limitedBy` (what the device limits: fewer slots, or on a device too small for the offset pool GI stays off with an error), `cover` (the height maps follow the camera as a ring: a crossing redraws only the strip that came in, `cover.lastMs` and `cover.lastUploadKB` per landing; the open-air openness of what landed, which darkens the ground at a wall foot, follows on the GI's per-frame budget: `cover.openQueued` rectangles waiting, `cover.openMs` spent; after moving geometry, `refresh()` redraws the volume's box).
- Visibility (probes pushed out of walls, a distance map per probe) is drawn with render passes, so WebGPU, WebGL2 and native read it the same way. inspect gi: ✗ when ceiling blotch (vs. a smooth fit) or wall-foot leak (indirect light only: sun, point and spot lights left out of both shots, so a sun patch on a wall foot is not read as a leak) is worse than the plain-sky baseline.

## Sky light indoors: a room that looks like it has no roof
The default fill is the sky environment (PMREM diffuse) and the hemisphere light: a sky light with nothing to block it. Under a roof it lights the room as if the roof were not there, so an interior with no GI looks flat: no sun patches on the floor, no furniture shadows, and sun on / off hardly changes it (`probe.key` in `threedog shot --json`: `noKey` close to `base`, `noFill` near 0).
- Tell: `threedog shot` prints the `sky-fill-indoors` fact when most of the view has something overhead, the fill gives over half of the lit brightness and no GI covers those points (`describe().render.gi`: auto off, the roofed points outside every volume).
- Fix: `engine.gfx.gi.set({ auto: true })`, or a volume per room, `engine.gfx.gi.add({ kind: 'volume', fit: roomGroup })` (section "GI volumes"); for what never moves, a baked lightmap (section "Lightmaps", `render/lightmap.js`).
- Do not lower the environment intensity to fake a roof: it darkens the outdoors as well and the room still gets no patches or shadows.

## Environment maps
`scene.environment` is plain three.js; the sky module writes its own map there (above), otherwise it stays `null` until you write it; it is separate from the background.

```js fragment
const env = engine.gfx.sky.addEnvironment({ into: engine.scene });  // the sky as a map: follows the time of day; env.texture is the live map
engine.scene.environmentIntensity = 1;  // 1 = the map as captured; intensity and rotation are three.js
engine.scene.environmentRotation.y = Math.PI / 2;
env.remove();  // takes the map off, frees it
// an asset panorama: plain PMREMGenerator
const pmrem = new THREE.PMREMGenerator(engine.renderer);
engine.assets.useTexture('hdr/studio.hdr', t => { t.mapping = THREE.EquirectangularReflectionMapping; engine.scene.environment = pmrem.fromEquirectangular(t).texture; });
// a PMREM result of your own is used as it is
engine.scene.environment = myPmremTarget.texture;
```
On `renderer: 'webgpu'` take `PMREMGenerator` from `three/webgpu`. A map you made is yours to dispose.

### The sky as a map: `engine.gfx.sky.addEnvironment({ into?, interval? })`
- Nothing is built before this call. Without `into` nothing is written: put `handle.texture` (a live getter) on the materials you choose (`material.envMap`).
- With `into`, that object's `.environment` gets the map at each rebuild. A map you write there yourself stays: the rebuilds go on, but only `handle.texture` follows them.
- The dome is rendered into a cube (256 px a face at the `low` level of `gfx.environment`, 512 above) and prefiltered with `PMREMGenerator`, rebuilt only when sky colors, sun direction or cloud cover changed
  AND `interval` seconds passed (default 1, 4 at the `low` level). A fixed time of day builds once; a call before the first frame waits for it. A second call replaces the first. A rebuild is one cube render, no material rebuilds.
- An asset map is a fixed photo: it does not dim at night. Write `scene.environmentIntensity` from your own frame code reading `engine.gfx.uniforms.uDaylight`.

### What a MeshLambertMaterial does with it (three 0.187)
The engine's neutral materials are Lambert: ambient light colored by the environment by direction, no specular (reflections need Standard / Physical). A `MeshLambertNodeMaterial` you build reads only its own `envMap`. A hemisphere light adds on top: lower it. The first frame with an environment recompiles every Lambert program once: do it at start-up.
- Toon, Basic and custom unlit node materials ignore it.

## Light probes (baked indirect light)
An environment map lights everything as seen from one point. Light probes (`engine.gfx.probes.bake`) record how the light changes from place to place (a colored glow beside
a bright wall, dimmer light under a roof), and every lit pixel takes its own light from the grid, on WebGL and WebGPU, with no shader of your own.
```js fragment
const probes = await engine.gfx.probes.bake({ bounds: { min: [-30, 0, -30], max: [30, 8, 30] }, spacing: 4, include: o => !o.userData.moving });
const file = JSON.stringify(probes.toJSON());  // ship this (half precision, a few tens of KB)
const shipped = engine.gfx.probes.load(json);  // at start-up, instead of the bake; either renderer reads either renderer's file
probes.sample(cart.position);  // the SH at any point, for a "how dark is it here"
probes.remove();
```
- What it builds: three's probe grid over `bounds` (step at most `spacing`, at least 2 layers per axis) as `probes.grid`, a plain three.js light that costs almost nothing per frame:
  `priority` and `visible` are yours; `intensity` works on WebGPU only.
- **Outside the grid there is no probe light** (half a step past `bounds`), and with no other ambient light a mesh goes black there: size `bounds` to where things are.
- **Light counted twice**: the bake saw the hemisphere light and the environment, and they still add at run time on every material without a lightMap. Lower them where the probes take over, or bake without them (a warning and describe say so). A material with a `lightMap` takes no probe light (below).
- Dark bake indoors: `scene.background` is a display color, far weaker than the sun. Raise it (or `backgroundIntensity`) for the bake only, and keep a little fill for walls no window sees.
- Cost: 6 renders per probe and capture, a few per task, so the page keeps drawing (`probes.bakeMs`). `refine` (default 8) captures each probe that many times under different random rotations and averages them: precision only (a sliver of sky narrower than a texel is caught on average instead of all or nothing), the bake takes that many times as long. Bake once and ship the JSON (phones often cannot bake, all read the file). Adding a grid recompiles lit materials once: at start-up.
- Check it: `engine.describe().render.probes` (count, step, source, owner, `outside`: lit objects the grid does not hold, `doubled`: what counts twice) and `engine.dev.viewMode('probes')` (a dot per probe in its average color).

## Lightmaps (baked light on what never moves)
The best-looking baked light, and cheap at run time (per frame only streaming, coefficients and a band of redraw when the light changes). The engine reads a directory a lightmap bake wrote (`manifest.json`, one KTX2 per page and layer in RGB9E5, `uv1/<hash>.bin`; format in `render/lightmapFormat.js`; written by `threedog bake lightmap`, below), and the same files draw the same on WebGPU, WebGL2 and native. You can also set `material.lightMap` from your own bake (Blender) directly.
**A lightmapped material takes its diffuse indirect light from the map alone** (the `indirect-owner` patch, `docs/THREE.md`): the hemisphere and ambient lights, `LightProbe`, probe grids, the environment's diffuse light and GI volumes no longer add on it, the environment's reflection is scaled down to the map's brightness, and ambient occlusion (GTAO, `aoMap`) is not applied to it, since the bake holds the occlusion. Other materials keep all of those, so the ambient light can stay for moving things. On the native ray path the map is not read: the rays give every material its indirect light.
**Bake it** (native only: DX12 with ray tracing, the path tracer does the work): `npx threedog bake lightmap [-w game] [--scene name] [--quality preview|low|high] [--page 1024|2048] [--spp n] [--keys auto|N] [--chunk metres] [--tile texels] [--resume] [--check]` starts the game headless, lets the scene settle, and writes `public/light/<scene>/`; without `--scene` that is `public/light/main/`, the folder the engine reads by itself (in the browser and on native, which serves `public/` at the root like the dev server). It bakes the plain meshes of the fixed world (what `userData.static` / `isStaticMesh` calls static, plus batches of them): everything else (characters, vegetation, pickups) is hidden from the rays while it runs, so the result does not depend on where the player stood. Only indirect light is baked, in layers: sun and sky per time key, and one `local.<group>` per light group (`light.userData.bakeGroup = 'hall'`; lights without it are `static`; a light with `userData.static = false` is realtime only and does not take part). Each distinct geometry is unwrapped once (a model that already has a good `uv1` keeps it); every instance gets a square of a page, so a model placed 100 times costs one unwrap and 100 squares. Quality is only precision: `preview` 5 texels/m 128 spp, `low` 10/m 512, `high` 20/m 2048. A big, textured scene can hang the GPU (`DXGI_ERROR_DEVICE_HUNG`) when one dispatch holds 65536 texels: give `--tile 8192` (texels per dispatch; slower, safe). Ctrl+C stops after the current pass and keeps the finished pages; run again with `--resume`. The report lists every page's fill, its raster / trace / clean-up seconds, the rays per second of the GPU's tracing time (`raysPerSecond`, `traceSeconds`; a sparse scene is limited by dispatches, not rays), how many texels lay inside solids (they take their light from the neighbours), unwrap warnings and the stretched instances unwrapped on their own. `--chunk` (default 64 m) is the block grid: a mesh goes to the block its bounding-box centre is in, each block has its own pages (`p<cx>_<cz>_<n>`), and the runtime reads them by block (below). `npx threedog bake lightmap --check` bakes nothing: it compares `manifest.json` with the scene the game builds (a mesh missing, a mesh moved past 1 mm, changed lights, sky or materials, other bake settings, another key count when `--keys` is given) and exits 1 when anything differs, for CI; it also needs the game to build the same scene as at the bake. Only flags that change a texel are compared: `--tile` (it only splits the dispatches) and `--resume` (it keeps only pages whose own signature matches) are not. A colour map counts by its image (the URL `engine.assets` loaded it from, kept in `texture.userData.url`, its size, and for a `DataTexture` its data), not its name; a TSL sky (`scene.backgroundNode`) by its node graph and the uniforms the game sets (the engine's clock uniforms and uniforms read back every frame are the time keys' business, not a change). An image with no URL that is not a `DataTexture` (a glTF's embedded one, a canvas) is told apart by name and size only.
**Time of day**: with a running clock (`engine.calendar` with a finite `dayLength`) `--keys auto` bakes 8 time keys (7 by day, morning and afternoon apart, dense near sunrise and sunset, plus one at night; read from the calendar's own sun height, so latitude counts); without one it bakes 1. `--keys N` picks the count. The sun and sky layers are baked per key, the light groups once; the bake sets the clock for each key and gives it back. The report and `manifest.package` give the size on disk: total, uv1, and what one key costs (`perKeyMB`). With several keys the sun's direction and strength are not part of the `lights` signature (they move by design); its colour is. The keys follow the sun's track of the day the clock stands on at the bake (bake on the equinox); another season reads the same keys, scaled by the sun's strength then.
```js fragment
floor.userData.static = true; wall.userData.static = true;  // named meshes that never move
// `userData.static = false` on an object (or a parent) means the opposite: it moves, so the height map and a kept shadow leave it out. Characters are marked so already.
const light = await engine.gfx.lightmap.load('light/level/');  // once the level is built, before the first frame; without this call the engine reads light/main/ itself when it exists
await light.whenReady;  // optional: the pages are read in the background, and until a page is in its meshes are lit by the probes
floor.material.lightMapIntensity = 1;  // 1 = as baked; another value is a look, judged against the reference
```
- Bake indirect light only (sky and bounce): the sun and lamps stay real-time, so moving things keep their shadows. A map baked with direct light in it (Blender's "Combined") counts that light twice beside a real-time light; the engine cannot see that from the map, so describe and the picture check note it.
- **Streaming**: the pages belong to blocks (`manifest.settings.chunk`) and are read around `engine.stream`'s sources like terrain chunks: a page in a block near a source takes a slot of the pool (`engine.gfx.lightmap.load(dir, { slots })`; by default the quality point `gfx.lightmap`: `high` 16 slots of full pages, `low` 9 slots of half-size pages (mip 1), both in RG11B10 where the device can render it (each value rounded to the nearest one it holds, so no bias), else RGBA16F; either is lowered so the pool, slots + 1 spare layer, stays under 320 MB: `high` on 2048² pages holds 16 in RG11B10 (285 MB), 8 in RGBA16F (302 MB, WebGL2)), a page whose block left the radius gives its slot back. With more wanted pages than slots the farthest blocks stay on the probes (`degraded` lists them, warned once). A block the stream keeps only for its ring of lag (one past the load radius) always comes after the blocks in a load radius, and is not named when it finds no slot. A mesh whose page is not in a slot is lit by the probes and flips to the map in the frame its page is in the pool, never before. On the native ray path no page is read or held (the rays give the indirect light); switching back to raster reads them again.
- **What counts as changed**: at load (and in `describe()`, at most once per 60 frames) the scene is compared with the bake. *Hard*, so the mesh is not mounted and is named in `skipped`: not found or another geometry (`missing`), or its world matrix is off by more than 1 mm of position or 1e-4 relative in rotation / scale (`moved`). *Soft*, the map is used as it is and `stale` says what differs (one warning): `lights` (a light added or removed, moved, recoloured, or another reach; a grouped lamp's strength and on / off are not: its group's coefficient follows them, a hidden lamp counting 0), `sky`, `pt code`, `materials (page <file>)` (a page's materials count together with the blocks around it, since light bounces in from them). A baked mesh the game moves later is found by a slow walk (a few meshes a frame, a round in about 3 s): it goes back to the probes and `skipped` says `moved at runtime`; it gets its page back when it returns. Moving things belong on a probe grid, not on a lightmap.
- An unbaked mesh that draws a baked material has no page, so it is lit by the probes, and three would throw at every draw for want of a `uv1` set: the engine gives such meshes an empty `uv1` before they are drawn (those in the scene at load, those added later and those given the material later), names them in `shared` and warns. Give them their own material.
- One geometry drawn at a stretched scale (one axis over 1.25x another) is unwrapped per scale and gets its own `uv1` file; copies at a uniform scale share one unwrapped geometry.
- Instanced, skinned and moving meshes cannot hold a lightmap: use `engine.gfx.probes.bake`. A grid does not light lightmapped meshes, so the two do not add.
- **The pool is a sum drawn on the GPU**: a held page is Σ coefficient x layer, summed by three in a band-sized RGBA16F scratch and written once, rounded, into a layer of an array render target: the two keys around the clock (the `timeOfDay` measure a calendar registers) blended linearly, each scaled by the weather (the strongest static directional light's intensity now over the key's; the sky layers by the sky module's `skyIrradiance` measure over the key's), plus each light group x its lights' strength now over the bake's, tinted per channel by their colour now over the bake's (a recoloured lamp is followed, not a stale bake; lights of one group that change apart are warned once: only the group's total and mean colour count). A coefficient that moves by more than 1 % redraws the page, one page at a time, a band of rows per frame (about 0.1 ms of GPU), into a spare layer that is swapped in when whole, so no frame shows half a page and no program is built. The source layers are on the GPU only while their page is drawn; the CPU keeps the compressed files of the layers in use and of the keys the clock is about to need (the pair around it and the key after them, read ahead while a page is drawn). `describe().render.lightmap` gives `blend`, `coefficients`, `tints` (per light group), `format`, `mip`, `memoryMB { gpu, cpu }` and `packageMB`. GI probes that see a baked surface pick up the new light at their own day-night refresh; a redraw does not ask for one.
- Files: 4 B per texel (RGB9E5, zstd), per page and layer; every baked material shares one page pool (one array texture), so batching and the draw count are unchanged. `light.remove()` takes it off again; `createEngine({ lightmap: false })` stops the automatic read, `lightmap: 'dir/'` names another directory.
- Check it: `engine.describe().render.lightmap` gives `pages`, `slots`, `loaded` (pages in the pool), `chunks` (blocks the stream holds), `degraded`, `stale`, `memoryMB` (`gpu` and `cpu`: the pool, the source layers are dropped once summed), `receivers` (lightmapped meshes), `content` (`'indirect'` only for a bake that records it holds no direct light, else `'unknown'`), `onRayPath` (the maps are not read there) and, for a file, `skipped` (instanced), `missing` (not found, or changed since the bake: bake again), `moved` and `shared` (an unbaked mesh on a baked material: give it its own).
- Node materials read `material.lightMap` too: no separate TSL form.

## Temporal antialiasing

```js fragment
import { temporalAA } from '@threedog/post-effects';
engine.gfx.post.add(temporalAA());  // averages jittered frames; it replaces MSAA while it is on
```

- Runs on WebGPU and on WebGPURenderer's WebGL2 backend alike; `reflections` (its `gfx.reflections` level `low` draws it at a quarter of the pixels) too.

## Reflections
Screen-space (three's `SSRNode`): only what is on screen, elsewhere the environment map.

```js fragment
import { reflections } from '@threedog/post-effects';
const shine = engine.gfx.post.add(reflections({ maxDistance: 5 }));
shine.set({ intensity: 1 });  // in place; 1 = what the ray found (below 1 hides the known limits listed here)
```

- Opaque metals use the material's own roughness, color and Fresnel response. Where history is missing or the hit is off screen, the environment remains. Transparent surfaces and non-metals keep their own lighting.
- Three reprojects the previous frame. Fast motion and newly visible surfaces may lose the reflection. A separate depth, normal and velocity pass costs an additional scene draw. The tracing target defaults to half width and height.
- For an exact planar mirror with off-screen objects use Three's `reflector` from `three/tsl` and budget a reflected camera draw. For a static room use a local probe.

## Reflection probes (local indoor reflections)
`scene.environment` is one global sky, so metal in a cave reflects outdoor clouds. `engine.gfx.probes.addReflection` captures a local PMREM map from `position` (default: center of `bounds`), assigned to reflective static meshes inside `bounds` (smallest enclosing volume wins):
```js fragment
const caveProbe = engine.gfx.probes.addReflection({ bounds: { min: [-12, 0, -12], max: [12, 6, 12] }, include: o => !o.userData.moving });
const trackPlayer = caveProbe.addTarget(engine.players.local.character.root);  // switches envMap automatically when walking indoors/outdoors
// caveProbe.bake();  // re-capture if doors open or lights change; caveProbe.remove() restores materials
```
- Zero per-frame render cost; inspect with `describe().render.reflectionProbes` and `engine.dev.viewMode('reflectionProbes')`.

## Light you can see in the air: a beam of daylight through a hole or window, sun shafts, lamp cones
Pick by what must cut the light: a hand-placed beam is `lightShaft` (any backend); light cut by what stands in it is the `fog()` module.

| Want | Use | Cost |
|---|---|---|
| One beam you place: a ceiling hole, window, stage light, lighthouse, torch | `lightShaft(engine, …)` from `threedog`, a mesh | one transparent draw; any preset |
| The sun through every gap, cut by what stands in it; lamps and spots glowing in the air | `engine.use(fog({ ... }))` (the Fog section above) | WebGPU, shadows on (every preset; the `low` level has a coarser grid, updated every second frame) |

```js fragment
import { lightShaft } from 'threedog';
const beam = lightShaft(engine, { radiusTop: 0.6, radiusBottom: 1.1, length: 5, color: 0xfff0d0, intensity: 0.5, dust: 0.6 });  // defaults intensity 1, dust 0 (render/fx/lightShaft.tsl.js:23, 28); these from the reference
beam.position.set(2, 5, -3);   // the opening (top) at the hole; it points down its -Y axis
engine.scene.add(beam);
beam.shaft.intensity.value = 0.3;   // numbers live (`beam.shaft.*.value`); size and segments are fixed, make a new one
// lightShaft(engine, { light: spot })  follows a SpotLight (position, aim, cone width, colour) or a DirectionalLight (aim, colour)
```

- An additive cone, not a volume (fades: `softness`, `fadeAtGeometry`, `fadeNear`; api/tools.md). **What stands in it does not cut it** (that is `fog()`). Fog dims it when `fog()` is installed (above).
- `intensity` has no physical unit (an additive cone): start low and raise it until the beam reads as in the reference, against the darkest thing behind it; with `bloom` it wants less. `dust` is drawn at every preset; floating motes are particles (recipe 25).

```js fragment
engine.use(fog({ density: 0.02, anisotropy: 0.6 }));   // the sun cut by what stands in it needs only this, with shadows on
```

- A shaft is the fog lit through a gap: the sun's visibility reads its shadow maps (cascades or the one map), so the sun and what makes the gaps must cast shadows. Raise `anisotropy` (0.6 and more) to see the glow looking into the sun.
- Point and spot lights glow in the same fog. A spot with `castShadow` (at most 4 at a time) is cut by what stands in its cone; a point light has no shadow in the fog. Each frame the 16 nearest lights count, and only inside the volume (`distance`, 96 m); the analytic fog has no lamps.
- The volume exists on WebGPU with shadows on, at every preset: the preset only sets its precision (pixels per cell 16 / 32, passes every frame / every second frame). On WebGL2 (no 3D storage textures) the fog is the closed form: no local lights, and its sun reads the same shadow maps the volume reads, averaged at a few points along each pixel's ray (12 / 8 / 6 by preset, inside the maps' reach, spaced so the near air the eye sees best counts most): a room's air is not lit by a sun its roof blocks, and the air a window lets the sun into is (soft, no sharp shafts). `describe().fog.volume` says which path, `describe().fog.analyticSun` what the closed form's sun reads.
- Does not work: a beam through transparent glass (it is not in the shadow map).

## Soft shadows, area lights, translucency, lens flare
```js fragment
import { pcss } from 'threedog/tsl';
const sun = new THREE.DirectionalLight();  // three's defaults (white, 1); your sun's color and strength come from the reference
sun.shadow.filterNode = pcss({ lightSize: 0.0093, samples: 16 });  // the sun: 0.53 degrees wide  // before the first frame, as any filterNode
```

- `pcss` (WebGPU, DirectionalLight, cascades included): the edge widens with caster-receiver distance, by `lightSize` per world unit up to `maxDistance`. The sun's disk is 0.53 degrees: 0.0093 (tan 0.53 degrees; 1 cm of edge per meter); a hazy sky is a bigger light, so a larger value. About ten times PCF's lookups at `samples: 16`. A fine static grain shows in wide edges.
- `RectAreaLight`: just add it, the engine loads three's tables for it on both renderers. No shadow; lights only MeshStandard / MeshPhysical.
- Light through skin, leaves, wax: three's `MeshSSSNodeMaterial` (`thicknessColorNode` ...), cheap, per light; three's `SSSNode` is screen-space shadows, not this. Glass, jade, liquid: `transmission` + `thickness` + `attenuationColor` on MeshPhysicalMaterial.
- Lens flare: three's `LensflareNode` (`three/addons/tsl/display/`) fed by `ctx.display.bloom` in a post effect of your own (recipe 24), or `LensflareMesh` on a light.

## Occlusion culling
`engine.gfx.occlusion.enabled = true` skips the engine's big things while something hides them: hlod cells and `engine.gfx.batching` groups. Both renderers. Ordinary objects are not watched. Only for heavy things behind others (a walled town, rooms); with many small things it is a loss (each box costs CPU). Measure with `describe().render.occlusion` (`hidden`, `trianglesSkipped`) and frame time, on and off.

- Not to be confused with `cameraOcclusion` of `colliders()` (recipe 07: walls between camera and player).
- Culling affects `engine.camera` alone; other cameras, shadows, rays and probe bakes see everything; `visible` and `layers` stay yours.
- **Step mode hides nothing**: answers arrive over drawn frames, so under `threedog step` / `engine.dev.step()` `hidden` stays 0 and `inspect perf` counts every draw. Judge occlusion with `threedog resume` and real time.
- Answers come a few frames late: camera moves and cuts are covered, a big occluder that moves fast (a falling wall) can show a gap for a few frames.

## 1. Shadows: cascades, box, budget, cache, the switch
```js
const sun = new THREE.DirectionalLight('#fff4e0', 3);
sun.position.set(40, 80, 30);
sun.castShadow = true;
const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
engine.scene.add(sun);
if (engine.gfx.lights.sun) engine.gfx.lights.sun.castShadow = false;  // the engine sun holds the engine's one set of cascades: yours needs createEngine({ lights: false }) or this

const shadows = engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 3, maxFar: 150 });
engine.onRender(() => sun.position.copy(engine.gfx.uniforms.uSunDir.value).multiplyScalar(100));  // aim it as usual
shadows.set({ count: 2 });  // on a settings screen: it recompiles
shadows.remove();  // three's own shadow map again
```

Cascades split one light's shadow along the view into 2-4 maps (three's CSM addon): sharp near, coarse far. The engine sun always has them (the sun policy): 2 maps on `low`, 3 on `medium`, 4 on `high` and `ultra`, normally covering `min(120 m, camera.far)`. Managed Native daylight with 3+ cascades can extend the outer slices to fit visible casters within the map budget. The nearest split stays fixed during that extension. With two automatic Native cascades, a compact set of shadow casters can bring the first split closer while the second map keeps the full range. An explicit cascade handle pins the requested range, mounted before the first compile so a saved preset never recompiles the first frame. `engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, maxFar: 200 })` puts your options over that set and `remove()` gives the engine's back. On your own sun (`createEngine({ lights: false })`) a light has no cascades until you call this, as in three.js; on native your own casting `DirectionalLight` gets the same set as the engine sun would.

| field | default | meaning |
|---|---|---|
| `count` | the level's (2 / 3 / 4 / 4) | at most the level's count; 1 = one map (see the rules below); 2-4 = cascades |
| `maxFar` | 120 | meters from the camera they cover; no sun shadow beyond |
| `split` | `'practical'` | where borders fall: `'practical'` / `'uniform'` / `'logarithmic'` / `(count, near, far, out) => void` |
| `lightMargin` | left out | meters behind each cascade box toward the light still caught as casters; left out, the shadow casters' height spread over the sun's elevation (plus 50 m), the scene re-read about once a second a slice per frame: a 600 m peak under a 30° sun is 1200 m. It moves to a tenth more than needed and stays until the need falls below 0.8 of it, so a sinking sun re-projects the maps a few times, not every frame |
| `bias` | left out | `{ depth, normal }` in meters at the nearest cascade, farther ones scaled by their texel; left out, half a shadow texel of each cascade |
| `blur` | 0.09 | width of the shadow edge in meters, in every cascade (each cascade's own texel width turns it into texels; radius never under 2 texels); 9 cm is the penumbra of a caster 10 m from what it shadows |
| `fade` | true | cross-fade at borders so no seam shows (two shadow lookups there); false is a little cheaper |

`light.shadow.mapSize`, `blurSamples`, the filter and a budget reach every cascade; the blur is the `blur` option (three's `shadow.radius` is a count of texels, a different softness in every cascade; a `radius` you write on the light yourself is copied to every cascade as it is); the bias is the `bias` option (three's `shadow.bias` is a 0-1 depth, a different offset in every cascade). A box does not go with cascades: they follow the camera frustum and snap to whole shadow pixels themselves; a box on the engine sun is refused (`shadow-cascades`) with the cascades way to ask for it.

## How it works, costs, rules
- The light you hand in stays yours (color, intensity, `visible`, `castShadow`, `light.shadow` are read every frame) and is cascade 0; the cascades only place it. They run as three's `CSMShadowNode` on `light.shadow.shadowNode`, so no material is patched and every lit node material, your own too, receives them; `engine.gfx.shadows.csm` is that node, null when off. The cascade shadow cameras reach `lightMargin + 2 * maxFar` meters.
- Under `engine.gfx.shadows.add({ kind: 'budget' })` cascades move only on frames whose maps re-render (or when the camera jumps), so lights and maps agree.
- Cost: each cascade draws the casters once more (culled to its own box); `engine.dev.budget.byTag()` counts a caster once per shadow map (an upper bound). Switching on, off or changing a field recompiles every lit material once (a stall): a settings screen, not play. Weaker devices: `count: 3` -> `2` -> `1`, or first a smaller `maxFar` or `mapSize`.
- Works with and without a sky (WebGPU only). The light must be a DirectionalLight, a direct child of `engine.scene`, with `castShadow = true`; anything else throws.
- The engine draws one set: your own light's `add({ kind: 'cascades' })` while the engine sun holds it throws `shadow-cascades` (`twice`) naming the way out: `createEngine({ lights: false })`, or `engine.gfx.lights.sun.castShadow = false` first. While they are on, `light.position` / `light.target` hold the placement; your writes still set the direction, `remove()` puts both back with the shadow camera box, and a `light.target` you assigned is never moved.
- The precision level `gfx.shadows` sets the count (`low` 2, `medium` 3, `high` and `ultra` 4; a `count` you give can only lower it, same reach, fewer passes). `count: 1` is one map that follows the camera and covers all of `maxFar`, also on the engine sun (a fixed-camera or interior game: the only way to keep a `cache` there); `handle.csm` is null while there is one map. The map count changes with the level, so a settings change rebuilds the set once (a recompile); the engine mounts it at start, after the saved settings.
- One set of cascades per engine: a second handle throws, and so does a `box` on the same light. Past `min(120 m, camera.far)` (native: it used to reach `camera.far`) there is no sun shadow; `maxFar` raises it at a cost of resolution.

## A box that follows
One shadow map stays sharp when it covers little: a texel is `2 x extent / mapSize` meters (the engine sun's 30 m on 2048 is about 3 cm). A box much bigger than the view blurs small shadows; a smaller one cuts shadows off. The bias follows the texel by itself (half a texel, or the meters you give). The last tenth of the box fades to lit, so its end is no hard line. `box` keeps it small around the action:

```js
const sun = new THREE.DirectionalLight('#fff', 3);
sun.position.set(40, 80, 30); sun.castShadow = true;
engine.scene.add(sun);

const box = engine.gfx.shadows.add({ kind: 'box', light: sun, follow: engine.players.local.character.root, extent: 40 });
box.set({ extent: 60 });  // a wider view
box.remove();  // position, target and the shadow camera come back
```

| field | default | meaning |
|---|---|---|
| `follow` | `'focus'` | `'focus'` (`engine.view.focus`), `'camera'`, an Object3D, `() => Vector3`, or `false` (it stays on the light's target) |
| `extent` | left out | half size in meters, written on `light.shadow.camera`; left out, the camera stays as you set it |
| `snap` | `'texel'` | one shadow pixel along the light's own axes (no shimmer on a moving camera), or a grid in meters on the ground |
| `bias` | left out | `{ depth, normal }` in meters, written as three's `shadow.bias` / `normalBias` every frame; left out, half a shadow texel each. A direct write to `light.shadow.bias` afterwards is yours and stays; `remove()` puts back what the light had |
| `blur` | 0.09 | width of the shadow edge in meters, written as three's `shadow.radius` in texels (half the blur over the texel width, at least 2) every frame, so it stays the same size when the box or the map changes. A direct write to `light.shadow.radius` afterwards is yours and stays, also through a rebuild (a level change) |
| `ahead` | 0 | meters the center is shifted in front of a level view; less as the view tilts down, 0 straight down |

- A game light gets no box unless you call this. The light keeps its direction, which is its position minus its target, so aim it as usual. `position`, `target` and a `light.target` you assigned work as under cascades above.
- Not for the engine sun: it has cascades that follow the camera. For one map that follows the camera there, `add({ kind: 'cascades', light: engine.gfx.lights.sun, count: 1, maxFar })`.

## Keep what does not move
```js fragment
const kept = engine.gfx.shadows.add({ kind: 'cache', light: sun, static: mesh => mesh !== cars.mesh });  // a test on each mesh; or an Object3D, or a list of them
kept.redraw();  // a static object moved, hid or left
kept.set({ static: town });  // say again what is static
kept.remove();  // three's own shadow node again
```

Off until you call it, only on one plain map: your own light, or the engine sun after `add({ kind: 'cascades', light: engine.gfx.lights.sun, count: 1 })` (refused with that hint while the sun draws several maps). Static casters are drawn once into a second depth map; each shadow frame copies it into the light's map and draws the rest on top. Whatever you did not name static keeps redrawing: forgetting one costs time, never a wrong shadow. A static object added later casts at once, drawn with the moving things until the next redraw. A batch is static when all its originals are; one moving original keeps the whole batch redrawing. A `gpuCull` mesh is never static (its drawn set follows the camera).

**You must call `redraw()`** when a static object moves, hides or is removed: its old shadow stays until then. The engine does not watch for this, with one exception: an
`InstancedMesh` whose instances changed, or that left the scene (a batch too), redraws the kept map by itself.

It does not help when:
- **The sun moves.** Any change to the light or its box redraws everything, on top of the copy, so a day cycle costs more than plain shadows. Under a box the map holds
  still until the center has left a quarter of the box; the shadows reach that much less far on the side the camera moves toward, and each step is one full redraw.
- **Wind or vertex animation moves a "static" object.** Its kept shadow does not sway. Leave those objects out of `static`.
- **Terrain detail changes.** A chunk that swaps its detail leaves the old shape in the kept map until `redraw()`. Leave it out, or call `redraw()` on the swap.
- **Few things cast.** The copy and the second map (mapSize x mapSize x 4 bytes) are a fixed price.

WebGPU backend only, one plain map only (a box, or cascades with `count: 1`): with several cascades it is refused, and three's `CSMShadowNode` gives no way in. On WebGPURenderer's WebGL2 backend
the light draws everything, with one warning: the same picture, no saving. A budget on the same light still sets how often the moving things redraw.
Listed in `describe().threePatches` as `shadow-cache`.

## An update budget
A shadow map of a still scene need not redraw every frame:

```js
const sun = new THREE.DirectionalLight();  // your main light (three's defaults here; the shadow calls do not read its strength)
const budget = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: 3 });  // a third of the shadow fill cost
budget.redraw();  // something big moved: draw on the next frame
budget.set({ every: 1 });  // every frame again
budget.remove();  // light.shadow.autoUpdate as it was
```

It works on any light with a shadow, through that light's own `shadow.autoUpdate` and `shadow.needsUpdate`, so other lights are not touched. Skipped frames make swaying shadows stutter.
A box or cascades on the same light redraw early when they jump (teleport, fast travel).

## Resolution after the first draw
Before the first frame `light.shadow.mapSize.set(2048, 2048)` is all it takes. Once a map exists, three.js keeps it, so a settings menu or a one-shot change goes through the engine:

```js
const sun = new THREE.DirectionalLight();  // three's defaults; strength does not matter to the shadow calls
engine.gfx.shadows.setMapSize(sun, 1024);  // the map is rebuilt and redrawn; with cascades, every cascade's map
```

Photo mode does this for every casting DirectionalLight (`photo({ shadowMapSize })`) and restores the sizes.

## The master switch
```js
engine.gfx.shadows.enabled = false;  // a game's own setting
const hold = engine.mod('shadows.enabled', { owner: 'cutscene', layer: 'system', set: false });
hold.remove();  // back to what was before
```

It writes `renderer.shadowMap.enabled` only, so no light's `castShadow` changes, and recompiles materials once: use it on a menu, not per frame. The settings menu holds the same
point (`'shadows.enabled'`, layer `settings`, restrict only), so a player who turned shadows off keeps them off through a cutscene; a game's `true` does not undo that.

Point and spot lights have a switch of their own: `engine.mod('shadows.lights', { owner, layer: 'system', set: false })` turns their `castShadow` off (the engine gives it back when the hold ends; the sun's and any directional light's shadow stays). The settings menu's low preset holds it, so **Low keeps the sun's shadows** (no roofed room lit through its roof) and drops the lamps' six-pass maps; the `shadows` row stays the player's master switch (off = no shadow at all). At the `low` level of `gfx.shadows` the engine sun's map is also 1024 and redrawn every other frame (`engine.gfx.shadows.add({ kind: 'budget', light: sun, ... })` on it replaces that). Your own directional light keeps whatever you gave it: size it with `engine.gfx.shadows.mapSizeForLevel()`.

## Filter, bias, softness, map size: three.js
```js
engine.renderer.shadowMap.type = THREE.VSMShadowMap;  // BasicShadowMap | PCFShadowMap (default) | VSMShadowMap
const sun = new THREE.DirectionalLight();  // three's defaults; the shadow settings below do not depend on its strength
sun.shadow.radius = 3; sun.shadow.blurSamples = 8;  // a light with no box: softness in texels (pcf, vsm); blur quality (vsm)
sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.025;  // a light with no box: three's bias is a 0-1 depth (here 2.5 cm over a 250 m range)
engine.gfx.shadows.setMapSize(sun, 2048);   // any time: after the first frame it reallocates the map
```

`PCFSoftShadowMap` is gone in three 0.187 (warns, gives `PCFShadowMap`): widen `light.shadow.radius`; `VSMShadowMap` blurs more.

PCF's `radius` is the filter disk's radius in shadow texels, so the edge is `2 x radius x 2 x extent / mapSize` meters wide: halve the map (the `low` level's size) and keep the radius, and the edge doubles. A light the engine boxes (the engine sun, a `box`, `cascades`) takes the blur in meters instead: the `blur` option (the edge's width, default 9 cm, a sun penumbra is about 1 cm per meter of caster height, recipe 26 anchors) is turned into the radius every frame, never under 2 texels (under that the edge shows the map's stair steps). Such a light also gets the engine's filter (`render/shadowBlur.tsl.js`): three's PCF draws 5 taps whatever the radius, which leaves a disk several texels wide as noise and stripes; the engine's draws one tap per texel of the disk, at most 12 / 20 / 32 / 64 by `gfx.shadows` level (low to ultra). A `light.shadow.filterNode` of yours (`pcss`) stays. On a light with no handle, write the radius yourself: `sun.shadow.radius = blur / 2 / (2 * extent / mapSize)`.

`WebGPURenderer` reads the type when it builds a light's shadow node: set it before the first frame; there is no run-time switch (a change recompiles every lit material).

## 2. Lights and stalls, street lamps (`lightPool`)
three.js builds one shader program per material per light setup. `engine.start()` compiles everything visible behind the loading screen (`engine.dev.startup.compileMs`); adding or removing a light later, or toggling `visible`, recompiles and can freeze a frame for hundreds of ms. Keep the light count fixed: create them up front and fade with `intensity` (0 = off, no recompile). Dev warns `light-recompile` when it happens. To see it: the `compile:` line of `engine.dev.inspect.perf()` sums it up and `describe().perf.compiles` lists every light set three built programs for (when, which light came or went and the module that added it, how many programs) and the program count before and after the startup compile, after ready and after the first frame (`engine.dev.startup.programs`); programs that grow after ready, or more than one light set for the scene before ready, are a compile the loading screen did not cover. The engine's own late arrivals are settled before that compile: the sun's shadow edge fade, the GI pool's light when a volume (or auto) is on at `start()`, and on native Quality's decisions for content that came after its prepare. A GI bake swaps in its own stand-in sun (`gi:bake-sun`) for the captures, which is a light set of its own; when a volume (or auto) is on at `start()`, the startup compile builds the capture's programs too, right after the main picture, under the capture's scene state (`render/probeCapture.js` `captureState`, compiled through `render/passCompile.js` `compileForTarget`), and the bake waits for it. The passes compileAsync cannot queue (the stand-in sun's shadow pass, the probe visibility pass, both picking a program per drawn object inside the draw, and the projection quads) are built by one hidden draw each right after, as the startup's warm-up frame does for the main picture: the first bake builds no program. A volume added after start builds its capture programs on its first bake.

**Many plain lights, WebGPU: three's `ClusteredLighting`; the pool is not for them.** One line, before or after `engine.start()` (three reads `renderer.lighting` on every render):
```js fragment
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
engine.renderer.lighting = new ClusteredLighting();   // Forward+: only the lights reaching a pixel's cluster are evaluated
for (const t of torches) { const L = new THREE.PointLight(0xffa040, 4, 8); t.add(L); }   // candela and color judged on a night shot; plain PointLights; adding or removing one mid-play does not recompile
```
Measured on real WebGPU (1280x720, 200 boxes, GPU median of 90 frames; page `tests/lights-many`): 16 / 64 / 256 point lights cost 0.28 / 0.33 / 0.45 ms with `ClusteredLighting`, 0.26 / 0.85 / 4.7 ms with three's default; adding one light during play was a 12 ms worst frame vs 650 / 2500 / 16700 ms (recompile). Same picture. Limits (three's own, `ClusteredLightsNode`): a light with `castShadow`, a `colorNode` or a projected spot map is not clustered and takes the ordinary path, where a count change still recompiles.

**The pool is for what clustering does not do:** shadow slots whose count never changes, a hard cap on lit lights with priority by distance and fade, `dusk`, `glow` stand-ins and flicker. Torches that only flicker need no pool: use plain lights as above. The pool's lights are fixed at install, so nothing recompiles; install it before `engine.start()` so the startup compile covers them:
```js fragment
import { lightPool } from 'threedog';
engine.use(lightPool({ point: 8 }));  // 8 PointLights; lightPool({ spot: 2, shadows: 1 }) adds spots / one more point light that casts
for (const t of lamps) engine.gfx.lightPool.add(t, {  // an Object3D is followed; a position stays put
  color: 0xffa040, intensity: 4, distance: 8,  // a lamp's look: judged on a night shot
  dusk: true,  // lit only at night, together with its stand-in and the game's window glow
  glow: t.getObjectByName('halo'),  // stand-in while it has no real light: its material's opacity / emissiveIntensity fades to 0 as the light fades in
});
const flash = engine.gfx.lightPool.add(gun.muzzle, { intensity: 0, priority: 5, distance: 6 });
flash.set({ intensity: 8 }); /* next frame */ flash.set({ intensity: 0 });  // muzzle flash (a strength to judge in a shot): no light is created
```
Pool lights cast no shadow unless you ask (`shadows`); the pool picks by distance, brightness and `priority` and knows nothing of rooms, so a lamp shines through the wall. Ways out: `set({ intensity: 0 })` on sources the player cannot see (the game knows its rooms; near a door keep both sides on; a `glow` stand-in keeps the far room reading as lit); a shadow for the few lights that matter (`lightPool({ shadows })` plus `castShadow: true` on the source, one shadow map each); or a `distance` short enough to die before the next room. Your own shadow-casting lights work beside the pool.

`describe().lightPool` lists which source each real light holds; `focus` measures from the player instead of the
camera. Options and handle: `../api/lightPool.md`. To make a flame or bulb mesh glow with its lamp, read `handle.intensity` (the source's intensity after dusk and flicker, on any tier, with or without a real light), not `handle.light?.intensity`: the real lights are dark on the native ReSTIR tier. Lit windows and signs need no real light: see below.

### Night glow: emissive that follows daylight
Lit windows, neon signs, lamp bulbs, glowing mushrooms, screens. `engine.gfx.uniforms.uNight` is 0 by day and 1 at night, on the curve `dusk` lamps fade on
(the calendar's daylight, else the sky's sun), so a window and the lamp outside it switch on together. One write per material per frame; the color stays the
material's `emissive`:
```js
// picture/glow.js
const windows = new THREE.MeshLambertMaterial({ color: 0x202020, emissive: 0xffcc66 });
const neon = new THREE.MeshStandardMaterial({ emissive: 0x33ccff });
engine.onFrame(() => {
  const night = engine.gfx.uniforms.uNight.value, day = engine.gfx.uniforms.uDaylight.value;
  windows.emissiveIntensity = 2 * night;
  neon.emissiveIntensity = 0.4 + 2.6 * (1 - THREE.MathUtils.smoothstep(day, 0, 0.6));  // its own dusk; the strengths come from a night shot, see "Headroom" below
});
```
Share one Material between meshes that glow together. Models built later bring their own copies: collect them when the model is made (`model.traverse(o => { if (o.material?.name === 'window') glowing.add(o.material); })`, a `Set` the frame loop walks) and remove them when it leaves. `uNight` starts at daylight 0.3; judge in shots at dusk.

**Headroom: why a glow turns into glare.** What reaches the tone curve is the emissive color times `emissiveIntensity`. A near-white color has no headroom: all three channels sit near 1, so
multiplied past 1 they clip to the same white, and bloom spreads that white around (a lit sign becomes a white block with a smear). A saturated color at a lower intensity still reads as light:
its strongest channel carries the brightness, the others keep the hue, and bloom carries the halo. Judge it with the picture check of `threedog shot` or `threedog shot --live` at night: it names each
glowing material and light that blows pixels out, as a fact to weigh against what the game wants (some games want a blinding sign).
For the light those windows throw on the street, add a few `lightPool` sources above; a pool source's `glow` stand-in is for one object near one light.

Top-down or side-view games whose light should spread over the floor and stop at walls (soft shadows, any number or shape of emissive
lights) can copy the optional 2D radiance cascades example instead: `examples/rc2d/` (README there: when it fits, cost, limits). It is not a module.
