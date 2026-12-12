# Showcase inn (page `/showcase-inn.html`)

An original two-storey stone-and-timber inn with a street, a courtyard and four far layers. It is a showcase for light and picture depth and a ruler for the graphics presets:
the same code runs at every preset, so what differs between presets is the engine's doing, not this example's. Design: `docs/plans/2026-12-08-showcase-inn-design.md`.

## URL

`/showcase-inn.html?cam=<view>&time=<afternoon|golden|blue|night|loop|HH:MM>&preset=<low|medium|high>`

- `cam`: one of the nine views in `views.js` (`lobby_sunpatch`, `hearth`, `stair_gallery`, `corridor_depth`, `room_basin`, `table_closeup`, `street_dusk`, `courtyard_haze`, `far_layers`). The op `showcaseInn.view` cuts to one at run time.
- `time`: the four named times are clock times chosen for a sun elevation (35, 8, -4 and -20 degrees, `TIMES` in `views.js`); `HH:MM` is any clock time.
  `loop` runs the clock from 17:00 to 20:30 in 180 seconds and starts over (`LOOP` in `views.js`), to watch the sky, the lamps' dusk fade and the exposure change together.
  The clock is `engine.calendar`'s (`calendar()` with a `dayLength`, and a calendar timer at 20:30 that sets the clock back); the example has no clock of its own.
- `preset`: applies the settings preset low, medium or high (`engine.settings.applyPreset`) before the first frame.

## What the page reports

`engine.describe().showcaseInn` (plus the engine's own sections) holds: `view`, `time`, `loop`, `clock`, `sunElevationDeg` (read back from the sky, not computed here), `lamps` (each lamp as declared and how bright it is now),
`lights`, triangle and mesh counts, and `paths`: the quality preset, the draw backend and, for each item of indirect light, the path it takes now. `paths` is read from `describe().render` and
`describe().renderer` in `light-paths.js`; nothing in it is written down in the example, so it changes when a preset or the engine changes.

## What each item relies on, where it shows, and what is known not to work

"Browser presets" are the `settings` presets low, medium and high (`PRESETS` in `modules/settings/Settings.js`). "native" is the private native engine (`packages/native`), run with
`node packages/native/bin/shot.mjs packages/engine/examples/showcase-inn out.png --query "cam=lobby_sunpatch" --quality high` (recipes/01-start.md §5); it runs there. "On this page" says whether the item is built into the example today.

| Item | System | Browser presets | native | On this page | Known not to work well |
|---|---|---|---|---|---|
| Warm direct light against cool sky light | `sky()` (sun colour, illuminance and sky radiance from the atmosphere table), `fog()`, `calendar()` | all three | all | yes | The sky light is the same at every preset (inn gate 12-12, M1 sunlit / shaded plaster at golden hour: 2.53 low, 2.71 medium, 2.68 high, spread 7%); the older 0.48 / 0.73 / 0.86 were the native probes' sky light against a fixed constant the sky no longer has. Shade is lighter than the sky alone gives it, not darker: the gate's physics value for M1 is 53 (the sky that reaches each wall through the inn's own geometry, no ground bounce). The likely cause, not traced: the environment map lights every surface with the whole sky, occluded only by `ao` (see the indirect light row). The warm / cool contrast is weak too: M2 (lit r/b over shaded r/b) 1.2 at every preset, physics 7.8. |
| Sun patches through the windows | sun shadow map (`describe().render.gi.sunShadow`) | all three (low: a smaller map redrawn every other frame) | all | yes | The glass of the lobby windows is not in the shadow map, so the sashes are modelled open; the glass leaves are not tested. Soft penumbra (`pcss`) is not used by this page. |
| Indirect colour bleeding (red rug onto the ceiling) | browser: automatic GI (`engine.gfx.gi.set({ auto: true })`, called in `main.js`) lays probe bricks under the roofs; native: its own grid and, at high, per-pass rtGI | automatic GI (probe bricks) | automatic GI | yes (browser) | The engine leaves automatic GI off by default; this page turns it on because a building interior is lit by the sky, and the load gate passes for this scene (`describe().render.gi.volumes` lists the bricks). Probes do not follow the sun: there is no rebake when the sky changes. |
| Contact shadows and AO | the engine's `ao` post effect (`paths.ao`) | the `ao` preset switch (on in all three presets today); half resolution on low | GTAO at low and medium, rays at high | yes (engine default) | native GTAO takes its radius and intensity from the same `ao` effect, so tune them there. The scene bakes no vertex AO, on purpose: it would stack with the engine's AO and hide whether the engine has any. |
| Near, middle and far layers | `fog()` (height-exponential, lit by sun and sky), the sky dome's own transmittance, four far facade layers at 30, 150, 800 and 2500 m | all | all | yes | The fog and the sky's aerial perspective are two models; whether the far hills match the sky colour has to be read off the picture. |
| Light shafts, haze | `fog()` volumetrics (read the shadow map) | medium, high on WebGPU | native fog rays; lamp glow in fog only at ultra | partly (fog yes, hand-placed shafts no) | No shaft through glass (glass casts no shadow). Not tuned on this page. |
| Specular reflections | environment map; `probes` reflection probes; `reflections` post effect | environment at all presets; screen-space reflections only if the preset turns the effect on (see `paths.post`) | native ray reflections at high | environment only | Reflection probes are not placed yet. native high reflections sample the GGX lobe at every roughness. |
| Glass, metal, cloth, wood, stone | `MeshPhysicalMaterial` (transmission, sheen, clearcoat) with CC0 scans, see `CREDITS.md` | all | all | yes | native glass is not in the ray scene and casts no shadow. |
| Warm point lights (hearth, oil lamps, candles, lanterns) | `lightPool()` with `units.lm` and `units.kelvin`, 14 real lights | all; shadows only for the lamps given a shadow slot (two here), and not at low | low and medium: a few shadowed lamps, the rest shine through walls; high and ultra: ReSTIR traces a visibility ray to every kept light | yes | A lamp without a shadow slot shines through walls into the next room. Light range is cut off where the lamp is dimmer than starlight, so no lamp is ever dropped for distance. |
| Smoke, dust | `particles()` with `lit: true` | all | not run | yes | The dust is sparse on purpose; it is only there to make the sun beam readable. |
| Bloom | the engine's `bloom` post effect (`paths.post`) | the preset switch (on in all three presets today) | yes | engine default | The threshold is a fixed display value. |
| Time passing, eye adaptation | `calendar()`, the sky table rebuilt in slices, the automatic exposure (`describe().render.exposure.auto`) | all | all | yes (`?time=loop`) | Sky work per frame with the clock running (real WebGPU, `?time=loop`, 60 s, 12-12): median 2.3 ms, 99th percentile 3.3 ms, worst 5.3 ms, 6 frames of 3626 over 4 ms (was a worst of 12 ms: table rows plus the environment prefilter in one frame). The environment prefilter (up to 4.9 ms, one three.js call that cannot be split) has its frame to itself. The page does not use `engine.gfx.areas` (hand-set ambient per area); the exposure is the engine's. |
| Ground wear and stains | `decals()` | all | not run | **no** | Not built. |

Things the page deliberately does not do: no ambient or hemisphere light, no hand-set exposure, no light intensity that does not come through `units.*` (a test in `tests/specs/showcase-inn.mjs` reads the source for these).

## The floor lamp at night

At night in the lobby view the floor lamp by the north wall (next to the window in the picture) looks much dimmer than the bar lamp. It is not a bug: both are 100 lm oil lamps, both are real lights in the pool with the same intensity
(the test "落地灯和吧台油灯" in `tests/specs/showcase-inn.mjs` checks it), and neither is cut off by range. The floor lamp is about 10.5 m from the camera and the bar lamp 5.5 m, and its flame is a 1.5 cm sphere
that covers two or three pixels at that distance. Close up (a camera 2 m away) it lights the wall behind it as expected.

## Readouts (the browser inn gate)

`node examples/showcase-inn/inn-gate.mjs [--presets low,medium,high]` shoots views with `threedog shot --hdr` (linear radiance before tone mapping) at each preset and prints one table of the design's readouts M1-M13 next to the
value physics gives (`expect.mjs`: inverse square, Beer-Lambert fog, Fresnel, Henyey-Greenstein, sun and sky from the CPU atmosphere; hand-worked examples in `tests/specs/showcase-inn-expect.mjs`). The regions of a picture
come from rays into this inn's own geometry (three-mesh-bvh) and the shared region definition in `packages/tools/lib/lightRegions.mjs`, which the native lighting gate uses too. It reports; it never judges or tunes.
A row it cannot measure yet says what is missing.
