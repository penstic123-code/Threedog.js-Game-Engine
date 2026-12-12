Stylized shading: painterly soft light and stylized PBR, side by side on the same neutral models.

# Stylized shading (technique example)

Reshaping how the sun lands on a surface. Three columns of the same gray house, capsule, ball and ground tile: stylized PBR, painterly, and the "plastic" mistake for comparison. Page `/technique-shading.html` (`npm run dev`). The engine
never imports this folder.

## The principle
A shaded surface is read through three things: where light turns into shade (the terminator), how hard that turn is, and what color the
shade has. Stylizing is choosing those three on purpose instead of leaving them to a physical default. The columns are routes, not a ranking;
choose from what the game's picture should feel like.
- **Soft wrap** (painterly): light wraps past the terminator, so forms read soft and light; a warm band at the terminator and colored shadows
  are what a painter adds and a renderer does not.
- **Restraint in the inputs** (stylized PBR): the style comes from chosen roughness and albedo per surface, not from a special shader.
- **Shade carries the mood** more than the light side does: a cool shade under a warm sun reads as daylight, a gray shade reads as overcast or
  as "not designed yet".
- **Why things look plastic** (the last column): one low roughness on everything, a specular highlight on every surface, and flat albedo
  with no variation. Any one of them alone is fine; together they read as injection-molded toys. Check: is the highlight on the ball the
  brightest, sharpest thing in the shot? Then roughness is doing the styling instead of the art.

How to judge it: shoot at the game's real camera (`threedog shot /your-page --gpu`). The bands, terminator or shade color should still be
visible at that distance; if a technique only shows in a close-up, it is not part of the game's picture. A very low contrast with no clipped
areas in the shot's picture numbers usually means the fill light (hemisphere, environment) is as strong as the sun.

## Plain three.js
- Banded (toon) light needs no helper: three's own [MeshToonMaterial](https://threejs.org/docs/#api/en/materials/MeshToonMaterial) with a `gradientMap`.
- Custom wrap, shadow tint, shadow tint: a custom `LightingModel` on a node material (`MeshStandardNodeMaterial` / `MeshLambertNodeMaterial`), changing the
  direct-light term; keeps shadows, fog and every light type.
- Stylized PBR: [MeshStandardMaterial](https://threejs.org/docs/#api/en/materials/MeshStandardMaterial) `roughness`, `metalness`, `color`
  chosen per surface, and usually an ambient floor (`HemisphereLight`) so shade keeps some color; if your game wants black shadows, leave it out.
- Fully custom: `MeshBasicNodeMaterial` with your own `colorNode`, at the cost of re-implementing lighting, shadows and fog.

## Style routes
- **Soft illustrated** (storybook, gouache, watercolor-like): painterly wrap, warm terminator, cool shadows. A few ALU.
- **Grounded but designed** (stylized adventure, "hand-painted 3D", most mid-poly games): stylized PBR. No shader change.
- **Unlit / baked**: `MeshBasicMaterial` with light painted into textures or vertex colors. Cheapest; lighting no longer changes with the sun.

## The engine helper (optional convenience)
Copy `shading.js` into a game; `main.js` (shapes) and `picture/` (this page's whole picture, plain three.js; knobs in `picture/palette.js`) are only the demo. Every route is a patch in three's own lit material
(`applyEffects(material, { patches })`, slots `lightsPars` and `lighting`, recipe 22). The patch runs after three has summed the lights,
re-reads the sun's direction and its shadow-map value, and changes only the sun's share or the ambient's color. Because the light loop is
untouched, the materials keep your sun and shadows, hemisphere and point lights, fog, cloud shadows and seasons. Nothing edits
`THREE.ShaderChunk`, and every number is a uniform, so materials that differ only in values share one shader program.
Functions: `painterlyMaterial({ color, wrap, terminator, shadow })`, `stylizedPbrMaterial({ color, roughness, lift })`.

| route | what the patch does | knobs (`picture/palette.js`) |
|---|---|---|
| painterly | wrapped diffuse (`threedogWrapDiffuse`), a warm band at the terminator, shade and cast shadow lean to a cool hue (`threedogShadowTint`) | `PAINTERLY` |
| stylized PBR | MeshStandardMaterial with roughness and albedo chosen per surface, and here a floor under the ambient so shade keeps some color | `PBR_ROUGHNESS`, `PBR_LIFT` |

Cost: a few ALU operations per pixel; no extra draw, render target or pass. The shadow value is read
once more per pixel (three has already read it once), which is the most expensive part on large shadow kernels.

Rules (correctness):
- Patch, do not replace: keep three's light loop (`lighting` slot, not `lightingModel`) so shadows, fog and lights keep working.
- Index 0 of `directionalLights` is the sun only when it is the shadow-casting light (three sorts casters first). A game with several
  shadow-casting directional lights must pick its own.
- The demo's lights are its own (`picture/lights.js`, `createEngine({ lights: false })`): the sun has to be a shadow-casting light for the patches to read its shadow map. Its `RoomEnvironment` is plain three.js too; the plastic column's hot spots are that room.

Sources: written for this engine from common practice: half-Lambert / wrapped diffuse (Valve, "Shading in Valve's Source Engine", 2006),
colored shadows and terminator color as taught in traditional painting. No code copied.
