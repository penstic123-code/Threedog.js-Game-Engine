# Terrain, ground close up, plants

> **Covers:** terrain: generators, digging and raising, soil and ground types, height, roads, islands; ground colors by height and slope, plants and their wind; the ground up close: approaches, crisp borders, lighting normals, diagnosis.
> **Use when:** a ground of your own, generated or shaped by play. Or: coloring terrain or covering it with plants. Or: the ground looks wrong at short range.
> **Shortest:** `openWorld({ terrain: terrainPreset() })`. Or: `terrain({ colors: { grass: 0x6a8a3a } })`. Or: `terrain({ shading: 'texture' })` is one of the approaches.
> **Sections:** 1 A ready-made generator: the noise preset · 2 Your own generator · 3 Changing the ground: `engine.terrain.edit` · 4 Farming soil and ground types · 5 Height and snapping · 6 A road laid on the ground · 7 Where the ground ends: `shape` · 8 Drawing the ground and plants your · 9 A chunk that fails · 10 Triangle cut and bounds margin · 11 Height from a grid or image · 12 Ground color and plants · Ground color: `terrain({ colors, biomeColors, steep, · Plants and wind · Parts you can use alone · 13 The ground up close: options, crisp · Approaches (pick by the picture you · Crisp borders: `shading: 'texture'` · Lighting normals: `normals` and `normalFn` · Symptom, causes, options · 14 Procedural flora (@threedog/flora)

Requires module `terrain()` (in the `openWorld()` preset). The API list is in `../api/terrain.md`.

The terrain module manages chunk data and drawing through the streaming service. Collision and vegetation integrate when their optional modules are installed. In Native enable `streaming: true` before installing terrain. It has **no built-in landform**: `terrain()` without a generator is
flat gray ground at y = 0, with a dev warning. The height and ground type come from your own two functions or a preset, and the player can change the
ground during play. How the ground looks: recipes 17 and 17.

Flat island (no noise): `terrain({ height: () => 2, shape: { mask: (x, z) => 25 - Math.hypot(x, z) } })`; inside `openWorld` the same object goes under `terrain:`.

## 1. A ready-made generator: the noise preset
```js
import { openWorld, createTerrain } from '@threedog/kits/open-world';
import { terrainPreset, riverAt } from '@threedog/terrain-noise';  // optional package: noise hills, rivers, biomes
engine.use(openWorld({ camera: 'follow', seed: 7, terrain: terrainPreset({ shape: 'island' }) }));  // 'hills' (default) | 'island' | 'canyon' | 'flat'
const preview = createTerrain({ seed: 7, ...terrainPreset() });  // same heights before the engine starts
const dry = (x, z) => riverAt(x, z, preview.noise) === 0;
```
Its ground types are `beach snow rock riverbank wetland savanna forest highland meadow`; the game colors them (`terrain({ colors, biomeColors })`),
and `terrainStrings` names them for `describe()`. Other options:
`heightScale mountains rivers riverWidth river biomes noise island canyon` (types in the package's `index.d.ts`).

## 2. Your own generator
```js
import { terrain } from '@threedog/kits/open-world';
terrain({
  // meters at (x, z); n = { fbm(x, z, octaves), noise(x, z), hash(x, z, salt), seed, waterLevel, params }; fbm, noise and hash all give 0 to 1, not -1 to 1
  // (fbm gathers around 0.5 and seldom reaches either end: subtract 0.5 to center it, and sample the map before choosing a cut for a ground type)
  height: (x, z, n) => 4 + 30 * n.fbm(x * 0.004, z * 0.004) - 8 * Math.abs(Math.sin(x * 0.01)),
  // a ground type name (null = 'default'); its colors come from biomeColors[type]
  groundType: (x, z, h, slope) => slope > 0.8 ? 'rock' : h < 1 ? 'beach' : 'grass',
  waterLevel: 0,  // a sea at y = 0; leave it out for no water (the default is -Infinity; terrainPreset() sets 0)
});
```
The terrain moves the camera's far plane out to its view distance and leaves the fog to the game; `terrain({ viewFog: true })` (on in `openWorld()`) writes that
distance to the signal `engine.gfx.uniforms.uViewDistance`, which a fog of your own reads so the far chunk edge fades out (recipe 23; the fog module does not use it). It never writes `scene.fog` or `scene.fogNode`.
Far chunks are drawn coarser, by how far they look from the camera (the `assets.lod` measure: meters on the default 50° lens, so a zoomed-in camera keeps
them fine farther out; with split screen the nearest player camera counts): within 64 grid cells (256 m at the defaults; 48 on `gfx.terrain` 'medium', 32 on
'low') a chunk has its full `resolution`, and past that the resolution halves each time the distance doubles, down to one cell per chunk; going back to finer
waits until the chunk is 10% inside the line. Skirts hang under every chunk edge, deep enough for any slope, and on an island's coast down to its underside,
so a coarse chunk beside a finer one shows no crack. A new chunk is built at the detail its distance asks for at once, and again in a worker when the distance later asks for another. The chunks physics reads
(within `rigid({ terrainRing })` of a physics stream source, and one ring more so they are full before physics asks; a chunk still coarse when physics asks is made full on the spot, so a slow worker never changes what a body lands on) and the chunks with an edit near them are always full, and collision, `engine.ground.height`
and edits use the full grid, so play does not change with distance. A 3 km view is about 175 000 triangles instead of 3.8 million.
Plants, props and records stand on the full-grid height: on a far coarse chunk the drawn ground can be a few meters above or below them (the step between
the full and the coarse surface across one coarse cell, under a pixel or two at that distance).
Both functions run in workers, so they are **pure**: they see only their parameters and globals like `Math`. Reading a variable from outside
(`(x, z) => x * scale`) throws at `terrain()` and names the variable; put the number inside the function, or pass settings as plain data in
`terrain({ params })` and read them as `n.params`. `flatten` plots still apply on top. A new type name needs colors:
`terrain({ biomeColors: { lava: ['lavaA', 'lavaB'] }, colors: { lavaA: 0xd04010, lavaB: 0xa03008 } })`.

## 3. Changing the ground: `engine.terrain.edit`
```js
const at = [12, 0, 20];  // an op's 'position' argument is [x, y, z]
engine.ops.define('ground.dig', { args: { at: 'position' }, run(e, a) { e.terrain?.edit(a.at, { radius: 3, lower: 1.5 }); } });
engine.ops.define('ground.level', { args: { at: 'position' }, run(e, a) {
  e.terrain?.edit(a.at, { shape: 'square', radius: 6, flatten: e.ground.height(a.at) });  // a flat foundation at the height of its center
} });
engine.ops.run('ground.dig', { at });
```
- Edits snap to the terrain grid: heights to grid points, paint to whole cells of `engine.terrain.cellSize` meters (`chunkSize / resolution`, default
  4). A shape smaller than a cell takes the nearest one. For finer paint use a higher `terrain({ resolution })` (64 gives 1 m cells); per-cell
  gameplay state belongs in a grid layer (section 3).
- It is saved gameplay state: call it from an op or a fixed step (in development a call from a plain button handler warns).
- Everything follows at once: the mesh, `engine.ground.height / slope / groundType`, character and physics collision, path rasters (`ground:change` event),
  and vegetation (trees and grass on edited cells are removed). Edits are saved with the save, and a chunk that unloads and comes back is generated
  edited (workers get the edits, so threads on and off build the same chunk).

## 4. Farming soil and ground types
Gameplay soil state (tilled, watered, crops) is **not** terrain paint: keep it in a grid layer (`grids()`, `farm.layer('soil')`), which is per cell,
saved, works on levels and indoors, and draws its own tiles. See `recipes/16-world.md` sections 12–15.
`terrain.edit({ paint })` is for landscape ground types: roads, sand, a coarse visual layer (a painted type with no color is gray; the game names its
types and gives them colors in its own style object: `terrain.colors` + `terrain.biomeColors`). `engine.ground.type(pos)` reads the painted type
(footsteps, `can` checks):
```js
engine.ops.define('path.sand', { args: { at: 'position' },  // a sandy path; a new type name needs biomeColors (section 1)
  run(e, a) { e.terrain?.edit(a.at, { shape: 'square', radius: (e.terrain.cellSize ?? 4) / 2, paint: 'beach' }); } });
```

## 5. Height and snapping
Read the ground with `engine.ground.height(x, z)` (also `slope`, `groundType`, `waterAt`) and put an object on it with `engine.ground.snap(obj)`. Don't
raycast the terrain for this: the height function is exact and works before the chunk has a mesh.

## 6. A road laid on the ground
The road and the height function must read the same data, or the road floats or sinks wherever they disagree. Write the road's shape once as plain numbers and hand them over with `terrain({ params })`. The height function runs in workers and sees only `n.params`, so it works out the centre line itself: a formula or a small table of numbers, never a curve object. Near the line it returns the road's level, and it blends to the hills further out.

```js
const ROAD = { R: 130, wobble: 24, level: 14, flat: 10, blend: 40 };  // the one copy of the road's shape

function height(x, z, n) {
  const p = n.params, t = Math.atan2(z, x);
  const centre = p.R + p.wobble * Math.sin(2 * t);
  const k0 = Math.min(1, Math.max(0, (Math.abs(Math.hypot(x, z) - centre) - p.flat) / p.blend)), k = k0 * k0 * (3 - 2 * k0);
  const hills = 10 + 60 * (n.fbm(x * 0.009, z * 0.009, 4) - 0.5);
  return p.level + (hills - p.level) * k;
}
// terrain({ params: ROAD, height })
```

The road itself comes from the same numbers, with its heights read from `engine.ground.height`, so nothing is computed twice:

```js
const points = [];
for (let i = 0; i < 720; i++) {
  const t = i / 720 * Math.PI * 2, r = ROAD.R + ROAD.wobble * Math.sin(2 * t), x = r * Math.cos(t), z = r * Math.sin(t);
  points.push({ x, y: engine.ground.height(x, z), z });
}
```

Build the road's mesh from `points`, a little above the ground, and keep `flat` wider than half the road. The same data answers gameplay questions too, such as where the road is or how far a car has left it.

## 7. Where the ground ends: `shape`
`terrain({ shape })` decides where there is ground at all (an island, a floating rock, a world that ends); without it the ground is endless. Ground exists only where `mask > 0`; the rim is cut through the cells in straight lines, walls hang down from it, an optional underside closes it. Keys and defaults: `TerrainShape` in `types/world.d.ts`.

```js
import { createEngine } from 'threedog';
import { openWorld } from '@threedog/kits/open-world';

const engine = createEngine({ canvas: document.querySelector('canvas') });
engine.use(openWorld({ camera: 'follow', water: false, terrain: {  // water: false -- a floating island has no sea under it
  height: (x, z, n) => 4 + 6 * n.fbm(x * 0.02, z * 0.02),
  shape: {
    mask: (x, z) => 60 - Math.hypot(x, z),  // > 0 ground: a 60 m disc (meters read best)
    edge: { noise: 8, size: 20, jitter: 0.6, round: 1.5 },  // ragged outline, jagged rim, top bends down 1.5 m at the edge
    side: { depth: 3, ground: 'cliff' },  // 3 m of cliff band, colored by biomeColors.cliff
    bottom: { depth: (x, z, n, m) => 2 + m * 0.5 + 4 * n.fbm(x * 0.1, z * 0.1), ground: 'rock' },  // hangs lower inland (m grows inward)
  },
} }));
await engine.start();

const home = { x: 0, z: 0 };
engine.events.on('terrain:void', ({ who }) => {  // fell off: the game decides (the engine never respawns)
  if (who === engine.players.local.character) engine.players.local.character.placeAt(home);
});
```

Colors come from `terrain({ biomeColors })`: add `cliff` and `rock` (no color = neutral gray). The mask is pure like `height`, or a gray image. Without `bottom` the island is open underneath (cheapest when the camera never looks up). The side wall follows every bend of an `edge.round` top.

What the rest of the engine does off the outline:

- `engine.ground.height(x, z)` is `-Infinity`, `engine.ground.has(x, z)` is `false`, `engine.ground.slope` is 0, `engine.ground.type` is `'void'`.
  Check `has` before placing things: `engine.ground.snap` over the void warns once and leaves the object where it is, instead of writing an infinite y.
  Every place-it-here entry (`engine.content.spawn`, content props, pickups, npcs, `character.placeAt`) warns once per caller and keeps the caller's y (or 0), never `-Infinity` (a save would turn it into NaN). Camera starts, HUD anchors, grid tiles and shot paths fall back to y 0 / the last height silently.
- Characters walk off the rim and fall; pathfinding and spawn search treat the void as not walkable.
- Physics: the top and the walls collide (a rolling barrel stops at a wall, a ball falls off the edge); the underside does not.
- Vegetation never grows off the outline. `engine.terrain.edit` off it does nothing (returns `{ heights: 0, cells: 0 }`); near the rim it
  still digs, and painting works. The outline itself cannot be edited.
- The player and every moving rigid body that drops below `engine.terrain.voidY` get one `terrain:void { who, position }` per fall.
- Global water still draws at its level: a floating island usually turns water off (`water: false` above).

Limits:

- The cut follows cell edges, so detail finer than a cell (`chunkSize / resolution`, 4 m by default) is lost. Keep `edge.size` above a cell,
  or raise `resolution`.
- `shading: 'texture'`: the color map covers the top only (void pixels keep the color of the ground under them, so no seam shows at the rim, with alpha 0); sides and bottom use vertex colors or `side.material`.
- The mask is fixed at start; a game that wants the outline to change while playing builds that itself.

## 8. Drawing the ground and plants your own way: replace the picture, keep play
`terrain()` and `vegetation()` each install two modules: the data part (`engine.terrain`: heights, chunks, edits, collision;
`engine.vegetation`: species, placement, tree collision, felling) and the picture (`engine.gfx.terrain`, slot `'terrain-draw'`;
`engine.gfx.vegetation`, slot `'vegetation-draw'`). Collision, paths, `engine.ground.height`, `instanceAt` and saves read only the data, so a game that
replaces a picture keeps all of play. A picture listens to the data part's `view` hooks and never changes the data:
```js fragment
engine.use({ name: 'myGround', type: 'picture', provides: ['terrain-draw'], install(e, ctx) {
  const meshes = new Map();
  ctx.track(e.terrain.watch({
    add(c) { const m = buildMesh(c.data.pos, c.data.nor, c.data.col); m.position.set(c.cx * e.terrain.chunkSize, 0, c.cz * e.terrain.chunkSize); e.scene.add(m); meshes.set(c, m); },
    change(c) { refill(meshes.get(c), c.data); },  // terrain.edit rewrote the arrays, or a far chunk was built at another c.lod (the count can differ)
    remove(c) { e.scene.remove(meshes.get(c)); meshes.delete(c); },
    show(c, visible) { meshes.get(c).visible = visible; },
  }));
} }, { replaces: 'terrain-draw' });
// c.lod > 0: a far chunk at resolution / 2^lod. The skirts that hide its step to a finer neighbor are already in c.data (from c.data.skirt on):
// draw every vertex, or stop at c.data.skirt and stitch the borders yourself

```
Plants work the same way: a module with `provides: ['vegetation-draw']`, `{ replaces: 'vegetation-draw' }` and `e.vegetation.watch({ species, change, ring, show, drop, removed })` (hooks in `../api/vegetation.md`). In `change(c, name)`, `c.plants[name]` is `{ n, m (16 floats per plant, chunk-local), c (colors), ids }` and `c.hidden[name]` the felled slots; when it is gone, drop that mesh. `removed(name)` fires when `define(...).remove()` took a species away: free the geometry and materials you built for it.
`c.data` holds `pos`, `nor`, `col`, `uv`, and `tex: { data, size }` in texture mode; the vertices are the top surface (`top` counts it on an island chunk),
an island's side and bottom, then the skirts from `skirt` on; `solid` counts what collision reads. `engine.terrain.generator.buildChunk(cx, cz, keep, lod, skirtLod)`
returns the same arrays.
Only the material, not the meshes? `engine.gfx.terrain.material = material` swaps it on every loaded chunk in place (recipe 17).

## 9. A chunk that fails
A chunk job that throws (usually the game's `height` / `groundType` / placement rule at that spot) is tried 3 times, then the chunk stays empty
(no ground, no collision there): `terrain:chunkFailed` `{ cx, cz, error }` fires, the error `[terrain-chunk-failed]` names the chunk and the cause,
and `describe().perf.chunks.failed` counts it. Fix the rule, then `engine.terrain.retry()` sends every failed chunk again.

## 10. Triangle cut and bounds margin
```js
terrain({ diagonal: 'adaptive' })  // 'fixed' (default) | 'adaptive' | 'alternate'
```
`fixed` cuts every cell the same way. `adaptive` cuts along the diagonal with the smaller height difference, which removes
the zigzag ridges a fixed cut leaves on a slope; `alternate` flips every other cell (no directional bias on flat low-poly facets). `engine.ground.height`,
collision and vegetation heights follow the chosen cut, so nothing floats. It changes the walkable shape, so `recolor` does not take it.

`boundsPad: { up: 3, radius: 8 }` (meters, the defaults) is the margin of the chunk's bounding sphere: the center is raised by `up`, the radius grows
by `radius`. Raise it if a shader moves vertices far (wind on tall ground cover, a vertex-displacement patch) and chunks pop out at the screen edge.

## 11. Height from a grid or image
`sampleGrid(data, opts)` (`../api/tools.md`) turns numbers laid out on a regular grid into a function `(x, z) => value`;
`await engine.assets.gridFromImage(nameOrUrl, opts)` (`../api/assets.md`) reads such a grid from an image. Samples sit on the grid nodes, so
`width` samples span `width - 1` cells. The grid is just a field: height, moisture, a
ground-type weight, spawn density, a walkable mask, danger, travel cost.

`interp` is the picture between nodes, and none of them is the right one: `'nearest'` for terraces, blocky ground, tile masks and ids; `'linear'` (default) for most fields;
`'cubic'` for slopes without cell creases, which can overshoot beside a sharp step (`clamp: true` keeps it inside the four corner values).

```js fragment
const g = await engine.assets.gridFromImage('/maps/height16.png', { range: [-5, 60] });  // meters, 16-bit file
const heightAt = sampleGrid(g.data, { ...g, size: [512, 512], origin: [-256, -256], interp: 'cubic', clamp: true });
heightAt(10, 20);  // gameplay side: where to put a camp, a mine, a lighthouse
const wet = sampleGrid(moisture, { width: 32, height: 32, cellSize: 8 });  // a hand-made field: wetter ground grows reeds, rice, moss
const walk = sampleGrid(mask, { width: 64, height: 64, cellSize: 1, interp: 'nearest', outside: 0 });  // 0 / 1 per tile; off the map: not walkable
```
A terrain `height` function is recompiled in a worker and cannot capture `heightAt`, so the terrain reads the same image through its own
`heightmap` (bilinear, centered on `center`): `terrain({ heightmap: { ...g, size: [512, 512], min: -5, max: 60 } })` with `g` from `gridFromImage`
using the default `range` (it expects 0-1 values; `min`/`max` scale them). Use `sampleGrid` for everything outside the terrain module; when you need
a picture the terrain's bilinear read does not give (terraces: `nearest`), bake it into the data first or write the step in a `height` function.

## 12. Ground color and plants
```js
import { terrainPreset } from '@threedog/terrain-noise';
engine.use(terrain({ ...terrainPreset(), colors: { grass: 0x6a8a3a, rock: 0x777066 }, biomeColors: { meadow: ['grass'], cliff: ['rock'] } }));
engine.gfx.terrain.material.flatShading = true;  // the ground's picture is a plain three.js material
engine.gfx.terrain.recolor({ colors: { grass: 0xa8a050, rock: 0x777066 } });  // what the workers baked in, changed at run time
engine.gfx.terrain.material = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { patches: engine.gfx.terrain.patches });  // your own, effects kept
engine.gfx.vegetation.material = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { patches: engine.gfx.vegetation.patches });
```

For an AI that wants the ground or the plants to look a way the defaults do not. Each section lists the engine default; code that sets nothing
gets it. None of these settings moves a hill, a river or a species list. The order of work from a reference picture is in `26-judge-picture.md`; which ground picture to pick, the color map and what to do when the ground looks wrong are in `17-terrain-plants.md`; the sky and clouds in `18-sky-weather-water.md`.

## Ground color: `terrain({ colors, biomeColors, steep, variation })`
Terrain colors are baked by the (worker) generator: two colors blended by a noise, a small brightness grain, and an optional layer of large patches.
`colors` names the colors, `biomeColors` gives each ground type one or two of those names, `steep` overrides them on slopes. A ground type with no
color is neutral gray. The `variation` defaults are shown (plain data, so it travels to the workers; unknown keys throw):
```js fragment
terrain({ colors: { ... }, biomeColors: { ... },
  variation: {
    blend:   { size: 33, strength: 1 },  // wavelength in m of the two-color noise; strength > 1 = harder contrast, < 1 = flatter
    jitter:  { size: 0.33, min: 0.92, range: 0.12 },  // grain cell in m; darkest multiplier; how much brighter it can get (0 range = no grain)
    patches: { size: 90, strength: 0.15, levels: 0, tint: 0xb59a5a },  // optional (example values): a second, large layer of color blocks
  } })
```
`patches` is off unless given. It is a noise much larger than `blend`; `levels: 4` snaps it to 4 flat steps (hard-edged color blocks instead of a
soft blend); without `tint` it lightens and darkens the ground, with `tint` it pulls the color towards the tint where the noise is high. Vertex colors
interpolate across a chunk cell (4 m at the default resolution), so blocks smaller than that blur; for crisp blocks use `shading: 'texture'`
(recipe 17) or a texture (next).

### Changing it at run time: `engine.gfx.terrain.recolor`
```js fragment
engine.gfx.terrain.recolor({ colors, biomeColors, steep, variation, shading, normals });  // every chunk is rebuilt; edits stay, collision does not change
engine.gfx.terrain.recolor({ detail: { noise: 'paper', strength: 0.2 } });  // only the material: no chunk is rebuilt
```
Each value is given whole, not merged, and `null` takes it out (`shading: null` goes back to what `terrain({...})` was given). Keys left out stay.
`recolor` throws under a picture that replaced `'terrain-draw'`, which draws the ground its own way.

### Your own ground material
`engine.gfx.terrain.material` is what every chunk draws with: a plain three.js material, neutral gray with vertex colors until you change it. Write to it, or
assign your own to draw it directly on all loaded chunks. Set `engine.gfx.terrain.material = null` to restore the initial material without regenerating terrain.
With `terrain({ material })`, cloud shadows, season tint and detail go on a private clone. Edit the active material through the getter.
With `terrain({ material, effects: false })`, chunks borrow your original unmodified. A factory `(engine) => Material` transfers its result to terrain.
To keep these effects on a later replacement use `engine.gfx.terrain.patches` and reapply after `recolor({ detail })`.

Chunk geometry has `position`, `normal`, `color` and `uv = world xz / chunk size`, continuous across chunk borders, so a repeating texture is seamless whatever chunk it lands in. `texture.repeat.set(8, 8)` = 8 tiles per chunk. Without
UVs (steep sides stretch a top-down map), project from the world position in a patch instead (TSL `positionWorld`):
```js fragment
engine.gfx.terrain.material = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { clouds: false, patches: [{
  name: 'triplanar', slot: 'color', cacheKey: 'tri',   // groundTexture: repeat wrapping
  tsl: ({ color, tsl: T }) => {
    const w = T.positionWorld, n = T.abs(T.normalWorld), nn = n.div(n.x.add(n.y).add(n.z));
    const sample = uv => T.texture(groundTexture, uv.mul(0.1)).rgb;
    return T.vec4(color.rgb.mul(sample(w.zy).mul(nn.x).add(sample(w.xz).mul(nn.y)).add(sample(w.xy).mul(nn.z))), color.a);
  } }] });
```

### Detail layer
The lighter alternative, with no material of your own: `terrain({ detail })`, or `engine.gfx.terrain.recolor({ detail })` at run time. It takes
`noise: 'grain' | 'paper' | 'stroke' | 'dabs'`, or `texture: 'name'`, and `scale`, `strength`, `fade` ... (keys in recipe 22). `engine.gfx.terrain.uniforms` are its `{ value }` objects, written directly and live:
`engine.gfx.terrain.uniforms.uDetailStrength.value = 0.2`.

## Plants and wind
`vegetation.define` works any time after `engine.use`. A species named by a model (`model: 'oak'`) appears when its promise settles, so `vegetation.list()` right after does not show it yet. To keep plants off a road or yard, give the species a `densityMap: (x, z) => 0..1` or a ground type its `biomes` leave out. Options: `../api/vegetation.md`; `castShadow` defaults to not `nearOnly`.
```js fragment
engine.vegetation.define('oak', { model: await engine.assets.model('oak'), wind: 0.02 });  // per species: its own material, wind, fade
engine.vegetation.define('fern', { geometry, material: new THREE.MeshLambertMaterial({ vertexColors: true }), wind: 0.08 });
engine.gfx.vegetation.material = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { patches: engine.gfx.vegetation.patches });  // the shared default
engine.gfx.uniforms.uWindAmp.value = 0.5; engine.gfx.uniforms.uWindFreq.value = 2;  // how hard and how fast: plain signals, live (uWindAmp 0 = plants stand still)
```
`engine.gfx.vegetation.material` (species with no material or model of their own) is drawn as given, planted ones too: hand it `engine.gfx.vegetation.patches`
to keep the season tint, sway and `color()` code; `null` restores the default. A species' own amplitude and near fade need `define(name, { material })`,
which gets wind, cloud shadows, season tint and the fade unless `effects: false`; its live material is `engine.gfx.vegetation.kind(name).material`.

Placement, rings and instancing stay (the whole picture is replaceable: section 6). Three picture entries:
- **Sway shape**: built in, two sines with a phase from each plant's origin, weighted by height, leaning with wind strength. `engine.gfx.vegetation.setSway({ tsl })` replaces it (below).
- **Color**: `engine.gfx.vegetation.setColor({ tsl })` puts code in the `color` slot of every species, live.
- **Season tint**: `engine.gfx.sky.seasonTints = { mode: 'multiply' | 'mix', strength, autumn: { foliage: 0xffb070, ground: 0xc8a060 } }`, plain data read every frame, blended to the next season over the last fifth of a season. `'multiply'` (default) multiplies the surface; `'mix'` moves it `strength` (default 0.5) of the way to the color, so orange on green leaves stays orange instead of turning muddy.

```js
engine.gfx.vegetation.setSway({ uniforms: { uSteps: 3 },  // stepped sway: plants snap between 3 poses instead of a smooth sine
  tsl: ({ position, fx, uniforms, tsl: T }) => {
    const ip = fx.objectOrigin(), phase = fx.time.mul(fx.windFreq).add(ip.x.mul(0.3)).add(ip.z.mul(0.2));
    const s = T.floor(T.sin(phase).mul(uniforms.uSteps)).div(uniforms.uSteps);
    return position.add(T.vec3(s.mul(T.max(position.y, 0)).mul(fx.windAmp).mul(fx.wind), 0, 0));
  } });
```
The `tsl` function receives `position` (the vertex, object space) and `fx` (`fx.objectOrigin()` is this plant's origin, so each plant has its own phase; `fx.time`, `fx.wind` (weather), `fx.windFreq`, `fx.windAmp` are the signals). It applies to every material made by
`vegetation.define` whose `wind` is a number, planted ones too, and the shadow sways with it. A missing function throws with the signature.
`setSway(null)` restores the built-in sway. A shared material the game set keeps what it was built with: apply the new `engine.gfx.vegetation.patches` to it. In code: `applyEffects(mat, { wind: { amplitude: 0.03, tsl, uniforms } })`. `sway()` is the world default; a species' own `define(name, { wind: { amplitude, tsl, uniforms } })` wins over it.

Grass costs vertex count and fill, not sway: lower `rule.perChunk` or `maxRing`, or use `nearOnly`. No blade-shape setting: give `vegetation.define` your own `geometry` or `model`.

### Far trees as cards: `impostor`
`define('pine', { model, impostor: true })` (or `{ views, size }`, default 8 x 128 px), instead of `lodGeometry`: beyond `lodDistance` each plant is a camera-facing card baked from its own model and materials, lit through baked normals, one draw per species. No shadow or sway there. WebGPU only (WebGL draws the mesh and warns).

### Levels of detail by distance: `lodDistance`, `lodBand`
Each plant takes its level (the mesh, or its `lodGeometry` / impostor card) from its own distance to the camera, not from the chunk it stands in, so a row of trees never changes together and the switch line is not a chunk edge. `lodDistance` is the metres where it switches (default 1.5 chunks), on the default 50° lens: a zoomed-in camera moves the switch and the band out by its zoom, the same size-on-screen measure as `assets.lod` and hlod; across `lodBand` metres around it (default a third of `lodDistance`) the two levels trade pixels by screen-space dither: a pixel shows exactly one of them, so there is no blending, sorting or transparent pass. The choice depends on the camera position and nothing else (no timer), so the picture is the same at 30 and at 144 fps. The mesh casts the shadows of a chunk while any of its plants is near enough to show it; cards cast none. `lodBand: 0` is a hard edge at `lodDistance`. Every view (a probe, a reflection, a second camera) keeps the level the main camera (`engine.camera`) chose, so a plant never vanishes in one of them. A game's own shared `engine.gfx.vegetation.material` gets the dither patch added in place by `define` when the species has a far level (one material and one program serve all, and the game's later edits of it keep reaching every species); a species with `effects: false` gets it on a copy of its material, never on the game's own.
Known limits: the shadow passes and the AO prepass draw with their own materials and do not carry the dither, so the AO prepass sees both levels of a plant inside the band (a little extra occlusion there) and shadows follow the chunk's level, not the plant's; a program with a discard costs early-z on some GPUs, also for plants outside the band (not measured yet).

### Near-only plants fade out by distance
Any `nearOnly` species (grass, flowers, pebbles, debris ...) is placed per chunk ring (`maxRing`), whose edge would show as a line. Instances shrink toward their base over a band ending at `maxRing x chunk size` from the player (start at 65%), so nothing pops. Tune with `fade: { start: 20, end: 45 }` (metres), or `fade: false` for a hard edge (e.g. hidden in fog anyway). It is part of the species' own material (no extra draw call), keeps sway and shadows in step, and is skipped when `effects: false`. A larger `maxRing`, fog, or a ground color near the base color also hide the edge.

## 14. Procedural flora: trees, shrubs, foliage and boulders (@threedog/flora)
`@threedog/flora` (in-repo workspace; external install: `npm i @threedog/flora`) wraps `@dgreenheck/ez-tree` and pure-code foliage/boulder generators with optional `bakeVertexAO` and wind vertex weights, ready for `engine.assets.manifest`, `engine.vegetation.define`, and `bake.js`.

- Exports: `createTree`, `listTreePresets`, `createBush`, `createGrassClump`, `createFlower`, `createRock`, `disposeFlora`.
```js fragment
import { createTree, createBush, createGrassClump, createFlower, createRock } from '@threedog/flora';

engine.assets.manifest({ name: 'flora', models: {
  oak: () => createTree({ preset: 'Oak Medium', seed: 42, procedural: true, ao: true }),
  bush: () => createBush({ seed: 7, radius: 0.9, ao: true }),
  grass: () => createGrassClump({ seed: 11, blades: 14, height: 0.55 }),
  flower: () => createFlower({ seed: 19, petalColor: 0xf4c842 }),
  rock: () => createRock({ seed: 3, radius: 1.1, mossAmount: 0.35, ao: true }),
} });
engine.vegetation.define('oak', { model: 'oak', wind: 0.02, impostor: true, rule: { perChunk: 6, collider: 0.4 } });
engine.vegetation.define('grass', { model: 'grass', nearOnly: true, wind: 0.08, rule: { perChunk: 450 } });
```

## Parts you can use alone
**When it does not fit:** the ground is one height per (x, z) with Y up and there is no built-in round planet or spherical ground; vegetation plants on that ground. On other ground (a round planet) place your own `InstancedMesh` and reuse these; none reads the ground.

- Ground (not a height field): a planet keeps its own mesh and its own up in `picture/` and game code; `engine.ground.height` answers only for the (x, z) height field. Height from an array or image: `sampleGrid` (§11), called with your own map coordinates (longitude, latitude).
- Camera: recipe 07, passes: recipe 21, each "Parts you can use alone".
- Wind: `wind(positionGeometry, objectOrigin(), amplitude)` from `threedog/tsl` (recipe 22); object space, so a tree turned to any up sways along its trunk (turned instances: `instanceOffset()`).
- Vertex AO on a code-built tree or rock: `bakeVertexAO(geometry)` (`THREE.md` "Code-built models").
- Building without a stall, quality steps: recipe 27 "Parts you can use alone".
- Felling (`engine.vegetation.cut`, `regrow`) and impostor cards (`vegetation.define(name, { impostor })`) work only on plants vegetation placed; far cards of your own are hand-made on purpose (`// hint-off(impostor)`).

## 13. The ground up close: options, crisp color borders, normals, diagnosis
Not a standard recipe. Several pictures are right for different games, and none is the default. **Decide from the reference images first**: is the
ground flat color shapes, a painted surface, a photographic texture, or a few lit polygons? Then pick a row. If the ground already looks wrong,
jump to the symptoms.

## Approaches (pick by the picture you want)
| Picture | How |
|---|---|
| Flat color blocks, no detail (minimal, flat illustration; on purpose) | `shading: 'flat'` or `'smooth'`, `colors` / `biomeColors`, no `detail`; a few `variation.patches` with `levels` |
| Color map + detail layer + near grass (soft variation, crisp borders) | `terrain({ shading: 'texture', colorResolution, detail })`, grass with `vegetation.define(name, { nearOnly: true })` |
| Tiling or triplanar textures (your own painted, photographed or generated images) | your own material with `map` and `texture.repeat` through `terrain({ material })`, or `detail: { texture: 'name' }` (`projection: 'triplanar'` on slopes and rocks) |
| Vertex color + simple lighting | vertex colors from `colors` and `variation.jitter`, `terrain({ material })` with a `MeshLambertMaterial`; detail optional |
| Your own shader or plain three.js | `terrain({ material })`, or recipe 04 section 8 (what you give up) |

Detail noises (recipe 22): `grain` fine speckle, `paper` fibres, `stroke` directional streaks (stretched on purpose), `dabs` soft oval dabs with
no direction. `fade` (on by default) removes the detail where its pattern is smaller than a pixel. On any
other material: `applyEffects(mat, { detail })`, with `detail: { noise | texture, ... }` (keys in recipe 22).

`variation`, `recolor` and your own material are in recipe 17; terrain basics, the triangle cut and heights from a grid in recipe 17.

## Crisp borders: `shading: 'texture'`
With `shading: 'smooth'` or `'flat'` color is computed per grid point (or triangle) and blended: at the default `resolution: 16` on a 64 m chunk that is one sample per 4 m, so a border between ground types runs only along triangle edges. Raising `resolution` costs triangles, collision and edit granularity. `shading: 'texture'` computes color per pixel into a per-chunk image and leaves the mesh coarse.

```js
engine.use(terrain({
  shading: 'texture', colorResolution: 192, resolution: 16,
  height: (x, z) => 0,
  // the border is a curve; the ground type is evaluated per pixel
  groundType: (x, z) => z > 32 + 14 * Math.sin(x * 0.09) ? 'grass' : 'sand',
  colors: { grass: 0x5a8a3a, sand: 0xd8c690 }, biomeColors: { grass: ['grass'], sand: ['sand'] },
}));
```
With a preset the same switch gives crisp banks without more triangles: `terrain({ ...terrainPreset(), shading: 'texture' })`.

- A worker computes a `(colorResolution + 2)^2` RGBA image per chunk with the same rules as the vertex colors (`groundType`, `biomeColors`, `steep`, `variation`, painted cells).
  The `+ 2` is a 1 pixel border from world coordinates, so neighbors match at the seam.
- Vertex colors are plain white in this mode. The material samples the image by world xz, so `uv`
  stays free for your own textures. The map goes on before the vertex colors, so every patch after it sees the mapped color: a `mode: 'mix'` season tint (recipe 17) tints the textured top like the side walls.
- Each chunk gets its own clone of the terrain material (same patches, one compiled
  program), so a property you write on the material object after chunks exist does not reach loaded chunks. Assign a material instead (`engine.gfx.terrain.material = m`, which remounts every chunk), or pass it through `terrain({ material })`.
- Painted cells (`terrain.edit(..., { paint })`) keep their whole-cell color; the image of every chunk touched by an edit is re-uploaded in place.
- Independent of `resolution`: `resolution` still sets mesh, collision and edit granularity, `colorResolution` only the color detail
  (64 m chunk: 128 = 0.5 m per pixel, 256 = 0.25 m). `recolor` cannot change `colorResolution`.

Cost: worker time per chunk is mostly your `groundType` called once per pixel, several times smooth at 128; 64 costs a quarter, 256 four times. Memory is `(colorResolution + 2)^2 x 4` bytes per chunk plus mipmaps (about 90 KB at 128, 23 KB at 64); the first frames pay one shader compile and the uploads. At the `low` level of `gfx.terrain` the default drops to 64 unless `colorResolution` is set; to skip the color map there: `shading: engine.gfx.quality.get('terrain') === 'low' ? 'smooth' : 'texture'`, read once at `terrain({})`.

`variation` shapes *what* color a point gets; `shading` decides *where* it is evaluated. In vertex modes every variation is limited to cell size; in
texture mode it is sampled per pixel, so `patches: { size: 20, levels: 4 }` gives hard-edged color blocks, and a `jitter.size` below the pixel size
(0.5 m at `colorResolution: 128`) comes out as one grain per pixel, coarser than asked.

## Lighting normals: `normals` and `normalFn`
- `shading: 'smooth'` lights with one normal per grid point, `'flat'` one per triangle. In texture mode choose: `normals: 'smooth'` (default) or
  `'flat'` (faceted light, fine color: a low-poly shape with crisp borders).
- `normalFn(i, j, h, cell) => [nx, ny, nz]` replaces the smooth normal at grid point `(i, j)`; `h(i, j)` reads a grid-point height, `cell` is the
  spacing in meters. Pure like `height` / `groundType`. The engine normalizes the result. Default: central difference of the four neighbors.
```js
terrain({ normalFn: (i, j, h, cell) => [(h(i - 1, j) - h(i + 1, j)) / cell, 4, (h(i, j - 1) - h(i, j + 1)) / cell] })  // gentler lighting on slopes
```
`normals` and `normalFn` change light only, never height or collision. `engine.gfx.terrain.recolor({ normals: 'flat' })` changes it at run time (rebuilds the chunks).

## Symptom, causes, options
**Brushed metal at grazing angles.** Cause: `stroke` stretches one axis (`stretch` 6) and `world` projection looks straight down, so a flat
ground seen at a low angle shows the stretch as long streaks. Options: `noise: 'dabs'` or `'grain'` (no stretch); `stretch: 1`; a smaller
`strength`; `projection: 'triplanar'` only on slopes; no detail at all if the reference is flat.

**Slopes show terraces or creases.** Causes: heights from sparse data with linear (bilinear) interpolation show the data grid as kinks along
its cell lines (`terrain({ heightmap })` always reads its image bilinearly; `sampleGrid` defaults to `interp: 'linear'`); a coarse mesh
`resolution` (16 per 64 m chunk = one height every 4 m); `shading: 'flat'`, which lights each triangle on its own so every facet shows.
Options, any: more height samples or smoothed data; `sampleGrid(..., { interp: 'cubic' })` for smooth heights outside the terrain module (section 9); a finer `resolution` (more triangles, collision and edit cells); `shading: 'smooth'`, or `normals: 'smooth'` with `shading: 'texture'`; `diagonal: 'adaptive'` against zigzag ridges; or noise in the `height` function (`n.fbm`) instead of a sparse table. Terraces may be the look you want: `interp: 'nearest'`, or a stepped `height`.

**Blurry up close.** Cause: the color map is `colorResolution + 2` pixels per 64 m chunk side; 128 is 0.5 m per pixel, which is soft when the
camera is within a few meters. It does not depend on the mesh `resolution`. Options: `colorResolution: 256` (four times the memory and worker time); a detail layer on top (per screen pixel, stays sharp); near grass; or a texture for the fine part.

**One flat green.** Cause: not resolution. Color comes from `colors` / `biomeColors` per ground type (`groundType`), `variation.blend`
(wavelength and `strength` of the two-color noise) and `steep`. One color with no `biomeColors` and a flat blend is one green. Options: two
colors in `biomeColors` for the type; a higher `blend.strength`; `variation.patches` with a `tint`; more ground types.

**Dark blotches.** Cause: usually cloud shadows (`engine.gfx.uniforms.uCloudShadow.value` above 0): they drift with `uCloudShadowSpeed`. Set `uCloudShadow` to 0 to test; if they vanish, lower it or change `uCloudShadowScale`. Blotches that never move are `variation.patches` or a strong `detail`.

**Shimmer far away.** Cause: a pattern smaller than a pixel aliases. `detail.fade` (default) fades it out; `fade: false` keeps it. A `variation.jitter.size` below a
pixel shimmers the same way; use a few meters, or `shading: 'texture'` (mipmapped).
