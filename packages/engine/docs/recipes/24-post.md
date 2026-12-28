# Post effects: the chain and depth effects

> **Covers:** a TSL post effect that reads depth: volumetric fog, god rays; the post effect chain and your own pass.
> **Use when:** an effect needs the distance behind each pixel. Or: adding a post effect.
> **Shortest:** a post node that samples `scenePass.getTextureNode('depth')` (§1). Or: `engine.gfx.post.add({ name, node })`.
> **Sections:** Reading depth in a post node · Volumetric fog: march along the ray · God rays · Post effect chain: your own pass,

Fog you march through, light shafts, haze that thickens with distance, edge or focus effects: they all read the scene depth behind each pixel
and turn it into a distance or a world position. This recipe writes one such effect as a TSL node for `WebGPURenderer`. How effects are ordered, switched and tuned is this recipe's
[Post effect chain](#post-effect-chain-your-own-pass-extra-render-passes) below; the TSL side in general is [recipe 22](22-shaders.md#post-effects-as-nodes).
For distance or height fog on materials, use the `fog()` module (recipe 23).

## Reading depth in a post node
Your node reads the scene depth as `ctx.scenePass.getTextureNode('depth')` (no flag: the scene pass always keeps it).
Turn the stored depth into the view distance with `perspectiveDepthToViewZ` and the camera's near and far. Number and color params are live: `handle.set()` writes
the uniforms in `ctx.p` without a rebuild.
```js
import * as THREE from 'three';

// onRenderUpdate's callback RETURNS the new value (it is not handed one to edit)
function depthHazeNode(input, { tsl: T, scenePass, camera, p }) {
  const near = T.uniform(camera.near).onRenderUpdate(() => camera.near), far = T.uniform(camera.far).onRenderUpdate(() => camera.far);
  const depth = scenePass.getTextureNode('depth').sample(T.screenUV).x;
  const dist = T.perspectiveDepthToViewZ(depth, near, far).negate();
  return T.vec4(T.mix(input.rgb, p.color, T.float(1).sub(T.exp(p.density.mul(dist).negate()))), input.a);
}

engine.gfx.post.add({ name: 'depthHaze', slot: 'hdr',
  params: { color: new THREE.Color(0.72, 0.76, 0.82), density: 0.02 }, node: depthHazeNode });  // color: the horizon; density: clear air in recipe 26 anchors, or the reference
engine.gfx.post.get('depthHaze').set({ density: 0.05 });  // live
```
- The engine's renderer runs a reversed depth buffer (`renderer.reversedDepthBuffer`: stored depth is 1 at near, 0 at far, in float). three's depth helpers (`perspectiveDepthToViewZ`, `viewportLinearDepth`) follow it; a hand compare of the stored value, or of a shadow map's depth, uses `1 - depth` when the flag is set. On the WebGPU backend three's own depth copy (`viewportLinearDepth`) is refused there ("formats do not match": three types its copy 24-bit, the engine's depth is float); the engine's soft particles and light shafts read their own copy typed per target (`render/fx/sceneDepth.tsl.js`). A second `WebGPURenderer` of your own on the same page (a minimap, a preview) takes `reversedDepthBuffer: true` too: three marks a camera reversed when a reversed renderer draws with it and never back, and all `QuadMesh`es share one camera, so a plain renderer's output pass then draws nothing.
- Slot `hdr`: the effect works in linear color, before tone mapping, so a bright sun shaft can bloom after it.
- A world position instead of a distance (height fog, a fog volume): scale the view ray by the view depth and transform with `T.cameraWorldMatrix`.

## Volumetric fog: march along the ray
A raymarch adds up fog in steps from the camera to the depth found above. In TSL the march is a `Loop`, and a `Loop` (like `If` or
`.addAssign`) is a statement: it must be written inside an `Fn`, or three drops it with no error and the fog vanishes (the engine warns in dev
for an effect's node).
```js
function marchedFogNode(input, { tsl: T, p }) {
  return T.Fn(() => {
    const acc = T.float(0).toVar();
    T.Loop(16, ({ i }) => { acc.addAssign(p.density.mul(T.float(i).add(0.5))); });  // your density per step goes here
    return T.vec4(T.mix(input.rgb, p.color, acc.clamp(0, 1)), input.a);
  })();
}
```

## God rays
Light shafts from the sun: sample the color (or a mask: depth at the far plane is sky) along the line from each pixel toward the sun's point on
screen and add it up with falling weight. The sun's screen point is `engine.gfx.uniforms.uSunDir` projected with the camera each frame; when it is
behind the camera, fade the effect out. The color at other pixels needs the input as a texture: `ctx.display.texture(input)`.

## Post effect chain: your own pass, extra render passes
For the engine-managed post chain, **`engine.gfx.post.add(x, { name, slot, order })`** registers an effect from game code or a style pack, so every
registered effect has a name, a handle and a row in `describe().slots` and `describe().render.post`. It returns `{ name, enabled, set(params), remove() }`, and
`engine.gfx.post.get(name)` returns the same handle. A wrong shape throws with nothing added. Native `createEngine({ draw })` instead hands the entire pipeline to the project; managed effects report held and do not draw. Use the managed chain for a local addition, or supply and maintain your own pipeline when taking full control.

`x` is a TSL node function `(input, ctx) => node`, or an effect `{ name, node, slot, order, params, needsBuffers, backend, levels, facts }`: `node(input, ctx)` returns the effect's color node (recipe 22). A three.js `Pass` object throws `[post-effect]` (WebGPURenderer does not draw it): write a node, or take the matching one from `three/addons/tsl/display`. Optional: `needsBuffers` (extra scene outputs), `backend: 'webgpu'` (the WebGL2 backend cannot run it), `levels: { low: { <param>: lower value } }` (its precision point `gfx.<name>`: the low preset, the settings menu and auto quality run it at lower params; never drops it), `facts: () => object` (a function; what it returns is shown in `describe().render.post`).

**An extra render inside your own effect** (a mask pass, a depth of selected objects): draw it in `ctx.borrowRenderer(renderer, () => { renderer.setRenderTarget(myTarget); renderer.render(scene, camera); }, { scene, camera })`. The render target, viewport, scissor, clear color, tone mapping and the scene's override material, background and fog come back afterwards, also when the draw throws; targets and materials stay the effect's to dispose. `clean: true` starts from three's reset state for a quad inside a node frame. Restoring by hand and forgetting one makes the next effect draw into your target.

Each runs in a slot, then by `order` (low first): `scene` (replaces the scene render, one at a time, e.g. pixelation) -> `hdr` (linear color: outline, AO, bloom) -> `tone` (replaces the tone-mapping output, one at a time; it must output display color) -> the engine's own `resolve` stage (not a slot a game can use: `fxaa` at order 0, then `upscale`) -> `ldr` (sRGB: LUT, palette, grain, vignette) -> `final` (SMAA and other last passes).

Render scale below 1 (the low preset's 0.75, the player's slider, adaptive resolution): the drawing buffer stays whole and only the scene pass draws fewer pixels (the buffer times s). Everything up to the upscale point runs at that size; the `upscale` effect then draws it back at the display size with three's `FSR1Node` (EASU edge-aware upsample + RCAS sharpening, strength 0.2). With a temporal antialias effect on (`about.acts: 'antialias'` and velocity, e.g. `temporalAA`) that effect upscales instead (three's `TAAUNode`) and `upscale` only sharpens. `temporalAA` is TAAU at every scale (at s = 1 it is TAAU at 1:1, never a different algorithm), so s crossing 1 does not rebuild it. Its input must be a render target or the scene pass's texture (the chain gives it one); a plain texture node fed to it throws `post-effect` naming the effect. At s = 1 the `upscale` stage is held (nothing to upscale). The upscaler method set to `off` (the settings row `upscaler`, the shared point `render.upscaler`; there is no separate `upscale` row or switch), `pixelSize`, a ratio the game wrote to the renderer and `post.take()` draw a smaller buffer the browser stretches instead (`describe().render.scale.upscaled` says which and why). Native uses its own upscaler (DLSS / FSR 3).

`ctx.width` / `ctx.height` are the display size, for uv offsets in a post effect. A pixel amount inside a scene material uses three's `screenSize` (the scene pass's size: the render resolution when s < 1), never `ctx.width`.

AO is on by default (`ao`, the engine's own effect, exported from `threedog`); bloom and outline are `bloom()`, `outline()` of `@threedog/post-effects`. Without `{ name }` an effect is listed by its function or shader name.

To read the chain: `engine.gfx.post.object()` (`{ pipeline, scenePass }`); it stays the engine's (it rebuilds, resizes, disposes), so change the chain through `engine.gfx.post`, or take it over with `engine.gfx.post.take()` (`own(false)` gives it back). A game that renders the canvas itself (its own composer) takes the frame: the engine stops drawing and warns once `[own-frame]`.
```js fragment
import { bloom, outline, vignette, lut, grain } from '@threedog/post-effects';  // shared effects come from the add-on
const line = engine.gfx.post.add(outline({ thickness: 1.5 })); engine.gfx.post.add(vignette());
line.enabled = false;  // pauses it in place; a settings restriction above this still holds it off
engine.gfx.post.get('vignette').set({ strength: 0.6 });  // default 0.35 (post-effects/index.js:97); params by name; an unknown name throws
engine.gfx.post.add(bloom());  // at the low preset it runs at its lower levels (levels: { low: { ... } }); a level lowers precision, it never drops the effect
engine.gfx.post.add({ name: 'dim', slot: 'ldr', params: { amount: 0.9 }, node: (input, { tsl: T, p }) => T.vec4(input.rgb.mul(p.amount), input.a) });
// a new game adds ao and bloom in picture/post.js
engine.gfx.post.add(grain({ amount: 0.04 }));  // default 0.06 (post-effects/index.js:81); a taste, judged on the shot
```
- `bloom({ strength, radius, threshold })`, defaults 0.35, 0.5, 0.85 (post-effects/hdr.js; glow added, spread 0 to 1, brightness a pixel needs to glow, as a share of what the screen shows): a starting look, not a measurement. A real lens scatters a small share of all light with no threshold, so the physical end is threshold 0 and a small strength; otherwise judge it against the reference. It runs after the auto exposure (default `order` 810; exposure is 800) and before the tone curve, so `threshold` is a share of the exposed picture (about 1 is white) and means the same by day and by night; a surface brighter than 1 glows hard however small: if the frame washes out, raise `threshold` or dim that surface before lowering `strength`. Ordered before the exposure, it cuts at an absolute scene luminance (the `bloom-before-exposure` note). three's own `BloomNode` is also open to you through `engine.gfx.post.add({ node })`.
- The engine ships no effects. `@threedog/post-effects` (import only what you use) has `bloom`, `ao`, `outline`, `dof` (all `hdr`; outline and dof read depth) and `lut` (contrast / saturation / warm-cool / optional 3D LUT, or
  `paletteLut(colors)` for a fixed palette), `grain`, `vignette` (`ldr`), each on both routes. `reflections`, `temporalAA` come from `@threedog/post-effects` too.
  Chromatic aberration is three's node: `post.add({ name: 'chromatic', slot: 'ldr', node: c => chromaticAberration(c, 0.5, vec2(0.5)) })` (`three/addons/tsl/display/ChromaticAberrationNode.js`; pass the center, null throws).
  An added effect is on (`enabled: false` adds it off, for `handle.enabled = true` later). The heavy ones (`bloom`, `ao`, `dof`, outline `normal`/`both`) are the game's call on weak devices (`threedog shot` renders the `high` preset, `--preset low` checks the low one; an effect's own `levels: { low: {...} }` gives it a cheaper form there).
- Glow and a step-style grade (posterize, palette snap, a few-level LUT): a grade run **after** glow cuts its falloff into flat plateaus that read as a grey stain around a light,
  worse the fewer levels, and the default order is that one (`bloom` is `hdr`, a grade `ldr`). Ways out: (1) grade first: the grade gets `slot: 'hdr'` and an `order` below bloom's (the halo may
  leave the palette); (2) keep the grade last and make the glow stepped on purpose; (3) drop the glow and paint the light. Judge on a `threedog shot` close on one bright light against a dark ground:
  a grey flat disc is the trap. (Reasoned on a one-dimensional model, not yet checked with the real passes.)
- On / off: `engine.gfx.post.get('bloom').enabled = false` for every effect, whoever added it, pauses it where it is (place and params stay). Either way
  it comes back in the same place: inside a slot `order` decides, and equal orders keep the order the names were first added in. There is no `createEngine({ post })`. The switch is the shared point `post.<name>.enabled`: `enabled` writes its game layer, a hold of your own goes through `engine.mod('post.bloom.enabled', { owner, set, layer })`, and reading `enabled` gives what runs now.
  The settings menu shows `bloom` / `ao` toggles only when effects with those names exist; a toggle the player turns off sits on the settings layer of that point, above the game and any hold (`describe().render.post` reads `writer: 'settings'`). MSAA is `engine.gfx.post.antialias = on` and works with every effect on.
- A light color effect (a tint, a vignette) is a plain `node`: `engine.gfx.post.add({ name, slot: 'ldr', params: { amount: 0.3 }, node: (color, { tsl: T, p }) => T.vec4(color.rgb.mul(T.float(1).sub(p.amount.mul(T.length(T.screenUV.sub(0.5))))), color.a) })`.
  Neighbouring node effects are compiled by three into one fullscreen pass, in `order`. `ctx.p` holds a live uniform per number or color param (`handle.set()` does not rebuild);
  to sample the image at other uvs (blur, color fringe) use `ctx.display.texture(color).sample(uv)`.
- Outline: `outline({ mode: 'depth' | 'normal' | 'both' })`: `depth` (default, silhouettes), `normal` (creases; draws the scene once more with
  normals, so it costs more), `both`. `fadeWithDistance: false` keeps lines at any distance; `wobble: 1.5` jitters lines by up to 1.5 px at 8 steps a
  second. To exempt objects: `outline({ offLayer: OUTLINE_OFF_LAYER })` and `mesh.layers.enable(OUTLINE_OFF_LAYER)` (one extra render of just those objects; nothing when `offLayer` is `null`).
- Ambient occlusion (darker creases and contact corners): on by default in every chain as the effect `'ao'` (render/fx/ao.tsl.js, three's GTAO node; the `low` level at half resolution); off with `engine.gfx.post.get('ao').enabled = false` or `createEngine({ ao: false })`. `radius` is in world units, `intensity` 0..1 (1 = the occlusion as measured), defaults 1 (metres: room-scale corners darken) and 1, both change in place; a smaller `radius` keeps the darkening to small creases: `engine.gfx.post.get('ao').set({ radius: 0.4 })`.
  It draws the scene once more first (depth and normals, one plain material; three carries over alpha test, alpha map and `positionNode`, so wind-moved leaves keep their motion; transparent objects are left out and do not occlude).
  It darkens only the indirect light (sky, environment, probes), as occlusion physically works: the scene render reads the AO through three's `builtinAOContext`, so the sun and lamps keep their full strength in a sunlit corner, and a corner in shadow darkens as before (engine/render/aoCore.js, the same setup 3dog.native uses). A material whose lighting is all its own (`outputNode`, an unlit `MeshBasicMaterial` without a `lightMap`) gets no AO.

**Known difference, exposure and thresholds:** in the browser the exposure is applied in the `hdr` slot at order 800, after the `hdr` effects below that order; on native the exposure is multiplied in before the `hdr` effects run. An effect with a brightness threshold (`bloom`'s `threshold`) therefore sees different pixel values on the two: the same threshold glows other pixels. The two give the same result for effects without a threshold. Pick the threshold on the backend the game ships on, or test both.

### dof: blur the background (focus blur, bokeh, miniature, tilt shift, cinematic)
`dof` from `@threedog/post-effects` blurs what is away from the focus distance: `engine.gfx.post.add(dof({ focus: 8, range: 3, maxBlur: 5 }))`, then `engine.gfx.post.get('dof').set({ focus: distanceToTarget })` each frame for a follow focus. A small `range` and a large `maxBlur` read as a miniature; a long `range` as a soft backdrop. Not a shadow setting (`engine.gfx.shadows` blur is edge softness).
