# 3Dog Native Guides

- **Static (`--schema`):** `npx threedog-native --schema [path]` (no GPU)
- **Runtime (`inspect`):** `engine.describe('capabilities')`, `engine.inspectLighting()`, `engine.why.*`
- **Task search:** `threedog how "<task>"`

## Guides

1. [01-startup.md](./01-startup.md) — Entry, `--init`, single-Three, `createEngine`
2. [02-scene.md](./02-scene.md) — Scene, cameras, `Batching`
3. [03-lighting.md](./03-lighting.md) — Lights, exposure owner, DDGI (`@threedog/native-rt`)
4. [04-post.md](./04-post.md) — Post stages, `makeMesh` & TSL materials
5. [05-physics.md](./05-physics.md) — Collision, `rigid`, `Rays` layers
6. [06-saves-ui.md](./06-saves-ui.md) — `Saves`, WebView2 HUD, focus & teardown
7. [07-performance.md](./07-performance.md) — `--bench`, PSO cache, occlusion opt-in
8. [08-observe-pack.md](./08-observe-pack.md) — `--observe`, `--handoff --brief`, `F3`, `pack`
