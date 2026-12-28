# Particles and decals

> **Covers:** particles: dust, smoke, sparks, splashes; values over life, emitters, soft edges; ribbon trails, sword slashes, projectile trails; decals on walls and ground.
> **Use when:** short-lived effects in numbers.
> **Shortest:** `engine.use(particles({ effects: { dust: { … } } }))`, then `engine.gfx.particles.emit('dust', p)`.
> **Sections:** Where a value comes from · Values over life · Fast emitters · Ribbon trails · Soft edges · Lit particles · The material · Weather · Surface decals · VFX, CSG booleans, fracture and Verlet cloth (@threedog/vfx)

```js fragment
import { particles } from 'threedog';
engine.use(particles({
  default: { color: 0xc8b89a },  // what every effect starts from
  effects: { dust: { max: 300, lifetime: [0.6, 1.2], size: [0.3, 0.8], opacity: [0.6, 0] } },  // the effects, by name
}));
engine.gfx.particles.emit('dust', player.position, { count: 20 });  // a name in effects needs no define()
engine.gfx.particles.define('smoke', { gravity: 0.4, size: [0.5, 2] });
const chimneySmoke = engine.gfx.particles.attach('smoke', chimney, { rate: 8, offset: [0, 2, 0] });
chimneySmoke.remove();
```
One effect uses an instanced sprite quad, normally one draw call; with no options a soft gray dot. Parameters and fallbacks: `api/particles.md`.

## Where a value comes from
Lowest to highest: the neutral fallback, `particles({ default })`, `particles({ effects: { name } })`, `define(name, params)`, then `overrides` of one
`emit` or `attach`. So the picture sits in one table and play code writes only what it decides.

## Values over life
`size`, `color` and `opacity` take one value, `[birth, death]`, or more stops: evenly spaced, or timed from 0 (birth) to 1 (death).
```js
engine.gfx.particles.define('flash', { size: [0.2, 1.5, 0.4] });  // evenly spaced
engine.gfx.particles.define('puff', { opacity: [[0, 0], [0.1, 0.7], [1, 0]] });  // fades in, then out
engine.gfx.particles.define('ember', { color: [[0, 0xffffff], [0.3, 0xffaa33], [1, 0x331100]] });
```
Before the first time and after the last, the end stop holds. A stop list in `overrides` belongs to that batch.

## Fast emitters
`rate` is per second, so a fast emitter leaves beads. `ratePerMeter` is per meter it moves, on top of `rate`, with the particles spread along the path of that step.
```js fragment
engine.gfx.particles.define('trail', { rate: 0, ratePerMeter: 6, lifetime: [0.4, 0.6], max: 200 });
const trail = engine.gfx.particles.attach('trail', rocket);
trail.ratePerMeter = 12;  // live; attach(name, object, { ratePerMeter }) sets it too
```
Set `max` to what the trail needs: a step that earns more keeps the newest. A teleport counts as moving: set `active = false` for a frame around it. While frozen nothing is born.

## Ribbon trails (sword slashes, projectiles, wakes)
For a continuous ribbon mesh instead of discrete particle dots — sword slashes, projectile streaks, magic trails or vehicle wakes — attach a trail with `engine.gfx.particles.addTrail(object3d, opts)`.
```js fragment
const projectileTrail = engine.gfx.particles.addTrail(rocket, {
  width: [0.35, 0.05], lifetime: 0.4, color: [0xffcc44, 0x3366ff], opacity: [0.9, 0], blending: 'additive',
});
const swordSlash = engine.gfx.particles.addTrail(sword, {
  offsetA: [0, 0.2, 0], offsetB: [0, 1.6, 0], lifetime: 0.25, color: [0xffffff, 0x66ccff], opacity: [0.9, 0], blending: 'additive',
});
swordSlash.active = false;  // pause between swings; clear() empties points immediately
swordSlash.remove();
```
- **Billboard mode** (default) faces the camera automatically along the motion path (`width` accepts a scalar or `[head, tail]`). **Blade mode** (`offsetA` + `offsetB` in the object's local space) sweeps the exact 3D arc between hilt and tip.
- Reuses `particles()`'s update loop, `particles.enabled` switch, `gfx.particles` quality budget (default `maxPoints` 32 halves to 16 on `low`), `time.still` freeze, and session scope (auto-clears on load and auto-removes when the object leaves the scene).

## Soft edges
`soft` is the distance in meters over which a particle fades where it meets what writes depth, so smoke on the ground has no hard line. It is off by default, set at `define`, and live
through `fx.uniforms.uSoft.value`.
```js
engine.gfx.particles.define('smoke', { gravity: 0.4, size: [0.5, 2], soft: 0.5 });
```
What it costs, only while a soft effect is on screen: one copy of the depth buffer per render, shared by every soft effect. On WebGPURenderer's WebGL2 backend (the fallback where WebGPU is missing) three's depth copy works only with post and antialias on; elsewhere there the
particles draw hard and the console says so. `soft` applies to the engine's material, not to one of yours.

## Lit particles
By default a particle's color is drawn as given (dust looks the same in a dark mine and in a bright spot). `lit: true` lets the scene's lights light it:
```js
engine.gfx.particles.define('dust', { max: 300, color: 0xc8b89a, opacity: [0.6, 0], lit: true });   // dark away from the light, lit in the light's color beside it
```
three lights it in the shader: point, spot, directional, ambient and hemisphere lights, light probes and the environment map. Each particle is shaded as a
gently rounded card with a soft terminator, brighter on the side toward a light, and glows with a rim of the light's color when it is behind it (smoke scatters light onward),
so a puff against a low sun is not a black cut-out. Area lights do not count.

Shadows: a lit particle receives shadows (it casts none), taken at its centre, so a shadow edge crosses smoke one particle at a time: a soft but slightly clumpy
edge, about one particle wide. They are the largest part of the cost, a shadow lookup per drawn pixel of every overlapping particle, so a game that needs frames back turns them off
with `fx.points.receiveShadow = false` (your value then stays through level changes; a `gfx.particles` level lowers the count, never the shadow). The whole cost is on the GPU, per drawn
pixel: many large overlapping lit particles cost more than unlit ones. Set at `define`, not per batch. A material of your own (below) is drawn as given: it is lit
only if it is a lit material itself.

## The material
```js
import { PointsNodeMaterial } from 'three/webgpu';
const sparks = engine.gfx.particles.define('sparks', { blending: 'additive' });
sparks.material = new PointsNodeMaterial({ size: 8, color: 0xffaa33 });  // drawn as given
sparks.material = null;  // the engine's back
sparks.uniforms.uMaxPx.value = 64;  // live
```
`.material` is the effect's plain three.js node material, `.points` what draws it. Particle age reaches the picture through the geometry attributes `aSize`,
`aAlpha`, `aColor`, `aAngle`: a material that ignores them shows every particle alike, and one that wants the fade reads them, as
`render/fx/particles.tsl.js` does. `aLife` is the life fraction, 0 at birth and 1 at death, for a flipbook, a gradient or a dissolve of your own. Empty slots stay in the
buffer with `aAlpha` 0, so give them size 0 as the engine's shader does.
```js fragment
import { PointsNodeMaterial } from 'three/webgpu';
import { attribute, color, mix, vec4 } from 'three/tsl';
const m = new PointsNodeMaterial({ transparent: true, depthWrite: false, sizeAttenuation: false });
m.colorNode = vec4(mix(color(0x00ff00), color(0xff0000), attribute('aLife', 'float')), attribute('aAlpha', 'float'));
sparks.material = m;  // placed and sized by the engine's nodes, unless m sets positionNode / sizeNode (the particle's place is attribute('aPos', 'vec3'))
```
A flipbook is the same material with a texture (`uv()` runs upward from bottom to top).
```js fragment
import { attribute, float, floor, mod, texture, uv, vec2, vec4 } from 'three/tsl';
// a 4 x 4 sheet, first frame at the top left
const f = floor(attribute('aLife', 'float').mul(16)), col = mod(f, 4), row = floor(f.div(4));
const cell = texture(sheet, vec2(uv().x.add(col).div(4), uv().y.add(float(3).sub(row)).div(4)));
m.colorNode = vec4(cell.rgb, cell.a.mul(attribute('aAlpha', 'float')));
```
`.uniforms` (`uMap`, `uHasMap`, `uScale`, `uMaxPx`) are written whichever material is drawn; a node material of yours can
read them via `uniform()` / `onRenderUpdate`, `uScale` being the pixels per meter at distance 1. Your material is yours: the engine never disposes it, and defining the effect again goes back to
the engine's. The effect is a sprite quad drawn once per particle, so a material of yours must be a node material (recipe 22); any other is refused.

## Weather
Rain and snow are separate, because they follow the camera and fade with the weather: `engine.gfx.weather.systems` (recipe 18).

## Surface decals
Marks projected onto walls, stairs, moving crates or uneven terrain (bullet holes, footprints, scorch marks, AoE rings): install `decals()`, define a kind once, and pass a raycast hit or a position to `engine.gfx.decals.add`.
```js fragment
import { decals } from 'threedog';
import { presets } from '@threedog/kits/presets';
engine.use(decals({ max: 128 }));
engine.gfx.decals.define('scorch', { ...presets.decals.marks, size: 1.2, color: 0x222222 });
const hit = engine.rays.pick(0, 0);
if (hit) engine.gfx.decals.add(hit, { kind: 'scorch', roll: engine.random.next() * Math.PI * 2 });
const ring = engine.gfx.decals.add([12, 0, -6], { ...presets.decals.indicator, size: 3.5, color: 0xffaa44 });
ring.remove();
```
- Over a mesh (`hit.object`, `target`, or a static mesh along `-normal`; InstancedMesh per instance) `DecalGeometry` clips to it and parents to moving targets; a skinned or missed mesh gets none (warns). Over terrain a grid patch follows `engine.ground.height(x, z)`.
- Pool caps (`max` on `decals()` and per `define`) evict the oldest decal automatically; `lifetime` and `fade` fade opacity out before removal (`engine.gfx.decals.clear(kind)` clears live ones).

## VFX, CSG booleans, fracture and Verlet cloth (@threedog/vfx)
`@threedog/vfx` (workspace package; external games: `npm i @threedog/vfx`) combines BVH CSG booleans (`csgBoolean`), lazy WASM watertight manifold booleans (`manifoldBoolean` via `@threedog/vfx/manifold`), deterministic mesh fracture with Rapier rigid-body bridge (`fractureMesh`, `spawnFractureRigids`), pure-TSL VFX presets (`createFireEffect`, `createExplosionEffect`, `createLightningChain`, `createMagicCircle`, `createShieldImpact`), and zero-GC Verlet cloth/rope (`createVerletCloth`, `createVerletRope`), each returning `{ remove(), dispose() }`.
```js fragment
import { csgBoolean, fractureMesh, spawnFractureRigids, createFireEffect, createLightningChain, createMagicCircle, createShieldImpact, createVerletCloth, createVerletRope } from '@threedog/vfx';
import { manifoldBoolean } from '@threedog/vfx/manifold';

const cutout = csgBoolean(new THREE.BoxGeometry(2, 2, 2), new THREE.SphereGeometry(1.1), 'subtract');
engine.add(cutout.mesh);
const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5));
const fractured = fractureMesh(boxMesh, { count: 8, seed: 5, mode: 'voronoi' });  // fractured.shards[], fractured.dispose()
const debris = spawnFractureRigids(engine, fractured, { impulse: 3.5, ttl: 6 });
const watertight = await manifoldBoolean(new THREE.BoxGeometry(1, 1, 1), new THREE.SphereGeometry(0.65), 'union');
const fire = createFireEffect(engine, { position: [0, 0, 0], scale: 1.2 });
const bolt = createLightningChain(engine, { start: [0, 1, 0], end: [4, 2, 0] });
const rune = createMagicCircle(engine, { position: [0, 0.02, 0], radius: 2 });
const shield = createShieldImpact(engine, { position: [0, 1, 0], radius: 1.2 });
const banner = createVerletCloth({ cols: 10, rows: 12, width: 1.2, height: 1.8, pinMode: 'top' });
const bannerH = banner.attachToEngine(engine);
const rope = createVerletRope({ segments: 12, length: 3, pinStart: true });
```
