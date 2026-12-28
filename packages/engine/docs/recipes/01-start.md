# Start a game: new game, third-person start, 2D start, common tasks

> **Covers:** project setup, third person (§6), first person (§13), 2D and tested examples (§14).
> **Use when:** starting a game or adding walking, camera, collision, saves or menus.
> **Shortest:** `threedog init games/my-game` (`npx threedog init` outside the repo). Or: about twenty lines (§7); first person changes three of them (§13); a 2D blank start: `threedog init games/my-game --2d`, or a 2D tile map example: `--example side2d` or `--example oblique2d` (§14). Or: the section for your task, printed by `threedog how`.
> **Sections:** 1 One-command setup (preferred) · 2 Creating the files by hand (to · 3 Verify · 4 Feel presets (opt-in) · 5 Canvas size: full window, a page · 6 Third-person start: walking, camera, save, pause, · 7 About twenty lines · 8 What each line gives · 9 Where it stops · 10 Talk, press E, a counter · 11 Not worth it for a small · 12 A model made in code, placed · 13 First-person start: walk and collide with · 14 Common tasks, complete · Pickup: something to take that goes · Custom picture piece: your own three.js · Saved game value: a number that · Input action: your own key · Rain effect: weather with its particles · Custom NPC behaviour: your own rule · Custom path source: paths that do · Two areas built in code: the · Climb a ladder: your own movement, · In an existing game: pickup · In an existing game: saved value · In an existing game: press a · In an existing game: after a · In an existing game: steer the

Goal: a game with its own page, modules, content data and tests.

For routine changes, predict the changed behavior and one thing that must stay unchanged. Check rules directly, then only the relevant transition from known state. Reuse an existing dev session for short inputs and visual checks. Leave unassisted discovery, control feel, art and audio, pacing, difficulty, fun and normal completion to the user. Give the starting point and what to assess. Keep measured results and pending human checks separate. Do not automate an entire playthrough without an explicit request.

In a folder of your own, installed from npm: run `npx threedog init`, then `npm install`. In the engine repository: `threedog init games/my-game` creates `games/my-game/`. The rest of this page uses the repository form; read `games/my-game/` as your folder and `init` as `init`.

## 1. One-command setup (preferred)
```
threedog init games/my-game                     # blank start: an empty scene and a camera; no gameplay, no genre assumed
threedog init games/my-game --blank             # zero-L3 core start: threedog/core + renderProfile 'unlit-flat', no picture/ or @threedog/kits
```
For a project that wants zero L3 presets, use `threedog init --blank`: it scaffolds `main.js` directly on `threedog/core` with `renderProfile: 'unlit-flat'`, omits starter `picture/` and `@threedog/kits`, and writes a concise `AGENTS.md` so you add only the L2 primitives and custom `game/` modules you need. The starter's unlit profile is a separate visual choice: change it when you want lighting; custom gameplay does not require unlit rendering.
A new game runs on WebGPU, shaders in TSL (recipe 22). Without WebGPU the game uses three's WebGL2 backend, with different capability and performance limits; `engine.describe().renderer` says which and why.
Standalone Web projects keep existing files such as `AGENTS.md`. The CLI merges package settings. After an upgrade, check the installed commands with `npx threedog how --browse`.

Inside this repository's `games/` workspace, use a new folder with a lowercase name (letters, digits and dashes). The workspace setup:
1. Copies `packages/tools/templates/game/` to `games/my-game/` (`__NAME__` in the files is replaced by the name).
2. Tries to link the game under `node_modules/`. Missing dependencies can trigger `npm install` and change the lockfile.
3. Runs `map` (generates GAMEMAP.md) and `check`. Any failing step stops and says why. The smoke test (`threedog test -w games/my-game`) builds, so it is left to you.

The default game has no genre: `world()` + `settings({ freezeWorld: true })`, a start screen with Continue / Start, autosave, Esc = pause + settings menu (delete a line to drop one), a plain `THREE.PerspectiveCamera` placed by hand and a neutral studio-daylight picture in `picture/index.js` (recipe 21). No ground, sky, player, camera rig or empty `content/` shells (add `content()` + `content/index.js` and `assets.js` when placing saved content, §2; a character walking around a place you built: §7 below).
`picture/index.js` is plain three.js, yours to restyle or split by job as the game grows (recipe 21).
Generated ground, a sky and a walking player are added in `main.js` (the `openWorld` preset in §2; terrain: recipe 17). `spawn` and `places` take any `{ x, z }` or `{ x, y, z }`; `findSpawn` is only for generated terrain. The canvas is the one you gave `createEngine({ canvas })` (also `engine.renderer.domElement`).

- Read the game's `AGENTS.md` and check what `main.js` installs. For one task use `npx threedog how "<English task>"`. The default template's short table and the Web index share the same API tags.
- Record design decisions in `DESIGN.md` and progress in `STATUS.md` when relevant.
- There is no `tests/`: a smoke test runs until you add `tests/specs/`.

## 2. Creating the files by hand (to learn what each file is, or when the template doesn't fit)
| File | Content |
|---|---|
| `games/my-game/package.json` | Copy the template's and set `name` to `my-game` (the plain game name; `@threedog/` is the engine's packages). Dependencies `threedog`, `@threedog/tools`, plus the `@threedog/kits` package when importing its presets, `@threedog/terrain-noise` only when the game uses its terrain generator and `@threedog/post-effects` only when the game imports it |
| `games/my-game/vite.config.js` | One line: `export default gameConfig(import.meta.dirname)` (imported from `@threedog/tools/vite`); *.html files in the directory are bundled automatically, no `input` needed. Without `@threedog/tools`, a plain vite config needs `worker: { format: 'es' }` (the engine's Workers are ES modules) or `vite build` fails; `threedog dev / build` on a folder with no vite config uses the preset |
| `games/my-game/index.html` | The page: one `<canvas id="view">` with a CSS size + `/main.js` (for more pages put `xxx.html` in the same directory); see §5 for embedding |
| `games/my-game/main.js` | Install modules, compute places, `content.load`, wire the game's systems (template `AGENTS.md`, "Which way to write it") |
| `games/my-game/content/index.js` | Combines the content files into one object |
| `games/my-game/content/*.js` | Only these names are read: items pickups containers npcs dialogues quests actions places triggers level vegetation props templates audio views grids renames rules, plus the game's own kinds (rules.js) |
| `games/my-game/DESIGN.md` | The design as a form (copy the template's), copied into GAMEMAP.md |
| `games/my-game/STATUS.md` | Progress and what comes next (copy the template's) |
| `games/my-game/AGENTS.md` | Working rules and reading order |
| `games/my-game/public/` | This game's art assets (URL `/models/...`); keep Blender source files in `games/my-game/art/models/`, `npm run assets -- optimize -w my-game` compresses them into `public/optimized/` |

Then run `npm install` once at the repository root.

Outside the engine repository, a game installs `threedog` and `three` (plus `@threedog/post-effects` / `@threedog/terrain-noise` if imported, and `@threedog/tools` as a dev dependency). For an engine folder on disk use
`npm install --install-links <folder>`: a plain link skips the engine's own dependencies (Rapier, Recast).

In a game's own repository, `threedog check`, `types` and `map` read only the game's sources (`node_modules`, `vendor/` and `file:` / `link:` dependencies are skipped); narrow further in the game's `package.json`: `"threedog": { "src": ["main.js", "src", "content"], "exclude": ["notes"] }` (relative paths; `src` defaults to the whole folder). The template's `tsconfig.json` checks the game files only (`checkJs`, `lib` ESNext + DOM, `skipLibCheck: true`); without one, `threedog check --only types` writes the same settings to `.threedog/tsconfig.types.json`.

`games/my-game/main.js`: the opening lines are in §7. What an open-world game with a few gameplay modules changes:
```js
// my-game: ... (this first comment line appears in the file table of GAMEMAP.md)
// The opening stays as in §7: createEngine({ canvas, lights: false, ui, saveKey, bindings }), engine.use(createPicture()),
// Object.assign(window, { engine, picture }) (tests and screenshots rely on it), await engine.start().
import { interactions, dialogue, inventory, pickups, quests, content } from '@threedog/kits/rpg';
import { openWorld } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { terrainPreset } from '@threedog/terrain-noise';  // optional terrain generator (nor a world shape)
import data from './content/index.js';

// keys: modules only declare actions, the game binds them (presets.bindings.* are ready-made maps); this goes in createEngine({ bindings })
const bindings = { ...presets.bindings.walk, ...presets.bindings.interact, ...presets.bindings.inventory, ...presets.bindings.quests };
// the preset only covers world and environment; the debug panel is installed in dev builds only (debug: true forces it in release too)
engine.use(openWorld({ camera: 'follow', seed: 42, terrain: terrainPreset(), time: 0.3 }),
  // add gameplay modules as the game needs (a shooter has no inventory); pickups() when items lie on the ground (content pickups)
  interactions({ ...presets.interactions.nearest }), dialogue(), inventory(), pickups(), quests(),
  content());
// the terrain is generated: find flat ground as "home" at the start (give your own height range to avoid beach and peaks)
const home = engine.characters.findSpawn([0, 0, 0], { minH: 3, maxH: 14 });
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: home } });
engine.content.load(data, { places: { home } });  // on top of the names in content/places.js; content uses { place: 'home', x, z }, quests target: 'home'
```
Every `openWorld` part takes `false` or its module's options:
`openWorld({ seed: 42, camera: 'follow', calendar: { seasons: ['wet', 'dry'], daysPerSeason: 28 }, characters: { npcs: false }, rigid: false, ambience:
false, debug: false })`;
`camera` is required and takes `'follow'` / `'firstPerson'` / `'topDown'` / `'fixed'`, a rig factory such as `followRig({ shoulder: 0.7 })`, or `false`. Turn the rest off the same way (an arena without terrain):
`openWorld({ camera: 'follow', terrain: false, vegetation: false, weather: false, water: false })`.
With `terrain: false` the game supplies its ground; until then things stand on an invisible plane at y = 0 (no warning) and look like they float. Draw it yourself and give the engine its height if not flat:
```js
const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x8c8c8c }));  // what you see
floor.receiveShadow = true; engine.add(floor);
engine.ground.set({ height: (x, z) => 0 });  // what walking, placing and the camera read (a ramp, a raised floor: return its y here)
```
Walls and obstacles are `engine.colliders.add({ shape: 'box', position: obj, size: [halfWidth * 2, 6, halfDepth * 2] })`; a Blender level brings its own ground (`level()`, next paragraph).
`saveKey` must differ per game or saves overwrite each other. The UI language follows the browser (Chinese or English) unless you set `createEngine({ locale: 'zh-CN' })` (`'zh'` and `'en-US'` match too; a language with no strings warns). A game on a level built in code: register
the level generator function under `models` in `engine.assets.manifest({ name, models })`, use `level({ url: name })` and pick your own modules, then
create the player and install content in `level:loaded`.

`games/my-game/content/index.js`:
```js
import items, { startItems } from './items.js';
import places from './places.js';
export default { items, startItems, places };
```
`content/places.js`: `export default { farm: { x: 12, z: -4 }, home: 'flat ground found at the start' };`. `content.load` reads coordinate places from the data; a text entry only declares the name for `threedog check` and waits for `content.load(data, { places })`.

## 3. Verify
1. `npm run map` -> generates `games/my-game/GAMEMAP.md`; check the "engine modules" and "page /" sections.
2. `npm run check` -> content validation points out wrong file names, ids and clock-time formats; `threedog check --only types` finds misused engine APIs.
3. `npm run shot -- -w my-game / --describe-only` -> the text has a `player` line with its position, the module list, and no "still loading".
4. `npm test -w games/my-game` -> without `tests/specs/` a smoke test runs; gameplay specs: `COMMANDS.md` §"Running one game only" (a minimal example).
5. To see the picture: `npm run shot -- -w my-game /`; while developing `npm run dev -- my-game` and read errors in `games/my-game/.threedog/errors.log`.

## 4. Feel presets (opt-in)
The engine applies no gameplay feel by itself: `weather()` alone has only a calm `clear`, `sky()` no seasons, and calls that need a feel refuse to guess (`interactions()` without `pick`, `openWorld()` without `camera`).
`presets` holds named option objects a game picks on purpose, bundling options you could write yourself, so spread and override:
```js fragment
import { followRig } from 'threedog';
import { interactions } from '@threedog/kits/rpg';
import { weather, calendar, sky } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
engine.use(calendar(presets.calendar.fourSeasons), sky(), weather({ ...presets.weather.temperate, autoPool: ['clear', 'rain'] }));
engine.cameras.add(followRig(presets.camera.overShoulder));
engine.use(interactions({ ...presets.interactions.facing }));  // nearest / facing / aim, each with E
const player = engine.players.add({ body: { ...presets.player.lockOn, faceTarget: boss } }).character;  // none / thirdPerson / lockOn / aim / sideScroller
```
The run / jump keys are `presets.bindings.walk`. No module or preset takes keys: every key comes from `createEngine({ bindings })` or `engine.input.bind(...)`.

## 5. Canvas size: full window, a page section, a split layout or an editor panel; no browser page at all: a Node test
The engine follows the canvas's own CSS box (a `ResizeObserver` on the canvas), not the window: renderer size, camera aspect, `input.pointer` (`x / y`
pixels and `ndcX / ndcY` relative to the canvas), `engine.rays.pick`, `screenToGround` and the HUD all use that box, and the engine's UI
root is laid exactly over it. So the layout decides:
```html
<style>#view{position:fixed;inset:0;width:100%;height:100%;display:block}</style>   <!-- full window (the template) -->
<section style="position:relative;width:640px;height:360px"><canvas id="view" style="width:100%;height:100%;display:block"></canvas></section>   <!-- in a page -->
```
A canvas with no CSS size takes its size from its own pixel buffer, which would grow on every resize; the engine then sizes it to the window and warns
once in dev. The pixel ratio (`createEngine({ pixelRatio })`, adaptive resolution) applies on top of the CSS size.

### The host: what the engine runs on
`createEngine({ host })` is the one place the engine asks the machine for things; the default is the browser (`core/engine/browserHost.js`), so a game passes nothing.
The engine never reads `document`, `window`, `navigator`, `location` or `requestAnimationFrame` itself (a `// Browser side:` file header marks the few files that may);
it asks `engine.host`. A host is an object with these members, typed as `EngineHost` in `types/core.d.ts`:
| Member | What the engine asks |
|---|---|
| `params()`, `setParams(q)`, `href()`, `language()`, `cores()`, `memoryGB()` | the URL query (`?threedog-headless`, `?threedog-preset`), replacing that query (a page that turns the words of its address into what the URL state reads, before `start()`), the page address, the player's language, the core count, the device memory in GB (at most 8; sizes the model cache) |
| `renderer(canvas, { alpha })`, `gpu()` | the renderer the engine owns (a `renderer` you pass yourself is used as it is) and the WebGPU entry point |
| `boot(engine)`, `prepare(engine)`, `render(engine, dt, target)` | renderer startup, post-world pipeline preparation, and drawing one main-camera frame |
| `frames.request(fn)` / `frames.cancel(id)` | the frame clock (`requestAnimationFrame`) |
| `poll()`, `present()`, `drawReady()` | the loop's three other actions: deliver the host's events (once per frame, start), show the frame just drawn (after the `afterRender` hooks), and a Promise while the host cannot draw yet (that frame is not drawn; fixed steps still run). The browser answers nothing, nothing, `null` |
| `gpuIdle(engine)` | a Promise that resolves once the GPU has run everything submitted so far: `start()` waits for it after its hidden warm-up frame, so pipelines a GPU process builds after the calls return are built behind the loading screen. The browser waits on WebGPU's queue (`null` on WebGL2); 3dog.native answers `null` (its pipelines are built inside the calls) |
| `reportSoft(err, key)`, `canAdaptResolution()` | `reportSoft`: a core step (the draw, `stream.update`) threw and the engine carries on; the host may tell the player or stop (the browser does nothing). `canAdaptResolution`: whether adaptive resolution may move the render scale (the browser `true`; native `false`, its Quality owns the resolution). A host that sizes its own picture also answers hasUpscaler (optional, no argument): whether its upscaler runs now, which `describe().render.scale.upscaled` reports |
| `surface` | window size, display scale, media queries, the canvas box, its resize events and `elementAt(x, y)` |
| `page` | tab visibility, window focus, mouse lock, fullscreen (what `engine.page` is built on) |
| `devices.bind(input, canvas, signal)`, `devices.pads()` | the input's device layer and the gamepads polled each frame |
| `audioContext()` | a new `AudioContext`, or `null` |
| `saveStore(name, prefix)`, `storage()`, `cacheStore`, `download(blob, name)`, `pickFile()` | the save backend, small key-value storage, `cacheStore` (the player-machine cache of generated outputs: files by id, `quota()` of the origin shared with the saves, `persist()`; `null` = nothing cached), save export and import |
| `fetch(url, init)`, `decodeImage(bytes)`, `fonts.make / fonts.add` | reading assets by URL, decoding image bytes to RGBA pixels, loading a font file into the page |
| `expose(engine)` | dev server only: `window.engine` for the console and the dev bridge |
| `ui.create(engine, opts)`, `ui.dress(engine, opts)` | the screen UI root, then its theme, core parts and loading screen |
A host lacking something answers "nothing" itself (`audioContext: () => null`, `storage: () => null`), so services carry no branch for it. the `store` option of saves and the `devices` option of input are the same idea one level down. A fake machine for a test without a browser: `tests/fixtures/fakeHost.mjs` builds an `Engine` in plain Node.
A page's own code reads its query the same way, never `location` (check rule R80 covers examples and the game templates): `engine.host.params()` once the engine exists, `pageParams()` (from `threedog`) for a `createEngine` option that depends on it; the browser answers the address, a native run answers `--query`.
### Running on native D3D12 desktop
Launch or screenshot the same `main.js` on Windows D3D12 native unchanged (workspace games or external folders; one GPU process at a time):
```
threedog dev [game|folder] --native
threedog shot [game|folder] --native [--size 960x540] [--frames 12] [--preset high] [--no-rt] [--warp] [--play] [--out file.png]
```
Low-level engine repository scripts: `node packages/native/bin/run.mjs <entry>` / `node packages/native/bin/shot.mjs <dir> <out>`. A DOM-only file starts with `// Browser side:`.
Outside `host`: only DOM view files marked `// Browser side:` and `Threads.lane({ create })` Worker literals remain (a native host installs a global `Worker` shim).

## 6. Third-person start: walking, camera, save, pause, menu
The blank template's `main.js` plus a few lines, on any ground (terrain and a sky go on the same parts: recipes 17 and 18). The picture stays plain three.js in `picture/`.

## 7. About twenty lines
```js
import { createEngine, world, colliders, followRig } from 'threedog';
import { content, characters, hud } from '@threedog/kits/rpg';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { createPicture } from './picture/index.js';
import data from './content/index.js';

const engine = createEngine({ canvas: document.getElementById('view'), renderer: 'webgpu', lights: false,
  bindings: { ...presets.bindings.walk, ...presets.bindings.interact },  // Shift runs, Space jumps, E uses; WASD, arrows and the pad stick are built in
  ui: { loading: { title: 'Pier' }, title: { title: 'Pier' } }, saveKey: 'pier' });  // start screen: Continue (once a save exists), Start, Settings
engine.use(world(), content(), colliders(), characters(), hud(), settings({ freezeWorld: true }));
engine.cameras.add(followRig({ pointerLock: true }));
engine.saves.autosave(0.5);  // every 30 s of play
engine.use(createPicture());
const { picture } = engine;
engine.colliders.add({ shape: 'field', fn: (x, z) => Math.abs(x) > 3 || Math.abs(z) > 20 });  // the walkable shape: here a pier 6 m by 40 m
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } });
engine.content.load(data);

const game = { score: 0 };
engine.saves.define('game', { version: 1, save: () => ({ ...game }), load: d => { Object.assign(game, d); } });
const scoreHud = engine.hud.add({ kind: 'counter', id: 'score', label: 'Score', value: game.score });
Object.assign(window, { engine, picture });
await engine.start();
```

## 8. What each line gives
Each line is one module you can swap: `characters()` with `presets.player.thirdPerson` (WASD, arrows, stick, run, jump, camera-relative walking, gravity), `engine.cameras.add(followRig())` (the camera follows, the mouse turns it, walls pull it in), `saves.autosave` and `saves.define` (position and your state come back after a refresh; Continue on the start screen), `settings({ freezeWorld: true })` (Esc stops the game and opens a menu: quality presets, volume, keys, language, saves), `colliders()` (`colliders.add({ shape })`), `hud()` (`hud.add({ kind: 'counter' })`).

A floor that is not at `y = 0`: `engine.ground.set({ height: (x, z) => 0.4 })`. A body for the player: `engine.players.add({ body: { model } }).character` (recipe 08). Feet on stairs and slopes: `anim.addFeet()` ([08 §7](08-animation.md)).

## 9. Where it stops
Each part is one line to swap and none of them holds the rest back:
- Your own movement or feel: recipe 07 §7 replaces one piece of the player and keeps saving and `describe().player`; dropping `characters()` leaves the rest working.
- Your own start screen: `engine.ui.set('title', ...)`; menu: recipe 11 §6. End screens: recipe 11 ("A window: results, game over"); replay with `engine.session.newGame()`.
- Saving at a moment you choose (a lamp lit, a level done): `await engine.saves.save('slot1')`. A refresh keeps what the last save wrote; a save started as the page closes is not reliable.

## 10. Talk, press E, a counter
Add `interactions, dialogue` to the import and `interactions({ ...presets.interactions.nearest }), dialogue()` to `engine.use`; E is already bound in section 1 (any other key works: `interact: ['KeyF']`; with no key at all dev warns with the line to add). The shape is code, where it stands is content (the same split as §12): a thing to press E at is a template with an `interact`, placed in `content/props.js`; the press runs an op (recipe 03). Never `world.add(…, { initial: true })` in game code: authored records come only from content (`npm run check` errors on it).
<!-- copy -->
```js
// assets.js: the models by name
import { THREE } from 'threedog';
const guide = () => new THREE.CapsuleGeometry(0.4, 1, 4, 8).translate(0, 0.9, 0);
const shell = () => new THREE.SphereGeometry(0.25).translate(0, 0.25, 0);
export default [{ name: 'pier', models: { guide, shell } }];
```
<!-- copy -->
```js
// content/templates.js: what each kind is and what E does
export default {
  shell: { model: 'shell', interact: { label: 'Pick up', op: 'shell.take', radius: 2 } },
  guide: { model: 'guide', interact: { label: 'Talk', op: 'guide.talk', radius: 2.5 } },
};
```
<!-- copy -->
```js
// content/props.js: where they stand (an id each: saves find a record by it)
export default [{ id: 'shell-1', template: 'shell', x: 1, z: -4 }, { id: 'guide', template: 'guide', x: 0, z: -8 }];
```
<!-- copy -->
```js
// content/index.js
import templates from './templates.js';
import props from './props.js';
export default { templates, props };
```
In `main.js`, before `engine.start()`: `import assets from './assets.js'; import data from './content/index.js'; import { createPier } from './game/pier.js';` then `engine.assets.manifest(assets); engine.content.load(data); createPier(engine);` (§2 shows the first two). The system file:
<!-- copy -->
```js
// game/pier.js
export function createPier(engine) {
  engine.dialogue.define('guide', { start: { text: 'Pick up the shell, then walk to the end of the pier.', choices: [{ text: 'On my way', do: s => { s.flags.met = true; } }, { text: 'Later' }] } });
  const coinsHud = engine.hud.add({ kind: 'counter', id: 'coins', label: 'Coins', value: 0 });
  engine.ops.define('guide.talk', { run: () => { engine.dialogue.start('guide'); } });
  engine.ops.define('shell.take', { run: (e, { id }) => {
    e.world.remove(id);   // an authored record that is removed stays gone after a load
    e.vars.change('coins', 1); coinsHud.set({ value: e.vars.get('coins') });   // the total lives in vars; set() updates the screen
  } });
}
```
A quest with a marker arrow and a log (J): recipe 10. Dialogue flags are saved by the dialogue module; a removed authored record stays removed with the world.

Camera blocking: recipe 07 (`addStatic`).

## 11. Not worth it for a small game
Plain three.js and `engine.ground.set` are shorter for these; the modules pay off when a game leans on them.
- Water: a `PlaneGeometry` with your material; `water()` is for floating waves, or swimming.
- Terrain: `engine.ground.set({ height: (x, z) => ... })` plus meshes; `terrain()` is for large streamed worlds.
- The sky module for a fixed time of day: a background color or gradient mesh and your lights; `sky()` is for a changing day.
- Rigid vehicles: a mesh moved by your rule needs no physics; `rigid()` is for pushing, rolling, colliding.

## 12. A model made in code, placed in content
The shape is code, where it stands is content. The blank game ships one gray example.
```js
// assets.js: a generator returns a geometry (drawn gray) or an Object3D; it runs once per name, every placement is a clone
const marker = () => new THREE.CylinderGeometry(0.2, 0.25, 1.2, 12).translate(0, 0.6, 0);
export default [{ name: 'starter', models: { marker } }];
```
```js
// content/props.js: placements, each with a stable id (saved with the game)
export default [{ id: 'marker-1', model: 'marker', x: 0, z: -2 }, { id: 'marker-2', model: 'marker', x: 3, z: -5 }];
```
`scene.add` at startup also works, but the model stays out of GAMEMAP and the save; `world.add` at startup duplicates after each load unless `{ save: false }` (`npm run check` warns; recipe 16). A `.glb` registered under the same name later replaces the generator (recipe 20). `threedog lib list` and `threedog how "<words>"` search the library before you build from scratch.

## 13. First-person start: walk and collide with walls you built
The same start with the camera at the eyes; §7 changes in the player preset, the camera rig, and the walls (code-built level, grid, maze).
```js
import { createEngine, world, colliders, firstPersonRig } from 'threedog';
import { content, characters, hud } from '@threedog/kits/rpg';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
engine.use(world(), content(), colliders(), characters(), hud(), settings({ freezeWorld: true }));
const cam = engine.cameras.add(firstPersonRig({ height: 1.6 }));  // pointer lock is on by default
engine.players.add({ body: { ...presets.player.aim, spawn: [0, 0, 0] } });  // aim: the body turns with the view
const maze = ['.....', '..#..', '.....'];  // rows by z, columns by x, 1 m cells from 0, 0: '#' = wall (your grid or code map)
engine.colliders.add({ shape: 'field', fn: (x, z) => maze[Math.floor(z)]?.[Math.floor(x)] === '#' });  // walls of a grid or code map: one pure function
engine.colliders.add({ shape: 'box', position: [4, 0, -6], size: [2, 3, 0.4] });   // one wall, crate or door frame
cam.rig.yaw = Math.PI;  // heading: yaw 0 looks toward -z, PI toward +z (recipe 07 §3)
```
`world()` stays even with no content and no saves (the player is a record in it); `content()`, `hud()`, `settings()` can go.
Walls from your own geometry are only picture until a collider (api/colliders.md) says no. Later third-person: add `followRig()` at a higher priority (recipe 07 §1).

## 14. 2D starts and tile map examples (--2d, --example side2d|oblique2d)
```
threedog init games/my-game --2d                 # 2D blank: unlit orthographic pixel view, grids() ready, no genre assumed
threedog init games/my-game --example side2d     # side-scroller example: jump on platforms, parallax hills, sideways camera
threedog init games/my-game --example oblique2d  # oblique 2D example: an rpg town (45 degrees) or a brawler street (20 degrees)
```
The two examples start from a Tiled map (`public/levels/*.tmj`, JSON), 32 px tiles at `pixelSize: 2` and `pixelsPerMeter: 32` (one tile is one meter), colors shown as drawn (`lights: false`, `autoExposure: false`, `MeshBasicMaterial` on the tile sets), a hero cut from a sheet, and gray placeholder art that code draws: `node picture/tileArt.mjs` rewrites `public/levels/tiles.png` and `public/art/hero.png`; replace those files or reshape the painters. No `content/`, `assets.js` or lit 3D `picture/`: the map is the level and saves keep what the player changed on it. Tile sets and engine side: recipe 16 §13; pixel look: recipe 21 §11.

**`--example side2d`.** `platformer.js` (in the example's `game/`) is the feel (gravity, jump height, coyote time, jump buffer, short hop when the key is let go, Down + Jump through a one-way platform): numbers at the top of the file, `mover: 'manual'` over `map.sweep`. The engine only answers which cells are solid or one-way and moves a box through them; double jump and coyote time are the game's. The map is `plane: 'xy'` (every row is a height); the hero stands `Z` in front of the map so the parallax layers (Tiled `parallaxx`) never cover it. the camera rig's `pixelSnap` holds the map's extent, so the view stays inside it.

**`--example oblique2d`.** One game, two looks, picked in `style.js` (one line, or `?style=brawler` in the address): `rpg` is a town at 45 degrees (all four directions the same speed on screen, no jump, the camera follows both ways), `brawler` a street at 20 degrees (a thin depth band, Space jumps, the camera follows sideways only, two parallax hill layers behind the shops). The pitch is the camera's alone; the map rows are `1 / sin(pitch)` deep (`loadTiled(..., { cell: [1, 1 / Math.sin(PITCH)] })`, the same constant as the camera) so square tile art stays square. Houses, trees and shop fronts are Tiled layers with the property `upright: 'edge'` or `'center'`: stood up, drawn `1 / cos(pitch)` taller, the depth buffer decides who is in front. Solid layers (`solid: true`) and tiles with the property `solid` block the hero through `collision`; a layer of the invisible tile 31 closes the map's edge. The rpg walks `1 / sin(pitch)` faster along the depth than across (a bigger `speed`, a smaller sideways input) so a step looks as long up as across.

Each start ships scenarios in `tests/scenarios/` (`threedog verify platformer`, `rpg-house`, `brawler-band`): they walk into a platform, a house and the edge of a street, and are the ones to keep green when you change the maps. Limits written as `shortcut:` in the code: one checkpoint (the spawn), no slopes or half cells, `manual` movers do not read `engine.ground` so `player.grounded` is the platformer's own `state.grounded`.

## 15. Common tasks, complete
The most asked tasks, each as one short whole file: the modules it needs, the definitions, the input, then a check that also shows the cleanup. `threedog how` prints these sections whole, and a test runs every block, so they cannot go stale.
The sections "In an existing game" hold only the lines to add to a game that runs, with where they go, what to skip if it is there, the failure to handle and the check; `threedog how` prints them when it finds a game. They are a starting point, not the only way: each ends with the next route. Names like `gem` and `pace` stand for yours. The second block of a section runs on the live page with `threedog js --file <file>`.

## Pickup: something to take that goes in a bag
```js
import { createEngine, world, colliders } from 'threedog';
import { characters, inventory, pickups, interactions } from '@threedog/kits/rpg';
import { presets } from '@threedog/kits/presets';

const engine = createEngine({ canvas: document.getElementById('view'), bindings: { ...presets.bindings.walk, ...presets.bindings.interact } });  // interact is E
engine.use(world(), colliders(), characters(), inventory(), pickups(), interactions({ ...presets.interactions.nearest }));
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } });
engine.inventory.define('gem', { name: 'Gem' });
engine.world.add({ kind: 'pickup', position: [1, 0, 0], id: 'gem-1', pickup: { give: 'gem' } });
Object.assign(window, { engine });
await engine.start();
```
```js
step(0.2);
engine.input.simulate('interact', true); step(0.1); engine.input.simulate('interact', false); step(0.1);
expect(engine.inventory.of().count('gem'), 'E takes it').toBe(1);
const left = engine.world.add({ kind: 'pickup', position: [3, 0, 0], id: 'gem-2', pickup: { give: 'gem' } });
left.remove();  // cleanup: data and model go together
assert(!engine.world.get('gem-2'), 'a removed pickup is gone');
```
**When it does not fit:** a thing to take that is no item, with no bag: a record with an `interact` part and `once`, recipe 10 "Pick and count".

## Custom picture piece: your own three.js in the scene
```js
import { createEngine, THREE } from 'threedog';

const lantern = () => ({ name: 'lantern', type: 'picture', install(e, ctx) {
  const glow = new THREE.PointLight(0xffcc88, 2, 12);  // candela; a placeholder to judge on a night shot (recipe 23)
  glow.name = 'lantern-glow';
  e.scene.add(glow);
  ctx.track({ remove() { e.scene.remove(glow); glow.dispose(); } });  // leaves with the piece
  ctx.track(e.onRender(() => { glow.intensity = 2 + Math.sin(e.time.tick / 20) * 0.2; }));
} });

const engine = createEngine({ canvas: document.getElementById('view') });
engine.use(lantern());
Object.assign(window, { engine });
await engine.start();
```
```js
step(0.1);
assert(engine.scene.getObjectByName('lantern-glow'), 'the piece is in the scene');
await engine.unuse('lantern');  // cleanup: what it tracked leaves with it
assert(!engine.scene.getObjectByName('lantern-glow'), 'the piece took its light away');
```
**When it does not fit:** one author and one look: put it in `picture/` and call it from `picture/index.js`, recipe 21. No module is needed to add a mesh: `engine.scene.add(mesh)` is plain three.js.

## Saved game value: a number that survives a reload
```js
import { createEngine } from 'threedog';

const engine = createEngine({ canvas: document.getElementById('view') });
const best = { score: 0 };
engine.saves.define('best', { version: 1, save: () => ({ ...best }), load: d => { best.score = d.score; } });
engine.onFixed(() => { best.score += 1; });
Object.assign(window, { engine, best });
await engine.start();
```
```js
step(0.1);
await engine.saves.save('check');
const kept = best.score;
step(0.5);
assert(best.score > kept, 'the value moved on');
await engine.saves.load('check');
expect(best.score, 'the save brought it back').toBe(kept);
await engine.saves.erase('check');  // cleanup: the test slot; the part itself lasts as long as the game
```
**When it does not fit:** a preference (volume, language) is not game state: `localStorage` with `engine.saves.storageKey(name)`. A best time that outlives every save: recipe 04. A value several systems change: `engine.mod`, recipe 03.

## Input action: your own key
```js
import { createEngine } from 'threedog';

const engine = createEngine({ canvas: document.getElementById('view'), bindings: { dash: ['KeyQ', 'PadX'] } });  // the game binds keys, the player can rebind them
const dashes = { n: 0 };
const action = engine.input.define('dash', { label: 'Dash' });
const reader = engine.onFixed(() => { if (engine.input.pressed('dash')) dashes.n++; });  // gameplay reads in the fixed step
Object.assign(window, { engine, dashes, leave: () => { reader.remove(); action.remove(); } });
await engine.start();
```
```js
engine.input.simulate('dash', true); step(0.1); engine.input.simulate('dash', false); step(0.1);
expect(dashes.n, 'one press, one dash').toBe(1);
expect(engine.input.isUnbound('dash'), 'it has a key').toBe(false);
leave();  // cleanup: the reader and the action go; in a module, ctx.input takes them with it
```
**When it does not fit:** a key only inside a vehicle or menu: a context, `engine.input.push`, recipe 06 §3. A text field keeps its own browser listener.

## Rain effect: weather with its particles
```js
import { createEngine } from 'threedog';
import { calendar, sky, weather } from '@threedog/kits/open-world';

const engine = createEngine({ canvas: document.getElementById('view') });
// the table is the game's: without one only a calm 'clear' exists (presets.weather.temperate has seven types)
engine.use(calendar(), sky(), weather({ types: { clear: {}, rain: { rain: 1, cloud: 0.8 } }, rain: { count: 500 } }));
Object.assign(window, { engine });
await engine.start();
engine.weather.set('rain', { seconds: 0 });
```
```js
step(0.2);
expect(engine.describe().weather.name, 'it rains').toBe('rain');
assert(engine.describe().weather.rain > 0, 'the rain is falling');
engine.weather.set('clear', { seconds: 0 });  // cleanup: the module stays, the rain stops
step(0.2);
expect(engine.describe().weather.name, 'it stopped').toBe('clear');
```
**When it does not fit:** a rain that is not weather (a burst in one room, a fountain): `particles()`, recipe 25, or your own three.js `Points`. Your own drawing of the weather table: `gfx.weather.defineField`, recipe 18.

## Custom NPC behaviour: your own rule for what it does
```js
import { createEngine, world, colliders } from 'threedog';
import { characters } from '@threedog/kits/rpg';

const engine = createEngine({ canvas: document.getElementById('view') });
engine.use(world(), colliders(), characters());
engine.characters.npcs.behavior('pace', {  // what must be remembered goes in rec.mind: plain values, saved with the NPC
  near(rec, dt) { rec.mind.walked = (rec.mind.walked ?? 0) + dt; },
  far(rec, dt) { rec.mind.walked = (rec.mind.walked ?? 0) + dt; },
});
engine.characters.npcs.add({ id: 'guard', name: 'Guard', position: [2, 0, 2], behavior: 'pace', mind: {} });
Object.assign(window, { engine });
await engine.start();
```
```js
step(0.5);
assert(engine.world.get('guard').mind.walked > 0, 'the behaviour runs');
engine.characters.npcs.get('guard').remove();  // cleanup: data, model and interaction go together
assert(!engine.characters.npcs.get('guard'), 'the NPC is gone');
```
**When it does not fit:** a daily route needs no code: `schedule` or `behavior: 'wander'`, recipe 09. Something that is not a person (a crowd of birds): recipe 15, or your own objects and `engine.onFixed`.

## Custom path source: paths that do not come from the ground
```js
import { createEngine, world, colliders } from 'threedog';
import { characters } from '@threedog/kits/rpg';

const engine = createEngine({ canvas: document.getElementById('view') });
engine.use(world(), colliders(), characters());
Object.assign(window, { engine });
await engine.start();
// a list of points, null for no way, 'walk' for the built-in search
window.rails = engine.mod('characters.path', { owner: 'rails', set: ({ from, to }) => [from, { x: to.x, y: 0, z: from.z }, to] });
```
```js
const ask = () => new Promise(res => { engine.characters.findPath({ x: 0, z: 0 }, { x: 4, z: 4 }, res); engine.dev.step(0.2); });   // done runs on a fixed step
const path = await ask();
expect(path.length, 'the source answered').toBe(3);
expect(path[1].x, 'through its corner').toBe(4);
rails.remove();  // cleanup: the built-in search answers again
assert(JSON.stringify(await ask()) !== JSON.stringify(path), 'the source no longer answers');
```
**When it does not fit:** walking around obstacles on the ground needs no source: `engine.characters.findPath`, or `nav()` for a navmesh, recipe 14. One character only: give the entry an `id`.

## Two areas built in code: the engine remembers which one
```js
import { createEngine, world, colliders, level, THREE } from 'threedog';
import { characters } from '@threedog/kits/rpg';

const engine = createEngine({ canvas: document.getElementById('view') });
const floor = size => new THREE.Mesh(new THREE.BoxGeometry(size, 1, size).translate(0, -0.5, 0), new THREE.MeshStandardMaterial());
// a name in the manifest is what a save remembers, and its builder is how the area comes back: nothing else to wire
engine.assets.manifest({ models: { house: () => floor(20), outpost: () => floor(40) } });
engine.use(world(), colliders(), characters(), level({ url: 'house' }));
engine.players.add({ drive: () => null, body: { spawn: [0, 0, 0] } });
Object.assign(window, { engine });
await engine.start();
```
```js
await engine.level.load('outpost'); step(0.1);
engine.players.local.character.placeAt([15, 0, 0]);
await engine.saves.save('check');
await engine.level.load('house'); step(0.1);
expect(engine.world.zone, 'walked back').toBe('house');
await engine.saves.load('check'); step(0.1);
expect(engine.world.zone, 'the save went back by itself').toBe('outpost');
expect(engine.players.local.character.position.x, 'with the player where it stood').toBe(15);
await engine.saves.erase('check');  // cleanup: the test slot
```
**When it does not fit:** `level({ scene })` takes an object with no name, so a save cannot rebuild it: fine for a game with one area. Records with `zone: 'outpost'` show only there, recipe 05. Changing area in play: `engine.flow.transition`, recipe 05.

## Climb a ladder: your own movement, kept when loading mid-climb
```js
import { createEngine, world, colliders } from 'threedog';
import { characters } from '@threedog/kits/rpg';
const engine = createEngine({ canvas: document.getElementById('view'), audio: { sounds: { rung: { src: 'footstep' } } } });
engine.use(world(), colliders(), characters(), { name: 'ladder', afterLoad: () => grip() });  // after a load: the hold of the save, or none
engine.ground.set({ height: (x, z) => z > 1 ? 3 : 0, slope: () => 0, type: () => 'wood' });  // the upper floor starts at z = 1
const player = engine.players.add({ drive: () => null, body: { spawn: [0, 0, 0] } }).character;
let hold = null;  // running code, so no save keeps it: the record field does, and grip puts the hold back
const grip = () => { hold?.remove(); hold = engine.world.get('player').climbing ? engine.control.take(player, { owner: 'ladder', step: (dt, ch) => (climb(dt, ch), false) }) : null; };  // false: placed by hand, no mover, no gravity
const climb = (dt, ch) => {
  const y = ch.root.position.y += 1.5 * dt;
  if (y % 0.5 < 1.5 * dt) engine.audio.playSfx('rung', { at: ch.root });
  ch.syncRecord(); engine.characters.kit.ownState(ch, 'climb', 1.5);  // the position is saved with the record, the state picks the animation
  if (y >= 3) { engine.world.set('player', { climbing: false }); grip(); ch.placeAt([0, 3, 2]); }
};
engine.ops.define('ladder.climb', { run: e => { e.world.set('player', { climbing: true }); grip(); } });
Object.assign(window, { engine }); await engine.start();
```
```js
engine.ops.run('ladder.climb'); step(1);
const rung = engine.players.local.character.position.y;
assert(rung > 1 && rung < 3, 'halfway up');
await engine.saves.save('check');
step(2);
expect(engine.players.local.character.position.z, 'stepped off at the top').toBe(2);
expect(engine.control.of(engine.players.local.character).owner, 'the keys are back').toBe('player-input');
await engine.saves.load('check');
expect(engine.players.local.character.position.y, 'back on the rung').toBe(rung);
expect(engine.control.of(engine.players.local.character).owner, 'holding on again').toBe('ladder');
step(0.5);
assert(engine.players.local.character.position.y > rung, 'and the climb goes on');
step(2);
expect(engine.players.local.character.position.y, 'to the top').toBe(3);
await engine.saves.erase('check');  // cleanup: the test slot; the climb ended itself and took its hold away
```
**When it does not fit:** climbing with the up and down keys, or a climb animation clip: recipe 06 "a ladder". A climb that stops for a cutscene: a higher `layer` pauses this hold, recipe 06. Your own way of moving for a whole game (flying, swimming): your own mover, recipe 06.

## In an existing game: pickup
```js
// main.js imports: add the ones it lacks. engine.use goes before engine.start(); a module it already has is ignored with a warning, so drop those
import { world, colliders } from 'threedog';
import { characters, inventory, pickups, interactions } from '@threedog/kits/rpg';
import { presets } from '@threedog/kits/presets';
engine.use(world(), colliders(), characters(), inventory({ capacity: 1, defaultStack: 1 }), pickups(), interactions({ ...presets.interactions.nearest }));
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } });  // only if there is no hero yet
// where the level is set up
engine.inventory.define('gem', { name: 'Gem' });
engine.world.add({ kind: 'pickup', position: [1, 0, 0], id: 'gem-1', pickup: { give: 'gem' } });
// giving by hand: the answer is an object, so read .ok; if (inventory.of().change(..., 1)) is true even when the bag is full
const given = engine.inventory.of().change('gem', 1);
if (!given.ok) console.warn('bag full', given.code);
```
```js
expect(engine.inventory.of().change('gem', 1).ok, 'a second gem does not fit').toBe(false);
step(0.2);
engine.input.simulate('interact', true); step(0.1); engine.input.simulate('interact', false); step(0.1);
assert(engine.world.get('gem-1'), 'with a full bag it stays on the ground');
engine.inventory.of().change('gem', -1);  // cleanup: the bag as it was
```
**When it does not fit:** it reuses what your game has: the whole file is "Pickup" above. Items in your own data: `inventory.define` takes them from `content/`, recipe 10.

## In an existing game: saved value
```js
// beside the system that owns the value, once, before the first load. A module's own state saves itself: this is for yours
const tally = { score: 0 };
engine.saves.define('tally', { version: 1, save: () => ({ ...tally }), load: d => { tally.score = d.score; } });
// at a checkpoint or a menu: false means nothing was written, so say "saved" only after true
const saveTally = async () => { if (!await engine.saves.save('slot1')) console.warn('not saved'); };
```
```js
tally.score = 7;
await saveTally();
tally.score = 0;
expect(await engine.saves.load('slot1'), 'it loads').toBe(true);
expect(tally.score, 'the value came back').toBe(7);
await engine.saves.erase('slot1');  // cleanup: the test slot
```
**When it does not fit:** a part that changes shape later needs a `migrate`: recipe 04. A preference is no game state: `localStorage`.

## In an existing game: press a key on a thing
```js
// main.js imports and engine.use, as in the pickup above. The key is the 'interact' action in your bindings
import { world, colliders } from 'threedog';
import { characters, interactions } from '@threedog/kits/rpg';
import { presets } from '@threedog/kits/presets';
engine.use(world(), colliders(), characters(), interactions({ ...presets.interactions.nearest }));
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } });  // only if there is no hero yet
// where the level is set up: a record at a position, its kind says what the key does
const door = { open: false, locked: false };
engine.world.define('door', { parts: { interact: { label: 'Open', onUse: () => { if (door.locked) return { ok: false, code: 'locked' }; door.open = true; } } } });
const spot = engine.world.add({ id: 'door-1', kind: 'door', position: [1, 0, 0] });
```
```js
step(0.2);
engine.input.simulate('interact', true); step(0.1); engine.input.simulate('interact', false); step(0.1);
assert(door.open, 'E opens it');
spot.remove();  // cleanup: the handle ends the record with the door
```
**When it does not fit:** something that happens by walking in, with no key: `triggers()`. Clicking with the mouse: `engine.rays`, recipe 15.

## In an existing game: after a delay
```js
// no setup: the clock is in every engine and stops when the game pauses, setTimeout would run on
const flags = { late: false };
const timer = engine.time.after(2, () => { flags.late = true; }, { channel: 'real' });
// called off: timer.remove(). A function does not survive a load: pass an event name if the wait must
```
```js
step(2.1);
assert(flags.late, 'it ran in game time');
timer.remove();  // cleanup: removing it twice is fine
```
**When it does not fit:** hours and days of a calendar: `calendar()`, recipe 02. A menu or a sound that must run while paused: frame seconds (`onFrame` dt), recipe 02.

## In an existing game: steer the hero for a moment
```js
// main.js imports and engine.use, as in the pickup above; a hero must exist
import { world, colliders } from 'threedog';
import { characters } from '@threedog/kits/rpg';
import { presets } from '@threedog/kits/presets';
engine.use(world(), colliders(), characters());
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } });  // only if there is no hero yet
// from your own rule: a hold outranks the keys until it ends, so never write the hero's position each frame
const dash = () => { const hold = engine.control.take(engine.players.local.character, { owner: 'dash', layer: 'script', step: () => ({ x: 0, z: 1, run: true }) }); engine.time.after(0.4, () => hold.remove(), { channel: 'real' }); };
```
```js
step(0.2);
const from = engine.players.local.character.position.z;
dash();
step(0.3);
assert(engine.players.local.character.position.z !== from, 'the hold moved the hero');
step(0.3);  // cleanup: the hold ended by itself
expect(engine.control.of(engine.players.local.character).owner, 'the keys are back').toBe('player-input');
```
**When it does not fit:** a whole new way of moving: "Climb a ladder" above. A car or a ship: recipe 13. Who holds what: recipe 06.
