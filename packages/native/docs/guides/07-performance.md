# 07 · Performance Budgets & Profiling

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema services.batching`
- **Runtime (`inspect`):** `engine.describe('frame')`, `engine.gfx.batching.stats`, `engine.gfx.occlusion.stats`

## Minimal Runnable Snippet
```powershell
# Pure-perf 120-frame benchmark (no DEBUG/GBV/DRED enabled):
npx threedog-native main.mjs --headless --frames 120 --bench --shot out/bench.png
```
`out/bench.png.bench.json` records frame intervals and GPU timings (median and P95), mean process CPU time across threads, draw calls, active lighting and batching. For a slow launch check `startup.phases` in milliseconds. `setup` covers project work before start, `initParts.host` breaks down device initialization and `compile` includes a hidden warm-up draw. Headless runs can report `draw: null`.

## Budgets & Rules
- **Pure-perf isolation:** Never enable D3D12 Debug Layer, GBV, or DRED during performance runs.
- **Repeated meshes.** Share geometry and material for static batches. For moving copies or deforming surfaces see `--schema services.batching`. Compare CPU and GPU times after changing how geometry is submitted.
- **PSO cache:** Pipeline states cache automatically under v3 keys (hashed with root signature digest and stream output) so warm runs skip shader recompilation.

## Opt-Out / Exit Path
- **Occlusion culling:** Defaults to `engine.gfx.occlusion.enabled = false`. Opt in only for heavy interior/occluder scenes (`occ.watch(meshes, boxFn); occ.enabled = true`).
- **Upscaling:** Override via `quality: { upscaler: 'off' | 'fsr3' | 'dlss' }`.

## Common Errors
- Running `--bench` without `--shot`: always pass `--shot <file.png>` so the benchmark summary is written to `<file.png>.bench.json`.
- Misinterpreting cold startup time: measure 1st-run cold vs 2nd-run warm PSO cache separately.
