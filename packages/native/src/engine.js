// Native createEngine: mounts 3.x Engine on nativeHost + NativeRenderer, attaches data world, assets, hot reload, frameGen, and Seam 2 guards.
import { Vector2 } from 'three/webgpu';
import { makeMesh } from './mesh.js';
import { Engine } from '../../engine/core/engine/Engine.js';
import { createRequire } from 'node:module';
import { codedError, coded } from '../../engine/core/base/errorHints.js';
import { reportError } from '../../engine/core/base/errors.js';
import { backendName, freshFrame } from '../../engine/render/backend.js';
import { nativePostDriver } from './quality/postDriver.js';
import { exposureAttribution } from './quality/exposurePriority.js';
import { managedScene, launchPolicy, nativePicture, sunAttribution } from './picturePolicy.js';
import { createNativeHost } from './nativeHost.js';
import NativeRenderer from './NativeRenderer.js';
import { assertSingleThreeScene } from './singleThreeGuard.js';
import { transformHint } from './scene/transformHint.js';
import { routeWindowEvent } from './NativeBackend.js';
import { bindings, selectedFeatures } from './services.js';
const load = createRequire(import.meta.url);

function resolveServices(options, metaFn = null) {
  const services = {};
  const explain = { entries: [], meta: metaFn ?? (() => ({})) };
  for (const feature of selectedFeatures((key, fallback = false) => options[key] === undefined ? fallback : options[key], explain)) {
    for (const [hook, [path, name]] of Object.entries(bindings[feature])) {
      try {
        services[hook] = load(path)[name];
        if (typeof services[hook] !== 'function') throw new TypeError('Missing ' + name);
      } catch (cause) {
        const error = codedError('native-capability-unavailable', 'Cannot enable ' + feature + ' from ' + path + ': ' + cause.message);
        error.cause = cause;
        throw error;
      }
    }
  }
  if (services.state) {
    /** @type {typeof import('../../engine/core/engine/stateServices.js').installState} */
    const install = services.state;
    services.state = (e, opts) => install(e, opts, options.state === true ? {} : options.state);
  }
  return { services, explain: explain.entries };
}
import { sdlDevices, addonKeyLayout } from './input.js';
import { updateRaytracingScene } from './raytracing.js';
import { bridgeAvailable, invalidateScreen, startDevBridge } from './host/devBridge.js';
import { NativeFrameGen } from './framegen.js';
import { resolveExposure } from './quality/exposurePost.js';
import { Quality, defaultRays, devicePreset, resolveMethod, methodChoices, invalidateSceneMaterials } from './quality.js';
import { compileForFrame } from '../../engine/render/passCompile.js';
import { PRESETS, forcedPreset, hasPreset } from '../../engine/render/graphics.js';
import { native } from './addon.js';
import { saveFrame } from './png.js';
import { frameCapture } from './frameCapture.js';
import { NativeAssets } from './assets/assets.js';
import { createFaults } from './faults.js';
import { gameDir } from './saveStoreFs.js';
import { resolvePostBuffers } from './quality/postBuffers.js';
import { indirectInputs } from '../../engine/render/probes.js';
import { responseOwner } from '../../engine/render/terms.js';
import { describeColor } from '../../engine/core/inspect/describeRender.js';
import { describeCapabilities, inspectLighting } from './capabilities.js';

const SURFACE_TAPS = { low: 2, medium: 4, high: 8, ultra: 16 };
const _resizeVec = new Vector2();

export function createEngine(rawInput = {}) {
  // Capture explicit-key presence before applying parameter defaults so getters are never evaluated twice.
  const inputObj = rawInput && typeof rawInput === 'object' ? rawInput : {};
  // Snapshot each property once so getters on rawInput execute at most once.
  const raw = { ...inputObj };
  const explicitKeys = new Set(Object.keys(raw).filter(k => raw[k] !== undefined));
  const launchMeta = inputObj[launchPolicy] ?? null;
  const managed = !!inputObj[managedScene];
  const {
    title = 'threedog-native',
    name,
    width = 1280,
    height = 720,
    headless = false,
    warp = false,
    vsync = undefined,
    dev = false,
    devRoot: devRootIn = process.cwd(),
    quality = 'auto',
    draw: drawIn = null,
    gameplay = false,
    actions,
    cameras,
    rules,
    tools = false,
    rays,
    state = false,
    streaming = false,
    data = false,
    brickGi = false,
    capacity = 1024,
    target = 'js',
    assets: assetsOpt = {},
    saveDir: saveDirIn,
    storeOpts,
    onFatal,
    audioContext,   // tests inject a factory for the AudioContext (a throwing one stands for no sound card)
    fov,   // camera defaults are the engine's (engineParams fov / near, Engine camera far): the same view as the browser
    near,
    far,
    adaptiveResolution,
    frameGen = undefined,
    argv = process.argv.slice(2),
    search = '',
    ...engineOpts
  } = raw;
  let devRoot = devRootIn, saveDir = saveDirIn, draw = drawIn, headlessFlag = headless;
  // Validate synchronously so misuse fails before creating a renderer or host.
  // Resolve once for the host, store, crash reports and bridge. Keep legacy projects on their existing path.
  const gameName = engineOpts.saveKey ?? (name || title);
  const QUALITY_TOP_KEYS = ['rt', 'preset', 'upscaler', 'restir', 'regir', 'ddgi'].filter(k => k in engineOpts);
  if (QUALITY_TOP_KEYS.length) {
    const sample = QUALITY_TOP_KEYS.map(k => `${k}: ${JSON.stringify(engineOpts[k])}`).join(', ');
    throw codedError('native-quality-option', `createEngine({ ${QUALITY_TOP_KEYS.join(', ')} }): graphics/RT knobs belong inside 'quality', not at top level. Fix: createEngine({ quality: { ${sample} } })`, TypeError);
  }
  if (!(typeof quality === 'string' || (quality && typeof quality === 'object' && !Array.isArray(quality)))) {
    throw codedError('native-quality-option', `createEngine({ quality: ${JSON.stringify(quality)} }): quality is 'auto', a preset name (${Object.keys(PRESETS).join(' | ')}) or an options object { preset, rt, upscaler, ... }. A game that draws the picture itself passes draw: (scene, camera) => { ... } instead`, TypeError);
  }
  if (typeof quality === 'object' && 'tier' in quality) throw codedError('native-quality-option', "createEngine({ quality: { tier } }): tiers are gone, the preset is { preset: 'low' | 'medium' | 'high' | 'ultra' } (the engine's graphics presets, render/graphics.js)", TypeError);
  const presetAsked = typeof quality === 'string' ? quality : quality.preset ?? 'auto';
  if (presetAsked !== 'auto' && !hasPreset(PRESETS, presetAsked)) throw codedError('native-quality-option', `createEngine({ quality }): unknown preset '${String(presetAsked)}' (expected auto | ${Object.keys(PRESETS).join(' | ')})`, TypeError);
  if (typeof quality === 'object') {
    if (quality.rt !== undefined && typeof quality.rt !== 'boolean') throw codedError('native-quality-option', 'quality.rt expects a boolean (true or false)', TypeError);
    resolveExposure(quality.exposure);
  }
  if (draw !== null && typeof draw !== 'function') {
    throw codedError('native-quality-option', `createEngine({ draw }): draw is a function (scene, camera) that draws the frame, got ${typeof draw}`, TypeError);
  }

  const qualityOpts = typeof quality === 'string' ? {} : { ...quality };
  delete qualityOpts.preset;
  // the render path and upscaler: methods, not precisions (the presets never pick them); the shared points hold what the player or the game asked for, switchQuality applies it.
  // `method` is what runs: the request fallen back along the chain the card allows (quality.js resolveMethod), set once the card is known (onBoot) and after every switch
  const method = { rt: qualityOpts.rt ?? defaultRays(), upscaler: qualityOpts.upscaler ?? 'auto' };
  const rtBase = launchMeta?.cliNoRt ? '--no-rt' : qualityOpts.rt !== undefined ? 'quality.rt' : 'default';
  delete qualityOpts.rt; delete qualityOpts.upscaler;
  qualityOpts.postBuffers = resolvePostBuffers(qualityOpts.postBuffers);
  // Sampling is independent of palette ownership. Explicit filtering still wins.
  const filtering = qualityOpts.anisotropy ?? 'auto';
  if (filtering !== 'auto' && !(Number.isInteger(filtering) && filtering >= 1 && filtering <= 16))
    throw codedError('native-quality-option', "quality.anisotropy expects 'auto' or an integer from 1 to 16", TypeError);

  const packed = process.env.THREEDOG_PACKED === '1';
  const devFromEnv = process.env.THREEDOG_DEV === '1';
  const devAllowed = bridgeAvailable() && (dev || devFromEnv);
  if (devAllowed && process.env.THREEDOG_DEV_ROOT) devRoot = process.env.THREEDOG_DEV_ROOT;
  if (devAllowed && process.env.THREEDOG_HEADLESS === '1') headlessFlag = true;
  // Host storage, generated cache and fault logs must use the directory fingerprinted by --observe.
  if (devAllowed && !launchMeta?.observing && process.env.THREEDOG_SAVE_DIR) saveDir = process.env.THREEDOG_SAVE_DIR;

  // Establish the whole requested closure before acquiring the renderer or any host resources.
  const serviceOptions = {
    gameplay, actions, cameras, rules, rays, streaming, threads: engineOpts.threads, state,
    tools: tools || devAllowed, data, brickGi, audio: engineOpts.audio, audioContext,
  };
  const serviceMeta = key => {
    if (key === 'tools') {
      if (explicitKeys.has('tools') && tools) return { explicit: true, source: 'explicit' };
      if (devAllowed) {
        if (launchMeta?.cliDev) return { explicit: true, source: 'cli' };
        if (explicitKeys.has('dev') && dev) return { explicit: true, source: 'explicit' };
        if (devFromEnv) return { explicit: true, source: 'env' };
      }
      return { explicit: explicitKeys.has('tools'), source: explicitKeys.has('tools') ? 'explicit' : 'default' };
    }
    return { explicit: explicitKeys.has(key), source: explicitKeys.has(key) ? 'explicit' : 'default' };
  };
  const { services, explain: serviceExplainRaw } = resolveServices(serviceOptions, serviceMeta);
  const serviceAttribution = Object.freeze(serviceExplainRaw.map(row => Object.freeze({
    ...row,
    requested: explicitKeys.has(row.feature) ? raw[row.feature] : (row.feature === 'tools' && devAllowed ? true : undefined),
    effective: row.selected,
    controller: row.reason === 'cli' ? 'cli' : row.reason === 'env' ? 'env' : row.reason === 'explicit' ? 'project' : row.reason === 'dependency' ? `dependency:${row.dependsOn.join('+')}` : 'default',
    step: 0,
    evidenceSource: 'direct',
  })));
  let curW = width, curH = height, renderCount = 0, bridge = null, disposing = null, drawPostNoticed = false;
  const resizeHandlers = new Set();
  // Normalize feature requests BEFORE device creation so read-only raster / draw runs never initialize Streamline/DLSS/FSR3.
  const wantFrameGen = !headlessFlag && frameGen === true;
  const wantRt = !draw && !!method.rt;
  const wantUpscaler = draw ? 'off' : method.upscaler;
  const wantDlss = !draw && (wantUpscaler === 'auto' || wantUpscaler === 'dlss');
  const wantDlssRR = wantRt;
  const wantStreamline = !warp && (wantDlss || wantDlssRR || wantFrameGen);
  // reversed depth like the browser host (core/engine/browserHost.js): float depth 1 at near, so faces 1 m apart at 10 km still sort; the upscalers and
  // native passes read the direction from renderer.reversedDepthBuffer
  const renderer = new NativeRenderer({
    width, height, warp, windowed: !headlessFlag, streamline: wantStreamline, frameGen: wantFrameGen, reversedDepthBuffer: true,
  });
  // Streamline's slInit (plugin signature checks, NGX requirements) needs no device: start on a native worker ONLY for features explicitly requested.
  if (wantStreamline) {
    native.slStart({ dlss: wantDlss, dlssRR: wantDlssRR, frameGen: wantFrameGen });
  }
  const sdl = sdlDevices({
    get width() { return curW; },
    get height() { return curH; },
    get events() { return engine.events; },
    get renderer() { return renderer; },
    get host() { return host; },
    keyLayout: addonKeyLayout(native),
  });

  const hasReadingAssets = () => engine.assets.tasks().some(t => t.what === 'reading');
  // prepares the quality pipeline for the scene
  const prepareOf = q => q.prepare(engine.scene, engine.camera);

  // host.drawReady: the quality pipeline prepares in the background; the frame it is not ready for is not drawn (fixed steps and frame hooks go on).
  // The one preparation in flight is kept here (asked again every frame, and a render path switch waits for it before it disposes the Quality it belongs to).
  // booting and hostPreparing serialize dispose() against async startup work.
  let parked = null, drawing = false;
  let preparing = null, switching = null, booting = null, hostPreparing = null;
  const prepareQuality = () => {
    if (draw) return null;
    if (preparing) return preparing;
    if (disposing || engine.phase === 'disposed') return null;
    const q = engine.quality;
    if (!q || q.pending || q.prepared || hasReadingAssets()) return null;
    return preparing = prepareOf(q).finally(() => { preparing = null; });
  };
  let photos;
  // Only completed main views can back a pixel query. The dev bridge also
  // compares camera poses after temporary captures, without per-frame allocations.
  const screen = { tick: null, frame: 0, view: null, observe: serviceOptions.tools, sample: null };
  let scenePasses = 0;
  function observePass(ctx, desc) {
    const pass = engine.quality?.scenePass;
    if (!pass || ctx.renderTarget !== pass.renderTarget) return;
    // Multi-view draws and changing viewports do not have one projection for the whole buffer.
    screen.sample = ++scenePasses === 1 ? pass._captureView(ctx, desc) : null;
  }
  const drawReady = () => switching ?? prepareQuality();   // a render path or upscaler switch is rebuilding Quality: the window keeps the last picture

  // 光追场景（TLAS、灯表、光线 uniform）在 onBeforeDraw 回调之后、场景 pass 之前同步一次，光线看到的就是本帧要画的姿态。
  // 画质管线（Quality.render）自己在它的 draw 开头同步；游戏自己画（draw）或裸 renderer 的路径在这里同步
  const drawScene = (s, c) => {
    drawing = true;
    try { return drawView(s, c); }
    finally { drawing = false; }
  };
  const drawView = (s, c) => {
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
    } else if (screen.observe) {
      invalidateScreen(engine);
      scenePasses = 0;
      renderer.backend._observePass = observePass;
      try { engine.frameGen.drawFrame(engine.scene, engine.camera, drawScene); }
      finally { renderer.backend._observePass = null; }
    } else {
      engine.frameGen.drawFrame(engine.scene, engine.camera, drawScene);
    }
    faults.renderOk();   // a draw that threw never gets here: core's soft report (host.reportSoft) counted it
    renderCount++;
    if (targetRt === null) {
      screen.tick = engine.time.tick;
      screen.frame = renderCount;
      if (screen.observe) {
        const c = engine.camera;
        const view = screen.view ??= { position: c.position.clone(), rotation: c.quaternion.clone(), projection: c.projectionMatrix.clone(), world: c.matrixWorld.clone() };
        view.camera = c;
        view.scene = engine.scene;
        view.mask = c.layers.mask;
        view.world.copy(c.matrixWorld);
        view.position.copy(c.position);
        view.rotation.copy(c.quaternion);
        view.projection.copy(c.projectionMatrix);
      }
      photos?.drawn(renderer.backend._frame, renderCount);
    }
  }

  // host.poll, once per frame cycle: the window's events and the UI bridge's
  function poll() {
    faults.drain();   // before this frame draws: a material whose shader failed last frame is swapped for its stand-in
    if (!headlessFlag) {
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
  // as the share of the whole ratio render.pixelRatio holds. Native passes can run
  // without a matching optional module (e.g. DDGI without brick GI). In that
  // case read the active preset; a live point still owns overrides and auto steps.
  const gfxSettings = () => {
    const q = engine.gfx.quality, out = { renderScale: Math.min(1, engine.mod.get('render.pixelRatio').value() / (engine.view.adaptive.base || 1)) };
    const preset = q.presets()[q.preset];
    for (const k of ['shadows', 'lightShadows', 'gi']) out[k] = q.running(`gfx.${k}`) ?? preset?.[k];
    return out;
  };
  const makeQuality = (m = method) => new Quality(renderer, {
    ...qualityOpts,
    owner: engine,
    rt: m.rt,
    upscaler: m.upscaler,
    clock: ambientClock,
    settings: gfxSettings,
    holdShadow: l => engine._gameLights.holdShadow(l),   // the ray path's frozen shadow maps go through the engine's one writer of shadow.autoUpdate (core/scene/gameLights.js)
    shadowSwitch: false,   // shadows.enabled is the engine's point (core defineShadows), Quality reads the flag
    ...postDriver.sources,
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
  let lastFallbacks = [];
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
      if (disposing || engine.phase === 'disposed') return;
      if (preparing) await preparing.catch(() => {});   // a first prepare in flight belongs to the Quality about to be disposed: it ends (or is dropped by it) before
      if (disposing || engine.phase === 'disposed') return;
      const old = engine.quality;
      if (draw || !old || old.pending || faults.describe().stopped) return;
      const asked = wantedMethod(), r = resolve(asked);
      lastFallbacks = r.notes ?? [];
      if (r.error) {   // no such method: refused before anything is taken down
        refused = { want: asked, why: first(r.error) };
        faults.switchFailed(codedError('native-quality-switch', `${JSON.stringify(asked)} cannot run, staying on ${JSON.stringify(method)}: ${first(r.error)}`));
        return;
      }
      // a request that falls back to what already runs (ray tracing asked on a card without it, DLSS on one without it while none runs) builds nothing
      if (sameMethod(r.method, method)) return;
      const want = r.method, prev = { ...method };
      const build = async (m, requested = false) => {
        const q = makeQuality(m);
        try {
          postDriver.connect(q);
          // the ray code is compiled into the materials by the path the renderer runs: every material builds again for the new one, compiled behind the held picture
          invalidateSceneMaterials(engine.scene);
          await prepareOf(q);
          if (!disposing) await compileForFrame(renderer, engine.scene, engine.camera, engine.scene);
          // Drop a superseded candidate before publication. Rebuild the last good
          // configuration while the next request is resolved from current points.
          if (disposing || (requested && !sameMethod(wantedMethod(), asked))) {
            postDriver.detach();
            q.dispose();
            return false;
          }
        } catch (err) { postDriver.detach(); q.dispose(); throw err; }
        engine.quality = q;
        Object.assign(method, m);
        return true;
      };
      engine.quality = pendingQuality();
      try {
        old.dispose();
        postDriver.detach();
        if (await build(want, true) || disposing) return;
      } catch (err) {
        if (disposing) return;
        refused = { want: asked, why: first(err) };
        lastFallbacks = [];
        if (!old._disposed) {
          engine.quality = old;   // teardown refused before releasing the live pipeline
          faults.switchFailed(codedError('native-quality-switch', `cannot release the current render path: ${first(err)}`));
          return;
        }
        if (old.prepared) {   // stopped partway through restoring the renderer
          faults.switchFatal(codedError('native-quality-switch', `incomplete render path teardown: ${first(err)}`));
          return;
        }
        faults.switchFailed(codedError('native-quality-switch', `switching the render path to ${JSON.stringify(want)} failed, back to ${JSON.stringify(prev)}: ${first(err)}`));
      }
      try { await build(prev); return; } catch (err) {
        if (disposing) return;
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
    // Startup reads the points itself. Reconcile once on ready rather than
    // enqueueing a switch that might wait forever if startup is cancelled.
    if (disposing || draw || switching || !engine.ready || engine.quality?.pending || faults.describe().stopped) return;
    const asked = wantedMethod();
    if (refused && sameMethod(refused.want, asked)) return;
    refused = null;
    const r = resolve(asked);
    if (r.error || !sameMethod(r.method, method)) switchQuality();
    else lastFallbacks = r.notes ?? [];   // same path, new request (e.g. accepting the fallback)
  };
  // the boot's steps in ms, returned to core startup (engine.dev.startup.initParts.host): where a slow cold start spends its init
  const disposedBootError = () => codedError('engine-disposed', 'engine.start(): engine.dispose() ran, so this engine will not start; a disposed engine cannot start, create a new one');
  async function onBoot() {
    const steps = {};
    if (disposing || engine.phase === 'disposed') return steps;
    let t = performance.now();
    const lap = name => { const now = performance.now(); steps[name] = Math.round(now - t); t = now; };   // measure
    try {
      await renderer.init();
      if (disposing || engine.phase === 'disposed') return steps;
      lap('device');
      if (!headlessFlag) {
        const size = renderer.backend.openWindow(title, width, height);
        curW = size.width;
        curH = size.height;
        if (curW !== width || curH !== height) handleResize(curW, curH);
      }
      lap('window');
      engine._backend = {
        requested: engine._backendWant.requested,
        backend: backendName(renderer),
        reason: null,
        get width() { return curW; },
        get height() { return curH; },
        raytracing: renderer.info.raytracing,
        // Pure read-only snapshot (zero side effects: never probes vendor SDKs during describe() or status()!).
        get method() {
          const asked = wantedMethod();
          return { running: draw || engine.quality?.pending ? null : { ...method }, switching: !!switching, asked, fallbacks: [...lastFallbacks], refused: refused ? { asked: refused.want, why: refused.why } : null };
        },
        // what the settings menu offers for the two method points, with the reason a value cannot run here (render/graphics.js defineMethodPoints)
        get methods() { return methodChoices(renderer, { draw: !!draw }); },
      };
      const tsl = await import('three/tsl');
      if (disposing || engine.phase === 'disposed') return steps;
      engine._runtime.device?.({ renderer, tsl });
      lap('data');
      if (!draw) {
        const bootResolved = resolveMethod(renderer, method);
        Object.assign(method, bootResolved.method);   // the first Quality runs the request as far as the card allows; the points keep what was asked
        lastFallbacks = bootResolved.notes ?? [];
      }
      lap('upscalerProbe');
      steps.streamline = native.slTiming();   // SL's own ms: initMs (on the worker when slStart ran), bindMs (slSetD3DDevice), waitMs (the boot waiting for the worker)
      engine.assets.open();
      if (!draw) {
        engine.quality = makeQuality();
        // the device's preset: the one asked for (createEngine({ quality }), else the query's ?threedog-preset), else what the card's memory holds; the engine's points
        // take it as their base (the player's settings stay above it)
        engine.gfx.quality.rebase({ preset: presetAsked === 'auto' ? forcedPreset(engine.host) ?? devicePreset(engine.quality.caps) : presetAsked });
        postDriver.connect(engine.quality);
      }
      lap('quality');
      if (devAllowed && !disposing && engine.phase !== 'disposed') {
        bridge = await startDevBridge(engine, { root: devRoot, sdl, name: gameName, entry: launchMeta?.entry });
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

  const runBoot = async () => {
    if (disposing || engine.phase === 'disposed') throw disposedBootError();
    const p = onBoot();
    booting = p;
    try {
      const steps = await p;
      // Reject immediately before core startup resumes, even if coreDispose has not flipped phase yet.
      if (disposing || engine.phase === 'disposed') throw disposedBootError();
      return steps;
    } finally {
      if (booting === p) booting = null;
    }
  };

  async function onPrepare() {
    if (disposing || engine.phase === 'disposed') return;
    // Resolve incompatible object graphs before the warm-up draw, where failures can be transient.
    if (!draw) assertSingleThreeScene(engine.scene, engine.camera);
    if (engine._runtime.prepareRead) {
      await engine._runtime.sync();
      if (disposing || engine.phase === 'disposed') return;
    }
    if (!headlessFlag || engine.scene.children.length > 0) {
      await prepareQuality();
      if (disposing || engine.phase === 'disposed') return;
    }
    await engine.quality?.settle();   // content that came after an early prepare is decided before the startup compile, not in the first frame
    if (disposing || engine.phase === 'disposed') return;
    if (bridge && !packed && draw && !drawPostNoticed) {
      const heldReq = engine.gfx.post.status().effects.filter(h => !h.managed && h.held);
      if (heldReq.length) {
        drawPostNoticed = true;
        const names = heldReq.slice(0, 3).map(h => h.name).join(', ');
        const extra = heldReq.length > 3 ? ` (+${heldReq.length - 3} more)` : '';
        console.info(
          `[threedog] render.post: ${names}${extra} requested while createEngine({ draw }) owns the frame (pipelineOwner='game-draw'). `
          + `Keep draw to render your own post chain, or recreate the engine without draw to let Quality run engine.gfx.post.`,
        );
      }
    }
  }

  const runPrepare = async () => {
    if (disposing || engine.phase === 'disposed') throw disposedBootError();
    const p = onPrepare();
    hostPreparing = p;
    try {
      await p;
      // Reject immediately before core startup resumes, even if coreDispose has not flipped phase yet.
      if (disposing || engine.phase === 'disposed') throw disposedBootError();
    } finally {
      if (hostPreparing === p) hostPreparing = null;
    }
  };

  const host = createNativeHost({
    services,
    title,
    gameName,
    headless: headlessFlag,
    devRoot,
    saveDir,
    storeOpts,
    argv,
    search,
    renderer,
    sdl,
    getSize: () => ({ width: curW, height: curH }),
    onBoot: runBoot,
    onPrepare: runPrepare,
    onShutdown: shutdown,
    createAssets: e => new NativeAssets(e, { root: devRoot, ...assetsOpt }),
    prepareSceneSwap(s) {
      if (!s?.isScene) throw codedError('native-view-swap', 'engine.scene takes a THREE.Scene', TypeError);
      if (switching) throw codedError('native-view-swap', 'Cannot swap scenes during a render method switch');
      return (parked ?? engine.quality)?.prepareSceneSwap?.(s) ?? null;
    },
    prepareCameraSwap(c) {
      if (!c?.isCamera) throw codedError('native-view-swap', 'engine.camera takes a THREE.Camera', TypeError);
      if (switching) throw codedError('native-view-swap', 'Cannot swap cameras during a render method switch');
      return (parked ?? engine.quality)?.prepareCameraSwap?.(c) ?? null;
    },
    acceptScene(s) {
      if (!s?.isScene) throw codedError('native-view-swap', 'engine.scene takes a THREE.Scene', TypeError);
      if (switching) throw codedError('native-view-swap', 'Cannot swap scenes during a render method switch');
      (parked ?? engine.quality)?._changeContent?.(s);
    },
    acceptCamera(c) {
      if (!c?.isCamera) throw codedError('native-view-swap', 'engine.camera takes a THREE.Camera', TypeError);
      if (switching) throw codedError('native-view-swap', 'Cannot swap cameras during a render method switch');
      (parked ?? engine.quality)?.setCamera(c);
    },
    resolutionStep: () => engine.quality?.resolutionStep?.() ?? null,
    hasUpscaler: () => !!engine.quality?.upscaleMode,
    suspend: () => engine._runtime.suspended?.() ?? false,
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
    ...nativePicture(engineOpts, host, managed),
    urlState: engineOpts.urlState ?? true,
    host,
    renderer,
    headless: headlessFlag,
    fov,
    near,
    // the controller that moves the effects' steps and the render resolution down under load; a fixed preset asked for at creation holds it off, as in the settings' 'auto' mode
    adaptiveResolution: adaptiveResolution ?? presetAsked === 'auto',
    antialias: false, // the external renderer has no MSAA; Quality resolves the explicit request below
    saveKey: gameName,
  });
  // the one exit for errors while the game runs: told to the player, written to errors.log, degraded or stopped by how bad it is (faults.js)
  const faultDir = gameDir(gameName, saveDir);
  if (typeof native.setCrashDumpDir === 'function') native.setCrashDumpDir(faultDir);
  const faults = engine.faults = createFaults(engine, { dir: faultDir, headless: headlessFlag, shaderFaults: () => renderer.backend?.shaderFaults.splice(0) ?? [], onFatal, onEntry: entry => bridge?.recordFault?.(entry) });
  engine.describe.add('faults', () => faults.describe());
  // Count owned workers without loading optional services. Data is shared per Node environment.
  engine.describe.add('workerPools', () => {
    const { workers, queued, inFlight, completedWaiting } = native.debugAsyncPsoStats();
    return {
      cores: host.cores(),
      lanes: engine.threads?.describe() ?? null,
      assets: engine.assets.workerCount,
      png: photos?.workerCount ?? 0,
      data: services.dataPoolStats?.() ?? null,
      pipelines: { workers, queued, inFlight, completedWaiting },
    };
  });
  // Allow --fresh CLI flag in Node even when Vite DEV is false.
  if (!packed && (devAllowed || argv?.includes('--fresh'))) engine._urlState.dev = true;
  if (far !== undefined) engine.mod.get('view.far.base').setBase(far);

  if (services.attachData) services.attachData(engine, services.createWorld({ capacity, tickRate: 60, target, time: engine.time }));
  // the picture's clock for auto exposure: ambient time, which runs behind a pause and stands still when a freezer asked for still (core/time/time.js)
  const ambientClock = { get time() { return engine.time.now('ambient'); } };
  // per-frame upkeep before the picture is drawn: the light pool and the baked assets' streaming follow the camera
  engine.onBeforeDraw(ctx => {
    engine.scene.userData.lightPool?.update(Math.min(0.1, ctx.dt), engine.camera);
    if (!draw) renderer.backend.materialAnisotropy = filtering === 'auto'
      ? (SURFACE_TAPS[engine.gfx.quality.preset] ?? 4) : filtering;
    engine.assets.update(engine.camera, curH);
  });
  Object.defineProperty(engine, 'draw', { get: () => draw, enumerable: true, configurable: false });
  Object.defineProperties(engine, {
    width: { get: () => curW, enumerable: true },
    height: { get: () => curH, enumerable: true },
    renderCount: { get: () => renderCount, enumerable: true },
    _lastScreen: { value: screen },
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
  engine.events.once('engine:ready', followPoints);
  if (!packed && !draw && engineOpts.validate !== false) {
    engine.events.once('engine:ready', () => {
      const hint = transformHint(engine.scene);
      if (hint) console.info(hint);
    });
  }
  // the render path and the upscaler as shared points: the player's choice lands on the settings layer, a change goes to switchQuality (a method, not a precision: presets never pick them)
  // (the points are core's, render/graphics.js defineMethodPoints, so the menu shows them on every backend; here they start at what createEngine({ quality }) asked)
  for (const [name, base] of [['render.rayTracing', method.rt], ['render.upscaler', method.upscaler]]) { const p = engine.mod.get(name); p.setBase(base); p.watch(followPoints); }
  if (services.hot) engine.hot = new services.hot(engine, devRoot);
  // a dev game's generator files (picture/gen and what they import) swap while it runs
  if (devAllowed) engine.hot.watchGen(devRoot);
  engine.frameGen = new NativeFrameGen(engine);
  renderer.onFrame = () => engine.frameGen.beginFrame();

  function handleResize(w, h) {
    curW = w;
    curH = h;
    renderer.domElement.clientWidth = w;
    renderer.domElement.clientHeight = h;
    engine.quality?.invalidatePostCandidates?.('resized');
    host._emitResize();
    if (renderer.getSize(_resizeVec).x !== w || _resizeVec.y !== h) renderer.setSize(w, h, false);
    engine.ui._resize(w, h);
    engine.frameGen._resize(w, h);
    for (const fn of resizeHandlers) fn(w, h);
  }
  // SDL owns the window size. In headless mode the renderer is the surface owner.
  if (headlessFlag) renderer.onSurfaceResize = (w, h) => {
    if (w !== curW || h !== curH) handleResize(w, h);
  };
  engine.onResize = fn => {
    resizeHandlers.add(fn);
    return { remove: () => resizeHandlers.delete(fn) };
  };

  if (!draw) engine.mod.get('shadows.enabled').setBase(engine._renderProfile.shadows);
  const postDriver = nativePostDriver(engine, {
    draw, allowPostBuffers: qualityOpts.postBuffers,
    antialias: engineOpts.antialias ?? engine._renderProfile.antialias ?? true,
  });

  // A loan parks one prepared pipeline. No second frame loop or competing post owner.
  engine.takeDraw = fn => {
    const editable = () => {
      if (disposing || !engine.ready || drawing || preparing || switching || engine.frameGen.enabled || postDriver?.held())
        throw codedError('native-post-conflict', 'Change draw ownership between ready frames, with post released and frame generation off');
    };
    editable();
    if (draw || !engine.quality?.prepared || typeof fn !== 'function')
      throw codedError('native-post-conflict', 'takeDraw needs a prepared managed frame and a draw function');
    parked = engine.quality;
    engine.quality = null;
    draw = fn;
    let active = true;
    return { remove() {
      if (!active || disposing || engine.phase === 'disposed') return;
      editable();
      draw = null;
      engine.quality = parked;
      try {
        postDriver.resume();
        parked.resetHistory();
      } catch (err) {
        draw = fn;
        engine.quality = null;
        throw err;
      }
      active = false;
      parked = null;
      followPoints();
    } };
  };
  // Decision-source attribution (M2 Step 4 & 5 / 01 · B & 11 · C): read-only snapshots recorded at decision points.
  const projectPresetReq = launchMeta?.projectPreset ?? (explicitKeys.has('quality') ? (typeof raw.quality === 'string' ? raw.quality : raw.quality?.preset ?? 'auto') : 'auto');
  const cliPresetReq = launchMeta?.cliPreset ?? null;
  engine._attribution = {
    services: serviceAttribution,
    sun: sunAttribution(engine, raw),
    get rtSource() {
      const writer = engine.mod.get('render.rayTracing').row().writer;
      return writer === 'default' ? rtBase : 'render.rayTracing (' + writer + ')';
    },
    cliNoDdgi: !!launchMeta?.cliNoDdgi,
    qualityPreset() {
      const step = engine.time?.tick ?? 0;
      const ready = !!engine.ready && !engine.quality?.pending;
      const effective = ready ? (engine.gfx?.quality?.preset ?? null) : null;
      const queryForced = presetAsked === 'auto' ? forcedPreset(engine.host) : null;
      const basePreset = presetAsked === 'auto'
        ? (queryForced ?? (engine.quality?.caps ? devicePreset(engine.quality.caps) : null))
        : presetAsked;
      const runtimeChanged = ready && effective !== null && basePreset !== null && effective !== basePreset;
      let controller = 'default';
      let reason = 'device-auto-preset';
      let requested = presetAsked;
      if (runtimeChanged) {
        controller = 'runtime';
        reason = 'runtime-preset-override';
        requested = effective;
      } else if (cliPresetReq !== null) {
        controller = 'cli';
        reason = projectPresetReq !== 'auto' ? `cli --quality overrides project (${projectPresetReq})` : 'cli --quality';
        requested = cliPresetReq;
      } else if (projectPresetReq !== 'auto') {
        controller = 'project';
        reason = 'project quality option';
        requested = projectPresetReq;
      } else if (queryForced) {
        controller = 'query';
        reason = 'url query ?threedog-preset';
        requested = queryForced;
      }
      const ceiling = engine.quality?.caps?.ceiling ?? null;
      const clamped = hasPreset(PRESETS, effective) && hasPreset(PRESETS, ceiling)
        ? Object.keys(PRESETS).indexOf(effective) > Object.keys(PRESETS).indexOf(ceiling)
        : false;
      return {
        requested,
        projectRequested: projectPresetReq,
        cliRequested: cliPresetReq,
        effective,
        controller,
        reason: clamped ? `${reason} (capped by device ceiling ${ceiling})` : reason,
        step,
        evidenceSource: 'direct',
      };
    },
    exposure(quality) { return exposureAttribution(engine, raw, quality); },
  };
  engine.describe.add('quality', () => (engine.quality ? engine.quality.describe() : { off: true, mode: 'game-owned' }));
  engine.describe.add('frame', () => renderer.frame.describe());
  engine.describe.add('frameGen', () => engine.frameGen.describe());
  engine.gfx.mesh = (input, surface) => makeMesh(engine, input, surface);
  engine.inspectLighting = () => ({ ...inspectLighting(engine, responseOwner, indirectInputs(engine)), color: describeColor(engine) });
  // A project that specified the sun can easily mistake another direction for fill.
  // Explain the first displacement at its source, without walking the scene again.
  if (!packed && engine._validate && raw.renderProfile?.sun && raw.lights === undefined) {
    host.onSunReplaced = directions => {
      host.onSunReplaced = null;
      const { reason, fix } = engine._attribution.sun({ sun: null, directions, shadowMapEnabled: !!renderer.shadowMap?.enabled });
      console.warn(`[threedog] ${reason} ${fix ?? ''}`);
    };
  }
  engine.describe.add('capabilities', () => describeCapabilities(engine));
  if (!headlessFlag && !packed && engineOpts.validate !== false) {
    const devHint = devAllowed ? ` · workflow: engine.hot.{loadModule,loadMaterial,watch} + devBridge (.threedog/dev.json, connect())` : ` · devBridge: pass dev: true`;
    console.info(`[threedog] Native setup · --schema services · engine.inspectLighting() · engine.gfx.batching.stats${devHint}`);
  }

  // 先写出文件（要看的就是这张图），再查空白：纯黑/纯色的帧抛 picture-blank（tools/picture/look.mjs），故意画纯色帧的传 { allowBlank: true }
  engine.writePng = (outPath, { allowBlank = false } = {}) => {
    const frame = renderer.backend._frame;
    const stale = frame && (frame.width !== curW || frame.height !== curH);
    const rgba = stale ? null : renderer.readPixels();
    if (rgba?.byteLength !== 4 * curW * curH) {
      throw codedError('native-capture-size', 'Framebuffer size differs from the surface. Render a frame after resizing before calling writePng().');
    }
    saveFrame(outPath, rgba, curW, curH, allowBlank);
  };

  engine.capturePng = (path, opts) => (photos ??= frameCapture(engine)).request(path, opts);

  async function shutdown(disposeCore) {
    if (disposing) return disposing;
    if (engine.phase === 'disposed') return;
    engine._closing = true;
    engine._disposeErrors ??= [];
    if (headlessFlag) renderer.onSurfaceResize = null;
    // One step that throws must not stop the rest, the rule core's dispose (core/engine/lifecycle.js) keeps for its own steps: a closed window
    // whose dispose stopped half way leaves the device, the window's resources and the run's wait (untilDisposed) alive, and the process never exits.
    // The step's error is reported (errors.log) and the next step runs
    const tidy = async step => {
      try { await step(); } catch (err) { engine._disposeErrors.push(err); reportError(engine, err, coded('module-dispose', `[engine] a cleanup step of engine.dispose() threw, ${String(err?.message ?? err)} (the rest are still cleaned up)`), { soft: true }); }
    };
    disposing = (async () => {
      // closeAudio is in the finally: an open AudioContext keeps the process alive, so it must close even when core's dispose threw
      try {
        // The advancing caller owns the failure. Teardown only needs the device fence.
        await engine._runtime.flight?.catch(() => {});
        if (engine._runtime.drain) await tidy(engine._runtime.drain);
        await tidy(() => booting);
        await tidy(() => hostPreparing);
        // Three may still issue device calls after compileAsync yields. start() owns its rejection.
        await engine._startupCompile?.catch(() => {});
        await tidy(() => engine.gfx._prep?._busy);
        await tidy(() => preparing);
        await tidy(() => switching);
        const b = bridge;
        bridge = null;
        await tidy(() => b?.close());
        await tidy(() => photos?.close());
        if (engine.quality?.flushContent) {
          try { await engine.quality.flushContent(); } catch { /* ignore mid-dispose content errors */ }
        }
        await tidy(() => (parked ?? engine.quality)?.dispose());
        parked = null;
        // Quality owns and already disposed its pipeline and scenePass when !draw.
        await tidy(() => postDriver?.detach());
        await tidy(() => engine.frameGen.disable());
        await tidy(() => engine.hot?.close());
        await tidy(() => host._unexpose?.(engine));
        await tidy(() => faults.dispose());
        // The host created this renderer. Core treats it as borrowed just like
        // a renderer supplied by a game, and never has to know its async fence.
        try { disposeCore(); }
        finally { await renderer.dispose(); }
      } finally { await host.closeAudio(); }
    })();
    return disposing;
  }

  return engine;
}
