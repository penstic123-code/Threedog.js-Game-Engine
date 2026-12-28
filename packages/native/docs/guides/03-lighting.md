# 03 · Lighting, Exposure & DDGI

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema lighting`
- **Runtime (`inspect`):** `engine.inspectLighting()` and `engine.why.exposure()`

In a managed `runGame` scene, a visible project directional light on the camera layer replaces the fallback sun even if you configured `renderProfile.sun`. A point light leaves the sun in place. After drawing, check `engine.inspectLighting().attribution.sun` or the `sun` entry in the benchmark JSON. To keep both directions, set top-level `lights: true` and check the combined fill. For project lighting, set `castShadow` on the intended direction. The shadow switch alone does not choose a light.

## Minimal Runnable Snippet
```js
import { createEngine, runFrames } from 'threedog-native';
import { DirectionalLight, HemisphereLight, Mesh, PlaneGeometry, MeshStandardMaterial } from 'three/webgpu';

const engine = createEngine({
  headless: true, width: 640, height: 360,
  quality: { preset: 'medium', rt: false, exposure: { ev100: 0 } },
});
const sun = new DirectionalLight(0xfff4e0, 3.0);
sun.position.set(8, 14, 6);
sun.castShadow = true;
engine.scene.add(sun, new HemisphereLight(0x88b4ff, 0x3b352c, 0.7));
const ground = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: 0x6b675c, roughness: 0.9 }));
ground.rotation.x = -Math.PI / 2;
engine.scene.add(ground);

await engine.start();
await runFrames(engine, 2);
console.log(engine.why.exposure());
await engine.dispose();
```

## Opt-Out / Exit Path
- Fix deterministic exposure with `quality: { exposure: { ev100 } }` or `autoExposure: false`.
- Default Native GI uses raster + optional DDGI probes (`quality: { ddgi: true }`). Heavy per-pixel RTGI/ReSTIR/DLSS-RR lives in the opt-in package `@threedog/native-rt` (`import '@threedog/native-rt'`).

## Common Errors
- Two systems fighting over exposure: inspect `engine.why.exposure().controller` to see whether `quality.exposure`, `autoExposure`, or `game-draw` owns exposure.
- Missing heavy RT pass when `quality.rt: true`: install/import `@threedog/native-rt` or stay on raster + DDGI (`rt: false`).
