# Make the picture look good: what each knob does, how to judge it, and matching a reference picture

> **Covers:** visual polish, how to tune the picture: the knobs, what each does on screen, how to judge it; matching a reference picture.
> **Use when:** the picture looks flat or off and you want to know what to try. Or: the look should come close to a given image.
> **Shortest:** judge in the loop of §1. Or: `threedog picture palette ref.png`, then `threedog shot`.
> **Sections:** How to judge, in one loop · The knobs · When the picture check names a feature · Same knob, different styles · 1 Making a new picture from a reference · The loop · What picture code can change · Steps · Picture check after every shot · Picture questions · Physical anchors · Guard rails · A fixed scene to judge by

A map for visual polish: the knobs, what each changes on screen and how to tell it is right. **Nothing here is required**: pick the knobs your style needs. There are no values to copy on purpose (the right one depends on style, camera and hour), so every row says what to look for.

A number comes from a physical measurement ("Physical anchors" below) or from the reference picture through the loop of §1; a value tuned once in some game is neither, so no recipe teaches it. Calls, parameters and who writes what: [recipe 21](21-picture-code.md); the plain three.js way: [THREE.md](../THREE.md); materials and lights in models: [20](20-models-assets.md).

## How to judge, in one loop: a shot that waits for background work and holds a key
Change one knob, shoot (`threedog shot`, or `--live` on a running page), compare with the one before, keep or undo. A shot waits for `isReady` work (a decor chunk, a texture job; recipe 20 section 3), holds a key with `engine.input.simulate` (recipe 28), and needs a camera script to step aside for `--cam` (recipe 07). Shoot the times and weathers the game really shows (`--time`), not only noon. A knob is right when the wanted difference is visible and nothing else got worse; if you cannot say what it should change, leave it.

Whether a picture reads as lit is mostly key (the sun or main light, casts the shadow) against fill (everything else: sky and ground light, environment). Shadowed surfaces see only the fill, so the balance sets shadow depth: less fill is harder, more is softer and more readable; there is no right ratio, only the game's (a clear noon measures about 4 : 1 to 5 : 1 sun to sky, "Physical anchors"). A warm key over a cool fill (or reverse) separates sides without more contrast. The shot's `light:` fact measures the ratio; judge it with a known-colored object in shadow. `threedog lib pull sun-and-key-light` shows three routes side by side.

## The knobs
| Knob | What it changes on screen | It is right when | How (details) |
|---|---|---|---|
| Sky gradient, horizon | the color from the top of the sky down to where it meets the ground | the horizon band and the fog agree where they meet; the top-to-horizon change matches the hour and mood; no visible seam | `engine.gfx.sky.top`, `engine.gfx.sky.horizon` ([18 §3](18-sky-weather-water.md#3-change-the-sky-colors-stars-and-the-horizon-fog-band-the-day-and-night-sky)); own shader: share `engine.gfx.uniforms.uSkyHorizon` / `uSkyTop` ([18](18-sky-weather-water.md#sky-color-for-my-shader-horizon-color-zenith-color)); own sky: `engine.gfx.sky.replace(mySky)` |
| Fog density / height falloff | how fast distant things fade | the play space stays clear, the world edge dissolves, landmarks still read | `fog({ density, height, falloff })` ([23 Fog](23-lighting.md#fog-the-fog-module-haze-and-mist-in-the-distance)) |
| Fog color vs sky | whether the distance melts into the sky or into its own haze | distant hills fade toward the sky behind them; a fog color of its own is a named choice (smoke, mist) | `fog({ albedo, ambient })`; colour follows sky and sun ([23 Fog](23-lighting.md#fog-the-fog-module-haze-and-mist-in-the-distance)) |
| Exposure | overall brightness after lighting | the brightest things you care about keep detail and the darkest still read; a night is dark because the lights are, not because exposure hides it | `engine.renderer.toneMappingExposure` ([34 Exposure](23-lighting.md#exposure-and-the-tone-curve)) |
| Tone mapping curve | how highlights roll off and how saturated bright colors stay | bright colors keep their hue where the style wants color, highlights soften where it wants film; flat-color styles may want almost no curve | `engine.renderer.toneMapping = THREE.AgXToneMapping` (or ACESFilmic, Neutral, No) ([52 Who writes it](21-picture-code.md#who-writes-it-the-ownership-table)) |
| Sun direction | where shadows fall and which faces are lit | shapes read from the camera (lit side and shaded side both visible), shadows point somewhere useful, the hour looks like the hour | time of day (`engine.calendar`, [02](02-time-events.md)); sun path: `engine.gfx.sky.orbit.tilt`; the lights do not move on their own: aim yours from `engine.gfx.uniforms.uSunDir` ([21](21-picture-code.md)) |
| Sun color, intensity | the key light: color and strength of lit faces | lit and shaded sides separate; whites under the sun are the white the style wants (warm, neutral, cool) | your `picture/` code writes the light ([21](21-picture-code.md)) |
| Ambient / hemisphere, environment | the fill: how bright and what color the shaded side is | shadows are as deep as the style wants and still show shape; up-facing and down-facing faces differ; metals have something to reflect | your `picture/` code writes the hemisphere light and `scene.environment`, `scene.environmentIntensity` ([23](23-lighting.md), [08 brightness](18-sky-weather-water.md#3-change-the-sky-colors-stars-and-the-horizon-fog-band-the-day-and-night-sky)) |
| Shadow softness | hard or blurred shadow edges | edges match the light (crisp under a clear sun, soft under cloud or for a gentle style); no stair-steps or speckle | the shadow handle's `blur` (meters; `light.shadow.radius` on a light with no handle), `renderer.shadowMap.type` ([23](23-lighting.md)) |
| Shadow distance, detail | how far shadows reach and how sharp small ones are | the area the player looks at has shadows; small props keep theirs; objects touch the ground (no gap under a foot) | `engine.gfx.shadows.add({ kind: 'box', light: sun, extent })` (your own sun), `engine.gfx.shadows.add({ kind: 'cascades', light: sun, count, maxFar })` (the engine sun's already are), `light.shadow.bias`, `mapSize` ([23](23-lighting.md)) |
| Bloom | light bleeding around bright pixels | the bright things you meant (sun, lamps, magic) glow and nothing else does; the picture does not turn milky | `engine.gfx.post.add(bloom())` from `@threedog/post-effects`, or three's `bloom` node (`three/addons/tsl/display`) in your own `node` ([52 Post chain](24-post.md#post-effect-chain-your-own-pass-extra-render-passes)) |
| Light glow / halo | lamps, windows, signs that read as lit | a glowing object keeps its hue at the center (it is not a white block), has a halo where bloom is on, and lights its surroundings if it should | `material.emissive`, `engine.gfx.uniforms.uNight` ([23 §2](23-lighting.md#night-glow-emissive-that-follows-daylight)); many lamps: `lightPool` ([23 §2](23-lighting.md#2-lights-and-stalls-street-lamps-lightpool)) |
| Water, sea | color with depth, waves, foam, what it reflects | shallow and deep read differently, the far sea meets the sky without a seam, foam sits where waves break | `engine.gfx.water.setShader({ depthColor, foam })`, `engine.gfx.water.uniforms.uWave` ([18](18-sky-weather-water.md)); own: three/addons `WaterMesh`, a TSL `*NodeMaterial` ([44 own material](18-sky-weather-water.md#water-your-own-material-reflections-refraction)) |
| Wet ground | streets and stone after rain | wet is darker and glossier together, gloss shows reflections of something bright, puddles have soft edges | no engine picture: read `engine.gfx.uniforms.uRain`, then write `material.color`, `material.roughness` ([18 §7](18-sky-weather-water.md#7-wet-roads-and-puddles-after-rain)) |
| Color grading | contrast, saturation and warm / cool shift of the whole frame | the frame has the mood you named; skin, foliage and the player's colors still read | `engine.gfx.post.add(lut())` from `@threedog/post-effects`, or your own `node` ([52 Post chain](24-post.md#post-effect-chain-your-own-pass-extra-render-passes)) |
| Cloud shadow | moving dark patches on the ground | the patches drift slowly enough to read as clouds, are as dark as the sky is cloudy, and do not hide gameplay | `engine.gfx.uniforms.uCloudShadow`, `uCloudShadowScale`, `uCloudShadowSpeed`; clouds in the sky: `uCloudCover`, `uSkyCloudScale`, `uSkyCloudSpeed` on the dome ([18](18-sky-weather-water.md)); your own: `engine.gfx.terms.overrideCloudShadow(spec)` ([21](21-picture-code.md)) |
| Grain, vignette | film noise; darker frame corners | you notice the mood, not the effect; text and the HUD stay clean | `engine.gfx.post.add(grain())`, `engine.gfx.post.add(vignette())`; a pixel snippet: `engine.gfx.post.add({ name, node, slot: 'ldr' })` ([52 Post chain](24-post.md#post-effect-chain-your-own-pass-extra-render-passes)) |
| Ambient occlusion | darker creases and contact corners | objects sit on the ground and corners have weight; no dark halo around thin things | on by default, `engine.gfx.post.get('ao').set({ radius })` ([52 Post chain](24-post.md#post-effect-chain-your-own-pass-extra-render-passes)) |
| Outline | lines around shapes | lines help read shapes at play distance and match the style's line weight | `engine.gfx.post.add(outline())` ([52 Post chain](24-post.md#post-effect-chain-your-own-pass-extra-render-passes)), or three/addons `OutlinePass` |
| Surface shading | how light falls across a surface (smooth, banded, flat) | materials that should differ (wood, stone, metal, cloth) differ in response, not only in color | any three material (`MeshToonMaterial` included) or your own; `applyEffects(mat, { lighting })` ([22](22-shaders.md), [20](20-models-assets.md)) |
| God rays, volumetric fog | light shafts, fog thick in the air | shafts come from where the light is and fade when it leaves the screen | `lightShaft`, `fog()` ([23](23-lighting.md)); haze by depth ([24](24-post.md)) |

## When the picture check names a feature
The check printed after every shot states a fact and, where the engine has a feature, one line of usage. Each is a way out, not a request (a hard-edged or pitch-dark look may want what was measured). All read the scene's lights, the game's own included.

| The check says | What it measured | Where it points |
|---|---|---|
| one shadow texel covers X m | the size on the ground of one shadow map pixel, when shadows do not show | cascades: `engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, count })` for the engine sun, `engine.gfx.shadows.add({ kind: 'cascades', light, count: 3 })` on your own light ([recipe 23](23-lighting.md)) |
| over budget | lit point and spot lights, shadow maps, the largest map size, against `engine.dev.budget` | many lights: `ClusteredLighting`, shadow slots / dusk / cap: `engine.gfx.lightPool` ([recipe 23](23-lighting.md)); shadows: `castShadow`, `engine.gfx.shadows.setMapSize` from `engine.gfx.shadows.mapSizeForLevel()`, again in `engine.gfx.quality.watchRunning('gfx.shadows', fn)` |
| shadows nearly black | how much the fill adds on the shadowed pixels themselves | `engine.gfx.probes.bake` ([recipe 23](23-lighting.md)) or a fill light |
| shadow stripes, stepped edges | the shadow alone, at canvas pixels: several thin bands side by side, or edges that move when only the shadow map's pixel grid moves | the bias, map size and shadow range it lists; stairs also the cascades above |
| fog covers X% | how much of the picture is fog color; printed before a line about the night, since the fog comes first | `scene.fog` |

Limits a game sets per device go through the same check: `engine.dev.budget.enable(engine.gfx.quality.get('lightShadows') === 'low' ? { lights: 4 } : { lights: 12 })`, again in `engine.gfx.quality.watchRunning('gfx.lightShadows', fn)`. A limit you wrote is
reported as your own intent; the engine's default line (lights 8, shadow maps 7) is only a fact.

## Same knob, different styles
A knob is a direction, not a setting. Three styles, the same three knobs, moved different ways:

| Knob | Realistic dusk | Flat cartoon | Gloomy rainy night |
|---|---|---|---|
| Key against fill (sun, hemisphere) | a low, warm key against a cool fill: long shadows, faces lit on one side | a soft key and a strong fill, so shadows are a shape of color, not darkness; little warm / cool split | almost no key; the fill is dim and cool, and the light comes from lamps and windows instead |
| Fog | follows the horizon color; starts far, so the distance turns golden-grey | often light or off, so the bright flat colors stay clean; if on, a pale tint of the sky | close and dark, a color of its own (blue-grey), so lamps are islands in it |
| Bloom and glow | a gentle bloom on the sun and the first lit windows | little or none; glowing things are a brighter flat color | lamps and signs carry it: saturated glow, a halo through the rain, reflections on the wet ground below |

Read other knobs the same way: ask what the style wants noticed first, move toward it, stop when the shot shows it.

## 1. Making a new picture from a reference picture
For turning one given picture into the game's picture. `threedog picture palette` and `picture compare` measure (they never say which colors are right); `picture/` holds the result in plain three.js (recipe 21).

```sh
threedog picture palette art/reference/ref.png --n 8 --average     # the colors: they go in picture/palette.js
threedog shot --size 480x270 --out now.png                         # your picture, with its picture numbers
threedog picture compare art/reference/ref.png .threedog/shots/now.png --out side.png   # what differs, as numbers and one image
```

No reference picture? Skip the measuring (step 2, `picture palette`, `picture compare` against a reference); judge each shot against DESIGN.md and
its "Loved / Not for this game" list, and use the rest: the loop, the picture check after every shot and the picture questions.

## The loop (every round, in this order): match the look of a reference image
Numbers first, pictures last (reading images costs the most and fixes the least).
1. **Measure the reference once** (step 2 below). Break the picture into
   techniques (shading, one texture language, palette, edges) before choosing values.
2. **Change one family of values** (colors, then materials, then post). After writing or changing a model, look at it alone
   first: `threedog gallery --shots` (every model under three lights, `.threedog/gallery/index.html`) shows wrong scale, wrong facing, holes and missing
   faces before the level hides them.
3. **Shoot small, compare to the previous shot**: `threedog shot --size 480x270 --keep --compare <previous.png>` prints the pixel diff and picture differences (MCP `shot` is 480 px wide by default; `picture_compare` gives numbers).
4. **Read the numbers first, then at most one image per round.** Name the biggest remaining difference and fix only that. With no reference, read the shot's hints (below). Then look at the image as a player would and judge it
   against the picture DESIGN.md wants and its "Loved / Not for this game" list (never against a technique example): what would a player read as a
   mistake (objects floating or cutting into each other, odd flat discs, glare, areas too dark or busy to read, placeholder shapes)? Fix what you find, or note it in
   STATUS.md with why it stays. Before calling a picture done, go through the "Picture questions" below that matter for this game.
5. **Wrong in a way the numbers do not explain?** Diagnose before guessing: `engine.dev.viewMode('albedo' | 'lighting' | 'shadow' | 'normals')` shows which
   layer is off, and every value has one writer, a line in your `picture/` code. Nothing drawn: `threedog inspect scene --hidden` (reasons per mesh). One object not on screen, covered, unlit or without its shadow: `threedog inspect seen <name>`; keep it so with `threedog expect seen.<name>.<fact>` (recipe 28 §19).
   Washed-out or too-dark textures, odd normals: `threedog inspect materials` (wrong color spaces first, sizes, who made each material).
6. **If the biggest difference stops shrinking over a few rounds, change approach** (in this order) and tell the user which and why:
   painted textures (`map`, `normalMap`) -> node inputs (`colorNode` ...) or TSL slot patches (recipe 22) -> a whole TSL node material of your own (recipe 22).
   Never call it "close" to stop tuning.
7. **Every few rounds show the user the shot and the numbers.**

The loop is the same for every art direction; what you measure differs: flat (palette share, hard edges), painterly (soft edges, texture, low contrast), low-poly (few flat colors, faceted light), realistic (exposure, tone mapping, lighting, roughness).

## What picture code can change, and what it cannot
Can change (all in `picture/`, plain three.js): colors (`picture/palette.js`, `scene.background`), every material, the engine's big parts through their `.material` and `.uniforms` (ground, plants, water, sky dome), lights, fog, `renderer.toneMapping` / `toneMappingExposure`, post passes (`@threedog/post-effects`), UI colors and fonts, procedural model colors.

Cannot: the **silhouette of models** (a new shape is a new asset: recipes `20-models-assets.md`, `19-level-blender.md`) and the **world rules** (water level, terrain shape, what exists where, timing, gameplay: module options and content). If the reference shows a different world (a canyon instead of hills), say so instead of faking it with colors.

## Steps
1. **Keep the picture** in `art/reference/` (one file per style, notes beside it on what to copy: palette, mood, line work, light direction), at the highest resolution you have (a small or compressed one gives wrong numbers).
2. **Measure it.** `threedog picture palette art/reference/ref.png --n 8 --average` (MCP: `picture_palette`) prints the colors (`--json`: JSON only) with share, hue, saturation,
   brightness, and role hints: largest block = ground / environment candidate, brightest = highlight / sky candidate, most saturated = accent candidate,
   darkest = shadow or outline candidate, and one summary line such as `warm colors, mostly sand, low saturation, medium brightness, weak light/dark contrast`.
   It reads pixels in a headless browser (png, jpg, webp, gif, svg). `--average` sets exposure and tint; the clusters pick the palette entries. A phone screenshot with a dark UI frame needs `--ignore-ui` or `--region x,y,w,h`; `--crop cut.png` saves exactly what was measured.
3. **Write them down.** The colors you measured go in `picture/palette.js`, snapped to a few named ones (a reference usually has 5 to 8 that matter). Procedural
   models the picture needs go in the game's `art/` folder, registered with `engine.assets.manifest({ name: 'mygame', models })`.
4. **Fill it in, in this order** (each step changes the picture most for the least work): sky colors and `scene.background` (light and mood), `renderer.toneMapping` and
   exposure, the lights in `picture/lights.js`, the ground's colors, the materials in `picture/materials.js` (matte, banded, shiny, PBR, unlit), post, then UI.
   If the first frame is far from the reference, fix sky, exposure, palette and material type before adding anything.
5. **Check.** `npm run check` type-checks `picture/`, and a misspelled option or a bad call fails on the page with a line in `.threedog/errors.log`.
6. **Picture: the loop above.** Take pictures with the same arguments every round so only the picture differs, from named places (`shot --at <place>`), not free `--pos` shots.
   `picture compare` prints the differences as numbers and one sentence such as "the screenshot is darker and more broken up".
   Dirty = lower saturation or an off hue, fragmented = fine detail ratio well above 1, dark or flat = brightness and contrast. Keep a change if its number moved toward
   the reference and the picture looks better. A phone UI frame in the screenshot skews the numbers: compare a `--region`.
   `--out side.png` (MCP `picture_compare` always writes `<shot>.compare.png`) is one image, reference left, screenshot right.
7. **Stop** when the biggest remaining difference is a silhouette or a world rule: that is the assets or the game, not the picture code.

## Picture check after every shot
Every `threedog shot` prints picture numbers and hints (`--no-picture` skips them). The numbers are mean luminance, contrast (std and p5-p95 range of
luminance), saturation, clipped-white and near-black shares, the shadow area and how much shadows darken. Hints come in three kinds:
- **Contradictions**, whatever the art direction: the settings say one thing and the pixels another. Shadows on but none measurable (with the cause it found:
  the light's `shadow.bias` as meters of shadow depth, the view outside the shadow box, texel size, or fill light washing them out), a light the game added that changes
  no pixel.
- **Facts**: measured, maybe wanted, with what sets them. Each becomes a contradiction only where DESIGN.md declares the opposite (the `Picture intent:` word in brackets):
  glare, naming each light or glowing material that blows pixels out with its current values and the detail lost under it, and large clipped areas (`no-glare`);
  large near-black areas (`no-pitch-black`); time of day that barely changes the picture or a night not dark from lighting, and whether the brightness at 00:00 is lighting at all
  (renders 12:00 and 00:00 when the game runs calendar + sky or the shot sets `--time`; `dark-nights`); `light:` the share of the lit brightness from the sun / key and from the fill
  (each turned off once) and how much darker shadowed areas are (`strong-light`); a roofed view lit mostly by sky fill with no GI over it (`sky-fill-indoors`: rays up from what the view shows; recipe 23 "Sky light indoors"); the camera standing inside a closed mesh; a black frame, naming the material whose hiding alone
  brings the picture back (newest materials first; a custom node material is told the usual NaN / Inf causes, and shader programs that failed to compile are listed); fog that is most of
  the color in a large share of the picture, with its near / far and color.
- **Intent**, only against what the game declared: DESIGN.md's optional `Picture intent:` line (listed words such as `no-glare`, `dark-nights`,
  `strong-light`, `muted`; the template lists them all; the table's free text is not read), or the reference given with `--ref`. A muted,
  low-contrast game is told when its shot measures saturated and contrasty, never the other way round unless it said so. No declaration and
  no reference: numbers only, no judgement.

A hint is a fact plus the parameter and its current value, never a target; decide from the reference, DESIGN.md or the user. A deliberate choice (a pitch-black night) is noted, not fixed.

## Picture questions
Pick the ones that matter, before calling a picture done and when a round stalls. They name what to look at, not the answer.
- **Light roles**: is there one clear key light (direction, color), a fill that keeps shadows readable, and does the sky / ambient color agree with it?
  `dev.viewMode('lighting')`.
- **Shadows and contact**: do objects sit on the ground (contact shadow, AO, or a dark base), are shadow edges as hard or soft as the reference, no
  acne or peter-panning? `dev.viewMode('shadow')`. A shadow that starts a hand's width away from a foot or a crate is peter-panning: check
  the light's `shadow.bias` (it is in 0-1 shadow depth, so a large value over a long light range is decimeters). Faint shadows: key against fill ("How to judge" above); small casters blur when the
  shadow box is much bigger than the scene ([recipe 23](23-lighting.md)).
- **Day / night**: shoot noon and night (`shot --time 12:00`, `--time 22:00`); is night as dark as the design wants on every material, PBR ones
  too? A PBR material that stays bright at night is usually lit by an environment map that does not follow the time: `scene.environmentIntensity` is yours to drive from `uDaylight`.
- **Material response**: do surfaces that should differ (wood, stone, metal, cloth, skin, water) differ in roughness, specular and color, not only hue?
  A plastic look is a shading problem, not a color problem. Metals need an environment to reflect. A glossy flat decal (puddle, spill) reflects only the environment map, so a hard-edged ellipse reads as a hole: give it soft alpha edges and a color close to the surface, or change the ground's own roughness map; check noon and night.
- **Texture scale and detail**: is texel density similar across neighbors, no obvious tiling at the usual camera distance, detail matching how close the
  camera gets? Color spaces right (`inspect materials`).
- **Color and grading**: value range (darkest / brightest), saturation and the overall hue shift match the reference (`picture compare`); exposure and
  tone mapping chosen, not left at whatever was there.
- **Readability of gameplay elements**: the player, interactables, hazards and pickups stand out by value or color from the ground at play distance and
  under every time of day / weather the game uses (shoot them at dusk and in rain too).
- **Look principles**: the eight checks of [LOOK.md](../LOOK.md) (detail, style, values, focus, colors, light direction, scale, distance), shared with 3dog.native.

## Physical anchors: numbers with a source
The only numbers recipes give for light and materials. Use them when the picture should behave like the real world; everything else is matched to the reference in the loop of §1.
| What | Value | Source |
|---|---|---|
| Sun / sky illuminance, clear day | sun 100,000 / sky 20,000 lx at 10:00 (5 : 1); 105,000 / 25,000 at noon (about 4 : 1); 81,000 / 9,000 at 17:30 (about 9 : 1); full moon 1 lx | Filament, "Physically based rendering", table "Illuminance values in lx" (a clear March day, California) |
| Exposure for that light | sunny day EV100 about 15; exposure = 1 / (1.2 x 2^EV100) | "Sunny 16" rule of photography; Filament, "Exposure" (`1.0 / (pow(2.0, ev100) * 1.2)`) |
| Average brightness exposure aims for | 0.18 (middle gray) | photographic gray card; the engine's `autoExposure` `key` |
| Tone curve | Khronos PBR Neutral, the engine renderer's default: values under 0.76 pass unchanged | Khronos PBR Neutral specification |
| Lamps | a candle about 1 cd; an 800 lm bulb (the "60 W" kind) about 64 cd in all directions (800 / 4 pi); three's point and spot `intensity` is in candela | SI definition of the candela; lamp packaging; three.js docs |
| Sun's size | 0.53 degrees: a penumbra about 1 cm wide per meter between caster and ground (`pcss` `lightSize` 0.0093) | astronomy (angular diameter of the sun) |
| Non-metals | reflectance F0 4% (`specularIntensity` 1, IOR 1.5, three's default); roughness at least 0.045-0.089 against specular aliasing | Filament, "Reflectance remapping" and "Roughness remapping and clamping" |
| Albedo, roughness, IOR of real materials | measured tables (snow, concrete, grass, skin, metals) | physicallybased.info |
| Clear air | visibility (contrast down to 2%) = 3.912 / extinction; tens of km on a clear day, under 1 km in fog | Koschmieder's law |

A scene that is not set in lux (most are: sun 1 to 3 with exposure 1) keeps the ratios, not the absolute values: sky a fifth to a quarter of the sun around midday, a lamp scaled by the same factor as the sun.

## Guard rails
- Restraint: for each post effect, say which difference in the shot it fixes. Start with none, add one for a visible difference you named, and
  measure again after each one.
- Never put gameplay or world values in `picture/` to match a picture.
- Fonts and textures are assets: register the file in an asset pack and name it, the picture code does not carry files.
- Keep `npm run check` at 0 errors; a new picture adds no warnings.

## A fixed scene to judge by
Same arguments, same picture, so only the picture differs. A game with many pictures to judge gives itself a small page with one of everything; `/styletest.html`
(`examples/styletest`) is the engine's own, a pattern to copy: a character, trees, rock, grass, flowers, water, terrain, glass, a shadow receiver,
wood / stone / metal surfaces, a lit room (outside and inside) and the UI parts, under named cameras.
- `threedog shot '/styletest.html?view=<name>' [--time day|dusk|night] [--weather clear|rain|snow]`; the same words work as URL parameters
  (`?view=room&time=dusk&weather=rain`).
- Views: `overview`, `character`, `water`, `room`, `path` (the camera moves along a fixed line: with `--wait 4` the shot is the same frame every time; in a browser look for grass blades
  and shadow edges that flicker or crawl), `ui`.
- The dev panel, in any game: `if (location.search.includes('panel=1')) import('@threedog/tools/panel').then(m => m.openPanel(engine));`
  It needs the optional dev package `tweakpane` (`npm install -D tweakpane`; the repository's `npm install` has it); without it the page says so.
  A production build of the vite preset gets a stub instead (no panel, no tweakpane in the bundle); dev and test builds get the real one.
  It reads the three.js objects and writes them directly: exposure, `scene.fog` (a game's own fog; the `fog()` module is set through `engine.gfx.fog`), each light, `engine.gfx.water` / `terrain` / `vegetation` materials and uniforms
  (when installed), a material picked by name, `engine.gfx.uniforms`, post effects, UI colors. What it changed is listed in
  `engine.describe().devPanel.tune` (code path -> value); write the values you keep where they belong (`picture/palette.js`, the material's definition).
