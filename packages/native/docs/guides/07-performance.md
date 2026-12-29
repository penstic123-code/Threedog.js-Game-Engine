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

For a headless `--shot`, Native synchronizes an already loaded custom WebView2 page before the first scripted step. This gives the page's initial message and the game's reply a chance to paint. The startup wait and final PNG readback are outside the measured intervals. A page that fetches assets later still needs its own readiness check.

Read `workload` over a representative interval. Compare `drawsMedian` with `drawsP95` to spot extra passes. A recurring peak also appears in `drawCadence`. Check the frame graph to identify the pass. The per-frame counters below sum work across views, so the same mesh can contribute several times.

- `mergedDrawsMedian` counts draws saved by joining adjacent compatible opaque meshes after sorting. Plain, untextured basic and standard materials that differ only in tint can share an instance buffer when their other settings match the stock shader, including common roughness and metalness values. Placement batches in `engine.gfx.batching.stats` are counted separately. Custom draws, velocity outputs, and ray tracing keep individual submissions. Use `userData.batch = false` on the source or a parent to opt out.
- `trimmedInstancesMedian` counts instances skipped at the ends of static buffers. The CPU examines up to 1,024 instances per end. The GPU keeps the original instance indices. Check `trianglesMedian` alongside it.
- `initialBufferReadsMedian` counts vertex and index buffer reads already in a compatible initial state, where the graph avoided redundant tracking.

Each field also has a `P95` counterpart. To see the current frame, use `engine.describe('frame')` and inspect `scene.mergedDraws`, `scene.trimmedInstances` and `graph.initialBufferReads`.

For a baseline with one draw per visible mesh per pass, use `batching: false` to disable placement batches and set `root.userData.batch = false` to prevent the Native renderer from merging adjacent draws under that root. Check both `engine.gfx.batching.stats.saved` and `scene.mergedDraws` for zero in an isolated scene.

## First frames and streaming

Check `node .threedog/run.mjs live status` in a development session. The `startup.compileParts` object splits elapsed milliseconds across setup, scene shaders, GI, the hidden warmup draw and the GPU wait. For independent chunks after startup use `await engine.gfx.prepare(chunks, { perFrame: 1 })` before attaching them. Keep each chunk small. Headless and halted calls do not wait for another live frame.

Use `profiler.cpu` for module timings, the slowest of the most recent 64 synchronous job steps and large mesh estimates in `hotspots`. Enable `engine.dev.profile(true)` before sampling if profiling is off. A job's `frame` counts frame-hook cycles since the profile started, including steps without drawing. Pass `{ label: 'north-road' }` to `engine.jobs.add` for named work. Triangle counts describe source geometry. Use `profiler.gpu` for GPU pass timing.

In real-time runs, setting `THREEDOG_NATIVE_DEBUG=0` disables command stepping. A nonzero debug mode can disable command replay and distort performance data.

### A slow first frame under GPU validation

With `THREEDOG_NATIVE_DEBUG=1` and `THREEDOG_NATIVE_GBV=1`, D3D12 can spend minutes on the first `SetPipelineState` calls for complex ray-traced scenes. Native may replay the first frame's commands at the next `beginFrame`, so a pause there can precede GPU submission. Check the CPU call stack and compare the first and second use of the same pipeline. For diagnosis, repeat the same scene with the debug layer on and GBV off. Keep GBV enabled for the validation run and check its receipt after disposal.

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
