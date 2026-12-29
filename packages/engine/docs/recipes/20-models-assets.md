# Models, asset lists, LOD, models made in code

> **Covers:** hand-placed props, models built in code, baking, loading, asset packs, deleting; materials and the look of things.
> **Use when:** putting objects and models into the world. Or: giving things their look.
> **Shortest:** `{ model: 'pine', place: 'home', x: -8, z: -6 }` in the props content (§1). Or: `new THREE.MeshStandardMaterial({ color, roughness })` in `picture/materials.js`.
> **Sections:** 1 Prop data · 2 Large code-generated models and baking · 3 Models in plain three.js · 4 Many copies of one model: automatic · 5 Art iteration loop: edit -> hot · 6 Where art comes from: a pack or an older game · 7 Plants on your own geometry and · 8 Every model through one setup (post-process, · 9 Loading: what is it waiting for, · 10 Asset packs (a folder or npm · 11 Verify · 12 Deleting objects · 13 Materials, lights and models: the game's · 14 Where the picture lives · 15 Texture and material of a model: which kind · 16 The engine's big pieces · 17 The UI's picture · 18 Using your own models instead of · 19 Wind, cloud shadows and season tint · 20 When the engine gets a new · 21 Verify

**Props** are a small number of hand-placed objects (a tree by a cabin, rocks, lamps), written as data; each entry becomes a `kind: 'prop'` record in
`engine.world` (needs `world()`, part of `openWorld()`). The model is created only when the player gets close (within `world.radius`, or the stream's
active radius when larger), and **the collision body and ray registration come and go with the model**.
Large repeated areas (forests, grass) don't use this; use `content/vegetation.js` (instanced vegetation), or section 2e for plants on your own geometry.

## Native file models
During Native setup or after startup, `await engine.assets.model(path)` also loads a file directly; registered names use the manifest route. The Native loader manages its bake cache, streaming and reload. The browser manifest, Vite and `public/optimized` workflow below is a separate route. Plain Three meshes need neither a manifest nor world records.

For a reusable part, keep the JS generator when dimensions will change or save a GLB for a finished shape. In a Native project see `npm.cmd run --silent schema -- geometry.reuse` for the personal library and `geometry.shape` for profiles and solid cuts. A load cache alone cannot recreate the source in another project.

## 1. Prop data
`games/<game>/content/props.js` (a list; remember to add it to `content/index.js`):
```js
export default [
  { model: 'pine', place: 'home', x: -8, z: -6, scale: 1.2, collide: 'circle' },  // an asset name (here a generator from an asset pack)
  { model: ['flower', 0xf2d16b], place: 'home', x: 1.6, z: 3.4 },  // a generator with arguments, use an array: flower(0xf2d16b)
  { model: 'rock', x: 120, z: -40, rot: 0.6, scale: 0.8, collide: 'box' },  // no place = world coordinates; rot in radians
  { model: 'well', place: 'home', x: 4, z: -4, y: 0, collide: 'box' },  // a file asset: assets.model('well')
  { model: 'crate', place: 'tower', x: 1, floor: 6, y: 0.5 },  // on the tower's second floor (not its roof), half a meter up
];
```
Fields: `id` (stable id, see below), `model`, `place` + `x/z` (relative to the place), `floor` (multi-layer ground: a storey, bridge deck or dungeon level; the reference height of the layer it stands on; a level-marker place lends its own height), `y` (height above that
ground), `rot`, `scale`, `collide` (`'box'` / `'circle'` / `{ circle: 0.25, occluder: false, layer: 'gate' }` (layer: recipe 14) / omitted = does not block; a circle stands on the model's base, see recipes/04-content-save.md), `static: false` (do not register for rays), `batch: false` (see 2b).
An entry with `template` instead of `model` (`{ template: 'chest', x: 3, z: 1 }`) places a content template instance (recipe 04). A content entry's `model` is an **asset name**, never a path or a function (`npm run check` reports both); a file or generator entry (built once per name + params: baked file -> dev cache -> build) can be used in content, `assets.model(name)` and `vegetation.define(name, { model })`. This restriction applies to content fields, not every model-loading API.
The game's packs live in `assets.js` (export default one pack or a list), which main.js registers and `npm run check` imports. Write every model there, also a generated one: a model a content file names (props, templates, pickups) is looked up in `assets.js`, and an inline `engine.assets.manifest({ models })` in main.js runs but `check` cannot see it, so it reports the content's model as missing:
```js
// assets.js
import { assets as scenery } from 'some-asset-pack';  // a published pack, or your own folder's
export default [scenery, { name: 'props', models: { well: '/models/well.glb', crate: () => makeCrate() } }];
// main.js
import packs from './assets.js';
engine.assets.manifest(packs);  // pine, rock, ['flower', color], well, crate...
```
Props with the same model share one prototype (geometry and material are built once); each spot gets a clone.

**Stable ids and saves**: without an `id` the id is `prop:<model name>:<index in the props array>` (e.g. `prop:flower:5`); colliding ids throw in development.
Inserting an entry in the middle shifts the later indexes, so old saves' moves / deletions no longer match. **Give an `id` to any prop whose
content may still change.**
Get them in code, move or delete them (all saved with the game):
```js fragment
engine.world.query({ kind: 'prop' });  // all prop data { id, position, model, rot, scale, collide ... }
engine.world.move('prop:rock:3', { x: 12, z: -4 });  // move: model, collision and ray registration follow; height is recomputed from the ground
engine.world.set('prop:rock:3', { rot: 1.2, scale: 1.5 });  // change rotation / size
engine.world.remove('prop:pine:0');  // delete (model and collision are removed together)
engine.world.view('prop:rock:3');  // the current model (null when the player is not near)
```
Props are the world's **initial data**: a save records only moves, changes and deletions, so `content.load` before or after a save load gives the same result and props added in an update show up in an old save. A prop positioned by a level marker carries a `zone` (= level name): changing level only removes the model; moves / deletions return with it.
Code-made things: a texture goes in the manifest's `textures`, a synth sound in `sounds`, a material is plain three.js in `picture/` (recipe 20), not an asset.
Models load asynchronously; the loading screen waits for nearby ones (`engine.world.ready`), `world.view(id)` works after `start()`, a later-built model appears a frame or two late (`await engine.world.whenReady`). A model that fails to generate is reported once, does not block loading, and retries when the player returns.

## 2. Large code-generated models and baking
Big things assembled in code (a city block, a house) are a function registered in the manifest (a pack of `assets.js` when content names it) and fetched by name, cached in development (.threedog/cache) and recomputed when the code changes:
```js fragment
import { buildBlock } from './block.js';
engine.assets.manifest({ models: { 'city-block': buildBlock } });  // the function returns an Object3D or a geometry
const block = await engine.assets.model('city-block');
engine.use(level({ url: 'city-block' }));  // a level reads it by name: baked file and cache both apply, and loading a save can switch back to this map
```
To package a release or edit it in Blender, `npm run bake -- -w <game>` reads the `bake` export of the game's `bake.js` (a model built in `picture/` is baked the same way, by importing its builder):
```js
// games/<game>/bake.js
import { buildBlock } from './block.js';
export const bake = { 'city-block': () => buildBlock() };
```
`npm run bake` exports to this game's `public/models/baked/<name>.glb` and writes `index.json`; afterwards `assets.model('city-block')` with the same
name reads the file.
If the generating code changes again: during development you are told to "switch to computing it live", and `npm run build` fails to remind you to
bake again. To keep editing in Blender, write that entry in `bake.js` as `{ build, source: 'file' }`; it is never overwritten afterwards.
External offline exports placed in `art/models/*.glb` (such as parametric MIT tree builders like `@dgreenheck/ez-tree` for `engine.vegetation.define`, or PBR textures from `art/textures/` embedded into a `.glb`) also use `source: 'file'` if listed in `bake.js`; `threedog assets optimize` then compresses color maps as sRGB ETC1S and data maps as linear UASTC.

### Choosing how to reuse an asset (decision table)
Advisory only (no new API): pick whether to reuse an asset across two games with `lib pull`, batch repeated static props, bake a fixed static building or model to GLB with `bake.js`, cache seeded procedural chunks with `engine.gen`, or keep runtime-mutable / destructible objects on the live path. **When safety cannot be proven, keep the live runtime path** and use the override switches (`source: 'file'`, `cache: false`, `batch: false`).

| Asset case | Reuse path | Guardrail / override |
|---|---|---|
| Shared across two games / projects (code or model) | `threedog lib list` / `threedog lib pull` (§6, §2a) | Copies have no link back; each project owns and maintains its own copy. |
| Many identical static props (tables, chairs, lamps, lanterns, crates) | Named model in `assets.js` + automatic batching (`engine.gfx.batching`, §4) | Shares geometry and material; per-instance transforms, collision, interactions and save IDs stay separate (`batch: false` opts out animated or per-copy material swaps). |
| Fixed release-time building/model with no TSL nodes or mutable state | `bake.js` -> `public/models/baked/<name>.glb` + `index.json` (`npm run bake -- -w <game>`, §2) | Keep scripts, door state and collision separate. Mark hand-edited or external Blender exports `{ build, source: 'file' }` so `bake` never overwrites or deletes them. |
| Seeded procedural chunks or terrain (town districts, cave zones) | `engine.gen` + dev/runtime cache (`recipes/16-world.md §7`) | Unvisited regions still need generation. Outputs below `cacheMinMs` may store index entries only. |
| Runtime-mutable / destructible objects, or custom TSL/uniform nodes | Static shell + player delta saved by stable `id` (`recipes/16-world.md §17`), or `{ build, cache: false }` (§3) | Deleting a cache must never alter player progress. Never bake mutable state or TSL/uniform-bearing materials; keep the live runtime path when unsure. |

## 3. Models in plain three.js
No model file yet? Write the model as one plain three.js function (any geometry, `three/addons`, a CSG library), register it by name and use the name; a `.glb` under the same name replaces it later.

**The generator contract**
- Return a `BufferGeometry` (drawn with a neutral gray material, or white under its vertex colors) or an `Object3D`
  (a Mesh or a Group, with any number of meshes and materials, used as it is). It may be `async`.
- Arguments: `model: ['name', ...args]` in content passes them as written (each argument list is its own cached model). Or declare a schema,
  `{ build, params: { height: { type: 'number', min: 1, max: 8, default: 3 }, leaf: { type: 'color', default: 0x4a7a3a } } }` (the
  `core/base/params.js` format, plus `'color'`): the generator then gets one object, defaults < dev panel values < a call's own `['pine', { height: 5 }]`,
  and a typo or wrong type throws naming the field.
- Written as `function` (not an arrow), `this` is `{ palette, engine }`: `this.palette` = `engine.assets.palette`, `this.engine` = the engine.
- Shadows: `{ build, castShadow: false }` in the manifest turns them off for every mesh. Otherwise a generator that set `castShadow` / `receiveShadow` on any mesh keeps its own flags; one that set none casts and receives everywhere (same for `assets.model(name)` and content props).
- It runs once per name + params; every placement is a clone sharing geometry and materials.
- Who frees what: a copy from `assets.model` holds its original until `engine.remove`. `release` and `trim` skip what a copy still holds, and `describe().assets` counts `leases` and `waiting`. A generated model stays cached for good; a prototype (one per model) holds one copy until its last module unloads.
- Cache key = name + the generator's source (its file and imports) + params + `engine.assets.palette`. Values it reads from outer variables must go in
  `params`, or a change keeps the stale model. In dev a build slower than `assets.store.cacheMinMs` (20 ms) is stored as GLB in `.threedog/cache` (capped at 2 GB, least recently used go first) and
  read back next time; `npm run bake` writes the same GLB to `public/models/baked/` (section 2). Neither is needed.
- What the GLB round trip keeps: the hierarchy, names, `userData`, shadow flags, visibility, every material's type and settings, and textures in
  standard slots (`map`, `normalMap`, ...; also ones made in code like `CanvasTexture`). A mesh with a material array comes back as one mesh per
  material. **Lost**: a material's own TSL node properties (`colorNode`, `positionNode`...) and `applyEffects` patches, `lightMap` / `specularMap` / `envMap` and a toon `gradientMap`
  (glTF has no slot: the bake warns once naming the model and slots), custom uniform nodes, and the identity of uniform objects (code holding a uniform reference stops driving the
  copy). For such a model write `{ build, cache: false }` (never stored in the dev cache, and don't bake it), or set that material after loading.

```js
import * as THREE from 'three';
function lampPost() {  // a function, not an arrow, so this.palette is there
  const root = new THREE.Group();
  root.add(new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 3, 12), new THREE.MeshStandardMaterial({ color: this.palette.metal ?? 0x3a3d42 })));
  return root;
}
engine.assets.manifest({ name: 'props', models: { lampPost } });
// content/props.js: { model: 'lampPost', x: 4, z: 2, collide: 'circle' }        code: engine.add(await engine.assets.model('lampPost'), { id: 'lamp-1' })
```

**Where the colors come from.** The model's own materials; shared colors from the palette (`this.palette.metal` above); vertex colors for a merged model from `mergeColored([[geometry, this.palette.wood], ...])` (one geometry).

**The palette.** `engine.assets.palette` is a plain object of named colors: `engine.assets.palette = { wood: 0x8a5a36, leaf: 0xd98a3a }`, or write one key.
Generators and code-made textures read it as `this.palette`. Set it before the models load: placed copies keep their colors. `.glb` files never follow it, and a baked file is skipped while the palette has keys, unless its bake entry says `source: 'file'`. Very detailed models: Blender, export a GLB (recipe 19).

## 4. Many copies of one model: automatic batching (thousands of trees and rocks)
Nothing to write for what the engine places: `engine.gfx.batching` (core) covers world record views (props, templates, grid items, `world.define`), `stream` builds and level files. When the same geometry + material (+ shadow flags) appears at least 8 times in one cell (256 m by default), those meshes are drawn by one `THREE.InstancedMesh` per cell; fewer stay plain. Each placed object stays in the scene with its own userData, record, collision and interactions; only its meshes move to layer 31 (not drawn), so `engine.rays.cast` / `pick` / photo return the original object, not an instance index.

Objects your code adds (`engine.scene.add`, `engine.add`, `engine.rigid.add(mesh)`) are never touched unless you ask, except an `assets.model` copy repeating a part 8+ times inside (`{ batch: false }` opts out); its parts batch by own place (cell / 16). Many static copies of your own mesh (fence posts, tiles) opt in with one flag on the root, set before adding it (or `engine.gfx.batching.refresh(obj)` after). In dev, `engine.dev.inspect.perf()` and `describe().perf.batching.hint` flag repeated meshes outside these placement batches. Native can also merge adjacent compatible draws after culling. This leaves your original scene objects and ray hits intact.
```js fragment
for (const p of postSpots) { const m = new THREE.Mesh(postGeo, woodMat); m.position.copy(p); m.userData.batch = true; engine.scene.add(m); }
```
```js
const crate = engine.world.view('crate_3');
if (crate) {
  engine.gfx.batching.tint(crate, 0xff8080);  // recolor one copy (instance color; null restores)
  engine.gfx.batching.of(crate);  // [{ mesh: InstancedMesh, index }], [] when drawn on its own
}
engine.gfx.batching.stats;  // { batches, instances, saved, note?, hint? } (also describe().perf.batching); `engine.gfx.batching.of(obj)` gives one object's instances
engine.gfx.batching.enabled = false;  // global switch; createEngine({ batching: false }) never starts it, { minCount, cell } tunes it (wider cells draw fewer objects, narrower cull finer)
```
- Move / hide / remove a copy as usual (`world.move`, `obj.visible = false`, `engine.remove`): its instance follows next frame; unloading a cell frees
  its batch.
- Opt out (models whose parts you animate or whose materials you swap): `batch: false` on a prop / record entry, or `userData.batch = false` on a model a `world.define` or stream build returns (set it on the prototype; clones inherit it). Forgotten, the copy leaves its batch with a one-time dev warning.
- Never batched: skinned or morphing models, the parts a model's clips move (the rest batches), multi-material or transparent meshes, custom-shader materials that cannot instance, meshes with children, and level
  geometry `hlod` registered (hlod owns far, batching owns near).

### Render bundles: three's BundleGroup, for static meshes that cannot batch
WebGPU only, no engine API: `BundleGroup` (`three/webgpu`) is plain three.js. Batch first: batching removes objects, a bundle only removes the command recording of objects
that stay (three still refreshes each every pass). Compare before you keep it.
- **It replays what it recorded.** A child's `visible`, an added or removed child and `castShadow` show only after `bundle.needsUpdate = true`; recording hitches a frame on a big bundle, so several small bundles beat one huge one if parts change. `bundle.visible` works at once.
- **Nothing inside is culled**, in the shadow pass too: size groups so `visible` can drop a whole one.
- **One owner per mesh.** A mesh under a `BundleGroup` is the bundle's: `engine.gfx.batching` leaves it alone (`userData.batch = true` on the group warns once) and `hlod.add` skips it with a warning (neither could hide it); occlusion culling does not reach it. `engine.stream` works as usual, a build may return a `BundleGroup`.
- On a WebGL backend it is a plain group: correct, no gain. `describe().render.bundles` gives `{ groups, meshes, replayed }`; `engine.dev.inspect.scene()` adds the reason `in-bundle`.

## 5. Art iteration loop: edit -> hot swap -> gallery -> compare
For any model made in code. For models that matter, plan parts and proportions first, and look at the model on its own, not only inside the level.
- **Edit, see it in place**: keep generators in modules imported by the game's `assets.js` (e.g. an `art/` folder). Saving one (dev server) rebuilds its models and swaps every live copy in place (props, template parts, pickups, vegetation, `assets.model` copies); camera, player, time and world state stay; `describe().assetSwaps` and a toast say what changed. A collision box keeps its placed size until the next load; a file `main.js` also imports directly reloads the page. Without the vite preset: `engine.dev.reloadAssets(newPacks)`.
- **Tune numbers live**: declare `params` (section 2a); the dev panel's models folder (`?panel=1`) shows them and every drag rebuilds the
  copies (`engine.assets.setParams(name, values)`). What you drag is listed in `engine.describe().devPanel.tune`; put the values you keep into the
  schema's `default` where the model is registered.
- **Review all at once**: `?gallery=1` on the dev page, or `threedog gallery`, puts every registered model and texture on a turntable;
  `--shots` writes one page of pictures, `--mode silhouette,value` adds outline and grayscale shots with measurements (`../COMMANDS.md`). Measurements, not grades: a shape should still read as a silhouette at play distance, a narrow p5-p95 value spread means hue carries the form, and assets to tell apart are compared with each other, not a fixed number.
- **Compare with the reference**: `threedog picture compare <reference.png> .threedog/gallery/<name>-midday.png --out diff.png` gives numbers
  for one asset against its reference crop, the same way as for a whole screenshot (`recipes/26-judge-picture.md`).

### Look-dev: one model, material or shader alone, channel by channel, under several environments
The gallery is also the look-dev page (turntable, environment, exposure, tone mapping, one channel at a time). Headless, one picture per channel and light:
```sh
threedog gallery --shots --only crate --mode albedo,normal,roughness,metalness,ao --light midday,studio,game
threedog gallery --shots --material lava --mode roughness --tone agx --exposure 1.4   # one material of the scene (TSL too) on a sphere
```
`studio`: a neutral room to reflect (metals read near black without an environment map); `game`: copies of the game's lights and environment
map (no post chain). `--tone`: none, linear, reinhard, cineon, aces, agx, neutral. Gray channels show the value itself, so their `p5` / `p50` / `p95`
are the material's numbers. `?gallery=1` has the same switches (channels on a WebGPU game). The whole scene through the game camera: `engine.dev.viewMode` (recipe 19).

## 6. Where art comes from: a pack, or an effect you made in an older game (lib pull)
The engine ships no art: the game records its source per kind in the DESIGN.md "Asset sources" row, and every source ends as a name in an `engine.assets.manifest` pack.

| Source | Good for | How it enters |
|---|---|---|
| Code (sections 2 and 2a: three.js geometry, `mergeColored`, three.js materials) | blockout, props, variations, anything tuned by `params` | a generator function in the manifest |
| Blender -> glTF | sculpted or painted finish, rigs and clips | a `.glb` path; export settings, scale (1 unit = 1 m, Y-up, applied transforms), naming and which materials survive are in `recipes/19-level-blender.md` |
| Free libraries (for example Kenney and Quaternius models, Poly Haven textures and HDRIs) | a lot of consistent content fast | the files in `public/` or an asset pack (section 3b), then `threedog assets optimize` |
| Your own earlier games | an effect, material, model or texture you already made and liked | `threedog lib list` / `lib pull` (below), or `threedog lib pull --from ../earlier-game name` |
| AI-generated 3D / textures | one-off props, texture variations | export glTF / PNG, then the same checks as any file: `threedog assets check`, scale, origin, triangle count, UVs |

**Your own library** (`threedog lib add / list / pull / check`, flags in `../COMMANDS.md`): look there before writing an effect. Each entry has a card measured at `lib add` (needs, provides, shared three.js values it writes, size, usage; `lib list <word> --card`); tag its style with `--style` (two pulled entries with no common tag are reported). A pulled entry is a copy with no link back: fit it to this game.

**Rules (licensing):**
- Read the license of every asset you did not make, on the page you downloaded it from, before it goes in (a library can mix licenses per pack; terms change). CC0 needs no credit; CC-BY needs its credit line; "personal use", "editorial" or no license means it cannot ship. For AI output read the service's terms.
- Record each in the game (`CREDITS.md`): asset, source URL, author, license, date. Tell the user before adding anything not CC0.
- An imported file passes `threedog assets check` and the gallery before use in content.

**Principles (style):**
- Mixed sources read as one game when they share one texture language (flat, painted, pixel, photo; one texel density and roughness range) and one palette. A source that does not match: swap its materials for the game's own (`recipes/19-level-blender.md` section 5) or tint it from the palette.
- AI-generated meshes need cleanup: merge stray parts, origin at the base, fewer triangles, no baked-in lighting.
- Compare a new asset beside the existing ones in `threedog gallery --shots` (`--mode silhouette,value`).

## 7. Plants on your own geometry and spots
Plants need no model files and no random scatter: give `vegetation.define` a three.js geometry and the places. One instanced mesh per species, wind, shadows, LOD and felling come with it.
```js
import { THREE } from 'threedog';
import { vegetation } from '@threedog/kits/open-world';  // colliders() must be installed for the collider below
engine.use(vegetation({ area: { min: [-30, -30], max: [30, 30] } }));  // on any ground: setGround, a level, or the flat default
const crown = new THREE.IcosahedronGeometry(1.2, 1).translate(0, 3, 0);  // geometry baked at its final shape; origin at the foot
engine.vegetation.define('tree', {
  geometry: crown, material: new THREE.MeshStandardMaterial({ color: 0x3f7a3a, flatShading: true }),  // omitted: engine.gfx.vegetation.material
  positions: [[-8, 4], [6, -3, 1.3], [10, 9, 0.8, 1.2]],  // [x, z] | [x, z, scale] | [x, z, scale, yaw], planted at the ground height
  wind: 0.2, castShadow: true, rule: { collider: 0.5 } });  // collider: a trunk radius players and NPCs cannot walk through
const hit = engine.vegetation.instanceAt(engine.control.position(), { radius: 2, species: 'tree' });  // the nearest one, or null
```
A collider also gives physics a trunk cylinder as tall as the model times the biggest scale and stretch (a body cannot pass at crown height); `rule: { colliderHeight: metres }` sets it yourself.
`define` with a model name returns a Promise; with a `geometry` it is immediate. Many small spots (grass) use `rule: { perChunk }` and `nearOnly: true` instead
of `positions`; recipe 19 section 4 has both, `densityMap` and felling (`cut`).

## 8. Every model through one setup; a node of a multi-part GLB (post-process, restyle)
Use the model root for placement. Even a generator returning one mesh can have a group as its root so that hot edits can replace its parts. Traverse the model to reach every mesh, as below.
```js fragment
const mine = new Map();  // copies share materials: one of yours per original keeps batching
engine.assets.onModel(m => m.traverse(o => { if (o.isMesh) o.material = mine.get(o.material) ?? mine.set(o.material, myLook(o.material)).get(o.material); }));
engine.assets.manifest({ models: { wall: { url: '/models/kit.glb', node: 'Wall.001' } } });  // or Wall001; a second "Fence" is Fence_1
```
`onModel` runs once on each copy the engine hands out (props, templates, pickups, bodies, a level, `assets.model`) before it is drawn.
Synchronous, one per engine, set before `start()`; it leaves the root's transform to the placer (change a child). A `node` part sits at the origin, turned and sized as in the file, which loads once.

**Model contract**: a re-export that drops a part or clip fails in the check, not in play.
```js fragment
engine.assets.manifest({ models: { hero: { url: '/models/hero.glb', needs: { nodes: ['Hand_R'], clips: ['Idle', 'Run'] } } } });
```
`threedog assets check` errors per model with each missing node / clip and the closest name; the load warns the same line once (`[asset-needs]`), the model still shows.
Optional. The check reads the file the engine will load: the winning entry after all packs (the `optimized` pack included, it keeps `needs`), at `public/<its url, with the pack base>`, whatever folder is checked; a remote url is skipped, a missing file is the missing-file report. Node names compare as the loader spells them (`Hand.R` is `HandR`, a second `Fence` is `Fence_1`), clips as written; on a `{ url, node }` entry only inside that node. Unknown keys in `needs` are rejected.

## 9. Loading: what is it waiting for, what failed, does it block the start
Every asset load is a task in `engine.loading` (so are module init / `isReady`, the stream's nearby builds and the game's own steps), with a
phase (`queued` → `download` → `decode` → `upload` / `build` → `done` | `failed`), progress, the error (file, HTTP status, a missing texture or `.bin`)
and its source (manifest, path, file version, clip names). Decide per entry what a failure means:
```js fragment
engine.assets.manifest({
  name: 'forest',  // the source label in engine.loading (default 'manifest#1')
  models: {
    hero: { url: '/models/hero.glb', critical: true },  // the game cannot start without it: start() stops and says why
    bush: '/models/bush.glb',  // degradable (default): a gray placeholder, the game continues
    fern: { url: '/models/fern.glb', fallback: 'bush' },  // degradable, shows another entry instead
  },
});
const level = await engine.loading.track('level-data', () => fetch('/levels/1.json').then(r => r.json()));  // the game's own step, critical by default
```
- Finished is not succeeded: `describe().loading` has `done` (nothing pending) and `ok` (nothing failed, no missing references); `blocked` is true
  when a critical item failed before the start. `waiting` names the current item, e.g. `decoding model "hero" (/models/hero.glb, manifest "forest")`.
- `threedog status` prints the same view (it answers while `start()` is still running or stuck); `threedog status hero` shows one task with its
  source. Failures also go to `.threedog/errors.log` with the likely cause.
- The loading-screen part gets the current item as `text`; when a critical item fails it gets `failed` and stays up (class `.threedog-loading-failed`).
- Unregistered paths (`assets.model('/x.glb')`) and code-generated models do not fall back: the error goes to the caller, and the task shows it.

## 10. Asset packs (a folder or npm package of files)
An asset pack is a manifest someone else wrote: `{ name, base, models, textures, sounds, fonts }`, names only, no code that runs at load. `base`
resolves the pack's relative paths (`'/x'` and full URLs stay as written), so the same pack works from `public/`, a CDN or `node_modules`:
```js
// public/packs/forest/pack.js, or the main file of an npm package `forest-assets`
export default { name: 'forest', base: '/packs/forest/', models: { oak: 'oak.glb', fern: { url: 'fern.glb', fallback: 'oak' } }, sounds: { creek: 'creek.ogg' } };
// an npm package lets vite find and emit each file: models: { oak: new URL('./oak.glb', import.meta.url).href }
// (keep such a package out of vite's dependency pre-bundling: optimizeDeps: { exclude: ['forest-assets'] })
import forest from 'forest-assets';
engine.assets.manifest(forest);  // content and code now say 'oak', 'creek'
engine.assets.manifest({ name: 'mine', models: { oak: '/models/my-oak.glb' } });  // a later pack replaces a name it shares
```
A generator function is also an entry (`models: { pine: () => geometry }`): an asset pack exports its procedural models this way.

Fonts are entries too, and the UI names them instead of holding the file:
```js
const engine = createEngine({ canvas, ui: { fonts: ['pixel', 'pixelBold'], theme: { font: '"pixel", system-ui' } } });
engine.assets.manifest({ name: 'ui-fonts', base: '/fonts/', fonts: { pixel: 'pixel.woff2', pixelBold: { url: 'pixel-bold.woff2', family: 'pixel', weight: 700 } } });
```
`family` defaults to the asset name; the other keys are FontFace descriptors (`weight`, `style`, `unicodeRange`, ...). `start()` loads the fonts
`createEngine({ ui: { fonts } })` lists (an unknown name stops it with the line to add); other font entries load only on `engine.assets.font(name)` or with
`preload: true`. A file that fails falls back to the next family of `ui.theme.font` unless it is `critical`.

## 11. Verify
- `npm run check`: prop model names and place names are validated. After `npm run map`, GAMEMAP.md has a props table.
- Loading: `engine.loading.list({ phase: 'failed' })` should be empty; related test `threedog test 加载可观察`.
- `describe().content.props` is the number of prop entries; when the player is near, named objects appear in `nearby`
  (`npm run shot -- / --pos x,z --describe-only`).
- Collision: `engine.colliders.walkable({ x, z })` should be false at a prop's position.
- Baking: `npm run bake` prints each item's size; related test `threedog test 烘焙`. To look at the picture: `npm run shot -- / --pos x,z`.

## 12. Deleting objects
`engine.remove(obj)` deletes an object and frees its GPU memory; `obj.removeFromParent()` only takes it off for a while (add it back with `engine.add`).
Don't call `obj.removeFromParent()` or `scene.remove()` on meshes you built: their geometry and materials would leak.
(`thing.remove` (`04-content-save.md`) deletes a registered object so that an undo can bring it back; `engine.remove` is final.)

## 13. Materials, lights and models: the game's own picture
```js
// picture/materials.js: the game's materials are its own three.js objects
const wood = new THREE.MeshStandardMaterial({ color: 0x8a5a36, roughness: 0.8 });  // color and roughness: the reference, or measured ones (physicallybased.info)
const crate = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), wood);
engine.gfx.water.material.color.set(0x3070a0);  // a big engine piece hands out its material the same way
```

**The engine ships no art.** No default picture, character model, terrain drawing or terrain generator: until the game gives one, everything is a
plain neutral placeholder (a gray capsule for characters, a gray box for props and pickups, flat gray ground at y = 0, one neutral environment map plus
one white directional light with soft shadows, no tone curve), and the console says once in dev what is missing and how to fix it.

## 14. Where the picture lives
The picture is code of the game: a `picture/` folder of plain three.js, and recipe 21 is its home. Any art direction fits: realistic, pixel, painterly,
flat, noir. Not part of the picture: model / texture / sound files and procedural models content names (an **asset pack**, `engine.assets.manifest`, recipe 20
"Asset packs"), sounds (game config, `createEngine({ audio })`, recipe 12), gameplay data and timing (a **content pack**, recipe 04; `calendar({ hoursPerDay })`).

Swapping the picture must never change the map or the rules, so a thing that changes the world (water level, terrain seed, a size) is a module option, and a
thing that only changes pixels is a write on the module's three.js material. The terrain generator `terrainPreset` / `riverAt` / `BIOMES` / `terrainStrings` is a
separate package, `@threedog/terrain-noise`, because the shape of the world is gameplay. Post effects such as `bloom` / `ao` / `outline` come from
`@threedog/post-effects` and go in through `engine.gfx.post.add` (chain order: recipe 24).

## 15. The texture and material of a model are plain three.js: which kind for which look
Plain three.js materials and your own TSL (recipe 22) work as in any project and get fog and cascaded shadows by themselves. Keep them in `picture/materials.js` by name (`picture.materials.wall`) so a picture change touches one folder.

**Which kind gives which look** (any suits any style; mix freely):

| Kind | What it looks like | When it fits |
|---|---|---|
| `MeshLambertMaterial` | matte: light falls off smoothly, no highlight | cheap surfaces that never shine; many objects, low tiers |
| `MeshToonMaterial` | light in flat bands (`gradientMap` sets how many and how soft) | shading read as shapes of color rather than a gradient |
| `MeshStandardMaterial` / `MeshPhysicalMaterial` | physically based: roughness and metalness, reflections of the environment; Physical adds clearcoat, sheen, transmission | surfaces that should react to light and environment like real ones |
| `MeshBasicMaterial` | unlit: exactly its color or texture, no shading, no shadows received | color that must stay as painted: sprites, UI in the world, glowing signs, sky cards |
| Your own (TSL `*NodeMaterial`, `colorNode` / `positionNode` / `emissiveNode`, or `applyEffects` TSL patch) | whatever the TSL graph computes | a look none of these gives (recipe 22 to patch an existing material, recipe 22 to build your own) |
Any three material works here, including three's own `MeshToonMaterial` with its `gradientMap`; the engine has no toon helper.
**Textures by asset name.** `engine.assets.texture(name)` returns a promise of a `THREE.Texture`; a data map (normal, roughness, ao) takes `{ color: false }`. The
`assets.useTexture` form fills a slot when the image arrives and warns once if it fails, so the material can be used at once:
```js
const rock = new THREE.MeshStandardMaterial({ roughness: 0.9 });
engine.assets.useTexture('rock.png', t => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(4, 4); rock.map = t; rock.needsUpdate = true; });
engine.assets.useTexture('rock_n.png', t => { rock.normalMap = t; rock.needsUpdate = true; }, { opts: { color: false } });
```
`material.clone()` does not carry engine patches: apply the effects to the clone again.
Grain, TSL patches and the engine's shader functions on these materials: section 2b, recipe 22 and recipe 22.

## 16. The engine's big pieces
Terrain, water, plants, rain and snow, pickups and grid layers keep their engineering in the engine and hand out their picture as plain three.js. The same four doors on each:

| Door | What it is | Example |
|---|---|---|
| `.material` | The three.js material it draws with; set it and it swaps on every mesh, drawn as given (nothing added behind your back) | `engine.gfx.terrain.material`, `engine.gfx.vegetation.material`, `engine.pickups.material`, `layer.material`, `engine.gfx.weather.systems.get('rain').material` |
| `.uniforms` | Plain `{ value }` objects for what the shader reads, written directly and live | `engine.gfx.water.uniforms.uWave.value = 1.5` |
| `.patches` | The engine's shader patches for that piece, so your own material keeps its behavior | `engine.gfx.water.material = applyEffects(new THREE.MeshPhongMaterial(), { patches: engine.gfx.water.patches })` |
| Module options and a plain method | Values baked when the module builds (terrain colors, normal map tiling) | `terrain({ colors })`, `engine.gfx.terrain.recolor({ colors })`, `engine.gfx.water.normalMap(name, { repeat })` |

Each piece's own recipe has its details: water and weather 44, terrain 28, plants 36, pickups 03, grids 29.

## 17. The UI's picture
`createEngine({ ui: { theme, css, fonts, templates } })`: `theme` sets the colors and the `font` of the default parts (they are CSS variables), `css` adds your own
rules, `fonts` lists font asset names to load at start (the files sit in an asset pack: recipe 20 §10), `templates` replace a whole UI piece. Parts and their keys: recipe 11.

## 18. Using your own models instead of procedural ones
Models are assets: content names them, an asset pack maps the names to files or generators. Register a later manifest with the same
name to swap one:
```js fragment
engine.assets.manifest(yourAssets);  // assets from an asset pack you have: trees, rocks, flowers... built in code
engine.assets.manifest({ name: 'mine', models: { pine: () => myPineGeometry(), well: '/models/well.glb' } });  // replaces pine, adds well
```
Vegetation takes a geometry (`geometry: await engine.assets.geometry('pine')`, the first mesh in the model) or a whole model with one material per
mesh, e.g. bark trunk + alpha-cut leaf cards:
`engine.vegetation.define('oak', { model: await engine.assets.model('oak'), wind: 0.02 })` (still one draw call per part; felling hides every part). For
the import workflow see `19-level-blender.md`.
`mergeColored(parts, { flat: false })` keeps smooth normals; UVs survive when every part has them.

### 2a. Reusing art from somewhere else: copy it in, do not depend on it
Art code you already have (generator modules such as `art/my-crate.js` from an earlier game, a folder of your own, files someone gave you, a package
you installed) is reused by **copying** it into this game. The copy is the game's own: edit it freely; nothing links back and nothing updates it.
```sh
threedog lib list --from ../earlier-game                  # modules, exported functions with their first JSDoc line, asset files (uses its art/ folder)
threedog lib pull --from ../earlier-game crate lamp       # by file or function name; none = every module
threedog lib pull --from ../earlier-game crate --dry      # what would be written, nothing written
```
It copies the named modules, every local file they import and every texture / model file they name ('./wood.png', `new URL(...)`, '/models/x.glb'
from the source's `public/`), rewrites relative import paths to the new layout (outside-the-art-folder helpers land in `art/shared/`), keeps package
imports and lists them, and prints the `engine.assets.manifest` lines to register the generators. An existing file with different content stops the
whole copy (nothing written) unless `--force`. The engine ships no art library and names no source: which art to reuse is yours to choose.
GLB files from Blender are copied the same way and checked with recipe 19 section 3.

## 19. Wind, cloud shadows and season tint on your own materials
The engine's shader effects are named TSL patches that work on any classic material (via its node twin) or `*NodeMaterial`:
```js fragment
import { applyEffects } from 'threedog';
const leaves = applyEffects(new THREE.MeshToonMaterial({ color: 0x5a8a3a }), { wind: 0.03, season: 'foliage' });  // clouds default on
engine.vegetation.define('bush', { geometry, material: leaves });  // vegetation adds them itself; effects: false keeps the material untouched
```
The shadow sways with the wind automatically. Your own effect (pixel snapping, dissolve...) is a TSL patch too, stacking with the built-in ones:
`applyEffects(mat, { patches: [{ name: 'snap', slot: 'clipPosition', tsl: ({ vertex, tsl }) => tsl.vec4(tsl.floor(vertex.xy.mul(64)).div(64), vertex.z, vertex.w) }] })`.
In a node material of your own, call the engine's TSL functions directly (`wind`, `cloudShadow`, `season`, `detailNoise` from `'threedog/tsl'`).
What a patch declares (`needs`, `conflicts`, `slot`) and the slot table: recipe 22; writing your own node material: recipe 22.

## 20. When the engine gets a new picture value
For engine developers: a module shows neutral gray until the game writes something. It makes its material with `neutralMaterial(what, params)` from `render/neutral.js` and hands it out through the
doors of section 1a. A shader-side value is a `{ value }` in `.uniforms`; a value baked at build time is a module option, with one plain method when it can change at run time. A value that changes the
world is a module option only. In engine code `npm run check` reports a material made directly (R14) and a non-gray fallback color (R39); games are not checked.

## 21. Verify
- Take screenshots only when the picture changed, and compare two times of day: `npm run shot -- / --time 12:00`, `npm run shot -- / --time 18:30`
  (images go to .threedog/shots/). Against a reference picture: `threedog picture compare` (recipe 26).
- It must still run with no picture code: start once with `createEngine({ canvas })` (gray placeholders, one console note per missing piece).
