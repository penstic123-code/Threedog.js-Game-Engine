# WebGPU and your own TSL materials; patching materials with TSL effects

> **Covers:** WebGPURenderer and TSL: writing your own node materials, engine values as nodes, TSL functions (`detailBump`, `toonBand`, `quantizeColor`, `orderedDither`, `paperGrain`), sky/fog/post nodes; adding TSL shader effects and named slot patches to existing three.js materials (`applyEffects`, `detail`, `lighting`, `season`); `@threedog/shaders` (§2).
> **Use when:** a game needs its own shaders or node materials. Or: you want to layer wind, cloud shadows, surface detail, light shaping, or your own TSL patch onto a built-in or module material (to build a whole TSL material of your own from scratch, see [recipe 22](22-shaders.md)).
> **Shortest:** `applyEffects(mat, { patches: [{ name: 'tint', slot: 'color', tsl: ({ color }) => color.mul(0.9) }] })`.
> **Sections:** WebGPU and WebGL2 · Turning it on · A minimal TSL material · The engine's values are nodes: `engine.gfx.uniforms`, · The engine's shader functions: `threedog/tsl` (`detailBump`, `toonBand`, `quantizeColor`, `orderedDither`, `paperGrain`) · Patches with a `tsl` field (optional · Blending and fog in linear light · Sky and fog hooks: replace the · Post effects as nodes · Textures from nodes: bake with `rtt`, · A consistent style · Dropping a mesh whose material lives · Mistakes, each with the fix · Drawn wrong without a thrown error · GLSL to TSL · 1 Patching materials with TSL effects · Patching a material: a toon shader or any other shader of your own · Patch a slot: your own TSL · Ready-made effects: `detail`, light shaping, seasons · 2 Procedural shaders, textures and 3D LUT (@threedog/shaders)

On the WebGPU route a game draws with three.js node materials (`MeshStandardNodeMaterial` ...) and writes shaders in TSL, three's shading
language in JavaScript. Learn TSL from three: the [TSL guide](https://github.com/mrdoob/three.js/wiki/Three.js-Shading-Language) and
the [WebGPU examples](https://threejs.org/examples/?q=webgpu). The engine's wind, cloud shadows, season tint and the rest are ordinary TSL
functions in `threedog/tsl`, used where you want them. A whole small scene: `threedog lib pull webgpu-tsl`.

Rules (correctness, not taste): a node material is all you need; GLSL does not run here (`ShaderMaterial`, `RawShaderMaterial`,
`onBeforeCompile`, three.js `Pass` objects), and each one fails by name instead of drawing nothing.

## WebGPU and WebGL2
Browser games run on three's `WebGPURenderer` with TSL (nothing to import first: `createEngine` brings it; classic `WebGLRenderer` / `renderer: 'webgl'` has been removed and throws `[renderer-webgl-removed]`). Without browser WebGPU, `WebGPURenderer` runs on its WebGL2 backend automatically (`engine.describe().renderer` says which backend is active and why), for supported TSL materials and effects. Compute and backend-specific features still need capability checks. Native uses its Direct3D backend, not this browser fallback.
- Measure on the hardware you care about (`threedog inspect perf`): on an integrated GPU the WebGL2 backend can be slower than native WebGPU, with a later first frame while shaders compile.

## Turning it on
```js
import { createEngine } from 'threedog';

const engine = createEngine({ canvas: document.getElementById('view') });
await engine.start();  // start() initializes the renderer, so createEngine stays synchronous
console.log(engine.describe().renderer);  // { requested: 'webgpu', backend: 'webgpu' | 'webgl2', reason }
```
Your own `new WebGPURenderer(...)` as `renderer` goes the same way (the engine configures only a renderer it built, recipe 21). When the
browser gives no WebGPU, `fallback` decides, and the console says once which one happened (`[threedog] WebGPU unavailable (...)`):
- `'webgl2'` (default): the same `WebGPURenderer` on its WebGL2 backend. Your TSL keeps working.
- `'error'`: `start()` rejects; the game shows its own message.

Where a material writes alpha below 1 (alpha-to-coverage leaf cards), three's canvas lets the page show through as thin light edges, on every backend. `createEngine({ alpha: false })` makes it opaque everywhere (WebGPU configures it opaque, WebGL2 canvases get a black backing).

## A minimal TSL material
The `THREE` namespace for a node material is `import { THREE } from 'threedog'` or `three/webgpu`; the plain `three` namespace lacks the WebGPU classes. `threedog/tsl` holds only functions, so importing it is never required for the engine to run.

```js
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { color, positionWorld, sin } from 'three/tsl';

const mat = new MeshStandardNodeMaterial({ roughness: 0.5 });  // roughness of a real surface: physicallybased.info (recipe 26 "Physical anchors")
mat.colorNode = color(0x4080ff).mul(sin(positionWorld.y.mul(4)).mul(0.25).add(0.75));  // bands by world height
engine.add(new THREE.Mesh(new THREE.TorusKnotGeometry(0.6, 0.2, 128, 16), mat));
```
A node material is lit, shadowed and fogged by three like its plain twin; you replace only the inputs you set (`colorNode`, `positionNode`,
`normalNode`, `emissiveNode`, `roughnessNode`, `opacityNode` ...).

Node names come from `three/tsl` (`Object.keys(await import('three/tsl'))` lists them, `node_modules/three/src/nodes/` has the source). Noise: `mx_noise_float`, `mx_fractal_noise_float` (MaterialX, also `_vec3`), or `noise` / `hash` below.

## The engine's values are nodes: `engine.gfx.uniforms`, a uniform of your own that changes every frame (`setGroup`)
`engine.gfx.uniforms` are three's own uniform nodes: `uTime`, `uWind`, `uWeatherCloud`, `uSunDir`, `uSunColor`, `uDaylight`
(0 at night, 1 at noon), `uTimeOfDay`, `uFoliageTint`, `uGroundTint` ... (the list: `uniforms` in [the engine API](../api/engine.md)). Put them into
node code as they are; the sky and weather write `.value`: no per-frame code. A value of your own that changes every frame: `uniform(x).setGroup(renderGroup)`, because the default `objectGroup` re-uploads it for every draw.
```js
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { color, float, sin, smoothstep, uniform } from 'three/tsl';

const u = engine.gfx.uniforms;
const glow = uniform(3);  // a value of your own: change glow.value from game code (an op, a quest step)
const lantern = new MeshStandardNodeMaterial({ color: 0x3a2a18 });
const night = smoothstep(0.3, 0.9, float(1).sub(u.uDaylight));
lantern.emissiveNode = color(0xffa040).mul(night.mul(glow)).mul(sin(u.uTime.mul(7)).mul(0.08).add(0.92));  // lights up at dusk, flickers
engine.add(new THREE.Mesh(new THREE.OctahedronGeometry(0.3), lantern));
```

## The engine's shader functions: `threedog/tsl` (`detailBump`, `toonBand`, `quantizeColor`, `orderedDither`, `paperGrain`)
Each is a TSL `Fn` reading the same `engine.gfx.uniforms`; full signatures are
in the package's `types/tsl.d.ts`. Call them on nodes, put the result where it belongs:

| Function | Returns | Typical place |
|---|---|---|
| `wind(positionGeometry, objectOrigin(), amplitude)` | object-space offset (vec3) | `positionNode = positionLocal.add(...)`: grass, leaves, flags, hanging cloth |
| `objectOrigin()` | world origin of the object or instance (vec3) | a per-object phase or random seed |
| `instanceOffset(offset)` | the offset turned and scaled by the drawn instance (vec3) | `wind` on an `InstancedMesh` with rotated instances |
| `cloudShadow(positionWorld)` | 0-1 light factor under drifting clouds | multiply into the color or the direct light |
| `season(color, 0 \| 1)` | the color moved by the calendar's tint (0 foliage, 1 ground) | `colorNode` |
| `detailNoise(p, kind, octaves)` / `detailBump(...)` | gray noise + height / a bumped normal | breaking up flat color; `normalNode` |
| `wrapDiffuse`, `shadowTint`, `rim` | light to add | inside a lighting hook (next section) |
| `waterWave`, `waterSurface(spec)`, `waterFresnel` | wave height / surface color / fresnel blend | a water material of your own |
| `toonBand`, `quantizeColor`, `orderedDither`, `paperGrain` | cel bands / quantized RGB / 4x4 Bayer offset / paper-textured RGB | stylized `colorNode` or `output` slot |

```js
import * as THREE from 'three';
import { MeshLambertNodeMaterial } from 'three/webgpu';
import { color, float, mix, positionGeometry, positionLocal, positionWorld, uv } from 'three/tsl';
import { wind, objectOrigin, cloudShadow, season } from 'threedog/tsl';

const flag = new MeshLambertNodeMaterial({ side: THREE.DoubleSide });
flag.colorNode = season(mix(color(0x803020), color(0xd06040), uv().x), 0).mul(cloudShadow(positionWorld));
flag.positionNode = positionLocal.add(wind(positionGeometry, objectOrigin(), float(0.4)));  // its shadow sways too
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.8, 12, 8).translate(0.6, 2.2, 0), flag);
mesh.castShadow = true;
engine.add(mesh);
```
Stylized primitives compose without uniforms on any backend:
```js
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { color, screenCoordinate, uv } from 'three/tsl';
import { toonBand, quantizeColor, orderedDither, paperGrain } from 'threedog/tsl';

const card = new MeshBasicNodeMaterial();
const cel = color(0xc8a47c).mul(toonBand(uv().x, 3, 0.08));
const grained = paperGrain(cel, uv(), 0.35, 8);
card.colorNode = quantizeColor(grained, 4, orderedDither(screenCoordinate.xy));
engine.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), card));
```
three's shadow pass draws with the material's `positionNode`, so the shadow moves too. On an `InstancedMesh` with rotated or scaled instances the offset must turn with each (`instanceOffset`, or the patch form below).

A program takes 16 vertex inputs on most devices; past that the build stops with a `[vertex-inputs]` error that counts what stacked up and how to
fit. `objectOrigin()` costs 1 per program, `instanceOffset()` 3 more. Textures, samplers: 16 a stage (`[texture-bindings]`).

## Patches with a `tsl` field (optional convenience)
`applyEffects(mat, { wind, season, clouds, patches })` (recipe 22) works on node materials: the engine's own patches carry a TSL version, and a
patch of yours gives `tsl: (ctx) => node`. Same slots, same order and conflict rules; `ctx` holds the slot's value
so far (`ctx.color`, `ctx.position`, `ctx.normal` ...), `ctx.tsl` (three/tsl) and `ctx.fx` (the `threedog/tsl` functions). `ctx.position`
is object space before instancing, so an instanced mesh's offset turns with each instance by itself. Return the new value.
```js
import * as THREE from 'three';
import { MeshLambertNodeMaterial } from 'three/webgpu';
import { applyEffects } from 'threedog';

const leaves = new MeshLambertNodeMaterial({ color: 0x88aa55 });
applyEffects(leaves, { wind: 0.3, season: 'foliage', patches: [
  // darker toward the ground: ctx.color is the vec4 surface color with the map and vertex colors applied
  { name: 'heightShade', slot: 'color', tsl: ({ color, tsl }) => tsl.vec4(color.rgb.mul(tsl.positionWorld.y.mul(0.25).add(0.5).clamp(0, 1)), color.a) },
] });
engine.add(new THREE.Mesh(new THREE.BoxGeometry(0.6, 3, 0.6, 1, 10, 1).translate(0, 1.5, 0), leaves));
```
The `lighting` slot edits light after three summed it: `tsl: (ctx) => ({ directDiffuse, directSpecular, indirectDiffuse, indirectSpecular })`
(any of the four, as nodes). For the sun's direction or its shadow alone, give hooks instead: `start(ctx)` runs
before the lights, `light(light, ctx)` may return a new color node for one light before three lights the surface with it (the
engine's cloud shadow dims the sun this way; return nothing to leave a light alone), `direct(light, ctx)` once per light (`light.direction`, `light.color` with the shadow in it, `light.shadow` 1 lit / 0 shadowed
or null, `light.directional`, `light.light`; what it adds to `ctx.directDiffuse` ... joins the summed light at the patch's place in the
list), `after(ctx)` at the end; `ctx.state` is shared between them. The `if` in `direct` is
plain JavaScript run while the shader is built (which light this is), not a per-pixel branch.
```js
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { applyEffects } from 'threedog';

const coolShade = { name: 'coolShade', slot: 'lighting', tsl: {
  start: c => { c.state.lit = c.tsl.float(1).toVar('coolShadeLit'); },
  direct: (light, c) => { if (light.directional && light.shadow) c.state.lit.assign(light.shadow); },
  after: c => ({ indirectDiffuse: c.indirectDiffuse.mul(c.tsl.mix(c.tsl.vec3(0.8, 0.9, 1.25), c.tsl.vec3(1), c.state.lit)) }),  // bluer fill in shadow
} };
const rock = applyEffects(new MeshStandardNodeMaterial({ color: 0x9a9080 }), { patches: [coolShade] });
engine.add(new THREE.Mesh(new THREE.DodecahedronGeometry(1), rock));
```

## Blending and fog in linear light
Fog is mixed in linear space before tone mapping, so fog does not change colour when the first post effect turns on. Half-transparent and additive surfaces blend in linear light and are tone-mapped once. This is three.js's own model, not a fault in your scene.

## Sky and fog hooks: replace the fog function (`fogNode`)
The engine's sky dome has a node version; nothing changes in how you set it (recipe 18). The hooks (`engine.gfx.sky.clouds`, `engine.gfx.sky.layer`) take `{ tsl }`: see 52's [tsl forms](21-picture-code.md#tsl-forms).
The fog is the `fog()` module (recipe 23). A fog function of your own is a module that takes the slot, `engine.use(myFog(), { replaces: 'fog' })`, and sets `scene.fogNode = fog(color, factor)`. The dome's horizon band and water reflection read a `THREE.Color`, `color(..)` or `uniform(Color)`; with a computed sun-scatter colour, set `scene.fog` to the base horizon colour too. `fog(color, factor)` adds its colour under additive blending: `lightShaft` wants the module's fog.
A sky of your own: three's `SkyMesh` (`three/addons/objects/SkyMesh.js`) through `engine.gfx.sky.replace`.

## Post effects as nodes
On WebGPURenderer the post chain is one three.js `RenderPipeline` (`engine.gfx.post.object()` returns `{ pipeline, scenePass }`). The slots, order
and ownership rules of recipe 21 are unchanged; an effect gives `node: (input, ctx) => color`; a light pixel effect is a `node` too, and neighbouring ones are compiled by three into one fullscreen pass (`T.screenUV`, `T.screenSize` from `ctx.tsl`). `ctx.p` holds a live uniform per number or color param (so `handle.set()` does
not rebuild), `ctx.tsl` is three/tsl, `ctx.scenePass` the scene pass (depth: `ctx.scenePass.getTextureNode('depth')`). The effects of
`@threedog/post-effects` are written this way. An effect that reads depth (volumetric fog, god rays): [recipe 24](24-post.md).
```js
engine.gfx.post.add({ name: 'warmGrade', slot: 'ldr', params: { amount: 0.3 },
  node: (input, { tsl, p }) => tsl.vec4(tsl.mix(input.rgb, input.rgb.mul(tsl.vec3(1.05, 0.95, 0.8)), p.amount), input.a) });
engine.gfx.post.get('warmGrade').set({ amount: 0.5 });  // a uniform write, no rebuild
```
`ldr` runs after tone mapping (display colors 0-1); something that should glow or bleed belongs in `hdr`. An effect with only `create`
(a three.js `Pass`) stops with its name.

## Textures from nodes: bake with `rtt`, tile without seams
`rtt` with `autoUpdate: false` draws a node into a texture once, so a costly pattern is not computed per pixel per frame. Seamless: blend four copies
shifted by one period, weighted by the position in the tile (a little softer mid-tile). Textures from different sources read as one style only once
brought to one way of drawing (recipe 20 §6).
```js
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { rtt, uv, vec2, vec3, mix, color, mx_fractal_noise_float } from 'three/tsl';

const noise = p => mx_fractal_noise_float(vec3(p, 0)).mul(0.5).add(0.5);
const seamless = (st, period) => {  // st: uv over one tile, period: noise cells per tile
  const p = st.mul(period), top = mix(noise(p), noise(p.sub(vec2(period, 0))), st.x);
  return mix(top, mix(noise(p.sub(vec2(0, period))), noise(p.sub(vec2(period, period))), st.x), st.y);
};
const baked = rtt(seamless(uv(), 4), 512, 512, { type: THREE.UnsignedByteType, autoUpdate: false });
baked.value.wrapS = baked.value.wrapT = THREE.RepeatWrapping;
baked.uvNode = uv().mul(6);  // 6 x 6 tiles; set on the node itself (a .sample() copy leaves the bake out of the frame)
const mat = new MeshStandardNodeMaterial();
mat.colorNode = mix(color(0x6b5640), color(0xa89070), baked.r);
engine.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat));
```
Save it (dev, after a frame drew it; WebGPU renderer; width a multiple of 64; values are linear, right for masks and heights). No UVs to
follow (rocks, cliffs): project from three sides. Check either alone: `threedog gallery --shots --material <name> --mode albedo` (recipe 20).
```js fragment
import { triplanarTexture, texture, float } from 'three/tsl';
const r = /** @type {any} */ (engine.renderer), px = await r.readRenderTargetPixelsAsync(baked.renderTarget, 0, 0, 512, 512);
const c = Object.assign(document.createElement('canvas'), { width: 512, height: 512 });
c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer), 512, 512), 0, 0);
c.toBlob(b => Object.assign(document.createElement('a'), { href: URL.createObjectURL(b), download: 'mask.png' }).click());
rock.colorNode = triplanarTexture(texture(rockMap), null, null, float(0.5));  // rockMap: RepeatWrapping
```

## A consistent style
Decide these questions once in `picture/` and let materials share the answers.

| Question | Where it lives | With |
|---|---|---|
| Where does light turn into shade, how hard, what color is the shade | the lighting model; `colorNode` runs before lighting and sees no light | three's PBR with `wrapDiffuse` / `shadowTint` in a hook; three's `MeshToonNodeMaterial` + `gradientMap` (no engine helper); a `LightingModel` of your own |
| Do shapes have lines | `hdr`, before the tone curve | `outline()`, or three's `toonOutlinePass` |
| What moves | `positionNode`; the shadow follows, `castShadowPositionNode` only when it should differ | `wind()`, any node |
| What fills the air | the scene | the `fog()` module (`engine.gfx.fog`); a fog of your own: `scene.fogNode = fog(color, factor)` in a module with `replaces: 'fog'` |
| What does the tone curve do | the renderer, once | `renderer.toneMapping`; `NoToneMapping` when the colors you wrote are the colors you want |
| What is the finished picture's color | `ldr`: display colors after the tone curve, never tone-mapped again | `lut()`, `paletteLut()`, your own node; `grayscale`, `posterize`, `saturation`, `hue` from three/tsl |

```js
import { MeshLambertNodeMaterial } from 'three/webgpu';
import { materialColor } from 'three/tsl';
const mat = new MeshLambertNodeMaterial({ color: 0xe08050 });
mat.colorNode = materialColor;  // read materialColor (not color(hex)) so mat.clone() + color.set() reuses one WGSL pipeline; copy clone.setupLightingModel too
```
For `DoubleSide` cards with upward normals see the `normal` slot below.

Judge it with `threedog shot /your-page --gpu` against the principles of [LOOK.md](../LOOK.md): cover what you just changed; if the rest tells the same light story, the style holds.

## Dropping a mesh whose material lives on
Nothing to do: the engine sweeps WebGPURenderer mesh records 4-8 s after leaving every Scene (`webgpu-record-sweep` in `THREE.md`). Adding one back rebuilds it.

Two things stay yours:
- Call `geometry.dispose()` (or `engine.remove`) when gone for good (`geometry-undisposed` warns on leaks in dev).
- Keep short-lived pools in the scene with `visible = false` to avoid rebuilds. Send `mesh.dispatchEvent({ type: 'dispose' })` when discarding a whole secondary Scene.

## Mistakes, each with the fix
Each block shows the mistake as a comment and the working line under it.
```js
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { color, mix, uv } from 'three/tsl';

// wrong: new THREE.ShaderMaterial({ fragmentShader }) or mat.onBeforeCompile = fn; WebGPURenderer never runs either (start() names the mesh)
const sign = new MeshBasicNodeMaterial();
sign.colorNode = mix(color(0x203060), color(0xf0c080), uv().y);
engine.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 1), sign));
```
An sRGB picture as `scene.background` is tone-mapped consistently with or without post effects (WebGPURenderer tone-maps the whole frame once).
```js
import * as THREE from 'three';
import { MeshLambertNodeMaterial } from 'three/webgpu';
import { float, positionGeometry, positionLocal } from 'three/tsl';
import { wind, objectOrigin, instanceOffset } from 'threedog/tsl';

const grass = new MeshLambertNodeMaterial({ color: 0x6a8a3a });
// On InstancedMesh, positionLocal is already after instanceMatrix: wrap offsets in instanceOffset(), and shrink toward objectOrigin(), never vec3(0)
grass.positionNode = positionLocal.add(instanceOffset(wind(positionGeometry, objectOrigin(), float(0.3))));
engine.add(new THREE.InstancedMesh(new THREE.PlaneGeometry(0.05, 0.4, 1, 3).translate(0, 0.2, 0), grass, 10));  // hint-off(plants): shows the wind material only; real grass and trees: engine.vegetation.define
```
```js
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { color, select, uv, vec3 } from 'three/tsl';

const u = engine.gfx.uniforms, mat = new MeshStandardNodeMaterial();
// wrong: color(0xff0000).add(uv()); vec3 + vec2 gives no error, a channel is dropped or padded silently. Make the types match:
mat.colorNode = color(0xff0000).mul(0.5).add(vec3(uv(), 0).mul(0.5));
// wrong: u.uDaylight.value < 0.5 ? a : b, or u.uTime * 2; JavaScript runs once while the shader is built (and a node times a number is NaN)
mat.emissiveNode = select(u.uDaylight.lessThan(0.5), color(0xffaa44), color(0x000000)).mul(u.uTime.mul(2).sin().mul(0.5).add(0.5));
engine.add(new THREE.Mesh(new THREE.SphereGeometry(0.5), mat));
```
```js
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { Fn, Loop, float, uniform, uv, vec3 } from 'three/tsl';

// wrong: uniform(new THREE.Vector3()).onRenderUpdate(({ value }) => value.copy(p)); the callback is handed the frame, not the value: it RETURNS the new value
const camHeight = uniform(0).onRenderUpdate(() => engine.camera.position.y);
const bands = new MeshBasicNodeMaterial();
// wrong: Loop(...) (or If, or x.addAssign) at the top level, outside an Fn: nothing holds the statement, three drops it with NO error and
// the sum stays 0. The engine warns in dev for a patch's or post effect's code; for your own material nothing tells you
bands.colorNode = Fn(() => {
  const sum = float(0).toVar();
  Loop(4, ({ i }) => { sum.addAssign(uv().x.mul(float(i).add(1)).fract().mul(0.25)); });
  return vec3(sum).mul(camHeight.mul(0.1).clamp(0.5, 1));
})();
engine.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 1), bands));
```
```js
import * as THREE from 'three';
import { RenderTarget } from 'three/webgpu';

// wrong: your own requestAnimationFrame loop calling engine.renderer.render(...); the engine runs the only loop and its post chain
const minimap = new RenderTarget(256, 256), top = new THREE.OrthographicCamera(-20, 20, 20, -20, 0.1, 100);
top.position.set(0, 50, 0); top.lookAt(0, 0, 0);
engine.onFrame(() => engine.gfx.renderOnce(minimap, top));  // one extra picture per frame; a fresh node frame each call
// with a camera the target is linear and not tone mapped (renderOnce(minimap) with no camera would be display pixels): use minimap.texture on a material or a TSL node, which encodes it; a readback is dark
```
```js
import { RenderPipeline } from 'three/webgpu';

// wrong: new PostProcessing(renderer) from older three examples (three 0.187 names it RenderPipeline), and a second pipeline beside the engine's
console.log(engine.gfx.post.object()?.pipeline instanceof RenderPipeline);  // the engine's own, once its chain is built; add effects with engine.gfx.post.add
```
Vertex colors you compute are linear: `new THREE.Color().setHSL(h, s, l)` reads its numbers in the working (linear) space, so a color picked by eye comes out too light: pass `THREE.SRGBColorSpace` as the fourth argument, or write a hex value.
A type mismatch never errors: look at the result (`engine.dev.viewMode('lighting')`, `threedog shot`).
WebGPURenderer builds one program per distinct set of patch uniform objects: the same `applyEffects` options, or one patch object passed to every material,
share one; a fresh patch object per material builds one program each.

## Drawn wrong without a thrown error
These come from WebGPURenderer in three.js r187. Nothing throws and the engine's start check does not name them, so the picture is what shows them.
- `new THREE.Points(geo, new THREE.PointsMaterial({ size: 8 }))` → `const s = new THREE.Sprite(new PointsNodeMaterial({ positionNode: instancedBufferAttribute(attr), size: 8 })); s.count = n; s.frustumCulled = false`: a `Points` object is always 1 px here, and `size` and `sizeNode` work only on the instanced sprite. `engine.gfx.particles` already draws this way.
- `new THREE.LineLoop(geo, mat)` → `new THREE.Line(geo, mat)` with the first point repeated at the end: the renderer skips a `LineLoop` and logs a console error each frame.
- `new THREE.LineBasicMaterial({ linewidth: 4 })` → `Line2` from `three/addons/lines/webgpu/Line2.js` with `LineGeometry` and `new Line2NodeMaterial({ linewidth: 4 })`: line primitives have no width on WebGPU. The addon's plain `LineMaterial` is a `ShaderMaterial`, so it fails by name.
- `mesh.customDepthMaterial = m` (or `customDistanceMaterial`) → `material.castShadowPositionNode`, `material.maskShadowNode`, `material.castShadowNode`: WebGPURenderer ignores the old two. The shadow pass already follows a material's `positionNode`.
- `new THREE.MeshDepthMaterial()` (or `MeshDistanceMaterial`) → a `MeshBasicNodeMaterial` whose `colorNode` reads `depth` from `three/tsl`: neither has a node version, so the mesh draws with an empty `NodeMaterial` after a console error.
- `map.repeat.set(4, 4)` with `texture(map, myUv)` → `texture(map, myUv).setUpdateMatrix(true)`: a texture node given its own UVs ignores `repeat`, `offset` and `rotation`. `texture(map)` alone follows them.
- `new THREE.MeshBasicMaterial({ toneMapped: false })` → draw it outside the frame (`engine.ui`): the flag is never read here, so every material gets the frame's tone mapping.
- `new THREE.MeshStandardMaterial({ dithering: true })` → your own noise in `colorNode`, or a post effect: the flag is never read here, so banding stays.

## GLSL to TSL
The language itself is in three's TSL guide. The lines that catch a port:

| GLSL | TSL (`three/tsl`) |
|---|---|
| `a + b`, `a * b`, `-a`, `1.0 - a` | `a.add(b)`, `a.mul(b)`, `a.negate()`, `a.oneMinus()` |
| `x += y;` | `x.addAssign(y)` (x made with `.toVar()`) |
| `uniform float uAmount;` | `const uAmount = uniform(0.5)`, changed by `uAmount.value = 1` |
| the engine's `uTime`, `uWind`, `uDaylight` | `engine.gfx.uniforms.uTime` ... (the clock every engine effect reads, not three's own `time`) |
| `varying vec3 vPos;` | built in: `positionWorld`, `normalView`...; your own: `node.toVarying()` |
| `gl_FragCoord.xy` | `screenCoordinate.xy` (pixels), `screenUV` (0-1) |
| `position`, `normal`, `uv` attributes | `positionGeometry`, `normalGeometry`, `const st = uv()` |
| moving vertices (`transformed`, `gl_Position`) | `material.positionNode` (object space, after `instanceMatrix`), `vertexNode` (clip space) |
| fragment output color | `colorNode` (lit surface color), `emissiveNode`, `outputNode` (final color) |
| `if (c) {...} else {...}` | `const v = select(c, a, b)`; inside `Fn`, `If` / `Else` blocks |
| `discard;` | `Discard` inside `Fn`, or `alphaTest` with `opacityNode` |
| `#include <threedog_wind>`, `threedogWind(...)` | `import { wind } from 'threedog/tsl'`, `wind(...)` |

## 1. Patching materials with TSL effects
Every material in the engine draws on `WebGPURenderer` with TSL nodes (classic three.js materials like `MeshStandardMaterial` and `MeshToonMaterial` get a node twin automatically). `applyEffects` is the one entry for layering named TSL patches onto an existing material without rewriting the whole shader.

```js fragment
import { applyEffects } from 'threedog';
applyEffects(mat, { wind: 0.03, season: 'foliage' });  // built-in effects (clouds default on)
applyEffects(mat2, { patches: [{ name: 'tint', slot: 'color', tsl: ({ color, tsl }) => tsl.vec4(color.rgb.mul(0.9), color.a) }] });  // custom slot patch
```

A patch is a named piece of TSL attached to a named slot on any material (classic or `*NodeMaterial`). The engine's built-in effects (`wind`, `clouds`, `season`, `detail`, `lighting`) are patches in these same slots.

## Patching a material: a toon shader or any other shader of your own
Any `new THREE.*Material` or `*NodeMaterial` works ([THREE.md](../THREE.md)). The engine patches nothing of yours unless you ask: call `applyEffects(material, { wind, clouds, season, detail, lighting, patches })` for the effects you want. To replace an engine module's material while keeping its own behavior (waves, wind, terrain blending), pass the module's `.patches` (recipe 20 §16):
```js
import { applyEffects } from 'threedog';
engine.gfx.water.material = applyEffects(new THREE.MeshPhongMaterial({ color: 0x3070a0, shininess: 90 }), { patches: engine.gfx.water.patches });
```

## Patch a slot: your own TSL
Write a **named patch** that names a **slot** (where the node runs) and add it with `applyEffects(material, { patches: [...] })`. A patch's `tsl` function receives `ctx`: the slot's current value (`ctx.position`, `ctx.color`, `ctx.normal`, `ctx.output`...), `ctx.tsl` (all of `three/tsl`), `ctx.fx` (the `threedog/tsl` function library plus `ctx.fx.uniform('uTime')` and `ctx.fx.patchUniform(u)`), and `ctx.builder`.
```js fragment
const uGlow = { value: 0.5 };
const tint = { name: 'tint', slot: 'color', tsl: ({ color, tsl }) => tsl.vec4(color.rgb.mul(0.9), color.a) };  // one slot
const sway = { name: 'sway', slot: 'position', shadow: true,  // moves vertices: the shadow follows
  tsl: ({ position, tsl }) => position.add(tsl.vec3(tsl.sin(position.y).mul(0.1), 0, 0)) };
const glow = { name: 'glow', uniforms: { uGlow },
  tsl: {
    color: ({ color, tsl }) => tsl.vec4(color.rgb.mul(0.95), color.a),
    output: ({ output, fx, tsl }) => tsl.vec4(output.rgb.add(fx.patchUniform(uGlow).mul(0.1)), output.a),
  } };  // several slots in one patch
```
The full form, with every field:
```js fragment
const uFuzz = { value: 0.3 };
const fuzz = {
  name: 'fuzz',  // one name per effect; the same name again replaces it
  slot: 'color',
  tsl: ({ color, fx, tsl }) => tsl.vec4(color.rgb.mul(tsl.float(1).sub(fx.patchUniform(uFuzz).mul(0.5))), color.a),
  cacheKey: 'v1',
  uniforms: { uFuzz },  // live values: read with fx.patchUniform(uFuzz)
  needs: { patches: ['season'], data: ['vertexColors'] },
  conflicts: ['wind'],
  shadow: false,
};
```
Slots (the one table is `render/slots.js`; the engine's own wind, clouds, season, detail and lighting use the same names). An unknown slot throws with this list.

<!-- slots:begin (generated from render/slots.js slotTable(); threedog check R42 compares) -->
| slot | NodeMaterial | in scope | meaning |
|---|---|---|---|
| `position` | `positionNode` | ctx.position (vec3, object space), positionGeometry, normalLocal, uv | move vertices in object space, before skinning / instancing / the model matrix (a game's own positionNode still applies after it) |
| `shadowPosition` | `castShadowPositionNode` | ctx.position (vec3, object space), positionGeometry | vertex code for the shadow passes only (depth / point-light distance), replacing this patch's position code there |
| `clipPosition` | `vertexNode` | ctx.vertex (vec4, clip space) | after projection: snap or offset on screen |
| `map` | `colorNode` | ctx.color (vec4; the map applied, vertex colors not yet) | the base color / texture, before vertex colors and every color patch |
| `color` | inside `setupDiffuseColor` | ctx.color (vec4; map and vertex colors already applied) | the surface (diffuse) color before lighting |
| `normal` | inside `setupNormal` | ctx.normal (vec3, view space), faceDirection, positionView | the shading normal (bump, detail) after normal / bump maps |
| `roughness` | `roughnessNode` | ctx.roughness (float); MeshStandard / MeshPhysical only | roughness after the roughness map |
| `emissive` | `emissiveNode` | ctx.emissive (vec3), diffuseColor | emitted light after the emissive map |
| `lighting` | inside `setupLightingModel` | start, light(L, ctx) tints each light, diffuseResponse(cosine) and indirectResponse(rgb) shape diffuse, surfaceResponse(input) replaces their sum, direct(L, ctx) runs per light, after(ctx) shapes totals | shape lighting: cloud shadows, wrap, shadow tint, rim, translucency |
| `output` | inside `setupOutput` | ctx.output (vec4, linear lit color, before fog and tone mapping) | the final lit color, before fog and tone mapping |
<!-- slots:end -->

Several patches in one slot run in the order added. A node build or compile error names the patch and slot.
`MeshBasicMaterial` has no lights, so no `normal` / `lighting` slots; `MeshLambertMaterial` has no `roughness`. A slot the material lacks throws when the patch is added.
Use `tsl.positionWorld` for world space in any fragment patch.

The `normal` slot also fixes grass and card art: with `side: THREE.DoubleSide` three flips the normal of back faces (`faceDirection`), so up-pointing cards shade dark from behind. Write the authored normal back, e.g. `({ normal, tsl }) => normal.mul(tsl.faceDirection)` (undo the flip) or `({ tsl }) => tsl.transformDirection(tsl.vec3(0, 1, 0), tsl.cameraViewMatrix)` (up in view space).

Patches on one material must agree. Each patch declares what it relies on, and a bad combination throws when it is added (or logs once at compile):

| Field | Meaning | Checked |
|---|---|---|
| `needs.data` | Program inputs the code reads: `'instancing'`, `'instancingColor'`, `'vertexColors'`, `'skinning'`, `'batching'` | when the program compiles (console.error once per material) |
| `needs.patches` | Patches it builds on | when added |
| `conflicts` | Patch names it cannot share a material with | when added, both ways |
| `uniforms` | A uniform name belongs to one patch; read engine uniforms with `fx.uniform('uTime')` instead of making your own `uTime` | when added |
| `shadow` | Render steps: without it the color pass only; `true` also runs its vertex code in the shadow passes | - |
| `cacheKey` | Program key segment joined in order; the program also follows the identity of each `tsl` function, so define patch functions once and reuse them (a fresh closure per material costs a program per material) | same name + cacheKey with different code throws |

```js fragment
applyEffects(mat, { wind: 0.03, season: 'foliage', patches: [{ name: 'ripple', conflicts: ['wind'],
  slot: 'color', tsl: ({ color, tsl }) => tsl.vec4(color.rgb.mul(tsl.sin(tsl.positionWorld.x).mul(0.1).add(0.9)), color.a) }] });  // throws: 'wind' and 'ripple' cannot be combined
```

To give one material another cloud shadow or season tint, leave the engine's out (`clouds: false`, no `season`) and write your own patch calling `fx.cloudShadow` / `fx.season`; to replace them on every engine material at once, use `engine.gfx.terms` (recipe 21). For the full `threedog/tsl` function library (`wind`, `cloudShadow`, `season`, `detailNoise`, `wrapDiffuse`, `shadowTint`, `rim`, `translucency`), see [recipe 22](22-shaders.md).

## Ready-made effects: `detail`, light shaping, seasons
Each adds a built-in TSL patch to an existing material, numbers as live uniforms. They are fixed-shape building blocks: when one is not enough, write a custom slot patch (above) or a node material of your own.

**`detail`**: `applyEffects(material, { detail: { noise: 'paper', strength: 0.4 } })`. A noise pattern or texture laid over the surface in world, triplanar or screen space (no UVs needed). Materials with the same `detail` options share one patch and one compiled program; changing a uniform changes all that share it.

| key | meaning |
|---|---|
| `noise` | `'grain'` (default) `'paper'` `'stroke'` `'dabs'` (soft oval dabs, no direction); or `texture: 'name'` (asset name or a `THREE.Texture`) |
| `projection` | `'world'` top-down (default, fine for ground), `'triplanar'` (walls, rocks, characters) or `'screen'`: on screen pixels, so the grain is the same size near and far (illustration, print, painted pictures); world and triplanar grain shrinks with distance and `fade` takes it out |
| `scale` `strength` | repeats per meter (0.25; with `'screen'` pixels per pattern cell, 2), color effect 0-1 (0.35) |
| `mode` `tint` | `'multiply'` (default) `'add'` `'mix'`; tint colors the sample |
| `direction` `stretch` | degrees; stretch along it (strokes default 6): a brush stroke is `{ noise: 'stroke', direction: 20 }` |
| `octaves` | 1-4 noise layers (2) |
| `normal` | relief height in meters (bumps the normal; 0 = off) |
| `roughness` | amount the sample moves roughness (`standard` / `physical`) |
| `fade` | default `true`: the effect fades out where its pattern is smaller than a pixel (far, grazing), so it does not shimmer; `false` keeps it |

Which channels (color, normal, roughness) are on is fixed when the material is made (it is part of the program); the numbers can change any time.
The ground takes the same object as `terrain({ detail })`, its live numbers are `engine.gfx.terrain.uniforms`; which detail suits which ground: recipe 17.

**Light shaping** is a patch in the `lighting` slot. three has no "shadow color": a shadow only removes the sun's light. The ready-made form:
```js fragment
applyEffects(mat, { lighting: { wrap: 0.4, shadowTint: { color: 0x4060a0, strength: 0.6, soft: 0.3 }, rim: { color: 0xffe0b0, strength: 0.4, power: 3, shadowSide: 0 } } });  // a stylized look: numbers from the reference, none physical
```
All numbers are uniforms; materials with the same options share one program. For your own `lighting` slot patch use the `start` / `direct(light, ctx)` / `after(ctx)` hooks (`direct` sees each light; the first directional light is the sun, `light.shadow` its shadow factor):
```js fragment
const rimAndTint = {
  name: 'rimAndTint',
  slot: 'lighting',
  tsl: {
    start: c => { c.state.sun = false; c.state.nl = c.tsl.float(0).toVar(); c.state.shadow = c.tsl.float(1).toVar(); },
    direct: (L, c) => {
      if (!L.directional || c.state.sun) return;
      c.state.sun = true;
      c.state.nl.assign(c.tsl.dot(c.tsl.normalView, L.direction));
      if (L.shadow) c.state.shadow.assign(L.shadow);
    },
    after: c => {
      const T = c.tsl;
      c.indirectDiffuse.assign(c.fx.shadowTint(c.indirectDiffuse, T.vec3(0.4, 0.5, 1.0), 0.6, 0.3, c.state.nl, c.state.shadow));
      c.indirectDiffuse.addAssign(c.fx.rim(T.normalView, T.positionViewDirection, T.vec3(0.5, 0.6, 0.8), 0.4, 3.0, 1.0, c.state.nl));
    },
  },
};
applyEffects(material, { patches: [rimAndTint] });
```
Limits: the ready-made form shapes one directional light (point and spot lights are untouched; cloud shadows do not count as shadow). Live numbers go in the patch's `uniforms`.

**Seasons**: `applyEffects(material, { season: 'foliage' })` (or `'ground'`) tints with the `uFoliageTint` / `uGroundTint` signals: `uFoliageMix` / `uGroundMix` 0 multiplies the tint on, above 0 moves the surface that far toward it.

## 2. Procedural shaders, textures and 3D LUT (@threedog/shaders)
`@threedog/shaders` (monorepo workspace; standalone: `npm i @threedog/shaders`) ships pure-TSL building blocks compatible with both WebGPU and WebGL2 backends: normalized `tsl-textures` (`tslTextures`, `createProceduralMaterial`, `listProceduralTextures`), 8 reusable TSL FX nodes (`voronoiNoise`, `curlNoise`, `triplanarMap`, `hologram`, `forceField`, `caustics`, `kuwahara`), and `.cube` 3D LUT color grading (`parseCubeLut`, `createLut3DTexture`, `lut3d`).

- Also includes `dissolve` (`@threedog/shaders/fx`) and subpaths `@threedog/shaders/textures`, `@threedog/shaders/lut`, and `@threedog/shaders/clouds` (volumetric 3D clouds: recipe 18 §8).
```js fragment
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { color, positionWorld } from 'three/tsl';
import { createProceduralMaterial, voronoiNoise, dissolve, hologram, forceField, caustics, createLut3DTexture, lut3d } from '@threedog/shaders';

const marbleMat = createProceduralMaterial('marble', { scale: 2.5, roughness: 0.35 });
const fxMat = new MeshStandardNodeMaterial({ transparent: true });
const cut = dissolve(color(0x50c8ff), voronoiNoise(positionWorld.mul(2)), 0.35, 0.08, 0xffaa33);
fxMat.colorNode = cut.color.add(caustics(positionWorld, engine.gfx.uniforms.uTime, { intensity: 0.25 }));
fxMat.opacityNode = cut.alpha;
const shieldMat = new MeshStandardNodeMaterial({ transparent: true });
shieldMat.colorNode = forceField(0x44ccff, engine.gfx.uniforms.uTime, { opacity: 0.65 });
const holoMat = new MeshStandardNodeMaterial({ transparent: true });
holoMat.colorNode = hologram(0x33ffee, engine.gfx.uniforms.uTime, { scanlineDensity: 80 });
const lutTex = createLut3DTexture('LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n');
engine.gfx.post.add({ name: 'filmLut', slot: 'ldr', node: input => lut3d(input, lutTex, 0.85) });
```
