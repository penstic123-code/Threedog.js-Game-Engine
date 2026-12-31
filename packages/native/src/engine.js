// Native createEngine: mounts 3.x Engine on nativeHost + NativeRenderer, attaches data world, assets, hot reload, frameGen, and Seam 2 guards.
import { Vector2 } from 'three/webgpu';
import { makeMesh } from './mesh.js';
import { Engine } from '../../engine/core/engine/Engine.js';
import { createRequire } from 'node:module';
import { codedError, coded } from '../../engine/core/base/errorHints.js';
import { reportError } from '../../engine/core/base/errors.js';
import { backendName } from '../../engine/render/backend.js';
import { nativePostDriver } from './quality/postDriver.js';
import { exposureAttribution } from './quality/exposurePriority.js';
import { managedScene, launchPolicy, nativePicture, sunAttribution } from './picturePolicy.js';
import { attachRenderWorld, prepareRenderWorldSwap } from './scene/residentViews.js';
import { createNativeHost } from './nativeHost.js';
import { WorkBudget } from './workBudget.js';
import NativeRenderer from './NativeRenderer.js';
import { assertSingleThreeScene } from './singleThreeGuard.js';
import { transformHint } from './scene/transformHint.js';
import NativeBackend, { routeWindowEvent } from './NativeBackend.js';
import { bindings, selectedFeatures } from './services.js';
const load = createRequire(import.meta.url);
const rendererReadback = NativeRenderer.prototype.getArrayBufferAsync;
const backendReadback = NativeBackend.prototype.getArrayBufferAsync;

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
import { ALL_RAY_EFFECTS, RAY_EFFECTS } from './quality/options.js';
import { qualityBoolean, resolveFrameRays, devicePreset, probeCaps, methodChoices, probeChoice, pickUpscaleMode, presetForShare, RES } from './quality/resolve.js';
import { PRESETS, forcedPreset, hasPreset } from '../../engine/render/graphics.js';
import { native } from './addon.js';
import { saveFrame } from './png.js';
import { frameCapture } from './frameCapture.js';
import { NativeAssets } from './assets/assets.js';
import { createFaults } from './faults.js';
import { gameDir } from './saveStoreFs.js';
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
    sceneContract = 'resident',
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
    target,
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
  if (sceneContract !== 'three' && sceneContract !== 'resident')
    throw codedError('native-scene-contract', "sceneContract expects 'three' or 'resident'", TypeError);
  if (!draw && (native.residentMotionSlots !== true || native.sceneFrameVersion !== 11))
    throw codedError('native-scene-contract', 'Resident scenes require the matching Native addon. Rebuild or update the runtime.');
  const QUALITY_TOP_KEYS = ['rt', 'preset', 'upscaler', 'restir', 'regir', 'ddgi'].filter(k => k in engineOpts);
  if (QUALITY_TOP_KEYS.length) {
    const sample = QUALITY_TOP_KEYS.map(k => `${k}: ${JSON.stringify(engineOpts[k])}`).join(', ');
    throw codedError('native-quality-option', `createEngine({ ${QUALITY_TOP_KEYS.join(', ')} }): graphics/RT knobs belong inside 'quality', not at top level. Fix: createEngine({ quality: { ${sample} } })`, TypeError);
  }
  if (!(typeof quality === 'string' || (quality && typeof quality === 'object' && !Array.isArray(quality)))) {
    throw codedError('native-quality-option', `createEngine({ quality: ${JSON.stringify(quality)} }): quality is 'auto', a preset name (${Object.keys(PRESETS).join(' | ')}) or an options object { preset, rt, upscaler, ... }. Native games use the resident raster frame`, TypeError);
  }
  if (typeof quality === 'object' && 'tier' in quality) throw codedError('native-quality-option', "createEngine({ quality: { tier } }): tiers are gone, the preset is { preset: 'low' | 'medium' | 'high' | 'ultra' } (the engine's graphics presets, render/graphics.js)", TypeError);
  const presetAsked = typeof quality === 'string' ? quality : quality.preset ?? 'auto';
  if (presetAsked !== 'auto' && !hasPreset(PRESETS, presetAsked)) throw codedError('native-quality-option', `createEngine({ quality }): unknown preset '${String(presetAsked)}' (expected auto | ${Object.keys(PRESETS).join(' | ')})`, TypeError);
  if (typeof quality === 'object') {
    if(quality.planarReflections!==undefined) qualityBoolean('planarReflections',quality.planarReflections);
    if(quality.ddgi!==undefined) qualityBoolean('ddgi',quality.ddgi);
    if(quality.sceneColor!=null && typeof quality.sceneColor!=='function') throw codedError('native-quality-option','quality.sceneColor expects a TSL builder',TypeError);
    resolveExposure(quality.exposure);
  }
  if (draw !== null && typeof draw !== 'function') {
    throw codedError('native-quality-option', `createEngine({ draw }): draw is a function (scene, camera) that draws the frame, got ${typeof draw}`, TypeError);
  }

  if (launchMeta && draw) throw codedError('native-scene-contract','runGame owns the frame. Custom draw callbacks require a standalone renderer.');
  const qualityOpts = typeof quality === 'string' ? {} : { ...quality };
  delete qualityOpts.preset;
  if (!draw) {
    for (const key of ['restir','regir']) {
      if (![undefined,null,false,'auto','off'].includes(qualityOpts[key]))
        throw codedError('native-quality-unsupported', 'quality.'+key+' is unavailable for Native game frames. Omit it or use auto.');
    }
    if (qualityOpts.giPass && !['ddgi','none','off','auto'].includes(qualityOpts.giPass))
      throw codedError('native-quality-unsupported','Unsupported Native quality.giPass '+String(qualityOpts.giPass)+'. Use quality.ddgi or quality.rt.');
    if (qualityOpts.giPass==='auto') delete qualityOpts.giPass;
  }
  // Requested settings are diagnostic input. Only executable methods are reported as running.
  let progressive=qualityOpts.rt==='pathtrace';
  let selected=resolveFrameRays(qualityOpts.rt);
  let planar=qualityOpts.planarReflections??true;
  const requested = { rt: !launchMeta?.cliNoRt && !!selected, upscaler: qualityOpts.upscaler ?? 'auto' };
  const method = { rt:false, upscaler:'off' };
  const rtBase = launchMeta?.cliNoRt ? '--no-rt' : qualityOpts.rt !== undefined ? 'quality.rt' : 'default';
  delete qualityOpts.rt; delete qualityOpts.upscaler;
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
  let curW = width, curH = height, renderCount = 0, bridge = null, disposing = null;
  const resizeHandlers = new Set();
  const renderer = new NativeRenderer({
    width, height, warp, windowed: !headlessFlag, streamline:!warp && (requested.upscaler==='dlss' || !!frameGen),
    frameGen:!!frameGen && !headlessFlag, reversedDepthBuffer:true,
  });
  if (launchMeta?.optimizations) renderer._nativeDrawing.policy = launchMeta.optimizations;
  const sdl = sdlDevices({
    get width() { return curW; },
    get height() { return curH; },
    get events() { return engine.events; },
    get renderer() { return renderer; },
    get host() { return host; },
    keyLayout: addonKeyLayout(native),
  });

  let booting = null, hostPreparing = null;
  const wantedMethod = () => ({ rt:!!engine.mod.get('render.rayTracing').value(), upscaler:engine.mod.get('render.upscaler').value() });
  let photos;
  // Only completed main views can back a pixel query. The dev bridge also
  // compares camera poses after temporary captures, without per-frame allocations.
  const screen = { tick: null, frame: 0, view: null, observe: serviceOptions.tools, sample: null };
  // Managed draws always target the host framebuffer. A standalone tool may
  // explicitly supply its own draw, but a failed game frame never calls it.
  function render(_engine, _dt, targetRt = null) {
    if (disposing || engine.phase === 'disposed') return;
    renderer.framesDriven = true;
    if (screen.observe) invalidateScreen(engine);
    if (draw) {
      const prev = renderer.getRenderTarget();
      if (targetRt) renderer.setRenderTarget(targetRt);
      try {
        updateRaytracingScene(renderer,engine.scene,{camera:engine.camera});
        draw(engine.scene,engine.camera);
      } finally { if (targetRt) renderer.setRenderTarget(prev); }
    } else {
      if (targetRt) throw codedError('native-scene-contract','Native game frames require the host surface');
      const markers=engine.frameGen.active;
      if (markers) engine.frameGen._beginSubmit();
      try { renderer._worldViews.renderGame(engine); }
      finally { if (markers) engine.frameGen._mark('renderEnd'); }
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

  // The one game frame owner is ResidentViews. This object exposes its
  // actual settings to inspection and assets, never a second render method.
  function frameSettings() {
    const exposureOpt = resolveExposure(qualityOpts.exposure);
    const limitations = new Set();
    if (frameGen && headlessFlag) limitations.add('frame generation requires a window');
    const reported = new Set();
    function limit(note) {
      limitations.add(note);
      if (!packed && engineOpts.validate!==false && !reported.has(note)) {
        reported.add(note);
        console.warn('[3Dog] Native frame: '+note+'. See profiler.optimizations.');
      }
    }
    const caps = probeCaps(renderer);
    let choice = probeChoice(engine,qualityOpts.ddgi,qualityOpts.giPass,qualityOpts.giPass==='ddgi',!!launchMeta?.cliNoDdgi);
    const rayMode=()=>!launchMeta?.cliNoRt && caps.rayHardware && wantedMethod().rt ? (progressive?2:1):0;
    if(requested.rt && !caps.rayHardware) limitations.add('ray tracing requires hardware RayQuery');
    let ddgiOn=choice.requested && !!caps.rayHardware;
    if (choice.requested && !ddgiOn) limitations.add('DDGI requires hardware RayQuery');
    const picture = { cascades:0, mirrors:0, gtao:false, fxaa:false, probes:0, exposure:null };
    // Only resolve vendor support when the requested method changes.
    let key,mode=null;
    let notch=0, baseResolution='native';
    const resolutionStep={
      down() {
        if (!picture.upscaler || baseResolution==='native' || RES.indexOf(baseResolution)+notch>=RES.length-1) return false;
        notch++;
        return true;
      },
      up() { if (notch) notch--; },
      lowered:()=>notch>0,
      text:()=> 'resolution preset '+baseResolution+' to '+picture.resolution
    };
    const temporal=()=>{
      const share=engine.gfx.quality.shareOf('renderScale');
      const requestedMode=wantedMethod().upscaler;
      const nativeAA=requestedMode==='auto' && share>=1 && !rayMode() &&
        engine.mod.get('post.antialias').value()==='taa';
      const fullScale=requestedMode==='auto' && share>=1 && !rayMode() && !nativeAA;
      const asked=launchMeta?.cliNoUpscale || fullScale || rayMode()===2 ? 'off' : requestedMode;
      const rr=!!rayMode() && (asked==='auto' || asked==='dlss');
      const signature=asked+':'+rr;
      if(signature!==key) {
        const up=probeCaps(renderer,{rt:rr,upscaler:asked});
        Object.assign(caps,up);
        mode=pickUpscaleMode(up,asked);
        key=signature;
      }
      const resolution=mode && (asked!=='auto' || share<1 || mode==='dlss-rr') ? presetForShare(share):'native';
      // Avoid paying a temporal resolve on an unscaled automatic raster frame.
      const chosen=resolution==='native' && asked==='auto'?
        (nativeAA && mode==='dlss' && caps.dlaa===true?mode:null):mode;
      baseResolution=resolution;
      if (!chosen || resolution==='native' || !engine.view.adaptive.on) notch=0;
      else notch=Math.min(notch,RES.length-1-RES.indexOf(resolution));
      const actual=notch?RES[RES.indexOf(resolution)+notch]:resolution;
      picture.resolution=actual;
      return {mode:chosen,resolution:actual,fg:!!engine.frameGen.enabled};
    };
    const activePath = () => {
      const lit = picture.probes>0;
      const effects=picture.rayEffects??0;
      const sun=!!(effects&RAY_EFFECTS.sunShadows) && !!picture.sunCast;
      const local=!!(effects&RAY_EFFECTS.localShadows) && !!picture.localCast;
      const rays=!!picture.rayMode, path=picture.rayMode===2?'pathtrace':rays?'rays':'raster';
      return {
        path, owner:'native', requested:wantedMethod().rt?(progressive?'pathtrace':'rays'):'raster', rtSource:engine._attribution.rtSource,
        rayHardware:!!caps.rayHardware, rayUse:rays?path:lit?'ddgi-probes':'none', gtao:picture.gtao, rtSpecular:!!(effects&RAY_EFFECTS.reflections),
        rtShadow:sun || local, rtSunShadows:sun, rtLocalShadows:local, planarReflections:picture.planar??planar, samples:picture.samples??0,
        gi:path==='pathtrace'?'path traced indirect':lit?'ddgi (RayQuery clipmap)':'ambient and direct lighting',
        sunShadow:sun?'ray queries':picture.cascades>1?'cascades':picture.cascades?'shadow maps':'off',
        cascades:picture.cascades, mirrors:picture.mirrors, localLights:picture.localLights??0, antialias:picture.upscaler==='dlss' && picture.scale===1?'dlaa':picture.upscaler??(picture.fxaa?'fxaa':'off'), toneMapping:picture.toneMapping, shadowMapSize:picture.mapSize,
        giState:{state:path==='pathtrace'?'pathtrace':lit?'ddgi':'disabled',hardware:!!caps.rayHardware,requested:choice.requested?'ddgi':'none',
          actualPath:path,ddgiRequested:choice.requested,ddgiSource:choice.source,mounted:picture.mounted===true || path==='pathtrace',enabled:lit || path==='pathtrace',
          updated:lit || path==='pathtrace',contributing:lit || path==='pathtrace'?null:false,bricks:null,baked:null,coveredProbes:null}
      };
    };
    return {
      caps, prepared:true, exposureOpt, limitations, limit, defaults:new Set(limitations), picture,
      // Use the existing render.rayTracing point as the master. Switching it
      // off temporarily keeps the last selected subset for settings restore.
      get rt(){
        if(!wantedMethod().rt) return false;
        if(progressive) return 'pathtrace';
        if(!selected || selected===ALL_RAY_EFFECTS) return true;
        return Object.freeze(Object.fromEntries(Object.entries(RAY_EFFECTS).map(([k,b])=>[k,!!(selected&b)])));
      },
      set rt(value){
        const mask=resolveFrameRays(value);
        selected=mask;
        progressive=value==='pathtrace';
        engine.mod.get('render.rayTracing').setBase(!!mask);
      },
      get rayEffects(){return rayMode() ? selected || ALL_RAY_EFFECTS : 0;},
      get planarReflections(){return planar;},
      set planarReflections(value){planar=qualityBoolean('planarReflections',value);},
      get ddgi(){return choice.requested;},
      set ddgi(value){
        choice=probeChoice(engine,qualityBoolean('ddgi',value),null,false,!!launchMeta?.cliNoDdgi);
        ddgiOn=choice.requested && !!caps.rayHardware;
        const reason='DDGI requires hardware RayQuery';
        if(choice.requested && !ddgiOn) {this.defaults.add(reason); limit(reason);}
        else {this.defaults.delete(reason); limitations.delete(reason);}
      },
      get ddgiOpt(){return choice.requested;},get ddgiOn(){return ddgiOn && rayMode()!==2;},get ddgiSource(){return choice.source;},
      get rayMode(){return rayMode();},get usesRays(){return ddgiOn || rayMode()!==0;},
      temporal,resolutionStep,sceneColor:qualityOpts.sceneColor,
      _path:activePath, readExposure:async()=>picture.readExposure?.()??exposureOpt.fixed??1,
      rayDiagnostics:null,
      _authoredLods:{observed:0,selected:0,reduced:0,manual:0,incompatible:0,excluded:0},
      contentChanged() { engine.renderWorld.invalidate('assets'); },
      describe: () => ({
        path:activePath(), preset:engine.gfx.quality.preset, ddgi:picture.probes>0, owner:'native',
        rayDiagnostics:engine.quality.rayDiagnostics,
        pipeline:picture.pipeline??null,
        levers:{upscaleMode:picture.upscaler??null,upscalePreset:picture.resolution??null,renderScale:picture.scale??1}, limitations:[...limitations],
        exposure:picture.exposure??{mode:'pending'}
      })
    };
  }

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
          return { running:draw || engine.quality?.pending ? null : {...method,rt:!!engine.quality?.picture?.rayMode,upscaler:engine.quality?.picture?.upscaler??'off'}, switching:false, asked,
            fallbacks:[...(engine.quality?.limitations ?? [])], refused:null };
        },
        // what the settings menu offers for the two method points, with the reason a value cannot run here (render/graphics.js defineMethodPoints)
        get methods() { return methodChoices(renderer, {draw:!!draw, nativeFrames:!draw}); }
      };
      const tsl = await import('three/tsl');
      if (disposing || engine.phase === 'disposed') return steps;
      // r188 forwards the request before its first await. Only the stock,
      // initialized backend outside a render pass fills the target inline.
      engine._runtime.device?.({ renderer, tsl, readbackWritesNow: r => r === renderer && r._initialized === true &&
        r.getArrayBufferAsync === rendererReadback && r.backend._passDepth === 0 && r.backend.getArrayBufferAsync === backendReadback });
      lap('data');
      engine.assets.open();
      if (!draw) {
        engine.quality = frameSettings();
        if(frameGen && !headlessFlag) {
          try {engine.frameGen.enable(typeof frameGen==='object'?frameGen:{});}
          catch(error) {
            const reason='frame generation unavailable ('+error.message+')';
            engine.quality.defaults.add(reason);
            engine.quality.limitations.add(reason);
          }
        }
        engine.gfx.post._sync();
        renderer.backend.materialAnisotropy=filtering==='auto' ? (SURFACE_TAPS[presetAsked]??8) : filtering;
        // the device's preset: the one asked for (createEngine({ quality }), else the query's ?threedog-preset), else what the card's memory holds; the engine's points
        // take it as their base (the player's settings stay above it)
        engine.gfx.quality.rebase({ preset: presetAsked === 'auto' ? forcedPreset(engine.host) ?? devicePreset(engine.quality.caps) : presetAsked });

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
    if (!draw) {
      await renderer._worldViews.prepareGame(engine,true);
      for (const note of engine.quality.limitations) engine.quality.limit(note);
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
    nativeFrames: !draw,
    onBoot: runBoot,
    onPrepare: runPrepare,
    onShutdown: shutdown,
    createAssets: e => new NativeAssets(e, { root: devRoot, ...assetsOpt }),
    prepareSceneSwap(s) {
      if (!s?.isScene) throw codedError('native-view-swap', 'engine.scene takes a THREE.Scene', TypeError);
      return draw ? null : prepareRenderWorldSwap(renderer, engine, s);
    },
    prepareCameraSwap(c) {
      if (!c?.isCamera) throw codedError('native-view-swap', 'engine.camera takes a THREE.Camera', TypeError);
      if (!draw && !(c.isPerspectiveCamera || c.isOrthographicCamera))
        throw codedError('native-view-swap','Expected a perspective or orthographic camera');
      return null;
    },
    acceptScene(s) {
      if (!s?.isScene) throw codedError('native-view-swap','Expected a Scene');
    },
    acceptCamera(c) {
      if (!c?.isCamera) throw codedError('native-view-swap','Expected a Camera');
    },
    resolutionStep: () => engine.quality?.resolutionStep ?? null,
    hasUpscaler: () => !!engine.quality?.picture?.upscaler,
    suspend: () => engine._runtime.suspended?.() ?? false,
    render(e, dt, target) {
      const timer = renderer._nativeDrawing?.resident.timer;
      if (!timer) return render(e, dt, target);
      const previous = timer.enter('drawOther');
      try { return render(e, dt, target); } finally { timer.enter(previous); }
    },
    poll,
    drawReady: () => null,
    present() {
      const timer = renderer._nativeDrawing?.resident.timer;
      if (!timer) return renderer.present(vsync);
      const previous = timer.enter('present');
      try { return renderer.present(vsync); } finally { timer.enter(previous); }
    },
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
    adaptiveResolution: draw ? adaptiveResolution : (adaptiveResolution ?? (presetAsked==='auto' && !engineOpts.pixelSize)),
    antialias: false,
    saveKey: gameName,
  });
  renderer._nativeDrawing.secondary.attach(engine);
  if (!draw) {
    // The shared query renderer uses JS draw callbacks. Reject before it
    // changes ownership or creates a proxy. Explicit off is a supported veto.
    const occ=engine.gfx.occlusion;
    const {get,set}=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(occ),'enabled');
    Object.defineProperty(occ,'enabled',{configurable:true,get,set(value) {
      if (value===true) throw codedError('native-occlusion-unsupported',
        'Native has automatic same-view occlusion. Remove occlusion.enabled=true and query proxies. See profiler.optimizations.frame.coverageTests.');
      set.call(this,value);
    }});
    engine.renderWorld = attachRenderWorld(renderer, engine.scene);
    engine.renderWorld.engine = engine;
  }
  // the one exit for errors while the game runs: told to the player, written to errors.log, degraded or stopped by how bad it is (faults.js)
  const faultDir = gameDir(gameName, saveDir);
  if (typeof native.setCrashDumpDir === 'function') native.setCrashDumpDir(faultDir);
  const faults = engine.faults = createFaults(engine, { dir: faultDir, headless: headlessFlag, shaderFaults: () => renderer.backend?.shaderFaults.splice(0) ?? [], onFatal, onEntry: entry => bridge?.recordFault?.(entry) });
  engine.describe.add('faults', () => faults.describe());
  const workBudget = engine._runtime.workBudget = new WorkBudget(engine, host.cores(), () => photos, services.dataCompileStats,
    () => native.debugAsyncPsoStats?.()?.inFlight ?? 0);
  if (engine.threads) engine.threads._workBudget = workBudget;
  // Count owned workers without loading optional services. Data is shared per Node environment.
  engine._runtime.workerPools = () => {
    const { workers, queued, inFlight, completedWaiting } = native.debugAsyncPsoStats();
    return {
      cores: host.cores(),
      lanes: engine.threads?.describe() ?? null,
      assets: engine.assets.workerCount,
      png: photos?.workerCount ?? 0,
      data: services.dataPoolStats?.() ?? null,
      pipelines: { workers, queued, inFlight, completedWaiting },
    };
  };
  engine.describe.add('workerPools', engine._runtime.workerPools);
  // Allow --fresh CLI flag in Node even when Vite DEV is false.
  if (!packed && (devAllowed || argv?.includes('--fresh'))) engine._urlState.dev = true;
  if (far !== undefined) engine.mod.get('view.far.base').setBase(far);

  if (services.attachData) services.attachData(engine, services.createWorld({
    capacity, tickRate: 60, target, time: engine.time, autoGpu: target !== undefined,
    dataWorkerLimit: () => workBudget.requestDataWorkers(),
  }));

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
  engine.quality = draw ? null : {
    pending:true,
    describe:()=>({pending:true,preset:presetAsked}),
    contentChanged() { engine.renderWorld.invalidate('assets'); }
  };
  // Only tools explicitly validating a Three draw need the matrix-walk hint.
  if (!packed && !host.nativeFrames && engineOpts.validate === true) {
    engine.events.once('engine:ready', () => {
      const hint = transformHint(engine.scene);
      if (hint) console.info(hint);
    });
  }
  engine.mod.get('render.rayTracing').setBase(requested.rt);
  engine.mod.get('render.upscaler').setBase(requested.upscaler);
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
  const postDriver = nativePostDriver(engine,engineOpts.antialias,qualityOpts.postBuffers);
  engine.takeDraw = () => { throw codedError('native-scene-contract','The native game owns its frame. Use a standalone renderer for custom passes.'); };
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
    console.info(`[threedog] Native setup · --schema services · --schema optimizations · engine.inspectLighting() · profiler.optimizations${devHint}`);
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
    workBudget.dispose();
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

        const b = bridge;
        bridge = null;
        await tidy(() => b?.close());
        await tidy(() => photos?.close());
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
