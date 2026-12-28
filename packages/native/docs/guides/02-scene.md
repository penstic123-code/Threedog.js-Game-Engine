# 02 · Scene, Camera & Batching

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema services.batching`
- **Runtime (`inspect`):** `engine.gfx.batching.stats` and `engine.describe('scene')`

## Minimal Runnable Snippet
```js
import { createEngine, runFrames } from 'threedog-native';
import { Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight } from 'three/webgpu';

const engine = createEngine({ headless: true, width: 640, height: 360, quality: { preset: 'low', rt: false } });
const geo = new BoxGeometry(0.4, 0.4, 0.4);
const mat = new MeshStandardMaterial({ color: 0x88aa66, roughness: 0.7 });
for (let i = 0; i < 400; i++) {
  const m = new Mesh(geo, mat);
  m.position.set((i % 20) * 1.2 - 12, 0.2, Math.floor(i / 20) * 1.2 - 12);
  engine.scene.add(m);
}
engine.scene.add(new DirectionalLight(0xffffff, 2));
engine.camera.position.set(0, 14, 18);
engine.camera.lookAt(0, 0, 0);

await engine.start();
await runFrames(engine, 2);
console.log(engine.gfx.batching.stats);
await engine.dispose();
```

## Opt-Out / Exit Path
- Mark a dynamic mesh `mesh.userData.noBatch = true` or use `THREE.InstancedMesh` directly when your game manages its own instance buffers.
- Set `engine.gfx.batching.enabled = false` to disable automatic static batching entirely.

## Common Errors
- Repeated materials with identical parameters fail to batch: share one `Material` and `BufferGeometry` instance across scatter meshes.
- Camera fights between game and tooling: use `camera.hold` (with returned session `token`) so temporary holds never overwrite a game-swapped camera.
