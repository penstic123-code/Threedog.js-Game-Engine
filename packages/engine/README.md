# threedog

A web 3D game engine on three.js 0.187: **core** (rendering, main loop, input, audio, saving, UI) -> **modules** (terrain, sky and weather, physics, characters, dialogue, inventory, quests... installed on demand); all art is the game's own (`picture/` folder, `assets.js`).

## Start here
One way to start a game, in an empty folder (the same for a person and for an AI agent):
```sh
npm install threedog three@~0.187.0
npm install -D @threedog/tools       # the threedog commands: init, shot, check, how, dev, play, test
npx playwright install chromium      # once per machine: the headless browser behind shot, play and test
npx threedog init                    # writes the game (main.js, picture/, content/) and AGENTS.md / CLAUDE.md; never overwrites a file
npm install
npx threedog play                    # runs the game and reports it (--stop ends it); npm run dev opens it for a person
```
Then read the new `AGENTS.md` (or `CLAUDE.md`): it lists what the engine already has, the loop (`threedog play`, `threedog shot`, `threedog check`), the picture recipes (60 judge the picture, 62 picture code) and `@threedog/post-effects` (bloom, AO, color grading). `npx threedog how "<task words>"` finds everything else.

`init` flags: `--scene-only`, `--2d side|oblique` (a tile map, pixel-art start, recipe 01 §14). The default is a blank scene with a camera and a neutral, correctly lit starting picture in `picture/` (gray surfaces, white sun, soft shadows, AO, light bloom). It also writes `.mcp.json`, so Claude Code opened in the folder starts the threedog MCP server by itself.
`npx threedog` comes with this package and runs the commands of `@threedog/tools`; without that package installed it prints the line to install it. To work on the engine itself, clone the [repository](https://github.com/penstic123-code/Threedog.js-Game-Engine), run `npm install`, then `threedog init games/my-game`. This README describes threedog 3.x (for upgrade notes read `CHANGELOG.md`).
`three` is a peer dependency: your game and the engine share one copy. Types for three come with the engine (`@types/three`, same version), so `// @ts-check` JS and TypeScript both see real three.js types.

## The code, in short (generated ground and a player)
```js
import { createEngine, presets, openWorld } from 'threedog';   // WebGPU with TSL is what a new game starts on; nothing else to import first
import { terrainPreset } from '@threedog/terrain-noise';   // the noise terrain generator (`npm install @threedog/terrain-noise`; without one the ground is flat)

const engine = createEngine({ canvas: document.getElementById('view'), renderer: 'webgpu' });   // no picture code yet: gray placeholders
engine.use(openWorld({ camera: 'follow', seed: 7, terrain: terrainPreset() }));
engine.players.add({ body: { ...presets.player.thirdPerson } });
engine.start();
```
The picture is the game's own: plain three.js in its `picture/` folder (what `threedog init` generates), reading signals from `engine.gfx.uniforms`. A new game runs on WebGPU with TSL shaders. A browser without WebGPU still runs the WebGPU form, on three's WebGL2 backend, slower; `describe().renderer` says why.
`vite.config.js` with the preset: `import { gameConfig } from '@threedog/tools/vite'; export default gameConfig(import.meta.dirname);`

## Entry points
- `threedog`: the whole public API (`THREE` is re-exported, so `import { THREE } from 'threedog'` is the same three instance).
- The engine ships no art (visuals only; the noise terrain generator `terrainPreset()` is `@threedog/terrain-noise`); without picture code everything is a neutral gray placeholder.
- `threedog/tsl`: the engine's TSL shader functions (`wind`, `cloudShadow` ...) for your own node materials. Plain exports with no side effect; the game never has to import it for the engine to start.
- `threedog/layers`: `RESERVED_LAYERS`, the three.js layers the engine keeps (a game's own are 1 to 25).
- `threedog/units`: the light units (`lux`, `cd`, `lm` -> scene units, EV100 exposure) and a function kelvin(K) giving a black body's colour as linear sRGB with luminance 1. A light's `intensity` is written through these, never as a bare number.
- `threedog/pixel`: `pixelGrid`, `pixelSprite`, `spriteFrame` (art pixel math on an orthographic camera, and an upright sprite; recipe 21 section 4b).
- `threedog/grid`: `sampleGrid`, `gridFromPixels`, `decodePng` (2D fields; no three.js, works in workers and tests).
- `threedog/worker`: `serve(handler)`, the worker side of `engine.threads` lanes.

Nothing else is a public path: `threedog/error-hints`, `threedog/metadata` and `threedog/spelling` are there for `@threedog/tools`, not for game code; files under `core/`, `modules/` etc. may move between versions.

## Changes to three.js
The engine changes three.js in a few places, because three.js has no per-object hook for what it needs. `describe().threePatches` lists every one at run time, `threePatches.off(id)` turns off the ones that can be turned off, and `docs/THREE.md` is the full list, with what each does to your code.

Raycasting is not a global change: a mesh registered as static gets its own bounds tree and its own `raycast`; `Mesh.prototype.raycast` is untouched.

## Docs
Shipped in the package: `docs/AI.md` (how to use the engine, written for AI assistants), `docs/API.md` + `docs/api/` (per module), `docs/recipes/` (task guides), `docs/THREE.md` (using three.js directly).
