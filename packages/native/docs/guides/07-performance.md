# 07 · Performance Budgets & Profiling

## Native game frames

`runGame` installs the C++ frame automatically for both new and supplied scenes. The same host owns managed `createEngine` frames. Omit `sceneContract`. Both older spellings select the same owner. Build the matching addon (frame protocol v11) before running a source checkout. The WebGPU product keeps its own rendering pipeline.

The game supplies Three objects, transforms and resources. JS prepares shaders and resources on admission or layout change, then publishes the camera, lighting, display settings and changed records. C++ owns view selection, LOD, culling, compatible adjacent draws, transparent ordering, shadow, probe, reflection, main and display passes. Window and capture use the same final BGRA image. Submission is synchronous on the host device thread.

Use `npm.cmd run live -- profiler.optimizations` to inspect `owner`, `frame`, `quality` and `limitations`. For owner `native` use these fields.

- `frame.mainDraws`, `shadowDraws`, `reflectionDraws` and `postDraws` count actual GPU draws. `shadowProjections`, `probeUpdates` and `mirrorViews` show work for each effect. A probe update alone cannot prove a visible contribution.
- `frame.reflection` separates rendered, reused and skipped views. Compare scissorPixels with targetPixels only for rendered views. Both are areas, not shaded pixel counts. rejected counts objects or instances behind the mirror.
- `frame.coverage` reports independent main and reflected coverage passes, solid sources, block checks and hidden instances. Only complete opaque front-facing geometry can stamp a tile. Instance bounds can reject a block, never establish visibility of a wall.
- `frame.localLighting` counts candidate and rejected light/tile pairs on an 8 × 5 grid per eligible view. maskedTiles counts tiles with a mask available. fullViews counts views with local lights using the complete list (fewer than four, above 32, ranges disabled or no exclusion). Unbounded lights stay in every tile. Custom vertex output, probe and ray hit shading keep the full list. These counts do not measure actual rays saved.
- Bench reports include serial-aligned `rawFrames[].gpuViewsMs` and periodic `measurement.deviceSamples` with DXGI budget and usage. When available, one NVIDIA device also supplies clocks, power and temperature. The meter opens the device monitor before measurement and reports that cost in `measurement.deviceSetupMs`. Sample interval indexes the next measured interval. Compare frequency, background load, resolution and route before attributing timing changes to code.
- `frame.hardwareCullDraws` counts single-sided draws. `opaqueDepthDraws` skips the pixel shader entirely. `maskedDepthDraws` keeps alpha-tested coverage.
- `frame.shadowProjections` counts actual shadow passes. Add `reusedCascades` to get the number of requested splits. A miss is counted once as `shadowCold` (cold, disabled reuse or changed target/mask), `shadowDirty` (caster input) or `shadowMoved` (sun or camera coverage).
- `frame.reusedReflections` counts retained color images. A lit receiver view with changing GI increments `reflectionDynamic` when redrawn. `frame.rayScans` counts TLAS candidate scans, `rayUpdates` builds/refits and `raysReused` retained structures. A scan can still lead to reuse.
- `frame.slots` and `materials` count changed records. `paths.replay.evidence.renderWorld` reports `worldReads`, `worldVisits` and `rasterReads`. Packet replay can be idle during a fully native frame. The `runs` and `ranges` controls govern merging and instance trimming. Use `--optimizations no-views` for fresh shadows and reflections. `no-ranges` disables instance trimming, coverage, receiver cropping, mirror half-space rejection and light masks. `off` disables these optional optimizations while retaining the C++ owner. `auto` restores defaults.
- `engine.quality.describe()` exposes `path.giState`, `path.cascades`, `path.shadowMapSize`, `path.mirrors`, `path.toneMapping`, `path.antialias`, `exposure` and `limitations`. Inspect after a frame. The preset expresses intent. Counts describe execution.

### Built-in picture

Use ordinary standard materials for linear HDR shading with base, normal, metalness, roughness, emissive and alpha maps. Set castShadow on the directional light and relevant meshes, and receiveShadow on receivers. Quality selects 2–4 stabilized cascades. Local lights have no shadow maps. RayQuery DDGI shares resident transforms with raster. Managed defaults depend on device support and scene ownership. Set `quality.ddgi` explicitly if needed. `--no-ddgi` wins. Probe admission shares the engine's drawOnly, batched source, dense scatter and object/material exclusions. Basic and see-through surfaces stay out. Cutouts default to exclusion. Set mesh.userData.raytrace to 'alpha' for coverage or 'opaque' to treat them as solid. Only shadow casters or shadow-only ray overrides can block direct lighting of probe hits.

For a planar reflection, attach a Three reflector target to the same scene with local +Z facing the viewer. Use the reflector directly as a basic node material's colorNode or mix it with a constant color. The default follows the active camera mask. Reserved batch and query layers stay out. Use `setReflectionView` to override layers and exclusions. Call it again after changing an exclusion set. Reflection views do not recurse. The native pass restricts work to the projected receiver bounds and retains full coverage on uncertain bounds. Only unchanged color inputs may reuse the result. A lit view with active probes is refreshed.

The display stage uses horizon-based ambient occlusion on indirect light, exposure, the profile's tone curve, one sRGB encoding and optional FXAA. Use `engine.gfx.post` for `ao`, `autoExposure` and `fxaa`. Set `quality.exposure.ev100` to fix exposure, `renderer.toneMappingExposure` for final trim and `antialias:false` to disable FXAA.

### Changes during play

Three position, quaternion, scale, visibility and common material scalars are tracked on ordinary writable properties. Update instance and attribute buffers with their usual `needsUpdate` flags. For a sparse upload set update ranges in components before marking the buffer. The Native frame sends one interval spanning changed instances and clears ranges after successful submission. Call `engine.renderWorld.edit(mesh).touch()` after replacing attribute or index objects, deleting custom ray flags or making unobserved writes. A changed hierarchy, resource identity or unknown layout can require re-registration. An individual transform, visible flag or scalar color change keeps the frame program.

```js
const edit = engine.renderWorld.edit(mesh)
edit.setTransform({ position: new THREE.Vector3(2, 0, 1) })
edit.setTexture('map', paint)
```

Use `setInstances(first, matrices)` with a contiguous Float32Array, 16 numbers per matrix. Reacquire the edit handle after removal or scene replacement.

### Compatibility limits

Use ordinary Three objects. A shared texture can be replaced without rebuilding the scene. Use Three's `needsUpdate` after editing a buffer or texture. Geometry layout changes, new shader graphs and structural edits still require admission. Use `touch()` for opaque writes. A camera change alone should leave `rasterReads`, JS draw dispatch and material writes at zero. The inspector also counts `coverageTests`, `coverageHidden`, `cellTests`, `cellCulled`, `deformations` and `pathSamples`.

- Meshes, InstancedMesh and BatchedMesh use native draws. Lines and points are single pixel. A line loop uses a strip. Sprite alignment supports the camera basis, center and rotation. Skins require scene bones. A compute dispatch shares position and normal deformation with depth and ray geometry. Vertex colors, skin indices, weights and position/normal morphs are supported. Motion output retains previous deformed positions when a temporal method needs them. Per-instance morphs are outside this contract. An instance index must keep the same identity for temporal reuse. Changing instance count invalidates its old poses.
- Use a basic or standard material. Standard maps include base color, normal, roughness, metalness, emissive, alpha, AO and light maps. Each raster map has its own UV transform and can read UV1. One structured buffer holds active point and spot lights for raster, probe and ray shading. More lights increase shading cost. Enable both casting and receiving on participating objects.
- Use ordinary Three node materials and the post registry as described in [TSL programs](#tsl-programs). The native addon must match the source.
- Use `profiler.optimizations` → `frame`. `rangeDraws` counts additional contiguous windows in place of sparse lookups. `rayScans` counts enumerations, `rayPatches` counts edited poses, and `rayUpdates` counts actual TLAS builds or refits. `hitUploadBytes` measures hit records only. `raySun` marks raster cascades skipped because the main view uses rays and no mirror needs them. `pathReprojection` identifies a frame eligible for history reuse. Pixel rejection still applies.
### Select lighting work

```js
// Keep probe GI, raster sun shadows and shadows from selected local lights.
const quality = { ddgi: true, rt: { localShadows: true }, planarReflections: false }
```

Pass this object as `quality` to runGame or createEngine. After startup assign the same fields on `engine.quality`. Each assignment to `rt` replaces the selection, with omitted effects off. Switching between nonempty subsets updates view constants. Changing the shader family, probe resources or mirror list can republish the scene.

| Option | Enabled | Disabled |
| --- | --- | --- |
| `ddgi` | Hardware probe GI and probe visibility | Ambient and environment lighting remain |
| `rt.sunShadows` | Ray queries in the main view | Directional shadow maps if the light casts shadows |
| `rt.localShadows` | Direct shadows from point and spot lights with castShadow | Direct local illumination without local shadows |
| `rt.reflections` | Glossy reflection rays | Environment and probe specular remain |
| `planarReflections` | Authored TSL reflector views, enabled by default | Skip those views and targets, use the mix base or black for a bare reflector |

The pixel switches also gate shadow rays at reflected hits. Probe tracing keeps its own visibility. The standard Three.js castShadow and receiveShadow flags still apply. Planar mirrors use raster shadows and keep the necessary cascades. With no eligible ray geometry the sun falls back to maps. `render.rayTracing` is the existing master switch and preserves a selected subset across off/on. CLI disables take priority. Check `engine.inspectLighting().path` for rtSunShadows, rtLocalShadows, rtSpecular, sunShadow and mirrors. These describe the active configuration, not a ray count.

- `quality.rt` defaults to false. True selects inline queries for shadows and glossy reflections. `'pathtrace'` uses a raster primary hit, samples secondary bounces and accumulates static frames. Camera motion and animated lights reset the exact sample count. While moving, the accumulation pass can reproject bounded history using the existing motion and depth buffers. Large camera jumps, new targets, membership and binding changes discard history. Blended thin surfaces use alpha transmission and a deterministic glossy reflection. This does not model thick refractive glass. Path mode suspends DDGI and temporal upscaling. The DXR hit table stores base color, emission and optional cutout data. Secondary hits use UV0 and share probe admission rules. Secondary rays do not evaluate arbitrary TSL. ReSTIR and ReGIR from standalone tools are outside the managed frame.
- `quality.upscaler` accepts `'auto'`, `'off'`, `'dlss'` or `'fsr3'`. Automatic full-scale raster stays native. Select `engine.gfx.post.antialias = 'taa'` with automatic upscaling to request DLAA when available. Temporal modes use depth and rigid motion from the same main pass. DLSS Ray Reconstruction also requests material guides on supported hardware. `--no-upscale` pins native resolution. Frame generation needs an eligible window and device. Check the actual method in the inspector. GPU hardware and runtime support vary.

In `packages/native`, run `npm.cmd run test:game-frame` with `THREEDOG_NATIVE_DEBUG=1` and `THREEDOG_NATIVE_GBV=1`. This includes a short window check. See the [acceptance record](../../../../docs/plans/native/2026-12-30-native-render-architecture.md#native-policy) for scope and older checks.

### Diagnosing a Native game

Use the existing `profiler.optimizations` result. Each path reports its request, support, effective switch and observed execution. Required residency cannot be disabled. Standalone replay has no game draw packets. Count an idle optimization as unmeasured benefit, never as an error by itself.

| Evidence | What to check |
| --- | --- |
| `services.rendering.authoredLods` | Observed THREE.LOD groups, manual or empty groups, incompatible baked pairs and reduced levels. Handwritten visibility scripts are outside these counts. |
| `rawModels` | Explicit raw copies skip baked compression and file LOD. Use normal model loading unless raw source access matters. Dynamic raw paths preserve originals in a package. |
| `culling` | Counts disabled frustum tests at publication. Automatic occlusion uses proven opaque geometry. |
| `frame.instanceWrites` and `frame.geometryWrites` | Changed instances and in-place buffer refreshes. Use Three BufferAttribute.addUpdateRange before needsUpdate. A changed count, uncertain layout, wall or BLAS may require a larger update. |
| `frame.modelUploadBytes`, `frame.materialUploadBytes` | GPU table writes. A camera pan alone leaves both at zero. Parent edits update the parent row. New programs and discarded graph history refresh both tables. |
| `frame.instanceCandidates`, `frame.instanceFineTests`, `frame.cellInside` | Candidates include whole blocks. Only intersecting or unindexed instances require fine tests. Fully visible uniform-winding blocks can submit as one span. |
| `frame.instanceIndexBytes` | Ordered indices for sparse visibility or sorting. Contiguous ranges need only the first row. Motion history is separate. |
| `frame.mergedDraws`, `frame.splitDraws` | Cross-surface joins and additional same-surface winding splits are counted independently. `no-runs` disables only cross-surface merges. |
| `rayDiagnostics` | Explicit opaque overrides, omitted cutouts and secondary hit limitations. For a cutout set mesh.userData.raytrace to 'alpha' for candidate coverage tests. Ray hits use UV0. |
| `services.scheduler.workBudget` | Pending compiler jobs, worker pressure and publication. Initial base PSOs use the backend queue. Late shader variants can still compile synchronously. |

Explicit ReSTIR, ReGIR and unsupported GI pass requests fail at startup. They remain standalone experiments. Use quality.rt and quality.ddgi in games. The old query-box mode also fails early. Other limitations are reported once per reason in development. Inspect the current report after changing scene or settings.

Use `npm run test:game-frame` for managed game checks. Scripts importing `examples/fixtures/standaloneQuality.mjs` exercise the experimental renderer only. Their timing and image output are separate.

### Protocol v5 acceptance on 2026-12-30

The 13 Native cases passed across a staged D3D12 debug and GPU validation run. After an initial device reset, ray admission was corrected to exclude non-mesh primitives and reject incomplete triangle ranges. The progressive history check now includes the startup draw. Only failed and pending cases were run after corrections. No frame generation presentation measurement was made.

One 1600 × 900 High headless comparison on the RTX 5060 Laptop used 202 warm-up steps, 203 moving intervals, DDGI and no upscaling. The 5.2271 m route and final PNG matched the recorded baseline. Both recorded zero JS list items, object dispatches, draw checks, binding checks and raster reads. Total draw and triangle counts matched.

| Metric | Previous | Protocol v5 |
| --- | ---: | ---: |
| Process CPU per interval, ms | 2.463 | 1.921 |
| GPU mean, ms | 5.630 | 5.578 |
| Mean FPS | 176.98 | 175.10 |
| Frame median, ms | 5.588 | 5.488 |
| Frame P95, ms | 7.315 | 8.677 |
| Frame P99, ms | 8.006 | 13.951 |
| Maximum, ms | 9.197 | 20.235 |

Whole-frame performance remains open. The new sample started at 0% GPU utilization. Concurrent load during the old recording is unknown. GPU timing covered 200 and 194 matched serials respectively. All 203 intervals remain in each frame distribution. Frame 358 spent 16.692 ms in frame start. Frame 376 included 13.154 ms of observation. Frame 378 waited 10.982 ms for a slot. Headless frame start can submit the previous command graph. These records alone cannot assign causality to individual changes. The comparison covers the raster game with DDGI only.

## Reading older reports and standalone Quality tools

The following packet, cascade, ray and upscaling examples describe the previous host or standalone tooling. Use the game-frame section above for current managed games.

Read `paths.replay.evidence.renderWorld` in `profiler.optimizations`. Start with the counts in this order.

| Question | Evidence |
|---|---|
| Did the view use retained work? | `requests = fullViews + partialViews + compatViews + abortedViews`. A partial view pauses at one or more ordered gaps. A full view can still use Three for transparency. Missing or incompatible counters are null. |
| How much work came back to JS? | Compare `missingItems` (including failed attempts), `coldItems` (registration inputs), `published` (new packets), `reusedItems` (retained sources after omissions) and `fallbackItems` (compatibility sources). They can overlap. `draws` and `byView` count actual native draws. `nativeSegments` counts calls including attempted segments. |
| Who processed the changes? | Compare JS `worldReads`, `rasterReads`, `levelReads` and `rayVisits` with native `worldVisits` and `rasterVisits`. `coverageInputs` counts source entries examined for coverage. Each counter has its own unit. |
| Are layout representatives still active? | Stock supported groups share source updates (`sharedUpdates`, `sharedGroups`) and native buffer patching. `layoutUpdates` counts JS representative refresh attempts for other layouts. Check `reasons` for decision events. Multiple events can belong to one request. |

Built-in characters and rigid bodies publish interpolated motion automatically under this contract. A change advances `revision` while preserving `content`. The renderer reads the affected branches and engine-controlled inputs. C++ patches retained draws and requests the previous transforms needed for velocity. A stable merged group can update its instance matrices when its sources still match in order and the group owns the stream. Transparent items use Three's ordering while eligible opaque items stay resident.

An eligible newly visible object draws in its original position. Consecutive gaps can form a run, without crossing a retained draw. Live stock skin and morph inputs use the same ordering. Edits and GPU disposal retire affected bindings, including users of a shared material. A tree change can relocate surviving packets. Scene replacement retires old edits and draw stamps, even on return to the original scene. Reacquire `engine.renderWorld` and its edit handles after replacement.

Managed LOD selection, shared source updates, some shadow work and dynamic submissions still use JS. A mostly missing view, partial shadow region, arbitrary callback, unsupported custom material, unknown write reported with `touch()` or user-managed visibility can require ordinary projection or scene synchronization. Compare complete frame times before adopting this mode.

- Check `fallback` for scene-wide decisions and `reasons` for view misses. `localRetiredSlots` is a subset of `retiredSlots`. `mergedDraws` counts draws saved by resident runs and `runMatrices` counts their changed source transforms. `worldReads` includes dynamic inputs.
- `rayPatches` counts changed TLAS rows. Ray synchronization consumes mesh changes from world propagation and affected instance inputs. Supported deformations still run the bone and morph update checks. Membership changes, skipped revisions and invalid resources can require a new scan. The GPU acceleration structure can still require a rebuild.
- Run `npm.cmd run test:resident` in `packages/native` with the matching addon for the serial CPU and GPU regression checks. Timing is separate.

- Check `patched`, `historyInputs`, `retiredSlots` and `retiredViews` together. Counts include multiple views of the same object. `casterChecks` counts shadow input inspections and `casterReuses` counts reuses of an input set. Shadow depth reuse is measured separately.
- In `paths.replay.evidence`, `registrationDrawChecks` and `registrationBindingChecks` are subsets of `jsDrawChecks` and `jsBindingChecks`. Earlier reports can undercount registration. Compare `uniformUploadBytes` and `uniformResidentHits` over equal intervals.
- Benchmarks and live recording use nearest-rank percentiles. Inspect `measurement`, `rawFrames` and up to eight `slowFrames`. Completed GPU timestamps are aligned by frame serial and deduplicated. Missing GPU rows remain null. Compare observer cost and sample counts before attributing a change. Earlier methods cannot be mixed into a percentage comparison.
- Check `services.scheduler.workBudget` in a real loop. A stepped capture cannot demonstrate real-time pressure. Model reads release their slot before publication. The original resource owner checks the generation. Pipeline readiness means a usable handle. Texture bytes count accepted graph writes. GPU completion and first use can occur later. Exercise the live path separately with `node examples/production-stream-check.mjs --windowed`.

## Check the current path first

From an initialized Native project, start with `npm.cmd run --silent schema -- optimizations`. It works offline. For task lookup use `node .threedog/run.mjs tools how "FPS drops"`.

Read `optimizations` in an existing `.bench.json`. In a matching development session, `npm.cmd run live -- status` shows a short verdict for each path once ready. Use `npm.cmd run live -- profiler.optimizations` for the details. The read-only call reports the latest frame without stepping. In code use `engine.describe('frame').frame.scene.optimizations`. A report contains the requested mode, actual activity, reasons with example objects when available, and suggestions. Per-frame counts include all views. A benchmark sums counts across measured intervals. `services` is a snapshot of the owners at inspection time.

For an offline breakdown use `npm.cmd run --silent live -- profiler.optimizations --report after.bench.json`. Append `--before before.bench.json` for a comparison. With `--report` the CLI reads only the requested files and never connects to a session. It lists host and GPU leaders, observed exclusions and suggestions. Compare `viewCosts.*.trianglePercent` over submitted intervals with `gpuPercent` over completed GPU frames. Use `gpuPasses.top` to separate named effects.

`conditions` records the output resolution and preset at the first measured boundary. A change to either during measurement sets `changed` and suppresses percentage changes. It also reports headless mode, adaptive mode, the upscaling preset and a SHA-256 digest of all sampled camera world matrices in order. The digest excludes projection jitter. A missing pose leaves the digest null. A mismatch in checked conditions suppresses percentage changes. Check `comparison.unverified`, including the scene and background load. Older reports can lack path evidence, conditions or the full trajectory. Matching endpoints alone cannot establish that the route was identical.

Start with the entire frame. `comparison.status` is `mismatch` for different recorded conditions and `invalid` for missing ready draws or new alias violations. Both withhold percentages. A recorded `upscale: null` means native rendering. An absent field is unknown. Otherwise the status is `unverified`. Check the scene, image parity, other applications, CPU and GPU load separately. The CLI lists longer frame medians or tails in `comparison.slowerFrames`. Inspect frame median, P95, P99 and maximum alongside GPU median and P95, host stages such as `submitMedianMs` and `submitP95Ms`, frame-slot waits and process CPU. A shorter host stage alone cannot establish a faster game.

| Path | What to check | Optional one-launch bypass |
|---|---|---|
| `resident` | Compare changed `transforms` to inspected `nodes`, changed `drawables` to `items`, and derived `bounds` to both. A single edited parent can move a whole subtree. | `no-resident` |
| `replay` | `replayed` and `jsRefresh` describe preparation. `prepared` is part of `jsRefresh`. `nativeDraws` counts actual list submissions from both paths. | `no-replay` |
| `runs` | Compare adjacent opaque merges with existing instancing and the separate placement batcher. An intentional `userData.batch = false` can come from a parent. | `no-runs` |
| `ranges` | Compare tests, omitted copies, skipped triangles and extra submissions. Check the original object's bounds before changing an explicit culling veto. | `no-ranges` |
| `views` | Compare cascade and mirror hits, changed camera and caster inputs, authored budgets and adaptive holds. A cold view also needs an initial draw. | `no-views` |

`active` indicates work observed, `partial` includes both hits and exclusions, and `idle` means no matching work was observed. `fallback` identifies an observed blocker without hits. `disabled` means a launch override. `diagnostic` marks a path affected by validation or a reference mode. A counter alone cannot establish a speedup.

Use `npm.cmd start -- --optimizations no-runs,no-views` to bypass selected paths for one process. Omit the flag or use `--optimizations auto` to restore defaults. `off` bypasses these five optional paths together. Placement batching, the Native backend, ordinary C++ command submission, Three semantics, the quality preset and DDGI keep their own controls. No game or save edit is needed. A replacement drawing pipeline owns its own projection.

For Native resolution, a fixed preset releases automatic steps. Manual Quality steps remain in force. Check the selected upscaler and the actual scale separately. A rejected change keeps the last working selection. `--no-rt` leaves raster probes available. `--no-ddgi` suppresses probe GI even if `quality.giPass` selected probes. Custom GI factories apply only to standalone Quality.

### Where the work runs

Read each path under `paths.<name>.evidence`. Missing counters from older reports stay null.

- **Projection.** C++ holds both hierarchies per renderer and Scene. The ray view uses the original tree. Raster projections can use placement proxies. Reordering children registers a new hierarchy. Visibility changes remap draw slots. Repeated offscreen work on larger scenes can activate spatial cells. `spatialBuilds` counts partitions, `spatialRefits` counts updated cells and `spatialRejected` counts items eliminated before individual tests. Widespread motion switches back to linear tests. JS still checks writable fields and mirrors public matrices.
- **CPU checks.** `resident.jsRasterNodes` counts node checks for raster input. `resident.jsWorldApplies` counts JS visits for matrix and flag writeback. Native can return only changed slots. A still camera sequence can require input checks even when nothing is written back.
- **Submission.** Under `replay`, `jsListItems` counts Three list items built during scene projection. `representatives` counts material refreshes that lead a group. `barriers` counts callback boundaries. A validated sequence can skip individual JS dispatch and encoding across independently checked programs. `nativeSpans` counts sequences, `nativeSpanDraws` their members, and `nativeSpanWords` the 32-bit command words saved relative to the list format. `projectedSpanDraws` counts members resolved from native depth order using the current material bindings. `shadowSpanDraws` and `guideSpanDraws` identify shadow and AO guide work. These subsets can overlap. Training runs that still emit lists contribute no span hits. The same GPU draws execute. JS checks inputs, refreshes materials, runs callbacks and orchestrates views.
- **Remaining JS work.** `jsObjectDispatches` counts individual dispatches, `jsDrawChecks` and `jsBindingChecks` count the corresponding checks, and `jsSpanItems` counts accepted members, including training. These counters overlap. For a stopped sequence inspect `spanAttempts` and `spanStops`. The `spanMissDrawChecks` and `spanMissBindingChecks` subsets measure discarded look-ahead work. Cheap rejections can still take time with both subsets at zero. `spanLeaderReuses` counts a representative found in preflight and used by the immediate draw without looking it up twice. `spanProgramChecks` counts reference-list checks on entry and before submission. `spanProgramReuses` counts members using an earlier check in the same inspection. State never carries across callbacks or later sequences.
- **How paths interact.** A possible mesh run gets the first chance to merge. Once a live batch or material restriction rules that out, later matching restrictions can allow ordered replay. Accessors, proxies and uncertain candidates keep the normal checks. In adaptive secondary views, `span.detail` reserves a paired geometry for per-view LOD selection. Unpaired neighbors remain eligible. A projected sequence needs at least 16 entries and support from the stream. Shorter sequences can still use ordered replay. Zero projected draws alone says little about total CPU cost. An exact ordered hit skips the search for earlier projection candidates. `span.invalidated` means a callback or a resource change interrupted inspection before submission. The next draw uses the current state. Changed buffers are checked against Three's upload version, and disposal forces a generation check. Writable texture references and custom attribute sources still require live checks.
- **Readiness.** `unreadyDraws` counts live draws that reached a missing render pipeline. Check the compile queue and shader errors. An unrelated compilation can run alongside valid shadow or mirror reuse. An incomplete pass cannot seed retained history.
- **Constants.** `uniformUploadBytes` counts writes to the upload ring. `uniformReuseBytes` and `uniformDescriptorReuses` report distinct types of ring reuse. Stable 256-byte bindings can move to a bounded GPU-local page. `uniformPromotedBytes` counts recorded copies, including delayed submissions at frame start. `uniformResidentHits` and `uniformResidentBytes` count bindings served by that page. One material can use several bindings. A change or slot collision can use the ring immediately.
- **Visibility.** Read `ranges` and `services.rendering.occlusion` together. When control is `auto`, eligible opaque triangles can occlude later objects in the current main view without registering a query group. Color can be paired with stock motion vectors. A hidden rigid mesh still advances its per-camera motion history. `coveragePasses`, `coverageSources`, `coverageTests` and `coverageHidden` count inspected lists, contributing meshes, tested candidates and automatic omissions. The resident total `occluded` also includes `queryHidden`. Packed or custom outputs, clipping, uncertain precision, callbacks and custom visibility keep their normal draws. This path needs resident projection, replay, ranges and a validated occluder.
- **Dense geometry.** `ranges.reusedSurfaceRanges` counts exact window selections reused for the same object and camera. A changed clip transform, instance count, attribute version or depth convention triggers a new selection. Other cameras keep separate entries.
- **Levels.** Fixed High selects loaded, compatible levels of a baked `engine.assets.model()` or `engine.assets.lod()` before ray collection and nested views. Read `services.rendering.authoredLods` for the latest managed view. Of the LODs `observed`, `manual` have automatic selection off and `excluded` are outside this view's selection, for example a hidden parent, missing level or custom update. Of those `selected`, `reduced` used a lower level and `incompatible` kept the full one after a failed match. A near full model is normal. The adaptive `detailDraws` counter tracks additional substitutions in secondary views.
- **Shadows.** `anchoredCascades` counts successful coverage checks. `reusedCascades` counts whole-map hits. `shadowRegionViews` counts partial depth updates. `shadowSavedTiles` and `shadowSkippedCasters` count retained tiles and omitted caster draws during those updates. A camera cut, new light basis, sampling change, abandoned graph or unsafe attachment can force a full redraw. Check `engine.describe('frame').frame.memory.aliasLastConflict` if experimental aliasing reports a violation.

### Shared work and game logic

Inspect `services.scheduler.workBudget` for realtime pressure, admitted work, queues and deferred expansions. Job steps and synchronous prewarming share a time allowance. Model reads and mip reads borrow spare I/O capacity. `activeReloads` and `queuedReloads` are subsets of the model counts. A live replacement for a blocked or stale read may borrow one extra slot across the queue. Texture uploads also respect the streamer's byte budget. Under pressure background growth slows and eligible CPU data jobs can yield a worker. Startup, manual stepping, explicit settings and shutdown keep their own rules. The shader compiler and worker pools retain their own queues. `scheduler.pools` shares its source with `engine.describe('workerPools')`. Compare active work with capacity. Idle workers add no simultaneous work.

Ordinary callbacks stay on the JS thread. With `data: true`, an unspecified target can compare JS with native CPU execution for supported independent numeric systems from 2,048 entities. Timing, supported operations and available artifacts decide. An explicit `target: 'js'` keeps the JS implementation. Explicit `'auto'` can also consider the GPU. Check `services.simulation.systems` for the actual target and selection reasons. `simulation.readbacks` counts GPU reads over the life of the data world. Rebuild packaged system caches after changing the native compiler.

## Minimal Runnable Snippet
```powershell
# Pure-perf 120-frame benchmark (no DEBUG/GBV/DRED enabled):
npx threedog-native main.mjs --headless --frames 120 --bench --shot out/bench.png
```
`out/bench.png.bench.json` records frame intervals and GPU timings (median and P95), mean process CPU time across threads, draw calls, active lighting and batching. For a slow launch check `startup.phases` in milliseconds. `setup` covers project work before start, `initParts.host` breaks down device initialization and `compile` includes a hidden warm-up draw. Headless runs can report `draw: null`.

`slotWaitMedianMs` and `slotWaitP95Ms` measure time spent by the CPU waiting for an in-flight frame slot on this device. They exclude graph replay and command submission. GPU timestamps arrive later. Compare distributions over the same route and resolution. Do not subtract the GPU median from the frame median to estimate CPU work.

For a headless `--shot`, Native synchronizes an already loaded custom WebView2 page before the first scripted step. This gives the page's initial message and the game's reply a chance to paint. The startup wait and final PNG readback are outside the measured intervals. A page that fetches assets later still needs its own readiness check.

Read `workload` over a representative interval. Compare `drawsMedian` with `drawsP95` to spot extra passes. A recurring peak also appears in `drawCadence`. Check the frame graph to identify the pass. The per-frame counters below sum work across views, so the same mesh can contribute several times.

To separate geometry cost from submission count, read two sections of the same report.

- `viewTotals` sums the actual draws and triangles across measured intervals. Each of `main`, `aoGuide`, `shadow`, `reflection` and `other` has a `trianglePercent` of that total. A nested shadow contributes only to `shadow`. An instanced draw counts every submitted copy. `main` and `aoGuide` are identified by the active Quality pass and render target. Custom standalone views fall under `other`.
- `gpuViews` gives the mean, median and P95 in milliseconds for the same categories and `total`. The timing of the AO geometry guide is separate from the full-screen AO filter and denoising, which are in `other` with post-processing, compute and unassigned time. Native uses exclusive pass timestamps. It counts each completed GPU frame once, drops partial and untimed results, and never forces a readback. `frames` can be smaller than `intervals` because GPU results arrive later. Missing timing evidence produces `null`. Compare means for a breakdown. Median values can belong to different frames.

For example, a million triangles in an unlit depth pass may cost less than a smaller draw with expensive fragment shading. A high triangle share alone does not identify the slowest pass.

`gpuPasses.top` groups exclusive GPU times by view and label. Its mean includes zero for frames with no matching pass. `activeFrames` shows frequency. Unassigned time includes operations outside named passes. `gpuViews` and `graphCpu` match their own serials to the measured frames and exclude late or incomplete data. `graphCpu` reports C++ graph recording, barrier planning and replay. The older `gpuMedianMs` summarizes available asynchronous polls and can include repeated results.

Native records a breakdown in `graphCpu.recordDetail` on one frame in 32. `sceneEncode` covers visibility, batching and packing, `sceneDraw` covers geometry and command recording, `sceneBind` covers resource resolution including indirect reads, and `otherRecord` covers the rest. Compare their means with the sampled record mean. These elapsed times include scheduling and instrumentation. They are already included in `record`.

Live `profiler.optimizations` exposes `previousGraph` with its own CPU frame number. In bench reports, read `graphCpu.counters` for the matching median and P95 of operations, indirect table visits, initial geometry reads and barrier batches and states. A missing count stays null. `indirectVisits` counts entries examined when reestablishing bindless resource states. The first indirect use in a pass can revisit textures and storage views. Unchanged vertex and index buffers already start with shader read access. `geometryProbes` counts checks for heap membership after incompatible uses such as uploads. `geometryRestores` counts restored read declarations in playback order. Many writes to the same buffer can share one restore. GPU barriers can combine multiple declarations.

`readBindingHits` counts reused read-only texture and sampler bindings in the same draw stream. The cache ends at a target change, dispatch, writable binding or stream boundary. Constants and storage views keep their own update rules. Step mode decodes draws individually and can naturally have no hits.

`renderThread` reports host wall time in milliseconds. Nested stages charge only the innermost measured scope. `world` synchronizes transforms, `collect` updates projection records, `project` culls and builds render items, `submit` prepares and dispatches draw lists, and `rays` prepares the ray scene. `frameStart` includes opening a new frame and can submit the previous one. `drawOther` covers remaining host rendering. `present` measures the host call. `stepOther` includes simulation, hooks and any remaining waits inside the step. These scopes overlap the graph timers. Process CPU time sums all threads. Do not add the two reports or their percentiles. `cameraMotion` records the observed camera position and rotation changes, excluding projection jitter.

- `sceneWalksMedian` counts raster collections, including checks of the main view after an AO guide. An unchanged hierarchy can reuse the C++ order without a new walk. `worldUpdatesMedian` counts native world synchronization attempts completed, `worldFallbacksMedian` counts attempted updates delegated to Three, and `rayWalksMedian` counts visits to the original hierarchy for ray tracing.
- `plainMedian` counts ordinary opaque entries that skip individual render hooks. `replayMedian` counts records using representative uniforms. `jsMedian` counts entries needing JS state preparation, including `preparedMedian` entries that reused a validated RenderObject. A fully clipped record may emit no draw.
- `nativeDrawsMedian` counts nonempty draws submitted through C++ lists, including draws prepared by JS. It overlaps the previous counts. `nativeListsMedian` counts consecutive runs between uploads, state changes and pass boundaries. `templateBuildsMedian` measures new or replaced templates. Check `lastFrame.reasons` for missed replay opportunities. Debug single stepping uses individual commands.
- `reusedWorldsMedian` counts world matrices reused from unchanged local poses and unchanged parent chains. C++ still writes through to Three's public matrices. Changing the hierarchy invalidates the slot cache.
- `reusedCullsMedian` counts views sharing the most recent projection result in one scene gather. All 42 inputs, the root order and the gather must match. The engine still reads live materials and exclusions. `nativeSortsMedian` counts opaque lists that used the C++ order directly. Three still sorts transparent draws and custom lists. `skippedNonCastersMedian` counts entries the stock depth-only cascades removed before culling and sorting. A custom shadow callback can disable early filtering.
- `mergedDrawsMedian` counts draws saved by joining compatible adjacent opaque meshes after sorting. Stock basic and standard materials may vary in tint if the remaining settings match. Placement batches in `engine.gfx.batching.stats` are counted separately. DDGI probes read the original meshes. `velocityMergedMedian` is the subset saved with stock color and motion vectors. A stationary run can survive a camera pan. Motion or a changed slot can send it back to individual draws. Packed outputs, project callbacks and per-pixel rays keep individual draws. Set `userData.batch = false` on the source or a parent to opt out.
- `trimmedInstancesMedian` counts skipped instances. The ordinary path examines up to 1,024 instances per end. For expensive static batches of up to 32,768 instances, C++ can also skip three interior gaps, each saving at least 196,608 vertex or index entries. Above 512 instances it caches bounds for 32 adjacent IDs at a time. Mark changed matrices with `instanceMatrix.needsUpdate = true` as in Three. `extraSpansMedian` counts the additional submissions. Original IDs, order and motion history stay intact. Setting `frustumCulled = false` disables these tests.
- `trimmedTrianglesMedian` counts triangles saved within retained copies or a standalone rigid mesh. Whole omitted instances count separately under `trimmedInstancesMedian`. Dense complete triangle lists from 32,768 triangles can use local bounds for blocks of 256 consecutive triangles, up to 32 copies and 8,192 block tests per draw. One source draw produces at most four ranges sharing the same bindings, GPU buffers and pipeline. The split policy charges each additional draw the cost of 65,536 triangles. `reusedSurfaceRangesMedian` counts repeated selections in the same outer render with identical clip inputs, instance count and matrix version. Set `needsUpdate` on edited position and index attributes. Custom vertex deformation, partial ranges, groups and animated geometry keep their usual path. These optimizations also apply at fixed high quality.
- `reusedCascadesMedian` counts unchanged depth-only sun maps. `reusedReflectionsMedian` counts identical single-bounce planar views with supported unlit inputs. These paths can run with a fixed preset. Updated geometry, material or texture inputs, explicit refreshes and writes to a retained target invalidate its history.
- With adaptive quality on, the built-in `native.views` step runs in the lighting group. Under load, level 1 may defer an eligible moving view by one frame. Slow movement keeps the nearest cascade current. Camera cuts, incompatible inputs and authored shadow budgets bypass the hold. Level 2 can select an already loaded baked mesh for a small shadow or reflection draw. The main view and ray queries keep the original object. `deferredCascadesMedian`, `deferredReflectionsMedian` and `detailDrawsMedian` report that work. A fixed preset alone never requests these reductions.
- `mainDrawsMedian` and `mainTrianglesMedian` cover the main Quality pass. The corresponding `aoGuide`, `shadow` and `reflection` counters cover the AO geometry guide, shadow maps and planar reflectors. A cached pass contributes zero.
- `initialBufferReadsMedian` counts vertex and index buffer reads already in a compatible initial state, where the graph avoided redundant tracking.

Each field also has a `P95` counterpart. In `engine.describe('frame').frame`, `scene.secondaryViews` reports the current mode, level and recently observed candidates. A seen candidate can still be rejected. The per-frame counters in `scene` report actual work. A median of zero is possible for a step that runs every other frame.

For a baseline without automatic mesh merging, use `batching: false` to disable placement batches and set `root.userData.batch = false` to prevent the Native renderer from merging adjacent draws under that root. Check both `engine.gfx.batching.stats.saved` and `scene.mergedDraws` for zero in an isolated scene.

After a hierarchy change, a detached subtree's internal draw records can be retired at the next frame boundary. Reattaching recreates the records. Shared materials, geometry, skeletons and their CPU texture data remain game-owned. A renderer can discard an unused bone texture upload after its final binding has gone.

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
- **Occlusion culling.** Leave `engine.gfx.occlusion.enabled` untouched for automatic same-view coverage. Explicitly assign `false` to disable it. Assigning `true` on a Native game throws before JS query proxies can be installed. The default getter reports the query switch only.
- **Upscaling:** Override via `quality: { upscaler: 'off' | 'fsr3' | 'dlss' }`.

## Common Errors
- Running `--bench` without `--shot`: always pass `--shot <file.png>` so the benchmark summary is written to `<file.png>.bench.json`.
- Misinterpreting cold startup time: measure 1st-run cold vs 2nd-run warm PSO cache separately.


## TSL programs

Use Three.js r188 and the existing managed frame. JS builds the graph when its structure changes. C++ submits ordered draws, shadow and mirror variants and fullscreen dependencies. No second renderer or game registration step is required.

- Basic and standard node materials accept `colorNode`, `opacityNode`, `alphaTestNode`, `positionNode`, `vertexNode` and `fragmentNode`. For lit standard surfaces use `normalNode` (view space), `roughnessNode`, `metalnessNode` and `emissiveNode`. A custom clip-space vertex replaces local displacement. A complete fragment replaces the PBR slots. Material state, fog and display processing remain active.
- Use float, vector, color and matrix uniforms, regular 2D textures, numeric read-only storage buffers, per-vertex float attributes and smooth varyings. Storage reads share the backend view cache. Mark CPU writes with `needsUpdate` and dispose the storage attribute when done. Prefer uniforms to changing the graph. Update a texture or attribute with `needsUpdate`. Keep the same vector or color object for incremental edits. Frame/render uniforms still run JS updates. Per-object callbacks, custom lighting contexts, shader storage writes and other unsupported node types may fail admission. There is no automatic JS draw fallback.
- Local displacement runs in the main, shadow and reflection vertices. It disables source-bound culling and excludes that surface from ray geometry. A custom clip-space vertex has no reliable previous clip transform. Ray hits use base material data. A planar reflector owns its own material stages.
- Use `quality.sceneColor` or `engine.gfx.post.add`. Linear HDR is evaluated after temporal resolve, before display exposure and tone mapping. A custom tone stage owns its whole output transform. Screen samples use `ctx.sampleOffset`, `ctx.sample` or `ctx.display.texture`. Intermediate RTT reads are ordered before their consumers. The history available from `ctx.scenePass.getPreviousTextureNode()` is linear scene color, initialized with the current scene. Depth is available from `getViewZNode()` and `getLinearDepthNode()`.
- Declare `needsBuffers` for normal, diffuse, velocity or metalRough and access them with `ctx.buffer(name)`. Velocity uses native motion vectors. The native pass allocates only referenced guides. DLSS-RR keeps its own lighting guides and can share velocity with post. Up to two additional material guides fit alongside RR in the eight color targets. No extra guide targets are requested by plain color effects. Set `quality.postBuffers` to false to disallow additional attachments.
- Native updates compatible TSL surface texture and sampler bindings in place. Switching texture type, format, color space or UV channel can require a new layout. Material and post expressions use the same resource layout compiler. Surface UV1 also works without a built-in texture selecting channel 1.
- Scene passes, arbitrary JS drawing and effects that schedule their own render loop in `updateBefore` are outside this contract. This includes Three's stock multi-draw BloomNode. Use the existing `engine.quality.describe().pipeline` to inspect active attachments, history, display steps and surface graphs. Validate using `node examples/frame-graph-check.mjs` and `node examples/frame-history-check.mjs` from the Native package.
