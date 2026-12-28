# 01 · Startup & Entry

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema services` lists optional services without opening D3D12.
- **Runtime (`inspect`):** `engine.describe('capabilities')` and `engine.why.preset()` show what actually booted on the current GPU.

## Minimal Runnable Snippet
```js
import { createEngine, runFrames } from 'threedog-native';
import { Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight } from 'three/webgpu';

const engine = createEngine({ title: 'Demo', width: 1280, height: 720, quality: { preset: 'medium', rt: false } });
engine.scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x6699cc })));
const sun = new DirectionalLight(0xffffff, 2.5);
sun.position.set(4, 8, 5);
engine.scene.add(sun);
engine.camera.position.set(0, 1.5, 4);
engine.camera.lookAt(0, 0, 0);

await engine.start();
await runFrames(engine, 1);
await engine.dispose();
```
Launch via `npx threedog-native main.mjs` (or scaffold a standalone portable folder with `npx threedog-native --init my-game`).

## Opt-Out / Exit Path
- Need full custom rendering? Pass `draw: (scene, camera) => { ... }` to `createEngine` to bypass managed `Quality`.
- Running directly under `node` without the CLI? Pass `node --import threedog-native/register main.mjs`.

## Common Errors
- `THREEDOG_NATIVE_DUAL_THREE`: A static `import ... from 'three'` ran before `threedog-native/register`. Fix: run via `npx threedog-native` or `node --import threedog-native/register`.
- `native-quality-option`: Put `rt`, `preset`, `upscaler`, `ddgi` inside `quality: { ... }`, not at the top level of `createEngine`.
