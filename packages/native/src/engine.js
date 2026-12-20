// Native createEngine: mounts 3.x Engine on nativeHost + NativeRenderer, attaches data world, assets, hot reload, frameGen, and Seam 2 guards.
import { Vector2 } from 'three/webgpu';
import { Engine } from '../../engine/core/engine/Engine.js';
import { attachData } from '../../engine/core/data/engineData.js';
import { codedError, coded } from '../../engine/core/base/errorHints.js';
import { reportError } from '../../engine/core/base/errors.js';
import { freshFrame } from '../../engine/render/backend.js';
import { buildExternalChain, checkExternalEffects } from '../../engine/render/fx/postWebGPU.tsl.js';
import { createNativeHost } from './nativeHost.js';
import NativeRenderer from './NativeRenderer.js';
import { routeWindowEvent } from './NativeBackend.js';
import { createWorld } from './data/index.js';
import { sdlDevices, addonKeyLayout } from './input.js';
import { AUTO_EXPOSURE } from '../../engine/render/exposureCore.js';
import { updateRaytracingScene } from './raytracing.js';
import { startDevBridge } from './devBridge.js';
import { NativeHot } from './hot.js';
import { NativeFrameGen } from './framegen.js';
import { Quality, defaultRays, devicePreset, resolveMethod, methodChoices } from './quality.js';
import { compileForFrame } from '../../engine/render/passCompile.js';
import { PRESETS, forcedPreset } from '../../engine/render/graphics.js';
import { native } from './addon.js';
import { writePng } from './png.js';
import { lookNumbers, assertNotBlank } from '../../tools/picture/look.mjs';
import { createAssets } from './assets/assets.js';
import { createFaults } from './faults.js';
import { gameDir } from './saveStoreFs.js';

const _resizeVec = new Vector2();

export function createEngine({
  title = 'threedog-native',
  name,
  width = 1280,
  height = 720,
  headless = false,
  warp = false,
  vsync = undefined,
  dev = false,
  devRoot = process.cwd(),
  quality = 'auto',
  draw = null,
  capacity = 1024,
  target = 'js',
  assets: assetsOpt = {},
  saveDir,
  storeOpts,
  onFatal,
  audioContext,   // tests inject a factory for the AudioContext (a throwing one stands for no sound card)
  fov,   // camera defaults are the engine's (engineParams fov / near, Engine camera far): the same view as the browser
  near,
  far,
  adaptiveResolution,
  argv = process.argv.slice(2),
  search = '',
  ...engineOpts
} = {}) {
  // Validate synchronously so misuse fails before creating a renderer or host.
  if (!(typeof quality === 'string' || (quality && typeof quality === 'object' && !Array.isArray(quality)))) {
    throw codedError('native-quality-option', `createEngine({ quality: ${JSON.stringify(quality)} }): quality is 'auto', a preset name (${Object.keys(PRESETS).join(' | ')}) or an options object { preset, rt, upscaler, ... }. A game that draws the picture itself passes draw: (scene, camera) => { ... } instead`, TypeError);
  }
  if (typeof quality === 'object' && 'tier' in quality) throw codedError('native-quality-option', "createEngine({ quality: { tier } }): tiers are gone, the preset is { preset: 'low' | 'medium' | 'high' | 'ultra' } (the engine's graphics presets, render/graphics.js)", TypeError);
  const presetAsked = typeof quality === 'string' ? quality : quality.preset ?? 'auto';
  if (presetAsked !== 'auto' && !PRESETS[presetAsked]) throw codedError('native-quality-option', `createEngine({ quality }): unknown preset '${presetAsked}' (expected auto | ${Object.keys(PRESETS).join(' | ')})`, TypeError);
  if (draw !== null && typeof draw !== 'function') {
    throw codedError('native-quality-option', `createEngine({ draw }): draw is a function (scene, camera) that draws the frame, got ${typeof draw}`, TypeError);
  }

  const packed = process.env.THREEDOG_PACKED === '1';
  const devAllowed = !packed && (dev || process.env.THREEDOG_DEV === '1');
  if (devAllowed && process.env.THREEDOG_DEV_ROOT) devRoot = process.env.THREEDOG_DEV_ROOT;
  if (devAllowed && process.env.THREEDOG_HEADLESS === '1') headless = true;
  if (devAllowed && process.env.THREEDOG_SAVE_DIR) saveDir = process.env.THREEDOG_SAVE_DIR;

  let curW = width, curH = height, renderCount = 0, bridge = null, disposing = null;
  let bakedAssets = null;
  const resizeHandlers = new Set();
  // reversed depth like the browser host (core/engine/browserHost.js): float depth 1 at near, so faces 1 m apart at 10 km still sort; the upscalers and
  // native passes read the direction from renderer.reversedDepthBuffer
  const renderer = new NativeRenderer({ width, height, warp, windowed: !headless, reversedDepthBuffer: true });
  // Streamline's slInit (seconds: plugin signature checks, NGX requirements) needs no device: it starts now on a native worker and runs while the game
  // builds its scene and the device comes up; the boot waits for it only where SL is first used (the device in a window, else the upscaler probe)
  if (!warp) native.slStart();
  const sdl = sdlDevices({
    get width() { return curW; },
    get height() { return curH; },
    get events() { return engine.events; },
    get renderer() { return renderer; },
    get host() { return host; },
    keyLayout: addonKeyLayout(native),
  });

  const hasReadingAssets = () => !!bakedAssets?.tasks().some(t => t.what === 'reading');
  // prepares the quality pipeline for the scene
  const prepareOf = q => q.prepare(engine.scene, engine.camera);

  // host.drawReady: the quality pipeline prepares in the background; the frame it is not ready for is not drawn (fixed steps and frame hooks go on).
  // The one preparation in flight is kept here (asked again every frame, and a render path switch waits for it before it disposes the Quality it belongs to)
  let preparing = null, switching = null;
  const prepareQuality = () => {
    if (preparing) return preparing;
    const q = engine.quality;
    if (!q || q.pending || q.prepared || hasReadingAssets()) return null;
    return preparing = prepareOf(q).finally(() => { preparing = null; });
  };
  const drawReady = () => switching ?? prepareQuality();   // a render path or upscaler switch is rebuilding Quality: the window keeps the last picture

  // 光追场景（TLAS、灯表、光线 uniform）在 onBeforeDraw 回调之后、场景 pass 之前同步一次，光线看到的就是本帧要画的姿态。
  // 画质管线（Quality.render）自己在它的 draw 开头同步；游戏自己画（draw）或裸 renderer 的路径在这里同步
  const drawScene = (s, c) => {
    if (!draw && engine.quality) { engine.quality.render(s, c); return; }
    updateRaytracingScene(renderer, s, { camera: c });
    if (draw) draw(s, c);
    else renderer.render(s, c);
  };

  // host.render: draws the picture (into targetRt when given). The frame's other work (node frame, hooks, clocks) is core's (loop.js _render); presenting is host.present
  function render(_engine, _dt, targetRt = null) {
    if (disposing || engine.phase === 'disposed') return;
    renderer.framesDriven = true;   // from the first engine frame on core opens every frame (freshFrame in loop.js _render), render() must not open a second one. start() already runs engine frames, so a tool that then calls quality.render itself opens each frame with renderer.beginFrame()
    if (targetRt !== null) {
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(targetRt);
      try { drawScene(engine.scene, engine.camera); } finally { renderer.setRenderTarget(prev); }
    } else {
      engine.frameGen.drawFrame(engine.scene, engine.camera, drawScene);
    }
    faults.renderOk();   // a draw that threw never gets here: core's soft report (host.reportSoft) counted it
    renderCount++;
  }

  // host.poll, once per frame cycle: the window's events and the UI bridge's
  function poll() {
    faults.drain();   // before this frame draws: a material whose shader failed last frame is swapped for its stand-in
    if (!headless) {
      for (const ev of native.pollEvents()) {
        if (ev.window) { routeWindowEvent(ev); continue; }   // another window's event: that window's renderer's (NativeBackend.js)
        // a closed window ends the engine, but not in the middle of a frame
        if (ev.type === 'quit') { setImmediate(() => engine.dispose().catch(err => reportError(engine, err, 'engine.dispose'))); break; }
        if (ev.type === 'resize' && ev.width > 0 && ev.height > 0) handleResize(ev.width, ev.height);
        else if (ev.type === 'minimized') host._setMinimized(ev.minimized);
        else sdl.handle(ev);
      }
    }
    engine.ui._poll?.();
  }

  // The graphics levels Quality reads every frame: the engine's own points (render/graphics.js; the preset, the player's pick, or an effect of the game that lives in the table), renderScale
  // as the share of the whole ratio render.pixelRatio holds. A point nothing defined is left out and Quality runs it at its top level
  const gfxSettings = () => {
    const q = engine.gfx.quality, out = { renderScale: Math.min(1, engine.mod.get('render.pixelRatio').value() / (engine.view.adaptive.base || 1)) };
    for (const k of ['shadows', 'lightShadows', 'gi']) { const lv = q.running(`gfx.${k}`); if (lv) out[k] = lv; }
    return out;
  };
  const qualityOpts = typeof quality === 'string' ? {} : { ...quality };
  delete qualityOpts.preset;
  // the render path and upscaler: methods, not precisions (the presets never pick them); the shared points hold what the player or the game asked for, switchQuality applies it.
  // `method` is what runs: the request fallen back along the chain the card allows (quality.js resolveMethod), set once the card is known (onBoot) and after every switch
  const autoRays = qualityOpts.rt == null;
  const method = { rt: qualityOpts.rt ?? true, upscaler: qualityOpts.upscaler ?? 'auto' };
  delete qualityOpts.rt; delete qualityOpts.upscaler;
  const makeQuality = (m = method) => new Quality(renderer, {
    ...qualityOpts,
    rt: m.rt,
    upscaler: m.upscaler,
    clock: ambientClock,
    settings: gfxSettings,
    holdShadow: l => engine._gameLights.holdShadow(l),   // the ray path's frozen shadow maps go through the engine's one writer of shadow.autoUpdate (core/scene/gameLights.js)
    shadowSwitch: false,   // shadows.enabled is the engine's point (core defineShadows), Quality reads the flag
    aoSource: () => { const fx = engine.gfx.post.byRole('ao', 'ao').find(h => h.enabled); return fx ? { radius: fx.params.radius, intensity: fx.params.intensity, resolutionScale: fx.params.resolutionScale } : null; },
    // the engine's exposure effect (found by role, as the settings rows do): its params are Quality's auto exposure, no enabled effect means exposure 1
    exposureSource: () => { const fx = engine.gfx.post.byRole('exposure', 'autoExposure').find(h => h.enabled); return fx ? { ...AUTO_EXPOSURE, ...fx.params, areas: engine.gfx.areas ?? null } : null; },
  });

  // The render path and the upscaler the points ask for now. Read when a switch runs, not when it is asked for: a request made while another runs is answered by the points' value then
  const wantedMethod = () => ({ rt: !!engine.mod.get('render.rayTracing').value(), upscaler: engine.mod.get('render.upscaler').value() });
  const sameMethod = (a, b) => a.rt === b.rt && a.upscaler === b.upscaler;
  // what the request runs on this card: { method, notes } (the notes are the steps down the chain and why), or { error } for a value that is no method at all (an unknown upscaler name)
  const resolve = asked => { try { return resolveMethod(renderer, asked); } catch (err) { return { error: err }; } };
  const SAFE = { rt: false, upscaler: 'off' };   // the least a card needs
  // the request a build refused ({ want, why }): the points keep what the player asked for (their value is not ours to take back), the game runs `method`, and describe().renderer says so.
  // The same request is not tried again until the points change
  let refused = null;
  const first = e => String(e?.message ?? e).split('\n')[0];

  /**
   * Make the render path (ray tracing on / off) and the upscaler the points ask for while the game runs. Quality's constructor writes process-wide state (renderer.raytracing, the ray gates, fog
   * visibility) and remembers what was there, so the old one is disposed BEFORE the new one is built; host.drawReady holds the window on the last picture meanwhile (no black frame).
   * Requests run one after the other, each reads the points when it starts: a quick A, B, A leaves the A that was running alone. A request the card cannot run (an upscaler it lacks) is refused
   * before anything is taken down. Failure while building: the new one is disposed, the previous method is built again, native-quality-switch is told to the player and errors.log;
   * if even that fails, the least a card needs (raster path, no upscaler) is built; if that fails the game stops like a failed start.
   */
  const switchQuality = () => {
    const run = async () => {
      // start() compiles the scene against the Quality it prepared: a switch waits until the world is built (engine:ready) instead of taking that Quality down under the compile
      if (!engine.ready && engine.phase !== 'disposed') await new Promise(done => { const h = engine.events.on('engine:ready', () => { h.remove(); done(); }); });
      if (engine.phase === 'disposed') return;
      if (preparing) await preparing.catch(() => {});   // a first prepare in flight belongs to the Quality about to be disposed: it ends (or is dropped by it) before
      const asked = wantedMethod(), old = engine.quality, r = resolve(asked);
      if (!old || old.pending || draw) { if (!r.error) Object.assign(method, r.method); return; }   // not built yet: the first Quality takes it
      if (r.error) {   // no such method: refused before anything is taken down
        refused = { want: asked, why: first(r.error) };
        faults.switchFailed(codedError('native-quality-switch', `${JSON.stringify(asked)} cannot run, staying on ${JSON.stringify(method)}: ${first(r.error)}`));
        return;
      }
      // a request that falls back to what already runs (ray tracing asked on a card without it, DLSS on one without it while none runs) builds nothing
      if (sameMethod(r.method, method)) return;
      const want = r.method, prev = { ...method };
      old.dispose();
      const build = async m => {
        const q = makeQuality(m);
        q.setPostBuilder(() => engine.gfx.post._sync());
        engine.quality = q;
        try {
          // the ray code is compiled into the materials by the path the renderer runs: every material builds again for the new one, compiled behind the held picture
          engine.scene.traverse(o => { for (const mat of [o.material].flat()) if (mat) mat.needsUpdate = true; });
          await prepareOf(q);
          await compileForFrame(renderer, engine.scene, engine.camera, engine.scene);
          engine.gfx.post._sync();
        } catch (err) { q.dispose(); throw err; }
        Object.assign(method, m);
      };
      try { await build(want); return; } catch (err) {
        refused = { want: asked, why: first(err) };
        faults.switchFailed(codedError('native-quality-switch', `switching the render path to ${JSON.stringify(want)} failed, back to ${JSON.stringify(prev)}: ${first(err)}`));
      }
      try { await build(prev); return; } catch (err) {
        faults.switchFailed(codedError('native-quality-switch', `the previous render path ${JSON.stringify(prev)} could not be built again, falling to the raster path without an upscaler: ${first(err)}`));
      }
      try { await build(SAFE); } catch (err) {
        engine.quality = pendingQuality();   // the disposed one is not asked to prepare again every frame
        faults.switchFatal(codedError('native-quality-switch', `no render path could be built: ${first(err)}`));
      }
    };
    const p = switching = (switching ?? Promise.resolve()).then(run).finally(() => {
      if (switching !== p) return;
      switching = null;
      followPoints();   // the points moved while this ran: the last request is the one that counts
    });
    return p;
  };
  const followPoints = () => {
    const asked = wantedMethod();
    if (refused && sameMethod(refused.want, asked)) return;
    refused = null;
    const r = resolve(asked);
    if (r.error || !sameMethod(r.method, method)) switchQuality();
  };
  // the boot's steps in ms, returned to core startup (engine.dev.startup.initParts.host): where a slow cold start spends its init
  async function onBoot() {
    const steps = {};
    let t = performance.now();
    const lap = name => { const now = performance.now(); steps[name] = Math.round(now - t); t = now; };   // measure
    await renderer.init();
    lap('device');
    try {
      if (!headless) {
        const size = renderer.backend.openWindow(title, width, height);
        curW = size.width;
        curH = size.height;
        if (curW !== width || curH !== height) handleResize(curW, curH);
      }
      lap('window');
      // the upscaler probe (Streamline / NGX for DLSS, FSR 3) runs on the first read and is cached: read here so its cost has a name, before the render path is chosen from it
      void renderer.info.upscale;
      lap('upscalerProbe');
      steps.streamline = native.slTiming();   // SL's own ms: initMs (on the worker when slStart ran), bindMs (slSetD3DDevice), waitMs (the boot waiting for the worker)
      engine._backend = {
        requested: 'webgpu',
        backend: 'native-d3d12',
        reason: null,
        width: curW,
        height: curH,
        raytracing: renderer.info.raytracing,
        // the render path and upscaler that run, what the points ask for, the steps the card made the request take down its chain ({ point, asked, got, why }: the points keep what the player asked for,
        // nothing rewrites them), and a request that failed to build or is no method (asked, why)
        get method() {
          const asked = wantedMethod(), r = resolve(asked);
          return { running: { ...method }, asked, fallbacks: r.notes ?? [], refused: refused ? { asked: refused.want, why: refused.why } : null };
        },
        // what the settings menu offers for the two method points, with the reason a value cannot run here (render/graphics.js defineMethodPoints)
        methods: methodChoices(renderer, { draw: !!draw }),
      };
      engine.data.setGpu({ renderer, tsl: await import('three/tsl') });
      lap('data');
      if (autoRays && !draw && !defaultRays(native.queryAdapter())) {
        method.rt = false;
        engine.mod.get('render.rayTracing').setBase(false);
        Object.assign(method, wantedMethod());
      }
      Object.assign(method, resolveMethod(renderer, method).method);   // the first Quality runs the request as far as the card allows; the points keep what was asked
      bakedAssets = createAssets(engine, { root: devRoot, ...assetsOpt });
      if (!draw) {
        engine.quality = makeQuality();
        // the device's preset: the one asked for (createEngine({ quality }), else the query's ?threedog-preset), else what the card's memory holds; the engine's points
        // take it as their base (the player's settings stay above it)
        engine.gfx.quality.rebase({ preset: presetAsked === 'auto' ? forcedPreset(engine.host) ?? devicePreset(engine.quality.caps) : presetAsked });
        engine.quality.setPostBuilder(() => engine.gfx.post._sync());
      }
      lap('quality');
      if (devAllowed && !disposing && engine.phase !== 'disposed') {
        bridge = await startDevBridge(engine, { root: devRoot, sdl, name: engineOpts.saveKey ?? (name || title) });
        if (disposing || engine.phase === 'disposed') {
          await bridge.close();
          bridge = null;
          return steps;
        }
        lap('devBridge');
      }
      return steps;
    } catch (err) {
      await renderer.dispose();
      throw err;
    }
  }

  async function onPrepare() {
    if (engine.data.hasGpuColumns()) await engine.data.sync();
    if (!headless || engine.scene.children.length > 0) await prepareQuality();
    await engine.quality?.settle();   // content that came after an early prepare is decided before the startup compile, not in the first frame
  }

  const host = createNativeHost({
    title,
    gameName: engineOpts.saveKey ?? (name || title),
    headless,
    devRoot,
    saveDir,
    storeOpts,
    argv,
    search,
    renderer,
    sdl,
    getSize: () => ({ width: curW, height: curH }),
    onBoot,
    onPrepare,
    resolutionStep: () => engine.quality?.resolutionStep?.() ?? null,
    hasUpscaler: () => !!engine.quality?.upscaleMode,
    suspend: () => engine.data.evaluating,
    render,
    poll,
    drawReady,
    present: () => renderer.present(vsync),
    // an error that escaped the engine's own tick: reported, and the picture and the game stop as a dev error does
    onSoftError: (err, key) => faults.softFailed(err, key),
    onFrameError: err => faults.tickFailed(err),
    onFrameOk: () => faults.tickOk(),
    onAudioUnavailable: err => faults.audioUnavailable(err),
    audioContext,
  });

  const engine = new Engine({
    ...engineOpts,
    urlState: engineOpts.urlState ?? true,
    host,
    renderer,
    headless,
    fov,
    near,
    // the controller that moves the effects' steps and the render resolution down under load; a fixed preset asked for at creation holds it off, as in the settings' 'auto' mode
    adaptiveResolution: adaptiveResolution ?? presetAsked === 'auto',
    antialias: false,
    autoExposure: engineOpts.autoExposure ?? true,   // the effect is the entry for Quality's exposure too (exposureSource); false = exposure 1
    saveKey: engineOpts.saveKey ?? (name || title),
  });
  // the one exit for errors while the game runs: told to the player, written to errors.log, degraded or stopped by how bad it is (faults.js)
  const faultDir = gameDir(engineOpts.saveKey ?? (name || title), saveDir);
  if (typeof native.setCrashDumpDir === 'function') native.setCrashDumpDir(faultDir);
  const faults = engine.faults = createFaults(engine, { dir: faultDir, headless, shaderFaults: () => renderer.backend?.shaderFaults.splice(0) ?? [], onFatal, onEntry: entry => bridge?.recordFault?.(entry) });
  engine.describe.add('faults', () => faults.describe());
  engine.describe.add('vram', () => bakedAssets?.vram() ?? null);   // the video memory numbers streaming budgets from (assets.js)
  // Allow --fresh CLI flag in Node even when Vite DEV is false.
  if (!packed && (devAllowed || argv?.includes('--fresh'))) engine._urlState.dev = true;
  if (far !== undefined) engine.mod.get('view.far.base').setBase(far);

  attachData(engine, createWorld({ capacity, tickRate: 60, target, time: engine.time }));
  // the picture's clock for auto exposure: ambient time, which runs behind a pause and stands still when a freezer asked for still (core/time/time.js)
  const ambientClock = { get time() { return engine.time.now('ambient'); } };
  // per-frame upkeep before the picture is drawn: the light pool and the baked assets' streaming follow the camera
  engine.onBeforeDraw(ctx => {
    engine.scene.userData.lightPool?.update(Math.min(0.1, ctx.dt), engine.camera);
    bakedAssets?.update(engine.camera, curH);
  });
  Object.defineProperty(engine, 'draw', { get: () => draw, enumerable: true, configurable: false });
  Object.defineProperties(engine, {
    width: { get: () => curW, enumerable: true },
    height: { get: () => curH, enumerable: true },
    renderCount: { get: () => renderCount, enumerable: true },
    devBridge: { get: () => bridge, enumerable: true },
  });
  // what engine.quality is before the GPU is up, and after a switch that could not build any render path (the game stops, see faults.switchFatal): nothing to prepare or draw with
  const pendingQuality = () => ({
    pending: true,
    describe: () => ({ pending: true, preset: presetAsked }),
    dispose() {},
    setCamera() {},
    contentChanged() {},
  });
  engine.quality = draw ? null : pendingQuality();
  // the render path and the upscaler as shared points: the player's choice lands on the settings layer, a change goes to switchQuality (a method, not a precision: presets never pick them)
  // (the points are core's, render/graphics.js defineMethodPoints, so the menu shows them on every backend; here they start at what createEngine({ quality }) asked)
  for (const [name, base] of [['render.rayTracing', method.rt], ['render.upscaler', method.upscaler]]) { const p = engine.mod.get(name); p.setBase(base); p.watch(followPoints); }
  engine.hot = new NativeHot(engine);
  // a dev game's generator files (picture/gen and what they import) swap while it runs
  if (devAllowed) engine.hot.watchGen(devRoot);
  engine.frameGen = new NativeFrameGen(engine);
  renderer.onFrame = () => engine.frameGen.beginFrame();

  function handleResize(w, h) {
    curW = w;
    curH = h;
    renderer.domElement.clientWidth = w;
    renderer.domElement.clientHeight = h;
    host._emitResize();
    if (renderer.getSize(_resizeVec).x !== w || _resizeVec.y !== h) renderer.setSize(w, h, false);
    engine.ui._resize(w, h);
    engine.frameGen._resize(w, h);
    for (const fn of resizeHandlers) fn(w, h);
  }
  engine.onResize = fn => {
    resizeHandlers.add(fn);
    return { remove: () => resizeHandlers.delete(fn) };
  };

  // Forward scene and camera swaps to Quality while checking camera projection compatibility upfront.
  let curScene = engine.scene;
  Object.defineProperty(engine, 'scene', {
    configurable: true,
    enumerable: true,
    get: () => curScene,
    set(s) {
      if (!s?.isScene) throw codedError('native-view-swap', `engine.scene = ${s?.type ?? s}: engine.scene takes a THREE.Scene`, TypeError);
      if (s === curScene) return;
      curScene = s;
      engine.quality?.contentChanged(s);
    },
  });
  const camDesc = Object.getOwnPropertyDescriptor(Engine.prototype, 'camera');
  Object.defineProperty(engine, 'camera', {
    configurable: true,
    enumerable: true,
    get: () => camDesc.get.call(engine),
    set(c) {
      if (!c?.isCamera) throw codedError('native-view-swap', `engine.camera = ${c?.type ?? c}: engine.camera takes a THREE.Camera`, TypeError);
      if (c === camDesc.get.call(engine)) return;
      engine.quality?.setCamera(c);
      camDesc.set.call(engine, c);
    },
  });

  // Compose 3.x Assets with native baked/streaming asset loader.
  const coreModel = engine.assets.model.bind(engine.assets);
  const coreRelease = engine.assets.release.bind(engine.assets);
  const coreAssetsDispose = engine.assets.dispose.bind(engine.assets);
  // a baked/raw file model leaves by the same door as a core one (assets.handOut: onModel setup once, static rays); a setup that throws gives the copy back
  const bakedModel = async (nameOrPath, o) => {
    const root = await bakedAssets.model(nameOrPath, o);
    try { return engine.assets.handOut(root, nameOrPath, o); } catch (err) { bakedAssets.release(root); throw err; }
  };
  Object.assign(engine.assets, {
    // a model that cannot be loaded is a coded error for the caller and also goes through the fault exit, so a load nobody awaits is not silent
    model: (nameOrPath, o) => Promise.resolve(engine.assets.entries.has(nameOrPath) && !o?.raw ? coreModel(nameOrPath, o) : bakedModel(nameOrPath, o)).catch(err => { faults.resourceFailed(err); throw err; }),
    release: obj => (bakedAssets?.release(obj)) || coreRelease(obj),
    dispose: () => { bakedAssets?.dispose(); coreAssetsDispose(); },
    update: (cam, vh) => bakedAssets?.update(cam, vh),
    settle: () => bakedAssets ? bakedAssets.settle() : Promise.resolve(null),
    reload: (file, o) => bakedAssets ? bakedAssets.reload(file, o) : Promise.resolve(false),
    recordOf: file => bakedAssets?.recordOf(file) ?? null,
    modelsUsingImage: file => bakedAssets?.modelsUsingImage(file) ?? [],
    tasks: () => bakedAssets?.tasks() ?? [],
    describe: () => bakedAssets?.describe() ?? {},
  });
  Object.defineProperty(engine.assets, 'streamer', { get: () => bakedAssets?.streamer ?? null, enumerable: true });

  const origLoadingView = engine.loading.view.bind(engine.loading);
  engine.loading.view = () => {
    const v = origLoadingView();
    const tasks = bakedAssets?.tasks() ?? [];
    if (!tasks.length) return v;
    const pending = tasks.filter(t => !t.done);
    const failed = tasks.filter(t => t.failed);
    if (!pending.length && !failed.length) {
      return { ...v, counts: { ...v.counts, total: v.counts.total + tasks.length, done: v.counts.done + tasks.length } };
    }
    return {
      ...v,
      done: v.done && pending.length === 0,
      ok: v.ok && failed.length === 0,
      waiting: v.waiting ?? (pending.length ? pending.map(t => `${t.name}: ${t.what}`).join(', ') : null),
      counts: {
        total: v.counts.total + tasks.length,
        done: v.counts.done + (tasks.length - pending.length - failed.length),
        pending: v.counts.pending + pending.length,
        failed: v.counts.failed + failed.length,
      },
      pending: [...v.pending, ...pending.map(t => ({ name: t.name, kind: 'model', phase: t.what, progress: 0, critical: false }))],
      failed: [...v.failed, ...failed.map(t => ({ name: t.name, kind: 'model' }))],
    };
  };

  // Enforce Seam 2 single-owner guards whenever Quality owns the pipeline (!draw).
  if (!draw) {
    // the master switch (shadows.enabled) is the engine's own, the same on both backends: the player's menu, a cutscene and the game's write all land on it, and it sets renderer.shadowMap.enabled.
    // Quality does not own it (it reads the flag: no shadow map on the raster path, no shadow ray on the ray path). Every other part of engine.gfx.shadows is core's own, as in the browser
    engine.mod.get('shadows.enabled').setBase(true);   // the renderer here is the engine's own but not 'owned' for core's placeholder-sun rule: the pipeline draws shadows unless the switch says no

    Object.defineProperty(engine.gfx.post, 'antialias', {
      configurable: true,
      enumerable: true,
      // a method like the browser's: the upscaler is temporal antialiasing ('taa'), no upscaler means none ('off'); only that value can be written back
      get: () => (engine.quality?.upscaleMode ? 'taa' : 'off'),
      set(v) { if (v !== engine.gfx.post.antialias) throw codedError('native-post-conflict', `engine.gfx.post.antialias is owned by Quality upscaling on native (now '${engine.gfx.post.antialias}'), got ${JSON.stringify(v)}`); },
    });
    // The 'ao' and 'exposure' effects have no node of their own here: Quality builds them (aoSource / exposureSource read their params every frame), so the chain skips them
    const isDriven = e => e._def?.about?.acts === 'ao' || e._def?.about?.acts === 'exposure';
    // Hold the AO the ray GI already carries via PostFX._held so settings discovery stays intact without building duplicate GPU passes.
    const corePostHeld = engine.gfx.post._held.bind(engine.gfx.post);
    engine.gfx.post._held = function (h) {
      const base = corePostHeld(h);
      if (base) return base;
      if (!h._on()) return null;
      const acts = h._def?.about?.acts;
      if (acts === 'ao') {
        // not held on the raster path: Quality runs this effect's AO in its own scene pass (aoSource), so it is on and its params are live
        // the pending placeholder (Quality is built after the GPU is up) has no caps yet: not held until then; setPostBuilder re-syncs the chain once the real Quality lands
        const q = engine.quality;
        return q.pending ? null : q.caps.path === 'rays' ? 'per-pixel ray GI already carries the occlusion' : null;
      }
      return null;
    };
    engine.gfx.post._sync = function () {
      // the core's own steps first (the antialias method's FXAA, the split of the ratio), as PostFX._sync does; only the build below is the host's
      this._syncAA();
      this._rescale();
      if (!this._own.on && this._pipe) return;
      // the same refusal buildExternalChain makes, now, so add() fails even while Quality has not built its pipeline yet
      checkExternalEffects(this._sorted().filter(e => e.enabled));
      const q = engine.quality;
      if (!q?._pipeline) {
        this._pipe = null;
        return;
      }
      const built = buildExternalChain(this, q._baseOutputNode, { scenePass: q.scenePass, scene: q.scene, camera: q.camera, driven: isDriven });
      if (!built) {
        if (this._pipe || q._pipeline.outputColorTransform !== true || q._pipeline.outputNode !== q._baseOutputNode) {
          q._pipeline.outputColorTransform = true;
          q._pipeline.outputNode = q._baseOutputNode;
          q._pipeline.needsUpdate = true;
          this._pipe = null;
        }
      } else {
        q._pipeline.outputColorTransform = false;
        q._pipeline.outputNode = built.outputNode;
        q._pipeline.needsUpdate = true;
        this._pipe = { pipeline: q._pipeline, scenePass: q.scenePass, stages: built.stages };
      }
    };
  }

  if (draw) {
    // The game's draw is the whole picture: native's host.render calls it and nothing runs engine.gfx.post's chain. So every effect is held: describe() says
    // so instead of listing it as on, and no chain is built. A built chain would also name its scene pass as the frame pass (render/passCompile.js), and
    // engine.gfx.prepare would compile for that pass's target and merged context while the frame draws for the game's own: every prepared material built again in its first frame.
    const corePostHeld = engine.gfx.post._held.bind(engine.gfx.post);
    engine.gfx.post._held = h => corePostHeld(h) || (h._on() ? 'native game draw owns the pipeline (createEngine({ draw }))' : null);
    engine.gfx.post._sync();
  }

  engine.describe.add('quality', () => (engine.quality ? engine.quality.describe() : { off: true, mode: 'game-owned' }));
  engine.describe.add('frame', () => renderer.frame.describe());
  engine.describe.add('frameGen', () => engine.frameGen.describe());
  // Prevent Assets._lease from double-registering 'assets' while still reporting leases alongside baked stats.
  engine.assets._reported = true;
  engine.describe.add('assets', () => ({
    ...engine.assets._holders(),
    ...(bakedAssets ? bakedAssets.describe() : {}),
  }));

  // 先写出文件（要看的就是这张图），再查空白：纯黑/纯色的帧抛 picture-blank（tools/picture/look.mjs），故意画纯色帧的传 { allowBlank: true }
  engine.writePng = (outPath, { allowBlank = false } = {}) => {
    const rgba = renderer.readPixels();
    writePng(outPath, rgba, curW, curH);
    assertNotBlank(lookNumbers(rgba, { channels: 4 }), outPath, { allowBlank });
  };

  const coreDispose = Engine.prototype.dispose;
  engine.dispose = async function dispose(opts = {}) {
    if (disposing) return disposing;
    if (engine.phase === 'disposed') return;
    // One step that throws must not stop the rest, the rule core's dispose (core/engine/lifecycle.js) keeps for its own steps: a closed window
    // whose dispose stopped half way leaves the device, the window's resources and the run's wait (untilDisposed) alive, and the process never exits.
    // The step's error is reported (errors.log) and the next step runs
    const tidy = async step => {
      try { await step(); } catch (err) { reportError(engine, err, coded('module-dispose', `[engine] a cleanup step of engine.dispose() threw, ${String(err?.message ?? err)} (the rest are still cleaned up)`), { soft: true }); }
    };
    disposing = (async () => {
      // closeAudio is in the finally: an open AudioContext keeps the process alive, so it must close even when core's dispose threw
      try {
        const b = bridge;
        bridge = null;
        await tidy(() => b?.close());
        if (engine.quality?.flushContent) {
          try { await engine.quality.flushContent(); } catch { /* ignore mid-dispose content errors */ }
        }
        await tidy(() => engine.quality?.dispose());
        // Quality owns and already disposed its pipeline and scenePass when !draw.
        if (!draw && engine.gfx.post._pipe?.pipeline) engine.gfx.post._pipe = null;
        await tidy(() => engine.frameGen.disable());
        await tidy(() => engine.hot.close());
        await tidy(() => bakedAssets?.dispose());
        bakedAssets = null;
        await tidy(() => host._unexpose?.(engine));
        await tidy(() => faults.dispose());
        coreDispose.call(engine, opts);
        await engine.renderer._disposingPromise;
      } finally { host.closeAudio(); }
    })();
    return disposing;
  };

  return engine;
}
