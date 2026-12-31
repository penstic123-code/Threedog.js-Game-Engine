// Runtime self-description for threedog-native engines: returned by engine.describe('capabilities')
// and devBridge's engine.capabilities RPC (under `result.engine`).
// Reports factual registered/running/held/unknown state, live RPC methods from control registry when active,
// verified diagnostics only (no speculative warnings or GPU-ms reciprocal FPS), and optional usage help on request.

import { nativeDaylight } from './picturePolicy.js';
import { optimizationGuide } from './scene/optimizationPolicy.js';
import { PROFILES, PRESETS, TONE_NAMES, EXPOSURE_VALUES, LIGHTING_VALUES, CUSTOM_KEYS } from '../../engine/render/pictureOptions.js';
import { UPSCALERS, defaultRays } from './quality/options.js';
import { resolveExposurePriority } from './quality/exposurePriority.js';
import { bypassesScreenAO } from '../../engine/render/aoCore.js';
import { lit } from '../../engine/render/lit.js';
import { POST_BUFFER_NAMES } from './quality/postBuffers.js';

const CANONICAL_ENTRY = 'threedog-native';

// Verified subset of built-in control RPC methods (checked against createControlRegistry in tools/dx-contract-check.mjs).
const VERIFIED_RPC_SUBSET = [
  'engine.capabilities',
  'engine.status',
  'engine.reload',
  'engine.errors',
  'capture.frame',
  'capture.pixel',
  'capture.diagnose',
  'capture.debugViews',
  'profiler.capture',
  'profiler.gpu',
  'profiler.optimizations',
  'profiler.passes',
  'profiler.start',
  'profiler.stop',
  'scene.hierarchy',
  'scene.inspect',
  'scene.statistics',
  'entity.set',
];

function resolvePathState(engine, q) {
  if (typeof q?.path?.path === 'string' && q.path.path) return q.path.path;
  if (q?.pending === true) return 'pending';
  if (typeof engine?.draw === 'function' || q?.off === true || q?.mode === 'game-owned') return 'game-owned';
  return 'unknown';
}

function resolveModules(engine) {
  const registered = [...(engine?._modules?.keys?.() ?? [])];
  const modState = engine?._modState;
  const plainStates = engine?.moduleStates;
  const hasMap = typeof modState?.get === 'function';
  const hasPlain = plainStates && typeof plainStates === 'object';
  if (!hasMap && !hasPlain) {
    return { state: 'unknown', registered, running: [], pending: [], failed: [] };
  }
  // The public snapshot includes blocked dependencies. Older hosts expose just the map.
  const stateOf = name => hasPlain && Object.hasOwn(plainStates, name) ? plainStates[name] : modState?.get?.(name);
  const running = [];
  const pending = [];
  const failed = [];
  for (const name of registered) {
    const st = stateOf(name);
    if (st === 'running') running.push(name);
    else if (st === 'failed' || st === 'disabled') failed.push(name);
    else if (st === 'registered' || st === 'initializing' || st === 'blocked') pending.push(name);
  }
  return { state: 'tracked', registered, running, pending, failed };
}

function resolvePost(engine) {
  const post = engine?.gfx?.post;
  const status = post?.status?.();
  const rows = status?.effects ?? post?.list?.() ?? [];
  return {
    owner: status?.owner,
    registered: rows.map(h => h.name),
    enabled: rows.filter(h => h.enabled).map(h => h.name),
    held: rows.filter(h => h.held).map(h => ({ name: h.name, reason: h.held })),
    executed: 'unknown',
  };
}

function buildOptionalHelp(path, gpuMs, fg) {
  const items = [
    'In an initialized project use npm start or npm run shot. Only with an installed package, launch native ESM scripts via `npx threedog-native <entry.mjs>` or `node --import threedog-native/register <entry.mjs>` so all three/tsl imports share one three/src instance.',
    'Managed daylight needs no sky module. Check renderProfile.world before adding a time-of-day sky, lighting.inspect for actual light inputs, and material.surface for a local response.',
    'With tools:true or --dev, use hot reload: split tunable look/world/material modules and load via engine.hot.loadModule / loadMaterial + engine.hot.watch(dir) so edits apply without restarting D3D12.',
    'Use engine.gfx.post for AO, exposure, FXAA and fragment color expressions. Check active.limitations after drawing.',
  ];
  if (path === 'rays' && fg?.supported === true && !fg.requiresRestart && !fg.enabled && gpuMs !== null && gpuMs > 25) {
    items.push(`Measured DXR GPU time is ${gpuMs.toFixed(1)} ms; optional DLSS Frame Generation can be enabled with engine.frameGen.enable({ frames: 2 }).`);
  }
  return items;
}

// Explicit O(scene) inspection only. This reports scene inputs, not a claim about
// which pixels received light (custom shaders, occlusion and frustum culling can differ).
export function inspectLighting(engine, responseOwner, indirect) {
  const receivers = { project: 0, local: 0, mixed: 0, ordinary: 0, unsupported: 0 };
  const { scene, camera, renderer } = engine;
  const decision = engine._attribution?.exposure();
  const exposurePriority = resolveExposurePriority(engine, decision);
  const materials = new Map();
  const lights = new Map();
  const directions = [];
  let sun = null;
  let meshes = 0, castShadow = 0, receiveShadow = 0, shadowLights = 0;
  const surfaces = { lit: 0, basic: 0, missingNormals: 0, bypassAO: 0, examples: [] };
  let litSlot, basicSlot, bypassAO;
  function recordMaterial(m) {
    litSlot ||= lit(m);
    basicSlot ||= !!(m.isMeshBasicMaterial || m.isMeshBasicNodeMaterial);
    bypassAO ||= bypassesScreenAO(m);
    if (materials.has(m.uuid)) return;
    materials.set(m.uuid, m.type);
    receivers[responseOwner(m)]++;
  }
  scene.traverseVisible(object => {
    if (!camera.layers.test(object.layers)) return;
    litSlot = basicSlot = bypassAO = false;
    indirect.visit(object, recordMaterial);
    if (object.isDirectionalLight && object !== engine.gfx?.lights?.sun) directions.push(object);
    if (object.isLight && object.intensity !== 0) {
      if (object === engine.gfx?.lights?.sun) sun = { color: object.color.getHex(), intensity: object.intensity };
      const type = object.type;
      lights.set(type, (lights.get(type) ?? 0) + 1);
      if (object.castShadow) shadowLights++;
    }
    if (!object.isMesh) return;
    meshes++;
    const missingNormals = litSlot && !object.geometry?.attributes?.normal;
    if (litSlot) surfaces.lit++;
    if (basicSlot) surfaces.basic++;
    if (bypassAO) surfaces.bypassAO++;
    if (missingNormals) surfaces.missingNormals++;
    if ((missingNormals || basicSlot || bypassAO) && surfaces.examples.length < 4)
      surfaces.examples.push({ id: object.id, name: object.name, missingNormals, basic: basicSlot, bypassAO });
    if (object.castShadow) castShadow++;
    if (object.receiveShadow) receiveShadow++;
  });
  const areas = engine.gfx?.areas;
  const response = engine._terms?.response;
  const types = new Map();
  for (const type of materials.values()) types.set(type, (types.get(type) ?? 0) + 1);
  return {
    surfaces, meshes, castShadow, receiveShadow, lights: Object.fromEntries(lights), shadowLights,
    materials: Object.fromEntries(types), environment: !!scene.environment,
    sun,
    ambient: !scene.environmentNode && scene.environment && scene.environment === engine._defaultEnv?.texture
      ? { ...engine._defaultEnv.ambient } : null,
    fog: !scene.fogNode && scene.fog?.isFog ? { color: scene.fog.color.getHex(), near: scene.fog.near, far: scene.fog.far } : null,
    environmentIntensity: scene.environmentIntensity,
    indirect: indirect.finish(),
    path: engine.quality?._path?.() ?? null,
    projectDiffuse: { direct: !!response?.diffuseResponse, indirect: !!response?.indirectResponse, surface: !!response?.surfaceResponse, receivers },
    areas: { ambient: areas?.ambient ?? 1, weights: areas?.list() ?? [] },
    shadowMapEnabled: !!renderer.shadowMap?.enabled,
    toneMapping: renderer.toneMapping,
    exposure: engine.quality ? exposurePriority.effective : null,
    exposurePriority,
    attribution: engine._attribution ? {
      sun: engine._attribution.sun?.({ sun, directions, shadowMapEnabled: !!renderer.shadowMap?.enabled }),
      exposure: decision,
      quality: engine._attribution.qualityPreset(),
    } : null,
  };
}

export function describeCapabilities(engine, opts = {}) {
  const q = engine?.quality?.describe?.() ?? null;
  const fg = engine?.frameGen?.describe?.() ?? null;
  const rd = q?.rayDiagnostics ?? null;
  const frame = engine?.renderer?.frame?.describe?.() ?? null;
  const path = resolvePathState(engine, q);
  const mods = resolveModules(engine);
  const post = resolvePost(engine);
  const gfxFx = engine?.gfx?.fx ? Object.keys(engine.gfx.fx) : [];
  const hotModules = engine?.hot?._modules?.size ?? 0;
  const hotMaterials = engine?.hot?._materials?.size ?? 0;
  const hotWatchers = engine?.hot?._watchers?.length ?? 0;
  const gpuMs = typeof frame?.gpuMs === 'number' && Number.isFinite(frame.gpuMs) ? frame.gpuMs : null;

  // Only verified runtime problems enter diagnostics (and compatibility hints).
  const diagnostics = [];
  if (q?.path?.rayUse === 'ddgi-probes' && rd?.opaqueCutoutCount > 0) {
    diagnostics.push({
      code: 'ddgi-opaque-cutouts',
      severity: 'warning',
      meshCount: rd.opaqueCutoutCount,
      triangleCount: rd.opaqueCutoutTriangles,
      message: `DDGI treats ${rd.opaqueCutoutCount} alpha-tested meshes as solid. Per-pixel RT is off. Inspect the explicit opaque override on those surfaces.`,
    });
  }
  if ((path === 'rays' || path === 'pathtrace') && rd?.ignoredInstanceColors) {
    diagnostics.push({ code: 'ray-instance-color', severity: 'warning',
      message: `Ray hits ignore instanceColor for ${rd.ignoredInstanceColors} instance draws. Use separate materials for different ray hit colors.` });
  }
  if ((path === 'rays' || path === 'pathtrace') && rd?.ignoredNodes?.list?.some(x => !x.synced)) {
    const materials = rd.ignoredNodes.list.filter(x => !x.synced).map(x => x.material);
    const preview = materials.slice(0, 3).join(', ');
    diagnostics.push({
      code: 'ray-unsynced-material',
      severity: 'warning',
      materials,
      message: `Unsynced TSL material(s) in ray scene (${preview}); check ignoredNodes for unsupported slots and estimates. syncRayMaterial can override standard surface values only`,
    });
  }
  if ((path === 'rays' || path === 'pathtrace') && rd && rd.triangleCount > 300000) {
    diagnostics.push({
      code: 'ray-blas-heavy',
      severity: 'warning',
      triangleCount: rd.triangleCount,
      meshCount: rd.meshCount,
      message: `Ray surfaces reference ${rd.triangleCount} triangles across ${rd.meshCount} ranges before instancing. Compare a decorative mesh with mesh.userData.raytrace = false, then restore its prior value. drawOnly is permanent.`,
    });
  }

  // Runtime RPC list comes directly from the live control registry when devBridge is active.
  const liveReg = engine?.devBridge?.registry;
  const hasLiveReg = typeof liveReg?.listMethods === 'function';
  const rpcMethods = hasLiveReg ? liveReg.listMethods().map(m => m.name) : [...VERIFIED_RPC_SUBSET];

  const out = {
    entry: CANONICAL_ENTRY,
    active: {
      path,
      owner:q?.owner, limitations:q?.limitations,
      rayUse: q?.path?.rayUse ?? 'unknown',
      pipeline: q?.pipeline ?? null,
      exposure: q?.exposure ?? null,
      gi: q?.path?.giState?.state ?? q?.levers?.gi ?? 'none',
      upscaler: q?.levers?.upscaleMode ?? null,
      frameGen: fg ? { supported: fg.supported, probed: fg.probed, requiresRestart: fg.requiresRestart, enabled: !!fg.enabled } : null,
      batching: q?.owner==='native' ? { owner:'native', mergedDraws:frame?.scene?.renderWorld?.mergedDraws ?? null } :
        engine?.gfx?.batching?.stats ? { ...engine.gfx.batching.stats } : 'unknown',
      modules: mods.running,
      modulesRegistered: mods.registered,
      modulesPending: mods.pending,
      modulesFailed: mods.failed,
      modulesState: mods.state,
      post: post.enabled,
      postRegistered: post.registered,
      postHeld: post.held,
      postExecuted: post.executed,
    },
    workflow: {
      launch: `Initialized project: npm start or npm run shot. For repeated previews use --schema live (keep --dev --headless running). Import runGame from 'threedog-native/core'. await runGame(options, setup) owns startup and shutdown. setup(engine) configures the game before startup. Use npm start -- --frames 30 --shot test.png for a timed capture. Installed package: npx ${CANONICAL_ENTRY} <entry.mjs> (or node --import ${CANONICAL_ENTRY}/register <entry.mjs>)`,
      hotReload: {
        loadedModules: hotModules,
        loadedMaterials: hotMaterials,
        watchers: hotWatchers,
        api: ['engine.hot.loadModule(path)', 'engine.hot.loadMaterial(path)', 'engine.hot.loadTexture(path)', 'engine.hot.watch(dir)', 'engine.hot.watchGen(dir)'],
      },
      devBridge: {
        active: hasLiveReg,
        sessionFile: '.threedog/dev.json',
        client: `import { connect, waitForSession } from '${CANONICAL_ENTRY}/client'`,
        rpcSource: hasLiveReg ? 'registry' : 'static-subset',
        rpc: rpcMethods,
      },
    },
    chain: {
      optimizations: optimizationGuide,
      'world.add': "Add a world record or entity at a position. Enable streaming:true. Import { world } from 'threedog' and call engine.use(world()). const record = engine.world.add({ kind:'crate', id:'box1', position:[1,0,1] }). Give each record a unique ID. Register views separately. See modules.world and grid.place.",
      'inventory.of': "Bind existing inventory containers or import backpack item counts by reference. With gameplay:true and state:true, import { inventory } from '@threedog/kits/rpg' and call engine.use(inventory()). Register the game state once with engine.saves.define('round',{state,atomic:true}). Bind an empty container before loading: const bag = engine.inventory.of('player',{counts:()=>state.bag}). The same writable object owns non-negative integer quantities. Use regular containers for per-piece data. See modules.inventory.",
      'gfx.prepare': "Prewarm scene chunks, shaders and streaming geometry with a per-frame upload budget. After startup, await engine.gfx.prepare([west,east],{perFrame:1}) before attaching the chunks. The limit counts roots, not bytes or ms. Split large roots yourself. Headless or halted batches drain immediately. Pass signal to cancel pending work. Reduce first frame shader compilation stutter by loading visible assets before startup. Check engine.dev.startup.compileParts and profiler.cpu. See services.stream.",
      'engine.ground.set': "Set custom ground height for walking and placement with engine.ground.set({ height: (x, z) => x - z }). Use your own height function in world metres. Read it with engine.ground.height(x, z). No gameplay modules required. This does not change mesh geometry.",
      grid: {
        soil: "Store farm soil on grid cells. Enable streaming:true and actions:true. Import { world, grids } from 'threedog' and call engine.use(world(), grids()). const field=engine.grids.add('field',{cell:1,size:[8,8]}); const soil=field.layer('soil',{tiles:false}). Call soil.set([1,1],{tilled:true}) inside an operation. Data-only edits need no rays. See grid.place.",
        move: "Move and rotate furniture on a grid in quarter turns. const result = engine.ops.run('grid.move', { id, cell: [4, 4], rotation: 1 }). Use a placed record id. Check result.ok before updating the model. Enable streaming:true and actions:true. Import world and grids from 'threedog' and call engine.use(world(), grids()).",
        place: "Grid placement for buildings and furniture. Enable streaming:true and actions:true. Import world and grids from 'threedog' and call engine.use(world(), grids()). Create a board with engine.grids.add('room', { cell: 1 }), then engine.grids.define('bed', { size: [2, 1] }). const result = engine.ops.run('grid.place', { grid: 'room', item: 'bed', id: 'bed1', cell: [1, 1] }). Check result.ok.",
        remove: "Remove a placed building or furniture record by id. const result = engine.ops.run('grid.remove', { id }). Check result.ok. Requires the same world() and grids() modules as grid.place with streaming:true and actions:true.",
      },
      services: {
        loop: "Start a game loop with fixed timestep updates and frame callbacks. runGame({}, ({input, onFixed, onFrame}) => { onFixed(dt => {}); }); No gameplay flag needed for input or ordinary JS.",
        gameplay: "gameplay:true enables players, control, vars, ops and by default cameras, rules and rays. Disable those three individually. For ops alone use actions:true.",
        cameras: "Use a first person camera with mouse look. import { firstPersonRig } from 'threedog'; import { runGame, THREE } from 'threedog-native/core'; await runGame({ cameras: true }, e => { const target = new THREE.Object3D(); e.scene.add(target); const h = e.cameras.add(firstPersonRig({ target, height: 1.6, pointerLock: true, hideTarget: false })); }); Click in the window to lock the cursor. Escape releases it. Headless checks can verify the pose only. Move the target yourself or use a character controller. The rig alone supplies no walking, gravity or ground collision. For a third person follow camera see followRig. Call h.remove() when done.",
        state: "Save and load game progress on disk with state:true (saves and session). Before startup register your object with engine.saves.define('round', {state}). Files are on by default. Keep saveKey stable for disk saves or use state:{files:false} for memory only. In a --dev session, game.checkpoint and game.restore require files and cover registered providers only.",
        audio: "Play a positional sound (spatial audio) with engine.audio.playSfx('door', {at: doorMesh}). First enable audio:{sounds:{door:'sfx/door.wav'}} in runGame. Keep the returned voice. It can be null, including before audio:ready. An Object3D source follows its world position. The default listener is engine.camera. Move the cue with voice?.setPosition([x,y,z]) in metres, resume tracking with voice?.setPosition(doorMesh), and use voice?.stop() on teardown.",
        batching: "Native merges adjacent compatible surfaces. Use THREE.InstancedMesh for repeated geometry. Inspect profiler.optimizations.paths.runs. BatchedMesh ranges are excluded from rays.",
        rays: "Enable picking and camera occlusion queries with rays:true. For a few objects use THREE.Raycaster. const h=engine.rays.addStatic(root,{occluder:true}); engine.rays.pick(0,0); h.remove(). Add fixed:true only for an immutable tree and remove before moving it.",
        stream: "For a large world beyond the visible region enable streaming:true. Set engine.stream.radius in metres. const h=engine.stream.add({position:[40,0,0],radius:8,build:()=>makeHouse()}); h.remove(). Return positioned objects. Store progress separately. For long jumps await engine.stream.teleport([x,0,z],{move:()=>movePlayer()}).",
        jobs: "Schedule main-thread work across frames for long builds. Use threads:0 then engine.jobs.add(function*(){for(const x of items){build(x);yield;}}). The frame budget can allow several yields in one frame. Let the loop run. Avoid awaiting a queued job during startup.",
        threads: "Use threads for parallel CPU work with threads:'auto' or a worker count (also enables jobs). Use a lane for repeatable tasks with cloneable data and a local fallback. Workers start on demand. streaming:true includes both. threads:0 keeps handlers local.",
        data: "Keep ordinary logic in JS. data:true adds a column world advanced by the fixed loop. Set capacity up front. Default JS. For many identical numeric updates opt into target:'auto'. Check engine.data.describe().systems. Await engine.data.sync() before CPU reads of GPU columns. No automatic conversion of scene objects.",
        assets: "Load a 3D model or detach it from its parent for reuse without disposing it. Use const root = await engine.assets.model(path). For an attached copy you own, save const parent = root.parent before root.removeFromParent(), then parent.add(root) to reattach. Use engine.remove(root) only when finished. For a file root alone, engine.assets.release(root) detaches and releases it. File instances share resources. Clone a material before changing one copy. For procedural reuse see geometry.reuse.",
        lighting: "Use daylight in a new managed scene or supply your own lighting. A supplied scene or draw delegates ownership to the project. See renderProfile.world, material.surface and lighting.inspect."
      },
      handoff: {
        source: 'Locate the project entry point, current sources and handoff notes. npm.cmd run --silent handoff -- [key] [--record file.json] reads local sources without running them. Start with an exact local symbol or name:mesh. Initializers and mutation sites are candidates, not a guarantee. Use op:name, event:topic, var:name, input:name, state:name or thing:id where present.',
        observe: 'Inspect project values at selected frames. npm.cmd start -- --frames 8 --observe before.json. Defaults to vars and project describe.add sections. If none, expose an existing value or request --watch time,camera for engine data. For pixels add --pixel 64,32 --surface (camera when no project sections). For state only add --observe-steps 2,4,8 (v2, <=64 increasing steps ending at --frames). Publishes only after clean disposal. Fresh save storage unless --save-dir is explicit.',
        compare: 'Compare observations against predicted changes. npm.cmd run --silent compare -- before.json after.json predictions.json checks changed paths and preserves the rest of the watched state and pixel samples.',
        pixel: 'Trace a pixel to the visible surface and light inputs. In a matching dev session call capture.pixel with x, y and optional exposure:true. For surface buffers in a fresh run use npm.cmd start -- --headless --frames 8 --observe light.json --pixel 64,32 --surface. Use a new file and top-left coordinates. CPU hits are candidates. Measure performance separately.',
        bench: 'Benchmark a headless shot and inspect frame times. npm.cmd run shot -- trial.png --headless --frames 120 --bench writes trial.png.bench.json. For cold starts inspect startup.phases and startup.initParts.host in ms. For steady frames check frameP95Ms, gpuP95Ms, lastFrame and batching, then change one thing. Scripted steps omit window presentation. Process CPU includes all threads. Do not combine with pixel inspection.',
        photo: 'In play, call engine.capturePng(path).then(onReady,onError) and let the next frame draw. Only one request at a time. engine.writePng(path) is synchronous.',
      },
      ui: "Display a score or HUD on screen in WebView2 because game code runs in Node without document. For a custom page call engine.ui.load(new URL('./hud.html', import.meta.url).href) during setup. In the page use window.chrome.webview.postMessage({ready:true}). In the game use engine.ui.on(msg => { if(msg?.ready) engine.ui.send({score:1}); }); remove the returned handle on teardown. For direct window composition mark only clickable controls with data-threedog-hit. Hide them instead of removing all markers to pass clicks through a reticle. Avoid repeated DOM writes. Inspect directBoxes and maskWaits via ui.status. Built-in parts use options or {module}, not DOM factories.",
      start: "/* Start a managed scene with a lit cube. */ import { runGame, THREE } from 'threedog-native/core'; await runGame({}, ({scene,camera}) => {camera.position.z=4; scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial({color:0x167d92})));});",
      dev: {
        step: 'Advance a fixed step locally in game code with tools:true (no state or bridge required). After start, pass seconds to the local method, e.g. await engine.dev.step(1/60, {render:false, describe:false}) to run frame hooks without drawing. For repeated 60 Hz hooks use frameEvery:1. Use engine.step for a live RPC.',
        checkSave: 'Test a save/load round trip in memory with tools:true and state:true. For registered data await engine.dev.checkSave() after start. Inspect ok and diffs. External state is outside this check.',
        checkSkip: 'With tools:true and state:true on a scratch session, await engine.dev.checkSkip(2) compares a calendar skip against fixed steps. It leaves the world advanced. Only registered state is checked.',
      },
      input: {
        action: "/* Bind keyboard actions and detect a key press in a fixed update. */ let enabled = false; engine.input.bind({ toggle: ['KeyF'] }); engine.onFixed(() => { if (engine.input.pressed('toggle')) enabled = !enabled; });",
        test: "After start: await runFrames(engine, 6, { press: 'KeyF:0-1,KeyF:3-4', shot: 'frame.png' });",
        sequence: "Capture several frames in one continuous run. npm.cmd run shot -- view.png --frames 2,6 writes view.2.png and view.6.png after completed steps. Use one count for --bench or --observe. In code: await runFrames(engine, 6, { shot: { 2: 'first.png', 6: 'last.png' } }).",
        timing: 'Zero-based inclusive frames, 60 Hz. Repeated ranges for one key are combined. Drives engine.input actions, not raw window events.',
      },
      size: 'Headless: engine.renderer.setSize(width, height), then render before capture. Windowed: SDL controls size. Read engine.width, engine.height or subscribe with engine.onResize((w, h) => {}).',
      quality: {
        preset: ['auto', ...Object.keys(PRESETS)],
        rt: { default: defaultRays(), type: 'boolean' },
        ddgi: 'Check why ray tracing appears in raster mode with DDGI probe lighting. Per-pixel RT defaults off. Read engine.inspectLighting().path after a draw. rayUse separates ddgi-probes, per-pixel and none. giState shows ddgiSource, requested, mounted and updated. On RayQuery hardware, raster auto selects visible lit meshes without light maps outside unlit-flat and picture:false. Explicit quality.ddgi overrides the environment and automatic demand. For a raster comparison without probe occlusion set quality.ddgi:false or pass --no-ddgi. --no-rt alone leaves probes eligible. For alpha-tested holes inspect rayDiagnostics.opaqueCutoutCount in engine.capabilities. A representative mesh can opt into more expensive tests with mesh.userData.raytrace = \'alpha\'. Restore the prior value afterwards. For material arrays, rays use eligible geometry groups within drawRange and skip hidden or see-through slots. Texture slots on each material share one repeat and offset. Separate UV transforms, rotation and custom TSL shading are not reproduced. Use a grayscale alphaMap for consistent channels.',
        upscaler: [...UPSCALERS],
        exposure: 'Keep colors stable with fixed exposure or adapt brightness with automatic exposure and compensation. Turn off automatic exposure (autoExposure:false) at the top level of runGame. For a precise gain use quality:{exposure:{ev100:10}} instead. +1 EV100 halves brightness before tone mapping. Turn on automatic exposure (autoExposure:true) after removing fixed EV settings. A fixed EV overrides auto. For auto only, set renderProfile:{compensation:0.5} in EV stops. Check engine.inspectLighting().exposurePriority.',
        usage: "Choose a quality preset and an upscaler independently of the lighting style. quality: { preset: 'high', rt: false, upscaler: 'off' } controls precision and methods. For color and lighting use top-level renderProfile.",
        inspect: "Check the requested render path, actual upscaler and fallback reasons. engine.describe('renderer').renderer.method reports requests, running methods, fallbacks and refusals. See active.upscaler for the resolved mode.",
      },
      renderProfile: {
        // Entries must round-trip through JSON and the custom profile validator.
        profiles: Object.fromEntries(Object.entries(PROFILES).map(([name, base]) => {
          const profile = name === 'pbr-daylight' ? { ...base, ...nativeDaylight() } : base;
          return [name, Object.fromEntries(CUSTOM_KEYS.filter(key => profile[key] !== undefined).map(key => [key, profile[key]]))];
        })),
        custom: { keys: [...CUSTOM_KEYS], toneMapping: [...TONE_NAMES], exposure: [...EXPOSURE_VALUES], lighting: [...LIGHTING_VALUES] },
        usage: "Fresh runGame scenes share a sun-responsive daylight sky with reflections and diffuse lighting. Partial sun and ambient options retain other defaults. Set scene.background for art direction, scene.environment for custom lighting. Auto DLSS on capable high tiers at full scale up to 1080p uses native-resolution AA before reducing resolution. Explicit rig: renderProfile: 'pbr-daylight' (Three.js Neutral, +0.5 EV auto metering, directional sun, sky/ground reflections and matching sky background). runGame keeps daylight for a fresh managed scene even if only AO or exposure changes. Low-level createEngine uses fixed exposure and adds no light. A supplied scene keeps its lights. Choose lights:true for the full rig or request only sun or ambient. To vary style without changing metering or sampling use material.projectLighting or a local curve. 'stylized-toon' selects fixed exposure, neutral mapping and AO off. For actual diffuse steps use material.bands independently. For stable lit colors use renderProfile: { exposure: 'fixed', toneMapping: 'neutral' }. See world for sun, fill and fog. 'none' tone mapping clips above 1. Use 'unlit-flat' with Basic materials for authored colors. For your own lights and shadows, picture:false uses no grade, fixed exposure, no fallback light and normal sampling. DDGI defaults off on unlit-flat and picture:false. On supported hardware, managed daylight uses probes for eligible lit receivers. Set quality.ddgi:false for basic raster. For screen contours see effects. Explicit exposure and post effects can still change colors. Native Quality uses temporal AA with an active upscaler or TAA effect. Otherwise the standard picture uses FXAA across styles. For thin geometry use quality.upscaler:'off' and engine.gfx.post.antialias='msaa' (4 samples, higher GPU cost). Use antialias:false and quality.upscaler:'off' for intentionally hard pixels. Check engine.gfx.post.antialias.",
        placement: "Adjust lighting contrast and shadow direction in a flat scene. Place the sun off the camera axis for relief. Compare with the same view and exposure. Front light hides shadows. For an environment map, try less scene.environmentIntensity to deepen shade. It also affects reflections. Restore the original intensity if dark detail disappears. See renderProfile.world for the sun and fill. Managed daylight with 3+ cascades extends coverage for distant casters within the texel budget. For fixed coverage use const h = engine.gfx.shadows.add({kind:'cascades', light:engine.gfx.lights.sun, maxFar:200}); h.remove() restores the policy.",
        world: 'Set sunlight direction, sun color, sky, ambient fill and fog for a managed scene. renderProfile: { sun: { direction: [-3, 4, 2] } }. Direction points toward the sun. Visible project directional lights replace it in managed scenes. To keep both, set top-level lights:true. Check lighting.inspect. Set scene.background for the visible sky and scene.environment for reflections and lighting. Optional sun.color and ambient.sky/ground tint the scene. Color maps multiply material color, use white for no tint. compensation applies to auto exposure only. Optional fog: { near: 10, far: 100 } in metres follows the managed horizon. Set color for an independent tint. For time of day import { sky } from "@threedog/kits/open-world" and call engine.use(sky({time:"17:30"})) in setup. Set engine.gfx.sky.fixedTime = hour/24 to advance. Check before warming sun, fog and materials together. A sky or custom environment replaces ambient diffuse and reflections. Inspect sun, ambient and fog after start.',
        inspect: 'Inspect the active color profile, tone mapping and exposure controls. engine.inspectLighting() reports color.profile, output color.owner, color.toneEffect or color.toneMapping, color.autoExposure writer and held reason, plus effective exposure.',
      },
      lighting: {
        local: "Place lights in the runGame setup callback: add a point light or spot light once before the first draw. Import { THREE } from 'threedog-native/core'. Use a lit material on the receiver. Point light: const lamp = new THREE.PointLight(0xffcc88, 12, 8); lamp.position.set(0, 3, 1); engine.scene.add(lamp); Spot light: const spot = new THREE.SpotLight(0xffffff, 24, 10, Math.PI / 6); spot.position.set(2, 4, 1); spot.target.position.set(0, 0, 0); engine.scene.add(spot, spot.target); Move existing lights in updates. See lighting.inspect.",
        inspect: 'Diagnose a dark scene, washed out colors or missing sun shadows. After drawing, read engine.inspectLighting().attribution.sun for the requested and effective sunlight, why it changed and how to recover. Check path.sunShadow, exposurePriority, path.rayUse, shadow counts and indirect.warning. Inputs may overlap on mixed materials. They cannot prove a pixel received light. surfaces.examples flags Basic materials, AO bypasses or missing normals. Compare a point with capture.pixel in a dev session.',
        exposure: 'Blend camera area metering and ambient light across indoor and outdoor zones. Inspect projectDiffuse.receivers (unique visible materials), areas.ambient, areas.weights and exposure.metering together. gfx.areas.add blends environment intensity and auto exposure by camera position. Area min/max bound the displayed gain immediately. Later bounds win conflicts. Use blend (metres) for gradual changes. Register extra ambient lights with gfx.areas.scale(light). Fixed exposure ignores area metering. For stable bands use renderProfile.exposure = fixed.',
        read: 'Read GPU exposure gain before output trim after drawing. Use await engine.quality.readExposure() or capture.pixel with {x,y,exposure:true} in a dev session. current.gpuExposure has exposureReadSource meter-texture for a GPU sample or fixed-ev100 for a constant. A failed read returns null with exposureReadError. Check active.exposure for controls without readback.',
      },
      material: {
        reflection: "Reflect nearby objects on a flat mirror, polished floor or wet surface with planar reflections. For wet pavement alone use material.finish. For a visible moving reflection share one TSL.reflector per plane. import * as TSL from 'three/tsl'; const view = TSL.reflector({resolutionScale:0.5}); view.target.rotation.x = -Math.PI/2; view.target.position.y = level; scene.add(view.target); const mat = new THREE.MeshBasicNodeMaterial(); mat.colorNode = TSL.mix(TSL.color(tint),view,0.6); Put the surface at level too. For a lit floor, add view.mul(0.4) to a MeshStandardNodeMaterial via emissiveNode instead. For a separate reflection scene, reflection layers or object filtering, import { setReflectionView } from 'threedog-native' and call setReflectionView(view, { scene: echo, layers, exclude: new Set([group]) }). All fields optional. Use THREE.Layers. Reset with setReflectionView(view). One extra scene draw per visible mirror plane. Blend the edges with a soft mask. Use scene.environment for rough reflections. Remove the target and dispose view and material when finished.",
        finish: "Choose roughness and metalness for wet or polished highlights without a mirror pass. Darken and smooth wet areas with a soft mask. Keep pavement nonmetallic. Inspect under one light before grading. Set roughness per surface (lower for sharper highlights); reserve metalness for bare metal. For static parts with different finishes, group by shared material and use Three mergeGeometries per group. mergeColored flattens to base colors only. For static creases see geometry.bakeVertexAO. Keep intentional flat colors with material.unlit.",
        albedo: "Show albedo to inspect base color and texture without light or shadow. With tools:true and no other active view, use engine.dev.viewMode('albedo') then engine.dev.viewMode('off') and redraw. This preview can change temporal history. For a read-only buffer use capture.debugViews before capture.frame with channel:'albedo' when available. Three multiplies the linear color, map and vertex colors. Start colored maps at white. Mark color textures THREE.SRGBColorSpace and leave data maps linear.",
        vertexColors: "Paint vertex colors on custom triangle geometry with optional normals and indices. const mesh = engine.gfx.mesh(geo, { color: 0xffffff, roughness: 0.55 }); engine.scene.add(mesh); Pass triangle BufferGeometry or { positions, indices?, hexColors?, normals?, uvs? } with flat xyz, triangle indices, one sRGB 0xRRGGBB per vertex, xyz normals and uv pairs. For linear RGB(A) pass colors instead of hexColors. Uint8Array colors are sRGB(A) bytes. Extra attributes accept named Three BufferAttributes. Float32 and index buffers are shared. Pass a Three material as the second argument to keep it unchanged, e.g. new THREE.MeshBasicMaterial({vertexColors:true}). Paint albedo without precomputing light. Default materials add missing normals in place. Share indices for smooth surfaces, split vertices at creases. Vertex colors multiply the base color. The second argument takes MeshStandardNodeMaterial parameters, including colorNode, plus optional effects (applyEffects options, clouds off by default). Project lighting applies automatically. Both shadow flags start on; supply a shadow-casting light. Use material.lighting to change shading or material.unlit for independent colors.",
        standard: 'Cast and receive shadows on a lit mesh. Set mesh.receiveShadow = true on receivers and mesh.castShadow = true on casters. Use a shadow-casting light, enable shadow maps and cover the subject with its shadow camera. An ordinary THREE.MeshStandardMaterial works. Use MeshStandardNodeMaterial for a procedural colorNode. Use alphaTest for cutout holes. Transparent blending alone may cast a solid shadow. Probe lighting uses separate coverage rules in quality.ddgi.',
        unlit: 'Use unlit flat colors that ignore scene lights. new THREE.MeshBasicNodeMaterial() bypasses lights, but metering and tone mapping still apply. See renderProfile for palette control. Use colorNode or fragmentNode for per-fragment shading, positionNode for local displacement. Standard node materials also take roughnessNode, metalnessNode, normalNode and emissiveNode. Secondary rays use base properties.',
        effects: '/* Add wrap lighting and procedural detail to a material. */ engine.gfx.applyEffects(mat, { lighting: { wrap: 0.3 }, detail: { noise: "grain", projection: "triplanar" } })',
        lighting: "/* Shape direct light on one material with a custom diffuse curve. */ engine.gfx.applyEffects(mat, { clouds: false, lighting: { diffuseResponse: cosine => cosine.mul(2.5).floor().div(2) } })",
        bands: "Combine toon shading bands and tinted shade on selected lit meshes with cast shadows. const paint = engine.gfx.terms.overrideDiffuseResponse({ bands:3, shade:0x8696ff, strength:0.4 }, {root:scene}); Omit shade and strength for steps alone. Use {mesh} for one object. Includes whole instances and batches, skips unlit. Specular, AO and exposure remain. Call paint.remove() to restore.",
        shade: "Tint dark sides and cast shadows while retaining authored surface colors. const look = engine.gfx.terms.overrideDiffuseResponse({shade:0x8696ff,strength:0.4},{root:scene}); look.remove(); For just cast shadows on authored colors use {shadow:0x8383af} on Lambert. Back faces and shadows with shade follow the first directional or specify light:sun.",
        wind: "Animate foliage with wind using vertex weights or local height. engine.gfx.applyEffects(material,{wind:0.04,clouds:false}); world XZ engine.gfx.uniforms.uWindDir.value.set(1,0); root at local y=0 or set windWeight scalar per vertex (0 anchored, positive bend length). uWind strength and uWindGust extra gust.",
        surface: "/* Replace diffuse shading on one mesh using direct and indirect light. Keep the handle and call remove() to restore. */ engine.gfx.terms.overrideDiffuseResponse({ surface: ({ direct, indirect }) => direct.add(indirect) }, { mesh })",
        projectLighting: "/* Override diffuse response across the project. Keep the handle to restore with remove(). See material.scope for eligible surfaces. */ engine.gfx.terms.overrideDiffuseResponse({ direct: cosine => cosine.mul(2.5).floor().div(2), indirect: rgb => rgb.mul(0.6) })",
        scope: 'Select a diffuse response override for one mesh or all eligible meshes. Use engine.gfx.terms.overrideDiffuseResponse(curve, { mesh }) for one mesh or engine.gfx.terms.overrideDiffuseResponse(curve) for the project. Keep the returned handle and call remove() to undo the override. Applies to eligible existing and future assets.model and terrain materials. Use engine.gfx.applyEffects(root, { clouds: false }) once on a generated or hand-built group to enroll its current Lambert, Phong, Standard and Physical mesh materials. Other slots are skipped. No eligible slots throws. A mesh override isolates shared materials. Direct edits to the shared material still affect every user. A local response overrides only the channels it supplies. The other inherits project lighting (mixed in inspectLighting). For ordinary shading on both use { direct: n => n, indirect: rgb => rgb }.',
        stages: 'Control diffuse and specular shading separately in a custom TSL material shader. applyEffects updates the material in place. Omit the default cloud term with clouds: false. On Lambert, Phong, Standard or Physical node materials lighting.diffuseResponse maps the front-facing normal/light cosine (0..1) to a float node per directional, spot or point light. Use a function for direct only, or { direct?, indirect?, surface? }. surface({direct, indirect, albedo, normal, direction, cosine, visibility}) replaces the diffuse sum once. RGB is linear, normal and first directional light direction are in view space, visibility is its shadow factor (1 without shadow). Indirect maps combined linear diffuse RGB (ambient, environment and GI after surface response) to vec3 before rim, fog and exposure. Specular stays separate. For summed shadowed linear RGB use a lighting slot patch. Return only the channels to replace: directDiffuse, indirectDiffuse, directSpecular, indirectSpecular. Fog and output follow. SH probe captures omit camera-area ambient scaling, diffuse responses and built-in rim light. Material color and emission still contribute. This does not change ray-hit shading.',
        coordinates: '/* Read world space position, normal, UV and vertex color in TSL. */ TSL.positionWorld, TSL.normalWorld, TSL.uv(), TSL.vertexColor().rgb; TSL.uniform(value) for live parameters.',
        color: '/* Tint the diffuse color of a mesh material or paint a height gradient without affecting duplicates by cloning it first. Assign the clone to the edited slot. Change the shared material directly to tint every copy. For active scoped overrides see material.scope. Set a plain tint with material.color.set(0xeab34e). Override the base color on a node material with colorNode. */ material.colorNode = TSL.mix(TSL.color(0x303030), TSL.color(0xeeeeee), TSL.smoothstep(0, 1, TSL.positionWorld.y))',
      },
      effects: "Use gfx.post.add with TSL expressions. display.texture and sampleOffset schedule native passes. Effects requiring JS updateBefore draws or another scene render are unsupported.",
      post: {
        owner: post.owner ?? (engine ? 'unknown' : 'quality'),
        sceneColor: 'quality.sceneColor(color, { tsl, scenePass, scene, camera }) returns a linear TSL vec4 after temporal resolve and before display exposure and tone mapping',
        add: '/* Add a post effect in an existing output slot. */ engine.gfx.post.add({ name: "passthrough", slot: "hdr", node(input) { return input; } })',
        slots: ['hdr', 'tone', 'ldr', 'final'],
        depth: '/* Read linear depth inside a post effect. */ ctx.scenePass.getLinearDepthNode()',
        projectWorld: 'Project a world point to screen coordinates inside a post effect. const hit = ctx.projectWorld(TSL.uniform(worldPosition)); hit.uv uses top-left origin, hit.depth is forward distance, hit.onScreen tests the frustum only. Pixel offset: ctx.uv.sub(hit.uv).div(ctx.pixelSize).',
        sampling: 'Sample neighboring pixels in a post effect. ctx.sample(ctx.uv.add(offsetUV)) or ctx.sampleOffset(1, 0) in pixels. Reads share one lazy target per effect. ctx.pixelSize tracks resolution. quality.sceneColor and post effects share sampleOffset, sample, uv, pixelSize and projectWorld.',
        buffers: [...POST_BUFFER_NAMES],
        usage: "hdr edits linear color before display exposure and tone mapping. tone replaces the output transform. ldr and final edit display color. Declare needsBuffers per effect, e.g. ['normal'] for ctx.buffer('normal'). Depth needs no attachment. Update with handle.set(values), detach with handle.remove().",
        example: "/* Fade by depth in an HDR post effect. */ engine.gfx.post.add({ name: 'fade', slot: 'hdr', params: { amount: 0.2 }, node: (c, { tsl: T, scenePass, p }) => T.vec4(T.mix(c.rgb, T.vec3(1), scenePass.getLinearDepthNode().mul(p.amount)), c.a) })",
        ownership: 'createEngine owns the frame. Custom draw replaces the whole pipeline and holds all post effects.',
      },
      gfxFx,
      gfxHelpers: ['engine.gfx.applyEffects(mat, options) — see material.effects, material.lighting and material.projectLighting', 'engine.gfx.excludeFromRays(obj)', 'engine.gfx.post.add(effect)', 'engine.gfx.sky?.radianceColor(tint)', 'engine.gfx.prepare(obj)', 'engine.gfx.renderOnce()'],
      ground: ['engine.ground.height(x, z)', 'engine.ground.slope(x, z)', 'engine.ground.type(x, z)', 'screenToGround(engine, ndcX, ndcY)'],
      geometry: {
        layout: "Check building overlap, footprints, slope and terrain to prevent placement across a road, validate world layout rules or draw an overhead map. Import { inspectLayout } from '@threedog/arch/layout'. const report = inspectLayout({ sites:[{id:'plot',layer:'field',position:[0,0,0],size:[4,3]}], roads:town.edges, rules:{field:{avoid:['road'],gap:1}} }). Inspect report.issues before placing. Use report.svg() for layers. Supply height(x,z) for ground checks and routes for two-way road connectivity. See geometry.generators and grid.place.",
        terrain: "Displace a Three grid and recompute normals for simple ridges. For terrain queries use createTerrain from @threedog/kits/open-world and terrainPreset from @threedog/terrain-noise, createTerrain({seed:7,...terrainPreset()}).surface(x,z). @threedog/vfx offers csgBoolean, fractureMesh and cloth.",
        generators: "Generate buildings, roads, dungeons or instanced foliage with optional packages. @threedog/arch: createModularBuilding({roof:'none',floors:1}) returns {group,rooms,colliders,dispose} for an original roof. Replace walls, glass, floors, trim by material name. generateRoadNetwork, generateDungeon, solveWfc3D return layout data. @threedog/flora: createTree({seed:7}), tree.getObjectByName('leaves').material.color.set(tint) keeps cutouts, disposeFlora(tree). For an original canopy use createFloraInstances(template, placements). For custom solids see geometry.shape. In async setup: scene.add(await engine.assets.model('art/models/arch.glb')). See geometry.terrain.",
        reuse: "Save and reuse model generators, geometry and assets across projects. One-off shape: ordinary Three function. Repeated identical props: InstancedMesh. Model copies share geometry and materials. Clone the affected material slot before changing one copy's color. Load with engine.assets.manifest({models:{lantern}}); const lamp=await engine.assets.model('lantern'); scene.add(lamp); engine.remove(lamp); engine.assets.trim() after unloading a level. Put a reusable generator in its own module. With the lib script: npm run --silent lib -- list, add art/lantern.mjs --kind model --no-preview --no-proof, pull lantern, status, check. Pull copies local imports too. For seeded or cached data import {gen} from 'threedog'. engine.use(gen({seed:7})); engine.gen.add({name:'posts',cell:32,run:ctx=>({x:ctx.cell.x0})}); await engine.gen.get('posts',[1,0]). Only visible cells with show require streaming:true. For worker execution register picture/gen/*.js via virtual:threedog-gen and enable threads:'auto'.",
        shape: "Choose Three extrusion or offline solid modeling for curved profiles and repeated holes. Extrude a THREE.Shape with path holes via ExtrudeGeometry. Use LatheGeometry for turned parts and TubeGeometry along paths. For watertight cuts across axes use manifoldBoolean from @threedog/vfx/manifold (optional WASM), or offline Sculta via npm.cmd run assets -- help. csgBoolean from @threedog/vfx keeps texture coordinates. BoxGeometry gives sharp corners. RoundedBoxGeometry from three/addons/geometries/RoundedBoxGeometry.js rounds them. For ridges displace a PlaneGeometry grid then call geometry.computeVertexNormals(). Keep moving parts separate. Check the silhouette at play distance. For variable sections see geometry.loft. For buildings, foliage or offline solids see geometry.generators.", mergeColored: "Merge colored static meshes with compatible geometry. Use matching attributes and index formats. For mixed inputs convert indexed parts with g.index ? g.toNonIndexed() : g first. For multiple materials bake transforms and use mergeGeometries(parts,true) from three/addons/utils/BufferGeometryUtils.js with one material per part. Groups still draw separately. Keep textures, transparency, shaders and animated parts separate. For hierarchy transforms and vertex paint import { mergeColored } from 'threedog'; const geo = mergeColored(group); Static single-material parts, root-local, indexed, enabled vertex colors times material color, preserves windWeight. Set diffuseOnly:true only to discard unsupported surface details deliberately. Optional paint(p,n,c,mesh,i). Or mergeColored([[painted], [partGeometry, 0xffffff]], { flat: false }); [geometry] keeps vertex RGB(A) and baked occlusion. [geometry, tint] replaces colors with an opaque tint. See material.vertexColors.", bakeVertexAO: "Bake vertex ambient occlusion for static contact shading. import { bakeVertexAO } from 'threedog'; bakeVertexAO(geo, { radius: 0.5, samples: 32 }); Multiplies vertex colors in place. Needs enough vertices. Use output:'occlusion' instead for a raw Float32Array (0 open, 1 occluded). See material.vertexColors.", loft: "Loft a mesh between changing cross sections or 3D rings. Use LoftGeometry from three/addons/geometries/LoftGeometry.js directly. Side UVs run along the loft (U) and around each ring (V). For changing profiles import { loft } from 'threedog'; scene.add(gfx.mesh(loft([{z:0,width:2,height:1},{z:2,width:1,height:1}]))); Or pass {z, points}. Other axes: loft([{y:0,points:a=>[Math.cos(a),Math.sin(a)]},{y:2,width:1,height:1}],{axis:'y'}). Coordinates follow remaining axes in xyz order. Each points array is a ring of [x,y] pairs in matching order. Returns ordinary indexed geometry with normals, UVs and separate end caps. Pass it to gfx.mesh.", TSL: "TSL (three/tsl namespace)" },
      ray: ['drawOnly(obj)', 'syncRayMaterial(mat, { albedo, roughness })'],
    },
    ecosystem: {
      kits: {
        '@threedog/kits/open-world': 'terrain, water, weather, calendar',
        '@threedog/kits/rpg': 'characters, triggers, interactions, inventory, quests, dialogue, hud',
        '@threedog/kits/photo': 'photo mode (free camera, DoF, framing, capture)',
        '@threedog/kits/presets': 'weather/camera/biome config presets',
      },
      packages: {
        '@threedog/vfx': 'cloth (flags/banners), fracture (breakable meshes), csg (boolean geometry)',
        '@threedog/shaders': 'clouds (attachVolumetricClouds), textures (procedural TSL), lut (3D LUT)',
        '@threedog/synth': 'SFX, footsteps, weather ambience; @threedog/synth/music: createAdaptiveMusic',
        '@threedog/terrain-noise': 'pure heightfield/river/biome noise presets',
      },
      optionalArtStarters: {
        note: 'Optional geometry. Set materials by mesh name, e.g. createTree({ materials: { branches: bark } }) or createModularBuilding({ materials: { walls: paint } }). Project materials stay yours. Edit tree.getObjectByName(\'leaves\').material.color to preserve the generated mask. A replacement material owns its own cutout. Use your own meshes or glTF for different silhouettes.',
        '@threedog/flora': 'createTree, createBush, createGrassClump, createFlower, createRock, createFloraInstances',
        '@threedog/arch': 'createModularBuilding, generateRoadNetwork, inspectLayout, generateDungeon, WFC',
      },
    },
    rayDiagnostics: rd,
    diagnostics,
    // Compatibility mirror of confirmed diagnostics only (empty when no verified runtime issue exists).
    hints: diagnostics.map(d => d.message),
    ...(engine?._attribution ? {
      attribution: {
        quality: engine._attribution.qualityPreset(),
        exposure: engine._attribution.exposure(q),
        services: engine._attribution.services,
      },
    } : {}),
  };

  if (!engine || engine.host?.nativeFrames) {
    Object.assign(out.chain.quality,{
      rt:{default:false,type:"boolean | 'pathtrace' | { sunShadows?: boolean, localShadows?: boolean, reflections?: boolean }"},
      ddgi:'Managed raster uses the resident opaque standard surfaces and RayQuery probes when available. quality.ddgi overrides the default. --no-ddgi wins. Check engine.inspectLighting().path.giState and profiler.optimizations.frame.probeUpdates. Ray admission honors drawOnly, batched sources, scatter budgets and mesh/material opt-outs. Basic and see-through surfaces are excluded. Cutouts default to exclusion. Use mesh.userData.raytrace = "alpha" for UV0 coverage or "opaque" for solid coverage. Check profiler.optimizations.rayDiagnostics. Inspect frame.rayScans, rayUpdates and raysReused separately.',
      upscaler:['auto','off','dlss','fsr3'], exposure:'Auto metering follows the post registry. quality.exposure.ev100 selects fixed EV100. toneMappingExposure is a final trim.',
      usage:'runGame uses the C++ frame. Use quality.rt=true for all pixel rays or quality.rt={localShadows:true} for local shadows alone. Select sunShadows, localShadows and reflections independently. Omitted effects are off. Set quality.planarReflections=false to skip authored mirror passes. After start assign engine.quality.rt, .ddgi or .planarReflections. Inspect path.rtSunShadows, rtLocalShadows, rtSpecular and mirrors. The pathtrace value adds sampled bounces after the raster first hit, moving reprojection and static accumulation. Check profiler.optimizations and engine.quality.describe().limitations. Standalone Quality controls do not select a game pipeline.'
    });
    const chain=out.chain;
    chain.gfxHelpers=['engine.gfx.post', 'engine.gfx.excludeFromRays(obj)', 'engine.gfx.renderOnce()'];
    chain.renderProfile.usage='Native uses linear HDR and one display transform, with FXAA on by default. Set antialias:false for hard edges. Profile tone mapping and fixed EV100 apply to the entire scene after planar reflection and transparency.';
    chain.lighting.local='PointLight and SpotLight share one resident table. Inspect quality.localLights in profiler.optimizations. Cost scales with active lights. Enable quality.rt.localShadows for direct shadows from lights with castShadow. The first active directional light uses cascades unless sunShadows selects RayQuery. Mirrors retain cascades.';
    chain.lighting.exposure=chain.quality.exposure;
    chain.material.reflection='Use TSL.reflector on a MeshBasicNodeMaterial as colorNode or TSL.mix(TSL.color(0x212121), view, 0.25). Add view.target to the scene with local +Z facing the camera. Reflection layers follow the camera unless overridden by setReflectionView. Reserved batched and occlusion query layers are excluded. Call it again after editing an exclusion set.';
    chain.material.standard='MeshStandardMaterial supports base, normal, roughness, metalness, emissive, alpha, AO and light maps. Enable castShadow and receiveShadow on meshes and castShadow on the main directional light. Inspect frame.shadowProjections and frame.reusedCascades for executed and cached depth maps.';
    chain.effects='Use engine.gfx.post for built-in ao, autoExposure and fxaa. Native display resolves after linear HDR shading. Use pure fragment expressions in quality.sceneColor or the post registry. Check limitations for unsupported inputs.';
    const held='Only fragment color expressions and basic uniforms are supported. Inspect limitations for unsupported inputs.';
    for(const k of ['effects','lighting','bands','shade','wind','surface','projectLighting','scope','stages','coordinates','color']) chain.material[k]=held;
    chain.material.color='Set colorNode on a basic or standard node material. Update a scalar or color uniform in place.';
    Object.assign(chain.post,{
      owner:'native',usage:chain.effects,ownership:'C++ executes all display passes. No JS scene pass.',slots:[],buffers:[],
      sceneColor:chain.effects,add:chain.effects,depth:held,projectWorld:held,sampling:held,example:"engine.gfx.post.antialias='fxaa'"
    });
  }
  if (opts?.help) {
    out.help = buildOptionalHelp(path, gpuMs, fg);
  }
  return out;
}
