# Write three.js; the engine adopts it

The scene, camera, lights, characters and models in the engine are **plain three.js objects** (three r188). Write the three.js you already
know: what the engine can see, it plugs in with no extra call. Only where it cannot know your intent do you write one line.
Picture work (materials, shaders, textures, lights, post passes) always take this route first; engine picture features are optional conveniences on top.
This is the one place that order is stated: a material is `new THREE.*Material` / `*NodeMaterial` before a slot patch, a post
effect is `engine.gfx.post.add({ name, slot, node })` before a ready-made effect.

| You write (plain three.js) | The engine does | The one line, only when you mean it |
|---|---|---|
| `engine.scene.add(obj)` / `group.add(obj)` | registers each root under the scene like `engine.add`: `engine.thing`, `describe().scene`, `thing.set` / `thing.remove` | a stable id so a save finds it: `engine.add(obj, { id: 'mill' })` |
| `new THREE.PointLight(...)` / `SpotLight` added to the scene | a real light, adopted as a thing; counted by `engine.dev.budget` `lights` / `shadowLights`, listed in `describe().render.lights`; a casting light at intensity 0 stops redrawing its shadow map; weather and day-night leave its values alone | many sources, few real lights: `lightPool` (recipe 20) |
| `new THREE.MeshStandardMaterial(...)` | cascaded shadows (`scene.fog` is three.js's own `material.fog`, untouched) | wind sway: `applyEffects(mat, { wind: 0.03 })` |
| `engine.gfx.post.add(pass)`, the one way into the chain (the other renderer's form: recipe 22) | slots it by kind (recipe 24, "Post effect chain"): after the scene render and before tone mapping, FXAA / SMAA last; listed in `post.list()` | a settings name and position: `add(pass, { name: 'glow', order })`, then `engine.gfx.post.get('glow').enabled = false` |
| your own `EffectComposer` / `renderer.render` of the whole canvas, every frame | yields the frame (stops drawing its own, warns once `[own-frame]`); delete your render call to hand it back. A minimap / HUD layer on top (scissor, smaller viewport, or `autoClear = false` with another scene) is not a takeover | - |
| `renderer.setSize` / `setPixelRatio` yourself | the post chain follows on its next draw | - |
| `scene.fog.far = 80`, `sun.intensity = 3`, `renderer.toneMappingExposure = 1.4` | stays: the engine never writes these on its own (the `fog()` module writes only `scene.fogNode`, and three then ignores `scene.fog`) | - |
| a static mesh you want `engine.rays.pick` to hit | - | `engine.rays.addStatic(obj)` (a BVH only pays off for things that do not move) |

`describe().slots` is the one table of what is plugged in where: each row is `{ slot, plugged, file, on, affects }`, for `scene.add` roots (with the file:line that added them), `engine.gfx.post.add` effects, modules and plain lights.

## three.js idioms and who writes the value

Write the three.js first; it works. Know which values the engine **writes on its own** (every frame or on a timer): a direct write
hands it to you (the engine stops and warns once); full list: recipe 21 "Who writes it". Optional on top: `engine.mod(point, ...)` adds owners and layers where several
systems share a value (recipe 03); `engine.view.manual(key)` takes a value without the warning (`manual(key, false)` gives it back);
`engine.describe('picture').picture` says what three.js holds now; `describe().owned` who writes each engine-driven value now.

| three.js idiom | Where it goes in the engine | Engine writes it? | How to take it over |
|---|---|---|---|
| `renderer.toneMapping` | Just set it: `engine.renderer.toneMapping = THREE.ACESFilmicToneMapping` (any three mapping). A curve of your own: a post stage in the `'tone'` slot, `engine.gfx.post.add({ name, slot: 'tone', node })` | Never: three's default (none) stands until you write it | Nothing to take: `describe().render.toneMapping.writer` then says `game` |
| `renderer.outputColorSpace` | Leave it at `SRGBColorSpace` (three's default) | No | Changing it makes every color wrong; `assets.report` flags it |
| `renderer.shadowMap` | On at start on a renderer the engine built; the switch is `engine.gfx.shadows.enabled`; `type` is yours (three 0.187 has no `PCFSoftShadowMap`: blur the edge with a shadow handle's `blur` in meters, or `light.shadow.radius` on a light with no handle, recipe 23 "Filter, bias, softness") | `enabled` when the switch changes | `createEngine({ renderer })` and run your own |
| `scene.environment` | None by default. The sky as a map: `engine.gfx.sky.addEnvironment({ into: engine.scene })` | Only after that call; a map you write stays | Write it; recipe 23 |
| `scene.background` | Starts neutral gray; assign yours, or `engine.gfx.sky.replace(name \| Texture \| Object3D)` with a sky | The sky dome draws over it; a backdrop / skybox writes it every frame | Assign it: the dome hides and the sky stops writing it (`null` draws nothing, so the dome stays) |
| Your own sky (three/addons `SkyMesh`, a dome mesh, a skybox) | `engine.gfx.sky.replace(mySky)`; feed it from `engine.gfx.uniforms` (node uniforms: `uSunDir`, `uDaylight`, `uTimeOfDay`, `uWind`, `uWeatherCloud`) | Never: the engine only hides its dome and adds `mySky` to the scene if it has no parent; time, lights, fog and weather keep running | `engine.gfx.sky.replace(null)` gives the dome back. Per key instead of whole: call `engine.gfx.sky.set({ zenith, mid, horizon, glow, mie })` |
| Lights (`DirectionalLight`, `PointLight`, ...) | `engine.scene.add(light)` before `engine.start()` (a light count change mid-play recompiles shaders; `ClusteredLighting` for many, `lightPool()` for shadow slots and dusk) | Never; `engine.gfx.lights.sun` is a placeholder that nothing writes but you | `createEngine({ lights: false })` leaves the placeholder sun and ambient map out |
| Shadow camera (`light.shadow.camera`, `mapSize`, `bias`) | Your own lights: just do it. Engine sun: it carries the engine's cascades (the sun policy, recipe 23): `engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, maxFar, count })` puts options over them | The engine sun's cascades: the level's count (2 / 3 / 4), reach min(120 m, camera.far), following the camera | `engine.gfx.shadows.add({ kind: 'cascades', light: sun, maxFar, count })` on the engine sun; your own sun: `add({ kind: 'box', light: sun, follow, extent })`; recipe 23 |
| Node inputs and `applyEffects` (`colorNode`, `positionNode`...) | Write node properties on any `*NodeMaterial` (22-shaders.md), or call `applyEffects(m, { patches })` to attach a named, checked patch to any material (recipe 22). Classic `onBeforeCompile` does not run and throws an error (recipe 22); the check reads a material when it enters the scene, so one assigned to a material already in the scene is not caught and simply never runs | Nothing: engine patches compose with your own node properties | - |
| Textures, `CanvasTexture`, `DataTexture` | Set `colorSpace = SRGBColorSpace` on color textures. File textures by name: `engine.assets.manifest({ textures })` then `assets.texture(name)` | No | A texture made in code gets a name too: `assets.manifest({ textures: { brick: () => makeBrick(), sign: mySignTexture } })`, then `map: 'brick'`; it keeps its own repeat / wrap / colorSpace. Baking: recipe 20 |
| `EffectComposer` passes | Not drawn: the engine's renderer runs node effects only, written as a node function `(input, ctx) => node` (or `{ name, node }`) for `engine.gfx.post.add` (recipe 24); `h.remove()` undoes it. A Pass object throws `[post-effect]` | The engine renders the main frame through its own `RenderPipeline` | `engine.gfx.post.take()` for the whole chain. To read it: `engine.gfx.post.object()` (`{ pipeline, scenePass }`, null until post first runs). Read-only: the engine rebuilds, resizes and disposes it. Ready-made nodes: three's `three/addons/tsl/display/*` or `@threedog/post-effects` (recipe 24) |
| Render targets (mirror, minimap, portal, picking) | `engine.onRender(({ renderer, scene, camera, dt }) => { renderer.setRenderTarget(rt); renderer.render(scene, cam); })`; runs after the camera and batching, before the frame (`{ when: 'after' }` after it) | No; the render target is reset to the screen after each `before` callback | The main frame render itself stays the engine's |
| Loaders (`GLTFLoader`, `TextureLoader`, `EXRLoader`, `FBXLoader`, `FontLoader`, exporters) | glTF and png / jpg / ktx2 / hdr textures: `engine.assets.manifest(...)` gives them names, the loading screen and `describe` | No | A hand-made loader works (R21 warns: no name). Formats the manifest cannot load (EXR, FBX, OBJ, typeface fonts) and exporters: use the three.js addon |
| Camera (`fov`, `position`, `far`) | `engine.cameras` (`followRig()`, ...) or `engine.camera` with none added | The live camera rig writes position / fov every frame; terrain view distance rewrites `camera.far` | `engine.cameras.add(shotRig({ position, lookAt }), { priority })` (gives it back on `remove()`), or just write `camera.position` (a manual camera: the rigs stop; `engine.view.manual('camera', false)` resumes). `camera.far` / `fov`: `engine.view.manual('far' \| 'fov')` |
| Meshes (`scene.add(mesh)`) | `engine.add(mesh, { id })` (tracked, saveable) or plain `engine.scene.add(mesh)` | No: auto-batching only merges what the engine places (world records, stream builds, level files); your own meshes stay as you made them | Many static copies of your own mesh: `mesh.userData.batch = true` before adding (recipe 20, 2b) |

Contact shadows: `threedog lib pull contact-shadows`. WebGPU and TSL: recipe 22.

## What the engine changes in three.js (Global changes)
Everything else in three is untouched. Every change below is listed in `describe().threePatches` (`{ id, what, scope, on, offable, lost }`);
an offable one is undone page-wide with `threePatches.off(id)` (`import { threePatches } from 'threedog'`) before creating the objects that should not
see it, for every engine on the page; `engine.dispose()` does not undo a change. A wrapper another library put on `Object3D.prototype.add` stays when `scene-add-hook` is turned off. `lost` says what stops working; a change that cannot be undone says why and `off` throws.

| id | Change | Effect on your code | Off |
|---|---|---|---|
| `occlusion-layers-test` | `layers.test` of a mesh `engine.gfx.occlusion` hides, an own property while it is hidden | `engine.camera` skips the mesh; every other camera, shadows and rays see it. `mask`, `visible` and clones stay yours | no; `engine.gfx.occlusion.enabled = false` removes it |
| `shadow-accessors` | `Mesh.prototype.customDepthMaterial / customDistanceMaterial` become accessors | Unassigned, they return a shadow material only for a mesh whose material carries a vertex-moving engine patch (wind), so its shadow sways too; otherwise `undefined` as in three. An assignment always wins | yes |
| `compare-sample-level` | `WGSLNodeBuilder.prototype.generateTextureCompare` wrapped | WebGPU only: a shadow map compare is written as `textureSampleCompareLevel` (no screen derivative, same picture), so one inside a loop compiles on D3D's FXC (`pcss`); a mipmapped compare texture keeps three's call. | yes |
| `node-setup-position` | `NodeMaterial.prototype.setupPosition` wrapped | WebGPU only: runs the engine's vertex-moving patches (wind) first; other node materials unchanged | yes |
| `scene-add-hook` | `Object3D.prototype.add / remove` wrapped (page-wide) | None to the call itself; the engine sees what enters and leaves its scene at any depth (adopting `scene.add`, cascades, cloud shadow, light counts). Another library wrapping the same methods stacks with it | yes (`scene.add` no longer adopted) |
| `mesh-material-accessor` | After the first tracked scene, a `Mesh.prototype` setter prepares one shared accessor on new `Mesh` and `InstancedMesh` instances. Existing meshes are instrumented on entry. Library accessors still run. | `material` stays an enumerable own property. Each mesh keeps its own value. Only watched scenes observe swaps. | yes (future construction and entries) |
| `renderer-render` | `engine.renderer.render` (that instance only) wrapped | Counts your full-canvas draws so the engine yields the frame; a scissored / smaller-viewport / `autoClear = false` layer (minimap, HUD) does not count | yes |
| `light-idle-shadow` | `shadow.autoUpdate` of your shadow-casting point / spot lights: off while intensity is 0, back on when lit | Only lights whose autoUpdate was on; writing autoUpdate yourself hands the light back; `light.userData.idleShadow = false` opts one out; `describe().render.lights` shows `shadowIdled` | yes |
| `ray-bvh` | `geometry.boundsTree` and an own `mesh.raycast` on meshes of 256+ triangles in `engine.rays.addStatic` | Your `Raycaster` gets the BVH too; your own raycast is kept; the last unregister gives the raycast back and drops a tree the engine built | yes |
| `shadow-cache` | `light.shadow.shadowNode` of a light handed to `engine.gfx.shadows.add({ kind: 'cache' })`: a `ShadowNode` subclass with float depth, a second depth map and a draw filter | Only that light, only after the call; the handle's `remove()` puts three's node back |
| `batching-draw-walk` | `children` of a parent holding batched meshes: those meshes leave the array during the engine's own draw and come back right after | None outside the draw: your code, raycasts and `scene.traverse` see the scene as built. A scene change made inside a render (`onBeforeRender`) on such a parent is lost | yes (three walks every batched original twice a frame again) |
| `native-scene-world` | Native renderer only. A temporary own method on a standard scene intercepts the initial `updateMatrixWorld` call | Restores the original before updates and hooks. JS checks writable poses. C++ stores the hierarchy and propagates changes. Custom updates keep Three's dispatch order | yes, `threePatches.off('native-scene-world')` uses Three's matrix walk. For a single launch `--optimizations no-resident` also bypasses resident projection slots |
| `native-list-order` | Native renderer only. A renderer-owned RenderList can consume the opaque order from C++ once per projection | Three sorts transparent items. Custom comparators and projections with fallback subtrees keep the full Three sort | yes, `threePatches.off('native-list-order')` restores the full sort |
| `native-reflector-camera` | Native renderer only. Its NodeFrame tracks the source of a mirrored camera and the engine's cascade updates | Corrects oblique clipping and keeps depth and shadow transforms paired when adaptive quality defers a view | The camera fix is required. A fixed preset with adaptation off preserves update cadence |
| `picture-writers` | Dev server only: an own get / set on picture values in the engine's scene (lights, `scene.fog`, `scene.fogNode`, tone, exposure, environment, background, material color / emissive / opacity), on plain values in `describe().owned`, on `engine.dev.watch` names and their components | Values pass through unchanged; a write records its writer for `describe('picture').writers` and `engine.explain({ value })` | yes: `threePatches.off('picture-writers')`; accessors stay and only pass values through |
| `reflection-probe-env` | `material.envMap` / `envMapIntensity` on static meshes in `engine.gfx.probes.addReflection({ autoAssign: true })` volumes, never `mesh.material` (shared across zones: the zone with most meshes wins, warns) | Other meshes are plain three; `probe.texture` stays readable; `addTarget()` ignores off | yes: `threePatches.off('reflection-probe-env')`; read `probe.texture` yourself |
| `three-console-hook` | three's `setConsoleFunction` (page-wide): WebGPU pipeline / TSL build-error logs get the material and patch context appended | three's own message prints first, unchanged | yes: `threePatches.off('three-console-hook')`; those errors then print raw |
| `step-pose-blend` | `matrix` / `matrixAutoUpdate` of character and body meshes during a draw | Drawn blended between the last two steps | yes; then stepped motion above 60 Hz |
| `environment-diffuse` | WebGPU Toon node materials, and the node twins of classic Lambert / Phong, without `envMap`: `NodeMaterial.prototype.setupMaterialLightings` | Gets `scene.environment` fill (twins as on WebGL; Toon reads the sky ambient) | yes; then darker on WebGPU |
| `indirect-owner` | `LightsNode.prototype.setupLights` (one owner of a pixel's diffuse indirect light) | A material with a `lightMap` takes its diffuse indirect light from the map alone: hemisphere / ambient lights, `LightProbe`, probe grids, the environment's diffuse and GI are dropped on it, the environment's specular (with three's clearcoat reflection of it) is scaled by map / environment diffuse, ambient occlusion (GTAO, `aoMap`) is off on it; not on the native ray path, where the rays give all indirect light. Inside a GI volume the environment's diffuse and the hemisphere / ambient lights are scaled by 1 - the volume's confidence, its specular and clearcoat reflection by the share of open sky the volume sees | yes; then a lightMap adds on top of the stand-ins and the probes, and GI volumes add on top of the open sky |
| `lightmap-uv` | `NodeMaterial.prototype.setupLightMap` wrapped | WebGPU only: a `lightMap` that is an engine lightmap page pool (a `DataArrayTexture` the engine hangs on baked meshes) is read at layer `page` of the mesh's placement, at `uv1 * s + offset`; any other `lightMap` is read as three does | no (a baked mesh would sample the pool without a layer and its program would not compile) |
| `local-shadow-filter` | `ShadowNode.prototype.getShadowFilterFn` and `PointShadowNode.prototype.getShadowFilterFn` wrapped | WebGPU / node materials: PCF taps of un-held local shadow maps (`PointLight`, `SpotLight`, `ProjectorLight`, plain `DirectionalLight`) project onto the receiver tangent plane with a half-texel slope margin without modifying `light.shadow.*` | yes; then plain local shadow maps with default `bias = 0` compare disk taps at constant depth and show concentric self-shadow rings |
| `shader-error-hook` | `renderer.debug.onShaderError`, when the game set none | Compile errors name the patch; three's log still prints | yes, before the renderer is made |
| `node-twin-dress` | `renderer.library.fromMaterial` of a WebGPURenderer wrapped | WebGPU only: the node twin of a classic material gets its patches | no (patched materials would lose their picture on WebGPU) |
| `node-builder-hook` | `renderer.debug.onNodeBuilderCreated` of a WebGPURenderer wrapped | WebGPU only: your own hook still runs; a later write of yours replaces the engine's | yes |
| `pipeline-internal-scope` | `createRenderPipeline` of the renderer's GPUDevice wrapped | WebGPU only: an 'internal' error scope around the call; a pipeline the driver refuses is named, its post effect held | yes |
| `device-lost-hook` | `renderer.onDeviceLost` of a WebGPURenderer wrapped | WebGPU only: three's hook still runs; a later write of yours replaces the engine's | yes |
| `page-exit-pointer-lock` | `document.exitPointerLock` wrapped (one wrapper for all live engines, gone with the last) | a game-requested unlock reads as the player pressing Esc | yes |
| `occlusion-readback` | `resolveOccludedAsync` of the WebGPU backend (that one instance), once `engine.gfx.occlusion` is on | WebGPU only: an AbortError from a buffer destroyed with the renderer is dropped; any other error still reaches you | no (disposing an engine while occlusion answers are on their way would report an unhandled rejection) |
| `lod-view-camera` | `update` and `clone` of the `THREE.LOD` objects `assets.lod` and a prop's `lod` make | Only the engine camera moves the level, and far off the full model waits on the batch layer with `visible` still true, so rays reach it | yes |
| `webgpu-record-sweep` | A `'dispose'` event sent to objects drawn earlier that have left every Scene for a few seconds, found through WebGPURenderer's private record list | WebGPU only: your `'dispose'` listener on such an object runs; drawing it again rebuilds its record | yes |
| `compile-item-state` | compileAsync item queue | Snapshot shared attachment references and temporarily changed probe scene state. Three restores renderer state before each yield. | yes |


## Getting three.js objects from the engine

| You want | Use |
|---|---|
| THREE itself | `import { THREE } from 'threedog'` (the same copy the engine uses) |
| Scene / camera / renderer | `engine.scene`, `engine.camera` (PerspectiveCamera), `engine.renderer` (WebGPURenderer; falls back to its WebGL2 backend automatically) |
| Player, NPCs | `engine.players.local.character.root`, `engine.characters.npcs.get('name').root` (Group); position `.position` (Vector3) |
| Pickups, template instances | a pickup's model is `engine.world.view(id)` (the `world.add` handle has the `id`); so is a template instance's (exists only near) |
| Level | `engine.level.root`; markers `engine.level.marker('spawn').object / .position` |
| Sun, ambient light, sky dome, fog | `engine.gfx.lights.sun` (DirectionalLight), `scene.environment` (the engine's sky-ground ambient map, or the sky's), `engine.gfx.sky.dome`, `engine.gfx.fog` (the `fog()` module) |
| Water | `engine.gfx.water.sea` (Mesh; null when the game sets no water level), `water.material` (get / set), `water.uniforms`, `water.bodies.get(body)` |
| Particles, weather particles | `.points` and `.material` of the value returned by `particles.define(...)`; `engine.gfx.weather.systems.get(field).material` (the plain material of a weather field) |
| Rigid bodies | `engine.rigid.add(mesh)` returns a handle `{ object, body, remove() }`, or null before Rapier is ready (object is your mesh; `castShadow` / `receiveShadow` keep the values you set, the engine does not change them) |
| Terrain chunks | `engine.terrain.chunks` (Map of chunk data); a chunk's three.js objects: `engine.gfx.terrain.meshes.get(chunk)` (`{ group, mesh }`) |
| Models, textures, animation | `await engine.assets.model('name or path')` (an Object3D copy), `assets.texture(...)`, `assets.animate(model).mixer` |
| Vehicles, navigation, character controller | `engine.rigid.addWheeled(mesh, ...)` returns `{ body, controller }`; `engine.nav.navMesh / query / tileCache / crowd` (they are destroyed and replaced on rebuild; code that caches them compares `engine.nav.version`); `engine.players.local.character.mover.controller` (mover: 'rapier') |
| glTF / compression decoders | `engine.assets.gltf` (GLTFLoader, Meshopt installed), `assets.draco` (DRACOLoader), `assets.ktx2` (KTX2Loader); the last two are created the first time compressed data is met and are null before that |
| A label over a world point | `v.project(engine.camera)` (recipe 11); `hud.marker` also does the edge arrow |
| Rays | `engine.rays.cast(origin, direction)` / `engine.rays.pick(ndcX, ndcY)` return three hits (`object` is the mesh, `face` and `point` unchanged); `{ targets: 'all' }` hits rigid bodies too (the hit carries `entry` and `kind: 'rigid'`); the underlying `engine.rays.ray` (THREE.Raycaster, `firstHitOnly` on) |
| Ray acceleration (BVH) | three-mesh-bvh, without touching three's prototypes: only on meshes in `engine.rays.addStatic` (`ray-bvh` above); every other mesh is plain three. Page-wide BVH for your rays: three-mesh-bvh's documented setup (`Mesh.prototype.raycast = acceleratedRaycast`, ...) |
| Streamed-in objects | `.object` of the handle returned by `engine.stream.add({ position, build })` (the Object3D that build returned; null before it is built) |
| Post-processing | `engine.gfx.post.add(node)`, the one way in (a node function or an effect `{ name, slot, node }`, recipe 22; slots `scene` / `hdr` / `tone` / `ldr` / `final`; on / off and params with its handle); `engine.gfx.post.take()` hands over the whole chain |
| Where the mouse points | Ground: `screenToGround(engine, input.pointer.ndcX, ndcY)` -> Vector3; objects: `engine.rays.pick(input.pointer.ndcX, ndcY)` (registered static objects; for any object pass `{ targets: [object] }`) |

Returned positions are `THREE.Vector3` (the camera's `forward()/right()` are planar `{x, z}`; photo records hold saveable `{x, z}`). Position arguments: "Interface conventions" in `CONVENTIONS.md`.

## Engine conventions when using three.js

1. **Materials**: `new THREE.MeshStandardMaterial(...)` or `new MeshStandardNodeMaterial(...)` is the way. Your own shader code uses TSL (recipe 22) or named TSL slot patches via `applyEffects(mat, { patches: [...] })` (recipe 22). The engine adds effects only to materials it made; yours opt in with `applyEffects(mat, { wind: 0.03 })`.
   With cascaded shadows (`engine.gfx.shadows.add({ kind: 'cascades', light })`), three's `CSMShadowNode` lives on the light and works on every lit material unpatched (recipe 23).
2. **Adding to the scene**: `engine.scene.add(obj)` registers every root (`engine.thing(obj)` says what a save keeps); `engine.add(obj, { id })` only adds a stable id (`recipes/04-content-save.md`). To attach to a character: `player.root.add(hat)`.
3. **Per-frame logic goes in `engine.onFrame(dt => ...)`** (movement and timing use `engine.onFixed`); it returns a handle, cancel with `h.remove()`.
   No own `requestAnimationFrame` loop: the engine owns pausing, test fast-forward and ordering. Rendering the whole canvas yourself takes the frame over
   (post chain, adaptive resolution and photo mode stop); a render target of your own goes in `engine.onRender`.
4. **Snap to ground**: get ground height with `engine.ground.height(x, z)`, or `engine.ground.snap(obj, heightAboveGround)`. Don't raycast the terrain.
   **Rays** always go through `engine.rays.cast / pick`: level meshes are registered automatically; register your own static objects with
   `engine.rays.addStatic(obj)` or `assets.model(name, { static: true })`.
5. **Deleting / freeing resources**: `engine.remove(obj)`, `assets.release(name)` / `trim()`, `engine.unuse(name)`, `engine.dispose()`. `engine.remove` unregisters rays (recipe 20 §12) and skips shared `assets.model()` resources (`assets.release` frees them); `player.remove()` deletes a player (prefer over `character.dispose()`); `dev.clear(owner)` clears debug overrides; `unuse` keeps save data.
6. **The sky lights nothing**: it computes signals and draws the dome; your `picture/` code writes lights, fog and exposure (recipe 21).
7. **Camera**: `engine.camera` is a three.js camera: change its properties, or assign your own real `THREE.PerspectiveCamera` or `THREE.OrthographicCamera` (`engine.camera = cam`, keep the old value to swap back). Rendering, post, picking, shadows and audio all go on with it; any other class, a subclass too, is refused. Aspect, frustum and a rig's projection: recipe 07. Camera rigs (`engine.cameras.add(followRig())`) place the camera every frame; to control the view yourself add a `shotRig` at a higher priority (`cameras.add(shotRig({ position, lookAt }), { priority: 100 })`) and `remove()` it
   (`engine.cameras.live()` shows the camera in charge, or `null`).
8. Collision: the player only respects `engine.colliders` (`add({ shape })`); a mesh alone does not block anyone.
9. **Big code-generated things**: a generator in the manifest, fetched by name (recipe 20 §2). Things needed only nearby: `engine.stream.add({ position, build })`;
   long loops: `engine.jobs.add(function* () { ...; yield; })`, spread over frames.
10. **One copy of the engine and of three per page**: `resolve: { dedupe: ['threedog', 'three'] }` in vite.config.js. A second copy
   (a pack listing threedog under `dependencies`, a linked plus an installed copy) breaks wind shadows and
   cascaded-shadow materials; the engine warns once at load naming both paths [engine-two-copies].

## Example: a spinning windmill (plain three.js + engine conventions)
The same windmill as a template with an id, saved and editable without code, is in `recipes/04-content-save.md` §15.

```js
import { THREE } from 'threedog';
const mill = new THREE.Group(), blades = new THREE.Group();  // plain three.js: meshes and materials as usual
mill.add(blades);
mill.position.set(20, 0, -10);
engine.ground.snap(mill);  // snap to ground
engine.scene.add(mill);  // registered like engine.add; engine.add(mill, { id: 'mill' }) also keeps thing.set changes in saves
engine.colliders?.add({ shape: 'circle', position: mill, radius: 1.3 }); // block the player (with colliders())
engine.onFrame(dt => { blades.rotation.z += dt * 1.5; });
```

## Example: your own rain (three.js drops, a plain call or a module)
`weather({ rain })` if it fits. Your own effect: three.js builds it, a call adds it, a module only when it must clean up or swap.

```js
import { THREE } from 'threedog';
function makeRain({ count = 2000, area = 40, height = 20, speed = 18 } = {}) {
  const pos = new Float32Array(count * 6);  // one short line per drop
  for (let i = 0; i < count; i++) pos.set([(i * 0.618 % 1 - 0.5) * area, i * 0.31 % 1 * height, (i * 0.754 % 1 - 0.5) * area], i * 6);
  const geo = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const drops = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x9fb8d0, transparent: true, opacity: 0.5 }));
  drops.frustumCulled = false;
  const step = dt => {
    for (let i = 0; i < count; i++) {
      const y = (pos[i * 6 + 1] - speed * dt + height) % height;
      pos[i * 6 + 1] = y; pos[i * 6 + 3] = pos[i * 6]; pos[i * 6 + 4] = y + 0.4; pos[i * 6 + 5] = pos[i * 6 + 2];
    }
    geo.attributes.position.needsUpdate = true;
  };
  return { drops, step };
}

// A plain call is enough when the rain stays for the whole game
const rain = makeRain();
engine.scene.add(rain.drops);
engine.onFrame(rain.step);

// A module when it can leave or be swapped: the same code, the callbacks go through ctx.track
const rainEffect = o => ({ name: 'rain', install(e, ctx) {
  const r = makeRain(o);
  e.scene.add(r.drops);
  ctx.track(e.onFrame(r.step));
  ctx.track({ remove: () => e.remove(r.drops) });
} });
engine.use(rainEffect({ count: 4000 }));
```

The engine then does the rest: `engine.unuse('rain')`, a failed install or `{ replaces }` runs what `ctx.track` holds, and two modules of one name or two owners of one slot are refused with the fix. A value that others change too (rain slowing the player) goes through `ctx.mod`.

## Example: wet stone in rain (the engine gives the signal, the game decides)
The weather module knows how hard it rains, not what your stone looks like wet or whether it is slick: that is the game's look and rule.

```js
import { THREE } from 'threedog';
const stone = new THREE.MeshStandardMaterial({ color: 0x777066, roughness: 0.9 });
engine.onFrame(() => { stone.roughness = 0.9 - 0.6 * engine.gfx.uniforms.uRain.value; });  // the look: the game's material reads the rain

let slick = null;  // the rule, if the game wants one: in game time, through the shared value
engine.onFixed(() => {
  const wet = (engine.weather?.current.rain ?? 0) > 0.5 && engine.ground.type(engine.players.local.character.position) === 'stone';
  if (wet && !slick) slick = engine.mod('move.speed', { owner: 'wet-stone', id: 'player', mul: 0.8 });
  if (!wet && slick) { slick.remove(); slick = null; }
});
```

## Code-built models: what three.js already has
Models written in code (recipe 20, 2a) mostly need helpers three.js ships; import them inside the model generator, so the result is cached and baked with the model.
`three`: `LatheGeometry`, `TubeGeometry`, `ExtrudeGeometry` (`extrudePath`), `ShapeGeometry`, `InstancedMesh`, `BatchedMesh`, `CanvasTexture`. `three/addons`: `BufferGeometryUtils` (`mergeGeometries`, `mergeVertices`, `toCreasedNormals`),
`LoftGeometry`, `RoundedBoxGeometry`, `ParametricGeometry`, `TextGeometry`, `DecalGeometry`, `ConvexGeometry`, `Flow` (CurveModifier), `MeshSurfaceSampler`, `SimplifyModifier`, `TessellateModifier`, `EdgeSplitModifier`, `SimplexNoise`, `ImprovedNoise`.

```js
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { SimplexNoise } from 'three/addons/math/SimplexNoise.js';
import { bakeVertexAO } from 'threedog';

const rng = engine.random.seeded(7), simplex = new SimplexNoise({ random: () => rng.next() });  // seeded noise: the same shape every load
// weld first, or the noise opens cracks; mergeVertices compares every attribute, so drop normal and uv (their seams would stay unwelded)
const rock = mergeVertices(new THREE.IcosahedronGeometry(1, 3).deleteAttribute('normal').deleteAttribute('uv'));
const p = rock.attributes.position, v = new THREE.Vector3();
for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i); v.multiplyScalar(1 + 0.25 * simplex.noise3d(v.x, v.y, v.z)); p.setXYZ(i, v.x, v.y, v.z); }
rock.computeVertexNormals();
const slab = new THREE.CylinderGeometry(1.2, 1.4, 0.3).translate(0, -0.9, 0).deleteAttribute('uv');
const model = mergeGeometries([rock, slab]);  // same attributes (position, normal), both indexed
bakeVertexAO(model, { samples: 32, strength: 0.7, occluders: [new THREE.PlaneGeometry(6, 6).rotateX(-Math.PI / 2).translate(0, -1.05, 0)] });
```

Traps: `mergeGeometries` needs the same attributes on every part, all indexed or none. A non-indexed geometry (`geometry.toNonIndexed()`, a merge where one part has no index) gives every triangle its own
vertices, so `geometry.computeVertexNormals()` shades each face flat: weld first with `mergeVertices` (per part, so hard edges between parts stay). `SimplifyModifier.modify` is async in this three version.

| Need | Engine, only what three lacks |
|---|---|
| Parts of one flat color each, into one geometry | `mergeColored([[g, color], ...])` (vertex colors) |
| Ambient occlusion in a code-built model (three's `aoMap` needs a baked texture) | `bakeVertexAO(geometry, { samples, radius, strength, occluders })`: hemisphere rays per vertex (three-mesh-bvh), multiplied into the vertex colors; detail is per vertex, so tessellate big faces first |
| Points over the ground by height, slope and biome | `engine.vegetation.define(name, { rule })` (recipe 17) |
| Far copies of whole areas | `hlod` (recipe 27) |
| Terrain heights | `@threedog/terrain-noise` (recipe 17) |
| Many copies | Auto-batching for copies the engine places, `userData.batch` for yours (recipe 20, 2b) |
