[Threedog.js](README.md)　/　English · [中文](NATIVE.zh-CN.md)　/　[Build and run](#render-your-first-frame) · [Technical guide](packages/native/README.md)

# Threedog Native

Threedog Native gives three.js a Windows rendering backend. Write game logic in JavaScript, build scenes with three.js and design UI with HTML and CSS. C++ batches visibility tests, draw submission and selected entity updates. The GPU runs graphics and compute workloads through Direct3D 12.

[JS, C++ and GPU roles](#from-a-threejs-scene-to-a-native-frame) · [three.js compatibility](#how-much-threejs-code-carries-over) · [Benchmarks](#two-performance-measurements)

![Floor-to-ceiling glass and a timber deck beside a villa pool](docs/brand/native/villa.jpg)

**Poolside villa** · Look for reflections across the glass facade and ripples over the pool tiles. The [Lucent viewer](packages/native/examples/lucent-view/main.js) rendered the external villa model from the `pool_exterior` camera.

## Afternoon classroom

![Sunlight falls across wooden desks and books facing a chalkboard with geometry diagrams](docs/brand/native/classroom.jpg)

From the back row, follow the bands of light across the desks and the warm bounce on the ceiling. The [classroom scene](packages/native/scene/classroom.js) uses only three.js geometry and needs no external models.

| Ray tracing off · DLSS | Ray tracing on · DLSS Ray Reconstruction |
| --- | --- |
| ![Rasterized classroom](docs/brand/native/classroom-raster.jpg) | ![Ray-traced classroom](docs/brand/native/classroom.jpg) |

Both images use the same camera, sun and High preset. An RTX 5060 Laptop GPU rendered 48 frames at an output resolution of 1600 × 900. Each path meters exposure independently and uses a different reconstruction mode. Compare the desk shadows near the windows and the color of the ceiling.

## Sunlit bedroom

![Window shadows across a bed beside a writing desk and a standing mirror](docs/brand/native/bedroom.jpg)

The [bedroom scene](packages/native/scene/bedroom.js) loads a furnished interior with GLTFLoader. Follow the change in light from the desk by the window to the bed and the shaded wall. To reproduce this view, point `THREEDOG_BEDROOM` at `nc_bedroom_day.glb`. The bedroom and villa models are external assets.

## Miniature landscape · 雾湾王冠

![A rider at the castle gate with wheat fields, guards and campfires at dusk](docs/brand/native/miniature.jpg)

In this development build of 雾湾王冠, long shadows show the height of trees and towers from above. Campfires mark the crossroads. The game lives outside the engine repository.

## From a three.js scene to a native frame

The [classroom](packages/native/scene/classroom.js) builds desks with ordinary `BoxGeometry`, `MeshStandardMaterial` and `Mesh`. Moving one still takes `mesh.position.set(x, y, z)`. Game logic and scene objects live in Node.js. Native supplies the rendering backend and moves specific batches of work to C++ or the GPU.

| Work | Runs in | What happens |
| --- | --- | --- |
| Game and scene updates | JavaScript | JS controls gameplay, cameras, scene objects and materials. At the outermost render, [gather.js](packages/native/src/scene/gather.js) collects matrices, bounding spheres and layers in reusable arrays. Nested passes such as shadow rendering share that snapshot. |
| Visibility and order | C++ → JS | Each eligible pass calls [sceneCull](packages/native/addon/scene_cull.cpp) once for frustum culling, depth calculation and presorting with three.js keys. JS hands the results back to three.js to finish the render list. Custom sorting and array cameras keep the three.js traversal. |
| Repeated draws | JS + C++ | [Draw records](packages/native/src/scene/records.js) cache encoded draws. When object state and material layout allow reuse, [C++](packages/native/addon/scene_patch.cpp) patches per-object data such as world and normal matrices and replays the draw. A miss goes through three.js again. This saves CPU preparation while keeping individual draw calls. |
| Submission and memory | JS → C++ | The [command stream](packages/native/src/CommandStream.js) packs draws, compute dispatches and uniform writes into a `Uint32Array`. Each flush crosses the JS/C++ boundary once. The [addon](packages/native/addon/commands.cpp) submits via NVRHI to Direct3D 12. The [render graph](packages/native/addon/graph_alias.cpp) reuses memory for compatible temporary textures with disjoint lifetimes. |
| Lighting and compute | GPU | The GPU executes vertex, pixel and compute shaders. DXR, DLSS Ray Reconstruction and Frame Generation depend on settings, hardware and drivers. |
| Window and UI | C++ + WebView2 | SDL3 handles window and input events. HTML, CSS and UI scripts run in WebView2 and exchange messages with the game. DirectComposition overlays the UI by default. Fixed panels can report hit rectangles with `data-threedog-hit` to avoid pixel reads for hit testing. |

### Which JavaScript can run as C++?

Consider a system that updates velocity and position for a million entities. When you register a per-entity function with the data world, the [compiler](packages/engine/core/data/compile.js) parses its syntax, validates supported operations and lowers component reads, writes and arithmetic to an intermediate representation. It can emit a JS loop or a [C++ kernel](packages/native/src/data/nativeTarget.js). MSVC builds the kernel into a DLL with AVX2 enabled. The runtime caches it by content and runs batches on a [worker pool](packages/native/src/data/addon/addon.cpp). With a GPU context, eligible systems can also run as TSL compute jobs.

[Automatic selection](packages/engine/core/data/world.js) keeps small workloads in JS, measures available targets for larger ones and compiles C++ in the background. Ordinary callbacks, DOM operations and arbitrary object methods stay in JavaScript. Include readback costs when the CPU needs GPU results.

## How much three.js code carries over?

[NativeRenderer](packages/native/src/NativeRenderer.js) extends the common three.js `Renderer`. [NativeBackend](packages/native/src/NativeBackend.js) implements its `Backend` interface. A [Node resolution hook](packages/native/src/three-src-hooks.mjs) keeps `three`, `three/webgpu` and `three/tsl` on a shared source tree so objects and nodes use the same module instances. [HLSLNodeBuilder](packages/native/src/HLSLNodeBuilder.js) emits Shader Model 6.6 HLSL directly from TSL graphs. DXC compiles that to DXIL. The native path needs no browser WebGPU device.

| Existing code | Migration guidance |
| --- | --- |
| Scenes, cameras, transforms, geometry, standard materials and lights | Usually reusable. Register the Native hook before importing three.js. Connect the window, renderer and frame loop to the Native host. |
| TSL node materials, compute and post-processing | Reuse depends on node and texture format support. The backend uses three.js internals, so retest after a three.js upgrade. |
| Raw GLSL, `wgslFn`, direct WebGL or WebGPU device calls | Review individually. There is no general source translator to HLSL. Express shader logic with supported TSL nodes where possible. |
| `document`, canvas, browser events and UI scripts | The game process runs Node.js. Put the page in WebView2, use the Native host for game input and exchange state through messages. |

**Compatibility snapshot · three.js 0.187.0 · 2026-12-10**　The [test harness](packages/native/tools/scoreboard.mjs) compared official WebGPU examples in Chrome and a Native host with a DOM shim at 640 × 360 after five frames. Of 243 examples, 20 were skipped, including video and XR. Of the remaining 223, **207 passed (92.83%)**, 11 exceeded image tolerances, five lacked features and none crashed. Four examples hit `wgslFn` and one hit an ASTC texture format. Each RGB channel must have a mean absolute error of at most 1%, and at most 1% of pixels may differ by more than 8/255 in any channel. This historical image comparison measures neither API coverage nor interactive behavior.

## Two performance measurements

One local run per configuration on 2026-12-14 with a Ryzen 7 H 260 and RTX 5060 Laptop GPU. Both tests run inside the Native host. They do not establish a desktop versus browser frame-rate ratio.

**[One million entities](packages/native/examples/gpu-bench.mjs)** · The same position and velocity update ran for 300 ticks. Timing starts after system registration and includes the first tick.

| Execution path | Mean ms / tick | Speedup over JS |
| --- | ---: | ---: |
| JS loop | 23.267 | 1.00× |
| C++ worker pool | 2.446 | 9.51× |
| GPU compute with a final four-byte completion read | 0.955 | 24.38× |
| GPU compute including one final full position sync | 1.015 | 22.92× |

The GPU keeps data resident across ticks. Measure separately if the CPU needs positions back every tick.

**[Roughly 10,000 objects](packages/native/examples/cppscene-bench.mjs)** · At 960 × 540 with ray tracing off, each run warmed up for 60 frames and measured 300. Enabling draw records reduced median CPU update and render submission time from **100.77 to 86.41 ms** (14.3%). P95 fell from 132.81 to 120.43 ms. Timing excludes the GPU wait at frame start. The last frame reused 1,309 records and took the regular three.js path 4,504 times. Gains depend on material and node reuse.

After building below, run these commands in `packages/native`. The final two prepare and rerun the official example comparison.

```powershell
node examples/gpu-bench.mjs
node examples/cppscene-bench.mjs --no-rt --no-records
node examples/cppscene-bench.mjs --no-rt
npm run setup
npm run scoreboard -- --jobs 6
```

## Render your first frame

On Windows, install the Visual Studio Desktop development with C++ workload, Windows SDK, CMake and Node.js 22. Run these commands in PowerShell. The first build downloads dependencies covered by the [third-party notices](packages/native/THIRD_PARTY_NOTICES.md).

```powershell
git clone https://github.com/penstic123-code/Threedog.js-Game-Engine.git
cd Threedog.js-Game-Engine
git submodule update --init packages/native/thirdparty/nvrhi
cd packages/native
npm run build
node bin/shot.mjs classroom out/classroom.png --quality high --frames 48
node bin/shot.mjs classroom out/raster.png --quality high --frames 48 --no-rt-quality
```

Find both images in `packages/native/out`. Available quality settings depend on the GPU and driver. Interactive windows use DirectComposition for WebView2 overlays by default. See the [Native guide in Chinese](packages/native/README.md) for build options, DLSS Frame Generation and UI composition.
