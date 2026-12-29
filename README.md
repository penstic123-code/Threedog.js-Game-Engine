<p align="center">
  <img src="docs/brand/threedog-square.png" alt="Three dogs, the Threedog.js logo" width="132">
</p>

<h1 align="center">Threedog.js</h1>

<p align="center">
  <strong>A Three.js game engine built for AI coding agents.</strong><br>
  Make games for browsers and Windows with JavaScript and Three.js.
</p>

<p align="center">
  English · <a href="README.zh-CN.md">中文</a> · <a href="#quick-start">Quick start</a> · <a href="#design-philosophy">Design philosophy</a> · <a href="#tools-for-ai">AI tools</a> · <a href="#rendering-and-performance">Performance</a> · <a href="docs/brand/trials/README.md">Gallery</a>
</p>

Threedog.js lets an AI build games in plain JavaScript and Three.js. A project can start with an empty scene. You write the rules, build the scenery and animate the characters. The engine handles time, input, assets and saves. Add physics, pathfinding and world management as the game grows.

| [![Giant mushrooms framing a canyon below a ringed planet](docs/brand/trials/ringworld.png)](docs/brand/trials/ringworld.png) | [![A stream, a mushroom cottage and a distant snowy peak](docs/brand/trials/forest.png)](docs/brand/trials/forest.png) |
|:---:|:---:|
| **Fungal Sea Under the Rings** | **Enchanted Forest** |

## Background

AI coding agents are already good at making beautiful scenes with Three.js. When we asked them to turn those scenes into complete games, we kept seeing them write the same camera controls, collision checks, save systems and menus from scratch. As the games grew, getting all those systems to work together took more and more time.

Imagine a player arriving at an inn on a rainy evening and saving the game. Loading that save should put the player back inside the inn. It should also bring back the evening light outside the window, the sound of rain on the roof and the wet soil in the fields.

We built Threedog to make those shared systems easy for an AI to find, use and test in a running game. How the rain looks and what it does to the crops are up to the game.

## Made with Threedog

During development, we give AI agents short creative briefs and a fresh project. Each agent works independently, with access to the engine's documentation and tools. It chooses how to model the scene, write the materials and frame the shot.

The two images above came from these trials. In *Last Tram*, the brief called for a passing tram whose movement you could follow in the reflections on the station floor. *Cable Car at Sunset* asked for a mountain railway made of layers of cut paper, right down to the passengers in the cabin.

| [![A tram crossing shafts of sunlight on a reflective platform](docs/brand/trials/tram.png)](docs/brand/trials/tram.png) | [![A red cable car over layered paper mountains](docs/brand/trials/cable-car.png)](docs/brand/trials/cable-car.png) |
|:---:|:---:|
| **Last Tram** | **Cable Car at Sunset** |
| [![Workshop tools and machinery lit by pendant lamps](docs/brand/trials/workshop.png)](docs/brand/trials/workshop.png) | [![Harbor crane and reflections on a rainy night](docs/brand/trials/harbor-night.png)](docs/brand/trials/harbor-night.png) |
| **Workshop After Rain** | **Tidal Shift · night** |

[More briefs and original screenshots](docs/brand/trials/README.md) · [Native lighting and rendering examples](docs/brand/native/GALLERY.md)

## Quick start

### Web

[Threedog 4.0.0 on npm](https://www.npmjs.com/package/threedog/v/4.0.0) uses Three.js r188. Install Node.js 20.19+ on the 20.x line or 22.12+, then create a project.

```sh
mkdir my-game
cd my-game
npm init -y
npm install threedog@4.0.0 three@~0.188.0
npm install -D @threedog/tools@4.0.0
npx threedog init --web
npm install
npm run dev
```

Open the printed URL and choose Start. An empty scene is expected. To see something move, [add the cube below](#design-philosophy) or [start with a walking player](packages/engine/docs/recipes/01-start.md#7-about-twenty-lines). The starter sets up a camera, lighting, title screen, autosave and settings. Edit `main.js` for gameplay and `picture/index.js` for lighting. In the browser console, `engine.describe().renderer` reports the active backend and any WebGL2 fallback. For command-line screenshots and browser tests, install Chromium once with `npx playwright install chromium`.

### Native 1.0.0 on Windows

Threedog Native renders a Three.js scene on Windows through Direct3D 12. Build the plugin once from source with Node.js 22.x (22.17 or later), Visual Studio C++ tools and CMake. See the [build guide](packages/native/README.md) for prerequisites. Run these commands from the repository root in PowerShell.

```powershell
git submodule update --init packages/native/thirdparty/nvrhi
npm.cmd --prefix packages/native run build
node packages/native/bin/threedog-native.mjs --init ../my-game
Set-Location ../my-game
npm.cmd run shot
npm.cmd start
```

`npm.cmd run shot` writes `frame.png`. `npm.cmd start` opens the game. The starter keeps input and player state in [main.mjs](packages/native/templates/main.mjs) and the scenery in [stage.mjs](packages/native/templates/stage.mjs). You can rearrange furniture, change materials and adjust lighting in a [live session](NATIVE.md) while the player stays in place.

## Design philosophy

**Three.js first.** Early versions of Threedog had their own interfaces for fog, lighting and materials. AI agents already knew how to do those things in Three.js. Wrapping each one gave them another API to learn and made it harder to go beyond the effects we had anticipated. Today a game can create and change Three.js objects directly and write its own shaders in TSL.

To add a spinning cube to a lit scene, put this code inside the Native starter's `runGame` callback or after creating the engine in a Web project. In the Web starter, add `THREE` to the imports from `threedog`.

```js
const marker = new THREE.Mesh(
  new THREE.BoxGeometry(1, 1, 1),
  new THREE.MeshStandardMaterial({ color: 0x4285db, roughness: 0.65 }),
)
marker.position.set(0, 0.5, 0)
engine.scene.add(marker)
engine.onFrame(dt => {
  marker.rotation.y += dt
})
```

**Predictable behavior.** The cube turns a little each time the engine draws a frame. Movement, collisions and cooldowns can run on a fixed clock with `engine.onFixed`. That way the pace of the game stays the same when a player lowers shadow quality or switches to a faster computer.

**Shared game state.** In the inn example, the weather system keeps track of when it rains and how hard. The scene uses that information to draw clouds, raindrops and wet ground. The audio system uses it to set the volume of the rain, and the farming system uses it to update soil moisture. Changing the rain to pixel art only touches the visual code.

[Three.js integration](packages/engine/docs/THREE.md) · [Design philosophy](docs/philosophy.md) · [How the design evolved](docs/evolution.md)

## Tools for AI

When an AI doesn't know what a feature is called, it often writes a second implementation. Threedog lets it search by task. The command line and MCP share the same search, which returns relevant APIs, examples and setup requirements.

Take a town-building game where players can move a well to another plot. Moving the Three.js mesh is easy. The building system also needs to free the old plot and check whether another building occupies the new one.

In a Native project, the agent can describe the task in English and look up the arguments and dependencies of the suggested operation.

```powershell
node .threedog/run.mjs tools how "move a building on a grid"
node .threedog/run.mjs native --schema grid.move
npm.cmd run --silent schema -- services
```

The search leads to `grid.move`. The game passes the ID of the placed well and the destination cell to the grid, then updates the mesh when the move succeeds. To test it, move the well to an empty plot and then try an occupied one. After the second move is rejected, both the well and its footprint should remain on the plot chosen in the first move.

Web projects use `npx threedog how "<task>"` to search and `npx threedog how --browse` to explore topics. In a new 4.0 project, `AGENTS.md` asks agents to check existing capabilities before designing a reusable system. The choice of implementation stays with the author. A game that lets players rotate furniture freely might use its own placement rules.

[Web task index](packages/engine/docs/AI.md) · [Recipes](packages/engine/docs/recipes/) · [Commands](packages/engine/docs/COMMANDS.md) · [API](packages/engine/docs/API.md)

## Rendering and performance

Threedog started in the browser. The Web renderer uses Three.js WebGPURenderer with WebGPU on supported devices and WebGL2 as a fallback. We later built a [Native backend](packages/native/src/NativeBackend.js) for Windows. The game still organizes the scene in Three.js. The backend renders through NVRHI and Direct3D 12, moving work such as batched visibility tests and draw submission into C++.

In a forest, instancing lets the renderer draw many copies of the same tree together. As the player moves away, a grove can become a single, simpler model. More distant chunks can wait to load until the player gets closer. The engine offers instancing, batching, LOD, HLOD and streaming so that projects can combine these techniques as needed.

Simulation has its own costs. To see how much the choice of execution path matters, we updated positions and velocities for one million entities over 300 ticks in Native on a Ryzen 7 H 260 and an RTX 5060 Laptop GPU.

| Execution path | Mean time per tick |
|---|---:|
| JavaScript loop | 23.267 ms |
| C++ worker pool | 2.446 ms |
| GPU compute with one final readback of all positions | 1.015 ms |

The GPU could reuse the previous tick's results directly. A game that needs every position back on the CPU every tick also pays for that transfer. Where the data goes next matters as much as how much work each update does.

[Benchmark source](packages/native/examples/gpu-bench.mjs) · [Draw submission and simulation measurements](docs/brand/native/GALLERY.md#two-performance-measurements)

## Threedog 4.0.1 and Native 1.0.0 source

The [4.0.1 source changes](packages/engine/CHANGELOG.md) include WebGPU resource cleanup, worker recovery and frame diagnostics. The npm quick start above uses 4.0.0.

As the collection of gameplay modules grew, we moved features such as inventory, quests, open worlds, photo mode and presets to `@threedog/kits`. In the 4.0 source tree, built on Three.js r188, `threedog` and `threedog/core` expose the same core and general-purpose modules. For existing projects, the [migration guide](packages/engine/MIGRATING-4.0.md) lists the imports that have moved.

Native uses DDGI for indirect lighting by default. Per-pixel ray tracing and path tracing are opt-in. The classroom example below links to a side-by-side comparison of two lighting configurations from the same camera.

## More scenes and examples

| [![Sunlight across classroom desks](docs/brand/native/classroom.jpg)](docs/brand/native/GALLERY.md) | [![Rider at a castle gate at dusk](docs/brand/native/miniature.jpg)](docs/brand/native/GALLERY.md) |
|:---:|:---:|
| [Afternoon classroom · lighting comparison](docs/brand/native/GALLERY.md#afternoon-classroom) | [Miniature landscape](docs/brand/native/GALLERY.md) |

<details>
<summary>More historical game tests and the in-browser editor</summary>

| | |
|---|---|
| ![First-person view of a shotgun firing at a walker in a walled yard under a pink sky](docs/brand/screens/shooter-yard.jpg) | ![A red car and a blue car side by side on a road through dark pines at dusk](docs/brand/screens/racing-dusk.jpg) |
| First-person shooter | Racing |
| ![A fox runs past coins on a flat, paper-cut landscape at sunset](docs/brand/screens/platformer-fox.jpg) | ![Glowing towers beside a stone path on a dark grid, with enemies walking the path](docs/brand/screens/tower-defense-lanterns.jpg) |
| 2D side-scroller | Tower defense |
| ![A timbered town street at night with lit windows and lamps](docs/brand/screens/open-world-town-night.jpg) | ![Huge blue and violet crystals rising from a bright sea under a ringed planet](docs/brand/screens/crystal-sea.jpg) |
| Open world | Stylized shaders |
| ![A ghost in a candle-lit ballroom with a checkered floor](docs/brand/screens/haunted-ballroom.jpg) | ![The editor panel beside a gray terrain, with a selected marker and its fields](docs/brand/screens/editor-placing-props.jpg) |
| Horror | In-browser editor |

</details>

Code examples · [2D platformer](packages/engine/examples/side2d/) · [Procedural town](packages/engine/examples/procedural-town/) · [TSL shaders](packages/engine/examples/webgpu-tsl/) · [Art direction](packages/engine/examples/plain-picture/) · [Action gameplay](packages/engine/examples/action/) · [Performance scene](packages/engine/examples/perf-island/)

## Contributing

[Maintainer guide](AGENTS.md) · [Architecture](docs/architecture.md) · [Changelog](packages/engine/CHANGELOG.md) · [FAQ](docs/faq.md)

Reproducible issues, documentation fixes and code improvements are welcome. Please include the engine and Three.js versions, rendering backend, steps to reproduce and expected result. For a visual issue, a screenshot and the camera and quality settings help.

## License

[MIT](LICENSE). Native dependencies and downloaded SDKs have [their own licenses](packages/native/THIRD_PARTY_NOTICES.md). The logo is AI-generated. See [asset credits](ASSETS.md) for the rendered examples.
