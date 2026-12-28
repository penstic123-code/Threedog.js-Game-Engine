# 04 · Post-Processing & Custom Materials

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema material.surface`
- **Runtime (`inspect`):** `engine.describe('quality')` and `engine.describe('capabilities').capabilities.chain.gfxFx`

## Minimal Runnable Snippet
```js
import { createEngine, runFrames } from 'threedog-native';
import { BoxGeometry, DirectionalLight } from 'three/webgpu';
import { color, mix, positionWorld, sin } from 'three/tsl';

const engine = createEngine({ headless: true, width: 640, height: 360, quality: { preset: 'low', rt: false } });
const band = sin(positionWorld.y.mul(8)).mul(0.5).add(0.5);
const mesh = engine.gfx.mesh(new BoxGeometry(1.5, 1.5, 1.5), {
  color: mix(color(0x224466), color(0xcc8844), band),
  roughness: 0.55,
});
engine.scene.add(mesh, new DirectionalLight(0xffffff, 2.5));
engine.camera.position.set(0, 1.2, 3.5);
engine.camera.lookAt(0, 0, 0);

await engine.start();
await runFrames(engine, 1);
await engine.dispose();
```

## Opt-Out / Exit Path
- Standard Three.js `MeshStandardNodeMaterial` / `MeshStandardMaterial` work directly with `engine.scene.add(...)`.
- Disable individual post stages via `engine.gfx.post.get('<name>')?.disable()` or pass `quality: { preset: 'low', rt: false }`.

## Common Errors
- `TSL node` / `Dual Three` mismatch: always import `three/tsl` and `three/webgpu` through the registered Native loader (`npx threedog-native`).
- Post stage silently skipped on `custom-draw`: custom `draw` owns the frame and does not mount managed `Quality` post stages.
