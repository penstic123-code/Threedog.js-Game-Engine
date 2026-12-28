# Blender levels and the art route

> **Covers:** levels and models from Blender: naming conventions, compression, plants on a level; from Blender to a GLB in the game: export, check, compress, use, troubleshoot.
> **Use when:** the map is built in a modeling tool. Or: art made in Blender.
> **Shortest:** `engine.use(level({ url: '/models/town.glb' }))`. Or: `threedog assets check art/models/town.glb`.
> **Sections:** 1 Place things in Blender by naming · 2 Compression · 3 Putting it in the game (main.js) · 4 Grass and trees on a level · 5 Verify · 6 A level and a terrain together · 7 Blender to game (GLB) route · 8 In Blender · 9 Export glTF / GLB · 10 Check, then compress · 11 Use it · 12 The GLB's own materials · 13 Smallest copyable flow · 14 Troubleshooting

## 1. Place things in Blender by naming convention (the level module recognizes names)
| Purpose | How to name it |
|---|---|
| Walkable ground | Object name contains `ground` `floor` `road` `terrain` `stair(s)` `ramp`, or custom property `walkable = true` (if there are none, every mesh counts as walkable); ground type = custom property `groundType`, otherwise the material name |
| Walls / obstacles | `col_xxx`: a hidden collision box that only blocks the player (hidden automatically after loading); or custom property `collider = true` (a visible object that also blocks); custom property `layer` (text): characters with it in `passes` walk through (recipe 14) |
| Spawn point | Empty object `spawn` (or `spawn_2`...) |
| NPC position | Empty object `npc_shopkeeper` |
| Trigger zone | Empty object `trigger_door`; the custom properties `shape` (cylinder/sphere/box), `radius`, `height`, `size`, `once`, `cooldown`, `occupancy` become trigger zone parameters (also `size`, `once`, `cooldown`) of the record `<level>/trigger_door` |
| Other markers | Empty object `marker_chest`; all custom properties go into `userData` unchanged |
| Things a save must know (a door that opens, a rock that can be removed) | Custom property `template = 'door'` (an instance of a content template; its other custom properties fill the template's state) or `id = true` (the node itself is the model). The node becomes a world record with id `<level file name>/<node name>` (`town/door_front`), saved as a diff (needs `world()` installed, and `content()` for `template`); untagged meshes stay static scenery (recipe 04 §9) |

Export glTF/GLB (tick "Custom Properties") into `art/models/` (create it if missing), or place `.blend` sources in `art/blender/` and run `threedog assets build-blender` for incremental headless batch export into `art/models/<name>.glb`.
Other offline modeling tools share this same folder and naming contract: e.g. declarative hard-surface sources in `art/sculta/*.sculta` export to `art/models/<name>.glb` via the optional external CLI wrapper `threedog assets build-sculta` (dev-only subprocess; missing installs print guidance and do not block engine builds).
For enclosed solid buildings, model real wall thickness and set `shadowSide = THREE.FrontSide` on wall materials to prevent directional shadow leaks; keep interactive parts (doors, drawers, switches) as separate nodes or files, and use few materials on static props meant for `engine.gfx.batching`.

## 2. Compression
`npm run assets -- optimize` compresses to `public/optimized/<same name>.glb` (Meshopt geometry + KTX2 textures, recipe 19 section 3) and points `assets.js` at the results (`/optimized/<name>.glb`). Object names and
hierarchy are kept; faces are not reduced. Only changed files are processed; `-- --force` redoes everything.

## 3. Putting it in the game (main.js)
This example adopts the RPG player and content systems; displaying a model alone does not require them. For Native file loading, see [recipe 20](20-models-assets.md#native-file-models).
```js fragment
import { level, world, colliders, followRig, hlod } from 'threedog';
import { characters, interactions, dialogue, triggers, content } from '@threedog/kits/rpg';
import { presets } from '@threedog/kits/presets';
engine.use(level({ url: '/models/town.glb' }), world(), colliders(), characters(), interactions({ ...presets.interactions.nearest }), dialogue(), triggers(), content(), hlod());
engine.cameras.add(followRig());
engine.events.once('level:loaded', () => {  // once: level:loaded fires again on every level change
  engine.players.add({ body: { ...presets.player.thirdPerson, spawn: engine.level.spawn } });
  engine.content.load(data);  // a place in content can be a marker name directly: { place: 'npc_shopkeeper' }
});
engine.start();
```
- Trigger zone data: every `trigger_<tag>` marker is a zone already (`trigger:enter` carries `tag`); effects: `{ door: { fromLevel: true, onEnter: { toast: 'Welcome' } } }` in `<game>/content/triggers.js` (tag = the name after `trigger_`).
- Content validation (`npm run check`) reads the level `.glb` files in `art/models/` and `public/models/` (needs `@gltf-transform/cli`): marker names in content need no `content/places.js` entry; a `fromLevel` trigger zone must have a
  `trigger_<tag>` node, and a node's `template` must exist in `content/templates.js`. Without a readable `.glb`, validation
  skips `fromLevel` and GAMEMAP says the markers cannot be read statically; `level.js` is only for code-built levels.
- `npm run assets -- check` prints what the level will find in each model (spawns, colliders, triggers, template nodes, duplicate ids) plus
  material / color-space suspicions; `-- --json` gives the same as data.
- On a level change the old level's trigger zones are off with the rest of its records; NPCs, pickups and props placed by marker only lose their model (data stays) and are rebuilt on return; picked-up / deleted things stay gone.
- Get a marker in code: `engine.level.marker('marker_chest')?.position`, `engine.level.markersWith('npc_')`.
- Many buildings: install `hlod()`, which merges distant ones into a few meshes. For a navmesh see `14-nav.md`.
- A single model (not a level): `engine.assets.manifest({ models: { house: '/models/house.glb' } })`,
  `const h = await engine.assets.model('house', { static: true })` (static: registers it for rays).
- For models with skeletal animation see `08-animation.md`.

## 4. Grass and trees on a level
Without `terrain()`, `vegetation()` grows on its own chunks over whatever provides the ground: the level, a code-built ground (`engine.ground.set`), or
the flat default. Rules read `engine.ground.height / slope / groundType`, so pick the level's surfaces by ground type (a mesh's `groundType` custom
property, else its material name) with `rule.biomes`, and limit the scatter with `area`:
```js fragment
engine.use(level({ url: '/models/town.glb' }), vegetation({ area: { min: [-80, -80], max: [80, 80] }, viewDistance: 85 }), colliders());
engine.vegetation.define('grass', { geometry: grassGeo, nearOnly: true, rule: { perChunk: 500, biomes: { lawn: 1 } } });
engine.vegetation.define('tree', { model: oak, rule: { perChunk: 6, biomes: { lawn: 0.6, park: 1 }, maxSlope: 0.4, collider: 0.4 } });
```
Chunks stream around `engine.stream` sources and stay one InstancedMesh per species per chunk (LOD, shadows and felling work as on terrain:
`instanceAt` / `cut`, saved). Collision and path planning see the trees through `engine.ground.forEachCollider`; a new level or `setGround`
re-places them; after changing a ground function behind the same provider call `engine.vegetation.rebuild()`. Heights are unlimited unless the rule
sets `minHeight / maxHeight`. Content `vegetation` works the same way. With `terrain()` installed, `vegetation()` takes no options (density and view
distance are terrain options). Rapier (`rigid()`) bodies collide with them too (cylinders from `engine.ground.forEachCollider`, as tall as the species' `rule.colliderHeight`, gone when felled).

Where a species grows is decided in the same `define()` call, with up to three parts (on a level, a code-built ground or terrain alike):
```js fragment
// rule: random scatter per chunk (above). positions: the game's own spots instead, [x, z] or [x, z, scale, yaw], planted at the ground height
engine.vegetation.define('hedge', { model: hedge, positions: hedgeSpots /* [[x, z], ...] from your level data */, rule: { collider: 0.5 } });
// densityMap: thins the rule's or the positions' result, 0..1 per spot -- a function of game data, or a gray image with the heightmap keys
engine.vegetation.define('weeds', { geometry: weedGeo, rule: { perChunk: 300 }, densityMap: (x, z) => farm.neglect(x, z) });
engine.vegetation.define('flowers', { geometry: flowerGeo, rule: { perChunk: 200 }, densityMap: { url: '/maps/flowers.png', size: [256, 256] } });
```
With `positions`, the rule keeps only what shapes an instance (`scale`, `stretch`, `sink`, `tints`, `tintJitter`, `collider`); the scatter filters
are refused. The id of a listed plant is its index in the list. After what a density function reads changes, call `engine.vegetation.rebuild()`.
A game that wants every instance under its own code still builds a plain `THREE.InstancedMesh` and adds it to the scene.

## 5. Verify
- `npm run assets -- optimize` prints each file's size before and after compression (`-- --dry` only estimates); a browser 404 appears in `.threedog/errors.log` (asset load failure).
- `describe()`: `ready` is true and `loading` is empty; the player's coordinates are at the spawn point; `nearby` contains trigger zones
  (`kind: 'trigger'`) and NPCs.
  Text version: `npm run shot -- /your-page.html --describe-only`.
- Collision: `engine.colliders.walkable({ x, z })` is false inside a col_ box; ground: `engine.ground.height(x, z)` equals the step / floor height.

## 6. A level and a terrain together
Each takes the ground slot on its own, so installing both is refused. `compositeGround` holds the slot and asks one of them per point:
```js fragment
engine.use(terrain({ part: true }), level({ scene: town, part: true }),
  compositeGround({ parts: [{ of: 'level', region: (x, z) => x >= -30 && x <= 34 && Math.abs(z) <= 20, priority: 1 }, { of: 'terrain' }] }));
```
- `region` is omitted (everywhere), `(x, z) => boolean`, or `{ volume }`, the same `{ contains({ x, y, z }) }` water and trigger zones take (asked at `y` 0). Higher `priority` wins where regions overlap.
- A region has no height: everything above and below a point belongs to one part. A cellar under a hillside goes in the level, and the level's mesh carries the ground over it too.
- The navmesh is built from the level parts only. Outside them paths use A*.
- Physics follows the regions: `rigid` gets terrain triangles only where the terrain answers, so a hill under a level's region is not solid. It is still drawn; lower it there or keep it out of sight.
- Water over a room: a character, `describe()` and floating bodies ask `ground.water` at their own height, so `ground.addWater({ query })` returning `null` below a lake's bed leaves the room under it dry. A plain `radius` or `halfWidth` body has no bottom and counts at every height.

## 7. Blender to game (GLB) route
Code-built geometry (`models.js`, recipe 20) is good for blockout, props and variations, but it cannot reach the finish of hand-made art: painted
textures, baked shadows, sculpted edges. That finish comes from Blender. This page is the whole path, in order. The level naming rules live in
`19-level-blender.md`; they are not repeated here.

## 8. In Blender: export art to glb
1. **Model** at real scale (1 unit = 1 meter), origin at the object's base. Apply scale and rotation (Ctrl+A).
2. **UV unwrap** every textured mesh. A mesh with a texture but no UV set shows one flat pixel (`assets check` warns `texture-without-uv`).
3. **Bake** the picture into textures: base color (the paint), optional AO, optional baked light. One image per material keeps draw calls low;
   one shared atlas for many small props is cheaper still. Keep textures at 2048 or less (`assets check` warns above that).
4. **Name things**: objects, materials and (for animated models) actions. Names survive export and compression, and the engine reads them
   (`spawn`, `col_xxx`, `trigger_xxx`, `template`, `id`; ground type from the material name, see recipe 19).

## 9. Export glTF / GLB
File > Export > glTF 2.0, into `art/models/` of the game:
| Setting | Value | Why |
|---|---|---|
| Format | glTF Binary (.glb) | one file; `.gltf` plus loose files also works |
| Include > Custom Properties | on | `template`, `id`, `groundType`, `shape`... reach `userData` only this way |
| Transform > +Y Up | on | three.js is Y-up; the exporter converts from Blender's Z-up |
| Mesh > Apply Modifiers | on | the game gets the shape you see |
| Mesh > UVs, Normals, Vertex Colors | on if used | missing data cannot be added later |
| Material > Images | Automatic (embedded in the .glb) | `threedog assets optimize` recompresses them anyway |
| Animation > Actions / NLA tracks | on for animated models | each action becomes one clip; name it as the game will (`Idle`, `Walk`, `Slash`) |
| Limit to > Visible Objects | off for levels | hidden `col_` boxes must be exported |

Do not join meshes or decimate a level: node names are its interface.

## 10. Check, then compress
```
threedog assets check art/models/town.glb   # inspect only: spawns, col_ colliders, trigger_ zones, template / id nodes, material suspicions
threedog assets optimize                             # compress art/models/*.glb into public/optimized/ (add -w my-game for a game)
```
`assets check` also lists materials, textures with the color space three gives them (by slot), normal maps, clips, `col_` colliders and template / id nodes.
After loading, `engine.assets.report('hero')` (pass a copy from `model()` to check what the game shows) lists the same from the scene and
flags what the file has but the scene lost: `normal-map-lost`, `material-replaced` (your code took over), `clip-lost`, `clip-unmapped` (an animation
state names a clip the file lacks), `node-lost`, and wrong color spaces. The engine never recomputes normals or drops a normal map on a GLB; only code
that swaps materials as in section 5 does.
Swapping an export for a new one: `threedog assets check new.glb --against old.glb` lists what the old file had and the new one lacks (errors: `col_`
colliders, template / id nodes, spawn / trigger_ / npc_ / marker_ points; warnings: clips, materials, points moved over 0.5 m, a bounding box that changed over 15%).
`assets check` exits 1 on errors (`--strict`: on warnings too; `--json` for tools). It changes no file.
`assets` keeps names, hierarchy and materials and only compresses:
| Step | What it does | When it matters |
|---|---|---|
| Meshopt | compresses geometry; the decoder ships with the engine | always on; smaller download, no visual change |
| KTX2 | textures stay compressed on the GPU too, and the download shrinks | always on for a model with textures; if no encoder runs (`assets optimize` in `../COMMANDS.md`), that model fails, the command says why, and the game's `assets.js` stays as it was |

It needs `@gltf-transform/cli` (`npm i -D @gltf-transform/cli`); its current release pulls a `glob`/`minimatch` that `npm audit` flags (moderate, build time only), so add `"overrides": { "@donmccurdy/caporal": { "glob": "^14.0.4" } }` to your package.json. `--force` redoes unchanged files too.

### The same shot again, before and after
Declare fixed views once as points of `shots.json`: `{ "name": "gate", "cam": "10,4,12,0,1,0,50" }` (in code `engine.dev.pose({ position: [10, 4, 12], target: [0, 1, 0], fov: 50 })` does the same and returns a handle). Then
`npm run shot -- -w my-game --point gate --keep` takes the picture from there in any game. After a change, `npm run shot -- -w my-game --cam 10,4,12,0,1,0,50 --compare .threedog/shots/<before>.png` prints both file names, one pixel-diff
number (0 = identical) and the brightness / saturation / contrast / detail differences. A pose adds a camera (`shotRig`, priority 1000) until the handle `dev.pose()` returns is removed; a cutscene that held it before gets it back.
`describe render` also shows the renderer output color space and warns when it is not srgb; `assets.report` flags color maps that are not srgb and data maps that are.

### Looking at one part of the render
`engine.dev.viewMode('albedo')` shows only the base color and texture (unlit), `'lighting'` plain white clay under the scene lights, `'shadow'` the same with
ambient and hemisphere light hidden so shadows read black, `'normals'` the normals as color (a normal map shows here); `'off'` restores everything.
A view is temporary and owner-scoped (`{ owner }`; another owner needs `force: true` to clear it), never saved, and `describe().render` / `describe render`
start with a DEBUG VIEW line while one is on, so a screenshot of clay is not taken for the real picture. Meshes added after the call are not covered: call it again. One model or material alone, per channel: recipe 20 "Look-dev".

## 11. Use it
Register the compressed file in the asset pack and refer to it by name everywhere else:
```js
engine.assets.manifest({ name: 'town-art', models: {
  well: '/models/well.glb',
  hero: { url: '/models/hero.glb', critical: true, animation: { states: { attack: { clip: 'Slash', loop: false } } } },
} });
// content/templates.js:  well: { model: 'well', collide: 'circle' }      (recipe 04)
// content/props.js:      { template: 'well', id: 'well-square', place: 'square', x: 4, z: -2 }
// or in code:            engine.add(await engine.assets.model('well', { static: true }));
```
A whole level is `level({ url: '/models/town.glb' })` (recipe 19). Animation clips and their mapping to game actions: `08-animation.md`.

## 12. The GLB's own materials
**The GLB keeps its own materials.** The engine loads them as they are (textures, colors, roughness) and does not swap them;
that is what lets a painted or baked texture show. One scene can mix GLB props and code-built things.

There is no automatic mapping from a GLB material name to anything. To give a GLB your game's materials, do it in your game code, per model: name the
material in Blender (`cloth`, `metal`, `glass`) and look it up in your `picture/materials.js`:
```js fragment
const m = await engine.assets.model('hat');
m.traverse(o => { if (o.isMesh && materials[o.material.name]) o.material = materials[o.material.name]; });
```
This replaces the painted material, so the texture is gone unless yours sets `map`.

## 13. Smallest copyable flow
1. Blender: a cube named `well`, UV unwrapped, base color baked to a texture, export `art/models/well.glb` with the settings above.
2. `threedog assets check art/models/well.glb` (no errors), then `threedog assets optimize`.
3. Add `well: '/models/well.glb'` to `engine.assets.manifest({ models })`.
4. `engine.add(await engine.assets.model('well'))`, then `threedog shot /your-page.html --describe-only` or open the page.

## 14. Troubleshooting
| Symptom | Cause | Fix |
|---|---|---|
| Model too dark, or textures washed out/white | color space: a color map used as data or a data map as color (`assets check` reports `looks like data` / `looks like color`) | color maps (base color, emissive) are sRGB; normal, AO, roughness are Non-Color in Blender; one image per use |
| Texture shows one flat color | no UV set on that mesh (`texture-without-uv`) | unwrap in Blender, export again |
| Emissive never glows | emissive texture with black emissive color (`emissive-hidden`) | set the emissive color to white |
| Node names lost (`spawn`, `col_` not found) | meshes joined before export | keep objects separate; `threedog assets optimize` never flattens or joins; run `assets check` to see what the level finds |
| Custom properties missing (`template`, `id`) | "Custom Properties" off at export | tick it and export again |
| Collision does nothing | `col_` object not exported, or no `colliders()` module | export hidden objects; `engine.use(level(...), colliders())`; test `engine.colliders.walkable({ x, z })` |
| Painted material replaced by a flat look | game code swapped it (section 5) | remove the swap, or give your material a `map` |
| File too big | large textures or many materials | textures at 2048 or less, share atlases, `threedog assets optimize`; sizes are in the `assets` output and `.threedog/optimize-report.json` |
| Clip not found | action name differs from the manifest `animation` mapping | rename the action in Blender or change `clip:` |

See also: `19-level-blender.md` (level names and markers), `22-shaders.md` (your own material, shader patches),
`26-judge-picture.md` (a whole picture from a reference image).
