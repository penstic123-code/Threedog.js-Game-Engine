# 05 · Physics, Collision & Rays

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema modules.rigid` and `npx threedog-native --schema services`
- **Runtime (`inspect`):** `engine.describe('capabilities')`

## Minimal Runnable Snippet
```js
import { createEngine, runFrames } from 'threedog-native';
import { BoxGeometry, Mesh, MeshStandardMaterial } from 'three/webgpu';

const engine = createEngine({ headless: true, width: 320, height: 180, rays: true, quality: { preset: 'low', rt: false } });
const wall = new Mesh(new BoxGeometry(4, 2, 0.5), new MeshStandardMaterial({ color: 0x777777 }));
wall.position.set(0, 1, 0);
wall.layers.set(2);
engine.scene.add(wall);
engine.rays.add(wall);

await engine.start();
await runFrames(engine, 1);
const hitLayer0 = engine.rays.cast([0, 1, 3], [0, 0, -1], { mask: 1 });
const hitLayer2 = engine.rays.cast([0, 1, 3], [0, 0, -1], { mask: 1 << 2 });
console.log({ hitLayer0: !!hitLayer0, hitLayer2: !!hitLayer2 });
await engine.dispose();
```

## Opt-Out / Exit Path
- Pass `rays: false` (gameplay enables rays by default) or omit `rigid` if your game uses its own spatial index or fixed-step solver.
- For local headless replay with `tools:true`, call `await engine.dev.step(1/60, {render:false})` after startup. The live session exposes a separate RPC named `engine.step`.

## Common Errors
- Static BVH raycast hitting meshes on another layer: ensure `mesh.layers` and ray `mask` match (`Rays` honors `m.layers.test(caster.layers)`).
- Non-deterministic physics after save/load: persist rigid world snapshots through `engine.saves` and step with fixed `dt`.
