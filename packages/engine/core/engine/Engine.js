// Engine core: what every 3D web game needs (rendering and post, main loop, events, input, assets, audio, saves, UI basics, loading screen, ground API).
// No terrain, sky or characters, and no art; everything else is a module installed with engine.use(...) (see recipes/29-modules.md).
// Split: main loop and step in loop.js, start() in startup.js, ground API in ground.js, module install in modules.js, dispose and counts in lifecycle.js (all
// mixed into Engine.prototype).
import * as THREE from 'three/webgpu';
import { Page } from './page.js';
import { createServices } from './services.js';
import { Points } from '../ops/points.js';
import { PostFX } from '../../render/PostFX.js';
import { Occlusion } from '../../render/occlusion.js';
import { Areas } from '../../render/areas.js';
import { createNoopGi } from '../../render/noopGi.js';
import { followHorizon } from '../../render/fogLook.js';
import { createDefaultLights } from '../../render/lights.js';
import { registerEngine } from '../../render/materials.js';
import { createUniforms, createPhases } from '../../render/effects.js';
import { bindUniforms } from '../../render/engineUniforms.js';
import { trackValidate, warnOnce, DEV } from '../base/validate.js';
import { readParams } from '../base/params.js';
import { loopMethods } from './loop.js';
import { Runtime } from './runtime.js';
import { createViewSwapBus } from './viewSwap.js';
import { startupMethods } from './startup.js';
import { groundMethods, createGround } from '../scene/ground.js';
import { actorMethods } from '../ops/actor.js';
import { GfxQuality, deviceDefaults, defineMethodPoints, requestedPreset } from '../../render/graphics.js';
import { backendName, ownMsaa, watchNodePrograms } from '../../render/backend.js';
import { recordSweep } from '../../render/recordSweep.js';
import { dressNodeTwins } from '../../render/patches.js';
import { lifecycleMethods, clearHooks, checkCanvasUsable } from './lifecycle.js';
import { createAdaptive, WebGpuTimer } from '../scene/adaptive.js';
import { firstRatio, defineRatio, noteDeviceBox, pixelSizeOn } from '../scene/pixelRatio.js';
import { watchRejections } from '../base/errors.js';
import { createMovement, defineWorldGravity } from '../scene/movement.js';
import { moduleMethods } from './modules.js';
import { toolDoor } from '../inspect/toolDoor.js';
import { canvasBox, placeUI, resizeMethods } from '../scene/canvasBox.js';
import { thawScene } from '../../render/staticGeometry.js';
import { sceneMethods } from '../scene/sceneMethods.js';
import { movedOwned } from '../ops/owned.js';
import { recordRender } from '../inspect/describeRender.js';
import { installPictureWriters } from '../inspect/pictureWriters.js';
import { ownHook, guardMounts } from './moduleTypes.js';
import { defineShadows, defineShadowLevel, sunAutoStep } from '../../render/shadows.js';
import { defineTerms } from '../../render/terms.js';
import { defineView, defineTone, checkCamera } from '../scene/view.js';
import { nameShaderErrors } from '../../render/shaderErrors.js';
import { createGfx } from '../../render/gfx.js';
import { coded, codedError } from '../base/errorHints.js';
import { FALLBACKS, ENGINE_PARAMS, placeholderLights } from './engineParams.js';
import { resolveRenderProfile } from '../../render/renderProfile.js';
/** The one check of createEngine({ renderer, fallback }), before anything is built; says what start() does: { requested, fallback } @param {any} rendererIn @param {any} fallback */
function rendererWant(rendererIn, fallback) {
  if (rendererIn === 'webgl') throw codedError('renderer-webgl-removed', "createEngine({ renderer: 'webgl' }): classic WebGLRenderer has been removed; omit renderer to use WebGPURenderer (it falls back to WebGL2 automatically)");
  if (typeof rendererIn === 'string' && rendererIn !== 'webgpu') throw codedError('engine-misuse', `createEngine({ renderer }): omit it (defaults to WebGPURenderer), pass 'webgpu', or pass your own WebGPURenderer, got ${JSON.stringify(rendererIn)}`);
  if (rendererIn && typeof rendererIn === 'object' && !rendererIn.isWebGPURenderer) throw codedError('renderer-webgl-removed', "createEngine({ renderer }): classic WebGLRenderer has been removed; pass a WebGPURenderer (use forceWebGL: true to force the WebGL2 backend) or omit renderer");
  return { requested: rendererIn?.backend?.isNativeBackend ? backendName(rendererIn) : 'webgpu', fallback: fallback ?? 'webgl2' };
}


/** pixelSize decides the ratio, so an option asking for something else about it is an error that names which to keep */
function checkPixelSizeOptions(pixelSize, pixelRatio, adaptiveResolution) {
  if (pixelRatio != null) throw codedError('pixel-conflict', `createEngine({ pixelRatio: ${pixelRatio}, pixelSize: ${pixelSize} }): both decide the render resolution. Keep pixelSize for art pixels of one exact size, or pixelRatio for a plain render scale`);
  if (adaptiveResolution === true) throw codedError('pixel-conflict', `createEngine({ adaptiveResolution: true, pixelSize: ${pixelSize} }): adaptive resolution would change the art pixels' size. Keep pixelSize and drop adaptiveResolution`);
}

// Dev note once when createEngine keeps the engine's placeholder lights and no sky / custom picture was mounted before start() finishes
export const NO_PICTURE = 'createEngine(): the placeholder picture is on: a still white sun with soft shadows, a neutral sky-ground ambient map, filmic tone curve (see describe().render.defaults), ' +
  'gray background. Keep the lights while authoring surface colors and materials. ' +
  'Mount sky(), add lights, or pass renderProfile to shape the picture (recipes/21-picture-code.md)';

export class Engine {
  /** @internal Body dimensions used by collision and navigation without requiring a controller. */
  get movement() { return this._movement; }
  /** @internal Whether frames have to be advanced explicitly. */
  get halted() { return this._runtime.halted; }

  /** @internal Browser default installed by the public browser entry. */
  static defaultHost;
  /** @internal */
  get _inFixed() { return this._runtime.busy; }
  /** @internal */
  get _tickInFlight() { return this._runtime.flight; }
  /**
   * @param o  createEngine options: each option, its default and meaning is documented once on EngineOptions (types/core.d.ts).
   *   ENGINE_PARAMS and the destructuring below must match it.
   */
  constructor(opts = {}) {
    // Setup callbacks commonly destructure these alongside scene and input.
    this.onFixed = this.onFixed.bind(this);
    this.onFrame = this.onFrame.bind(this);
    /** @internal first-frame phases (startup.js): when the page's scripts had run and the engine began / finished building */
    this._born = { at: performance.now(), built: 0, start: 0 };   // measure
    /** @internal This engine's dev checks (createEngine({ validate })); another engine on the page does not change it @type {boolean} */
    this._validate = opts.validate !== false;
    /** @internal */ this._untrackValidate = trackValidate(opts.validate);
    let restoreFog;
    try {
      const o = readParams('createEngine()', ENGINE_PARAMS, opts);
      if (o.scene !== undefined && !o.scene?.isScene) throw codedError('engine-misuse', 'createEngine({ scene }) expects a THREE.Scene', TypeError);
      if (o.camera !== undefined) checkCamera(o.camera);
      /** @internal An explicit browser preset survives adapter detection at startup. */
      this._requestedPreset = requestedPreset(o.quality);
      const profile = resolveRenderProfile(opts, o);
      /** @internal resolved declarative render profile (render/renderProfile.js) */ this._renderProfile = profile;
      /** The machine under the engine: renderer, frame clock, window, page, input devices, audio, storage, fetch, UI root (core/engine/browserHost.js; types EngineHost) @type {import('../../types/core').EngineHost} */
      const host = this.host = o.host ?? Engine.defaultHost;
      /** @internal createEngine options as read (engine.dev.catalog('core').params shows them with the schema) */ this._createParams = { ...o, scene: o.scene?.type, camera: o.camera?.type };   // never retain a previous tree through startup options
      const { canvas: canvasIn, renderer: rendererName, antialias, alpha, pixelRatio, pixelSize, adaptiveResolution, targetFps, ui = {}, audio = {},
        fov, near, locale, strings = {}, bindings = {}, saveKey, joystick, blockBrowserKeys,
        headless = host.params().has('threedog-headless'), validate,
        decoders = null, budget = null, urlState = DEV, seed, movement, threads, pauseOnBlur, autoFullscreen, batching = {}, lights, picture, fallback } = o;
      if (pixelSize != null) checkPixelSizeOptions(pixelSize, pixelRatio, opts.adaptiveResolution);
      const want = rendererWant(rendererName, fallback);
      const owned = !rendererName || rendererName === 'webgpu';
      const canvas = canvasIn ?? (owned ? undefined : rendererName?.domElement);
      this._movement = createMovement(movement);   // character radius / height / slope / step height: the single copy shared by collision, physics and nav (engine.control.movement)
      /** @internal Deferred to startup.js so games mounting sky() or custom lights before start() do not get a false-positive warning. */
      this._placeholderPicturePending = opts.renderProfile === undefined && placeholderLights(o);
      // a game-supplied renderer keeps its settings: the engine configures pixel ratio, tone mapping and shadows only on a renderer it created itself.
      // Written on every renderer: the drawing size follows the canvas box (core/scene/canvasBox.js; a frame of another size would stretch), and info.autoReset = false below, because the frame stats count a whole frame, not each render call
      this._ownsRenderer = owned;
      if (owned) checkCanvasUsable(canvas);
      // alpha is fixed when the context is made: on a renderer the game built it is already the game's choice
      if (alpha != null && !owned) throw codedError('engine-misuse', 'createEngine({ alpha }) sets the canvas of a renderer the engine builds; your own renderer keeps its own: pass alpha to its constructor');
      const adaptiveOn = adaptiveResolution && !headless;
      const r = this.renderer = owned ? host.renderer(canvas, { alpha }) : rendererName;
      /** @internal */ this._runtime = new Runtime(headless);
      this._abort = new AbortController();
      // Register teardown before changing any caller-owned renderer settings.
      this.signal = this._abort.signal;
      if (owned && r?.isWebGPURenderer) r.frameAutoUpdate = false;   // The engine drives the renderer once per logical frame.
      /** @internal what the game asked for and what to do without WebGPU; start() fills describe().renderer from it */
      this._backendWant = want;
      // the engine made this device's renderer, so its limits are the engine's to ask for (start() fills them from the adapter); a game's own renderer keeps the game's
      if (owned) this._backendWant.limits = r.backend?.parameters?.requiredLimits;
      watchNodePrograms(r, this.signal);         // WebGPU: generated code per material, for debug.view('shaderCost') (render/backend.js)
      this._records = recordSweep(r);            // WebGPU: meshes that left the scene free their records (render/recordSweep.js)
      dressNodeTwins(r, this.signal);            // classic materials get their patches as nodes (render/patches.js)
      /** The picture wheels (render/gfx.js): post, shadows, occlusion, batching, uniforms, terms, lights, probes, lightmap, renderOnce; the modules that draw mount on it too @type {import('../../types/core').Gfx} */
      this.gfx = createGfx(this);
      /** Every precision point 'gfx.<name>' at a glance, read only; the presets the bases come from (render/graphics.js) */
      const device = deviceDefaults(r, host);
      this.gfx.quality = new GfxQuality(this, { preset: this._requestedPreset ?? device.preset });
      // The antialias method this game starts with: on by default at every preset (a weak device with FXAA, render/fx/fxaa.tsl.js: a preset lowers precision, it does
      // not drop the edge); pixelSize defaults it off (hard art pixels are the point); a renderer of the game's own keeps its own samples. The player's choice is the
      // settings row's (settings layer of post.antialias). _aaFromDevice: start() picks again once the GPU is known
      const aaOn = antialias ?? (owned ? pixelSize == null : ownMsaa(r));
      /** @internal */ this._aaFromDevice = aaOn && owned;
      const aa = !aaOn ? 'off' : owned ? device.antialias : 'msaa';
      /** @internal real screen pixels per art pixel, null when off (core/scene/pixelRatio.js) @type {number | null} */ this._pixelSize = null;
      if (owned || pixelRatio != null) firstRatio(this, r, pixelRatio);
      this._autoSize = undefined;                // decided once the canvas is in the page (sizeMode): true = no CSS size, the engine sizes it to the window
      const box = canvasBox(this);
      if (owned) r.setSize(box.w, box.h, !!this._autoSize);
      const autoReset = r.info.autoReset;
      r.info.autoReset = false;
      if (!owned) this.signal.addEventListener('abort', () => { if (r.info.autoReset === false) r.info.autoReset = autoReset; }, { once: true });

      /** @internal */ this._scene = o.scene ?? new THREE.Scene();
      /** @internal */ this._ownsScene = !o.scene;
      if (profile.fog) {
        const { color, near, far } = profile.fog;
        const prior = this.scene.fog, fog = new THREE.Fog(color ?? 0xbcbcbc, near, far);
        this.scene.fog = fog;
        restoreFog = () => { if (this.scene.fog === fog) this.scene.fog = prior; };
        if (color === undefined) followHorizon(this.scene.fog);
      }
      // The scene's own transform is identity and never composed: with matrixAutoUpdate on, three flags it every render and that forces every object's world
      // matrix below it, so content that keeps its matrix (render/staticGeometry.js freezeContent) would be multiplied every frame anyway. What enters the
      // scene is flagged once by the add hook (core/scene/sceneDelta.js), so a subtree with matrices set by hand still gets its world matrices
      if (!o.scene) this.scene.matrixAutoUpdate = false;
      /** @internal the background a scene starts with: describe().render.defaults, and the reference a sky compares with @type {any} */ this.baseBackground = picture === false || !profile.background ? null :
        profile.skyBackground ? new THREE.Color(profile.ambient.sky).multiplyScalar(profile.ambient.intensity / Math.PI) : new THREE.Color(0x8c8c8c);   // picture: false or profile background: false writes no background at all
      /** @internal */ this.baseBackgroundHex = this.baseBackground?.getHex();
      if (!o.scene) this.scene.background = this.baseBackground;
      /** @internal */ this._services = /** @type {any} */ (host).services ?? Engine.defaultHost?.services;
      const Registry = this._services?.rules ?? Points;
      this.mod = new Registry(this);   // shared points: before the lights, whose shadow size reads 'gfx.shadows', and the first engine.gfx.shadows / engine.gfx.post point
      defineWorldGravity(this.mod);   // rigid bodies and characters both fall by it
      defineShadowLevel(this);   // 'gfx.shadows' before the lights: the sun's map size reads it
      defineMethodPoints(this);   // 'render.rayTracing', 'render.upscaler': the native renderer runs them, the settings menu shows them everywhere
      /** Placeholder light { sun: DirectionalLight }: neutral and still; createEngine({ lights: false }) leaves it out of the scene @type {{ sun: any }} */
      this.gfx.lights = createDefaultLights(this, { add: this._renderProfile.addSun });
      /** @internal the default ambient map (a sky-ground PMREM) when lights !== false and no sky is installed (render/lights.js) */
      this._defaultEnv = null;
      // the engine's own renderer gets soft shadows and the Neutral tone curve by default (core/scene/view.js defineTone); the environment stays three.js's default
      defineShadows(this, { owned, enabled: profile.shadows });   // engine.gfx.shadows: master switch, cascades, box, budget on the lights a game hands in (render/shadows.js)
      // A host-created renderer belongs to the host for sizing and disposal, but can delegate the tone curve.
      defineTone(this, { owned: owned || host.ownsToneMapping === true, toneMapping: profile.threeToneMapping });
      recordRender(this, { owned: owned || !!r.backend?.isNativeBackend });   // baseline for describe().render (after the shadow defaults are written): which values the engine set
      // Dev server only. A bundled build (npm test, threedog shot, release) is one minified file, so a stack there names assets/index-x.js:1 for every value: a
      // wrong answer. Written as the literal, not DEV_SERVER: only the literal folds at build time, so the tracker leaves a release bundle altogether
      // @ts-ignore Vite's import.meta.env (undefined outside Vite)
      if (import.meta.env?.DEV) installPictureWriters(this);
      this._camera = o.camera ?? new THREE.PerspectiveCamera(fov, box.w / box.h, near, 1500);
      if (!o.camera) this._camera.position.set(0, 10, 20);
      this.ground = createGround(this);          // the one door to ground height, slope, type and water (core/scene/ground.js)
      /**
       * Where the engine is in its life, the one state every "may this run yet" check reads: 'constructed' (createEngine done, start() not called)
       * -> 'starting' (start() running: modules init; frame hooks run, fixed steps do not, so no game time passes) -> 'loading' (the same, assets and the world build)
       * -> 'ready' (the world is built: fixed steps run, engine:ready fires, the new-game state is captured) -> 'running' (start() resolved)
       * -> 'disposed'. @type {'constructed' | 'starting' | 'loading' | 'ready' | 'running' | 'disposed'}
       */
      this.phase = 'constructed';
      /** @internal module name -> handles its install / init passed to ctx.track (removed with the module: modules.js) */ this._modTracked = new Map();
      /** @internal object -> property -> its one ctx.borrow holder (modules.js) */ this._borrowed = new WeakMap();
      /** @internal module name -> the token of its current install: ctx and async init check it (modules.js, a stale init must not act on a newcomer) */ this._modInst = new Map();
      nameShaderErrors(r, id => this.gfx.post?._pipelineFailed(id) ?? '', this.signal);
      // UI parts and the UI root element (ui.root, right after the canvas): made before the services, whose canvas measuring and page code place the root
      this.ui = host.ui.create(this, ui);           // every piece of screen UI is replaceable or off (ui/Parts.js)
      /** The tools a test, the dev bridge or an AI uses on a running game: step, halt, inspect, catalog, state, view modes, overrides (core/inspect/dev.js) */
      /** @internal Four-step scene/camera swap transaction coordinator (prepare -> commit -> notify -> retire) */
      this._viewSwap = createViewSwapBus(this);
      this._services?.tools?.(this);
      /** @internal the picture check is rendering (tools/picture/check.mjs): what it changes and puts back is not the game's */ this._probing = false;
      /** @internal the tools' one way in (rule R68) */ this._tools = toolDoor(this);
      /** @internal */ this._cpuMs = 0;                            // main-thread ms of the last real-time frame; _cpuPhases splits it (loop.js); read through engine.dev.inspect.perf() and engine.dev.budget
      /** @internal */ this._cpuPhases = { fixed: 0, frame: 0, render: 0, afterRender: 0 };
      this._openWindows = new Set();              // ids of open windows (for describe)
      this._modules = new Map();
      this._modState = new Map();                // module name -> registered | initializing | running | failed | disposed (modules.js)
      /** @internal module name -> what it waits for: [{ requires, module, state }], derived from _modState (modules.js) */ this._modBlocked = new Map();
      /** @internal installs (engine._modInst tokens) whose critical block was already reported */ this._modFatal = new WeakSet();
      clearHooks(this);
      /** @internal reused render hook context (loop.js _render) */ this._renderCtx = { renderer: null, scene: null, camera: null, dt: 0 };
      /** @internal dev: soft errors reported so far, first 20 (errors.js; describe().softErrors) */ this._softErrors = [];
      this._hookErrors = new Set();              // places that already reported an error (once per place, see errors.js)
      /**
       * This engine's shader uniforms (uTime, uWind, uWeatherCloud, season tints...): TSL uniform nodes, written through .value, read in node materials directly @type
       * {import('../../types/core').EngineUniforms}
       */
      this.gfx.uniforms = createUniforms();
      /** @internal the effects' own clocks (render/effects.js advancePhases) */ this._phases = createPhases(this.gfx.uniforms);
      bindUniforms(r, this.gfx.uniforms, this.signal);   // built-in shader effects read this engine's uniforms when compiled by this renderer
      defineView(this);                           // engine.view: manual() for camera.far / fov / pixel ratio / camera pose the engine changes on its own (core/scene/view.js)
      if (o.camera) this._oAspect.drive(box.w / box.h);
      defineTerms(this);                          // engine.gfx.terms: the game's own cloud shadow or season tint in place of the engine's (render/terms.js)
      this._materials = registerEngine(this);    // applyEffects without an engine option uses the first live engine

      createServices(this, { movement: this._movement, canvas: r.domElement, validate, locale, strings, saveKey, joystick, blockBrowserKeys, bindings, audio, decoders, budget, seed, headless, urlState, threads, batching });
      guardMounts(this);                         // dev: engine.gfx.sky and the other mounted modules say which module is missing when read without it (moduleTypes.js)
      this._readyAt = null;                      // set at ready until the first frame is drawn (loop.js firstFrame)
      /** @internal Host teardown has begun, before the shared dispose steps. */
      this._closing = false;
      /** @internal Only device work may delay host teardown, never user init. @type {Promise<unknown> | null} */
      this._startupCompile = null;
      this._whileCompiling = [];                 // @internal one-time warm-ups a module queues during loading; start() runs them just before its compile
      /** @internal the data-column world (core/data/world.js) a host gives the engine: stepped inside every fixed step, saved with the game; null where there is none (the browser). Set by attachData (core/data/engineData.js) */ this.data = null;
      /** @internal the Promise of the last fixed step _catchUp ran when it was async, else null (the real loop's draw half waits for it) */ this._stepFlight = null;
      /** @internal true from the first fixed step that really ran (not a frozen one, not during start()): ends "start-up code" for the session scope (loop.js _fixedStep) */ this._played = false;
      this._playTiming = false;                  // set at the first settled frame after ready, when timing is cleared of start-up (loop.js startPlayTiming)
      this._prof = null;                         // module hook timing: on in dev builds (a few performance.now() per hook), profile(true) turns it on in production
      if (DEV && this.dev) this.dev.profile(true);
      this._afterTick = null;                    // at startup, checked once at the end of each frame for readiness
      // a game's own renderer keeps its own MSAA choice by default (used as is, like its pixel ratio)
      this.view.adaptive = createAdaptive({ point: this.mod.define('render.adaptive', { kind: 'value', base: !!adaptiveOn, save: false }).point, target: targetFps, max: r.getPixelRatio(), held: () => pixelSizeOn(this) });   // before the post chain: an effect with levels registers its auto step at add
      this.gfx.post = new PostFX(this, { antialias: aa });
      this.gfx.areas = new Areas(this);               // exposure and ambient by place (render/areas.js); the auto exposure effect reads it
      this.gfx.gi = host.createGi ? host.createGi(this) : createNoopGi(this); // GI volumes (browserHost: render/gi.js; native default: retired noop facade)
      this.gfx.occlusion = new Occlusion(this);      // off until the game turns it on (render/occlusion.js)
      this._uiStyle = host.ui.dress(this, ui);   // theme variables and the game's CSS on ui.root (removed on dispose), the core parts, the loading screen
      sunAutoStep(this);                          // the sun's map size and redraw interval as the ladder's last group (render/shadows.js); lives as long as the engine
      defineRatio(this);                          // render.pixelRatio: base, the game's setPixelRatio and the player's choice as entries; adaptive.max follows it
      this._gpu = host.gpuTimer?.(r) ?? new WebGpuTimer(r);   // GPU time: the host's own timer, else Three GPUTimer: the frame for adaptive quality, compute passes by name for describe().perf
      // follow the canvas's own CSS box, not the window: a canvas in a page section or editor panel renders at its own size.
      // The window event stays for a canvas outside the page (no box, falls back to the window) and for moves that do not resize the canvas
      host.surface.onResize(() => this._resize(), this.signal);
      this._unhandled = null; watchRejections(this);
      host.surface.observe(r.domElement, entry => { noteDeviceBox(this, entry); this._resize(); }, this.signal);
      placeUI(this);
      if (pixelSize != null) this.view.setPixelSize(pixelSize);
      this.page = new Page(this, { pauseOnBlur, autoFullscreen });   // window focus, tab visibility, mouse lock, fullscreen, WebGL context: handled only there
      this._born.built = performance.now();   // measure
    } catch (err) {
      // A host cannot call dispose() on a constructor that never returned.
      if (this.signal) this._disposeCore({ keepContext: true }, { restoreFog });
      else this._untrackValidate();
      throw err;
    }
  }

  /** Stage the candidate for synchronous builders only. Ownership and bindings follow acceptance. */
  get scene() { return this._stagingScene ? this._candidateScene : this._scene; }
  set scene(next) {
    const old = this.scene;
    if (next === old && !this._stagingScene && !this._viewSwap.activeKind) return;
    const isNativeSwap = !!(this.host?.prepareSceneSwap || this.host?.acceptScene);
    this._viewSwap.runSwap('scene', this._scene, next, {
      validate: candidate => {
        if (!candidate?.isScene) {
          throw codedError(isNativeSwap ? 'native-view-swap' : 'engine-misuse', 'engine.scene takes a THREE.Scene', TypeError);
        }
      },
      stageBegin: candidate => {
        this._stagingScene = true;
        this._candidateScene = candidate;
      },
      stageEnd: () => {
        this._stagingScene = false;
        this._candidateScene = undefined;
      },
      builtInPrepares: [
        (candidate, prev) => {
          if (this.host?.prepareSceneSwap) return this.host.prepareSceneSwap(candidate, prev);
          if (this.host?.acceptScene) { this.host.acceptScene(candidate); return null; }
          return null;
        },
        candidate => this.gfx.post?._prepareSceneSwap?.(candidate),
      ],
      commitCore: (candidate, prev) => {
        this._runtime.beforeSceneChange?.();
        // Retire batching instances on the outgoing scene before publishing the new scene.
        const batches = this.gfx.batching;
        const resume = batches.enabled;
        if (resume) batches.enabled = false;
        try {
          this._scene = candidate;
          this._ownsScene = false;
          this._users = null;   // same-turn resource counts belong to the previous tree
          this._adoptAdds?.rebind(prev, candidate);
          this._gameLights?.rebind(candidate);
          this._picture?.rebindScene?.(candidate);
        } finally { if (resume) batches.enabled = true; }
      },
      retireCore: (_candidate, prev) => {
        thawScene(prev);
      },
    });
  }

  /**
   * The camera the engine draws with. Assign a real THREE.PerspectiveCamera or THREE.OrthographicCamera to draw through it: rendering, post, picking, shadows, audio and an
   * installed rig all go on with it. Its aspect follows the canvas unless the game took engine.view 'aspect'. Keep the first value to swap back. Any other class is refused.
   * @example const own = engine.camera; engine.camera = new THREE.OrthographicCamera(-16, 16, 9, -9, 0.1, 500); engine.camera = own;
   * @type {import('three/webgpu').PerspectiveCamera | import('three/webgpu').OrthographicCamera}
   */
  get camera() { return this._camera; }
  set camera(cam) {
    const old = this._camera;
    if (cam === old && !this._viewSwap.activeKind) return;
    const isNativeCamera = !!(this.host?.prepareCameraSwap || this.host?.acceptCamera);
    this._viewSwap.runSwap('camera', old, cam, {
      validate: candidate => {
        if (isNativeCamera && !candidate?.isCamera) {
          throw codedError('native-view-swap', 'engine.camera takes a THREE.Camera', TypeError);
        }
        checkCamera(candidate);
      },
      builtInPrepares: [
        (candidate, prev) => {
          if (this.host?.prepareCameraSwap) return this.host.prepareCameraSwap(candidate, prev);
          if (this.host?.acceptCamera) { this.host.acceptCamera(candidate); return null; }
          return null;
        },
        candidate => this.gfx.post?._prepareCameraSwap?.(candidate),
      ],
      commitCore: (candidate, prev) => {
        candidate.coordinateSystem = prev.coordinateSystem;   // the renderer's depth range: three sets it at the first draw, and a pick before that needs it too
        candidate.updateProjectionMatrix();
        candidate.updateMatrixWorld();
        this._camera = candidate;
        movedOwned(this, new Map([[prev, candidate], [prev.position, candidate.position], [prev.quaternion, candidate.quaternion]]));
        const c = this.renderer.domElement;
        if (c.width > 0 && c.height > 0) this._oAspect.drive(c.width / c.height);   // the buffer, as a resize leaves it: with pixelSize it is not the canvas box
      },
    });
  }

  /** @internal Game-scoped key for host storage, independent of the optional save service. */
  storageKey(name) { return this._storagePrefix + name; }

  /** True once the world is built (phase 'ready' or 'running'): fixed steps, ops and rendering run from here on @type {boolean} */
  get ready() { return this.phase === 'ready' || this.phase === 'running'; }
  /** @internal start() is on its way: no game time passes */
  get _inStart() { return this.phase === 'starting' || this.phase === 'loading'; }
  /** @internal the modules at start() have had their init, so one installed now runs its own at once */
  get _initsDone() { return this.phase !== 'constructed' && this.phase !== 'starting'; }

  // ---------- common ----------
  /**
   * Fixed-step logic (60 per second): movement, timers, gameplay keys. dt is real seconds (always 1 / 60) unless { channel } names a time channel:
   * then dt is that channel's scaled dt (bullet time slows it). Returns a handle { remove() }
   * phase (order is declared, never "which line registered first"): 'early' (default) runs before every module fixed hook, so the player has not
   * moved yet this step; 'late' runs after all modules (player moved, physics stepped) and before the clock: hit checks, reading this step's result.
   * @example engine.onFixed(dt => moveEnemies(dt), { channel: 'enemies' })
   * @example engine.onFixed(() => checkHits(engine.players.local.character.position), { phase: 'late' })
   */
  onFixed(fn, { channel, phase = 'early' } = {}) {
    if (phase !== 'early' && phase !== 'late') throw codedError('engine-misuse', `engine.onFixed(fn, { phase }): phase is 'early' (default, before modules) or 'late' (after modules), got ${JSON.stringify(phase)}`);
    if (channel) this.time._get(channel);   // unknown channel: throw now, not every step
    const f = ownHook(this, channel ? () => fn(this.time.dt(channel)) : fn), key = phase === 'late' ? '_fixedLate' : '_fixed';
    this[key].push(f); return { remove: () => { this[key] = this[key].filter(x => x !== f); } };
  }
  /** Once per frame: animation, camera, UI. Returns a handle { remove() } */
  onFrame(fn) { const h = ownHook(this, fn); this._frame.push(h); return { remove: () => { this._frame = this._frame.filter(f => f !== h); } }; }
  /** @internal An animator's per-frame update: runs after the whole onFrame list (loop.js), so what onFrame asked of it shows the same frame. Returns a handle { remove() } */
  _onAnimate(fn) { const h = ownHook(this, fn); this._animate.push(h); return { remove: () => { this._animate = this._animate.filter(f => f !== h); } }; }

  /**
   * Around the main render, after the camera update and batching: fn({ renderer, scene, camera, dt }). when 'before' (default) runs just before the
   * engine's frame render: render to your own target there (mirror, minimap, portal, picking); the render target is reset afterwards. 'after' runs
   * right after it (read pixels, overlays). The main frame render stays the engine's. A hook that throws has what it borrowed put back (target, viewport, scissor,
   * autoClear, scene.overrideMaterial, camera.layers). Returns a handle { remove() }
   * @param {(ctx: { renderer: any, scene: any, camera: any, dt: number }) => void} fn @param {{ when?: 'before' | 'after' }} [opts]
   */
  onRender(fn, { when = 'before' } = {}) {
    if (typeof fn !== 'function') throw codedError('engine-misuse', `engine.onRender(fn, { when }): fn must be a function, got ${typeof fn}`);
    if (when !== 'before' && when !== 'after') throw codedError('engine-misuse', `engine.onRender(fn, { when }): when must be 'before' or 'after', got ${JSON.stringify(when)}`);
    const h = ownHook(this, fn);
    this._onRender[when].push(h);
    return { remove: () => { this._onRender[when] = this._onRender[when].filter(f => f !== h); } };
  }

  /** @internal Display name of a module (loading screen): module.<name> from the string table, else the module's own label */
  _moduleName(m) { return this.i18n.has('module.' + m.name) ? this.i18n.t('module.' + m.name) : (m.label || m.name); }
}

// Mix in by property descriptor (Object.assign would evaluate getters on the spot and lose them)
for (const part of [loopMethods, startupMethods, groundMethods, actorMethods, moduleMethods, lifecycleMethods, resizeMethods, sceneMethods])
  Object.defineProperties(Engine.prototype, Object.getOwnPropertyDescriptors(part));
