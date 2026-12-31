// Startup (part of Engine, mixed into Engine.prototype): start() initializes modules, preloads assets, applies scenario parameters, waits for the world to be ready, and records startup timing in engine.dev.startup.
// Every step is a task in engine.loading, so the loading screen, describe().loading and `threedog status` name the same current item.
// A critical asset (manifest critical: true) that fails stops start() with the reason instead of starting a broken game.

import { reportError } from '../base/errors.js';
import { acceptInit } from './modules.js';
import { asModule } from './moduleTypes.js';
import { whenSettled, readiness } from './headlessLoad.js';
import { catalogSnap, catalogClaim } from '../inspect/catalogClaims.js';
import { codedError, coded } from '../base/errorHints.js';
import { warnOnce, PROD, DEV_SERVER, fmt } from '../base/validate.js';
import { touchStart } from '../input/inputTouch.js';
import { Loading, failureText } from './Loading.js';
import { startHeadlessLoad } from './headlessLoad.js';
import { backendName, whyNoWebGPU, webglOnlyOn, programCount } from '../../render/backend.js';
import { ensureDefaultEnvironment } from '../../render/lights.js';
import { watchPipelineBuilds, watchGpuMemory } from '../../render/shaderErrors.js';
import { deviceDefaults } from '../../render/graphics.js';
import { resetExposure } from '../../render/exposureCore.js';
import { sceneVisitor } from '../scene/sceneDelta.js';
import { NO_PICTURE } from './Engine.js';

const DEV_STRINGS = {
  initFailed: 'init of module {name}',
  blocked: 'Startup blocked: {n} critical item(s) failed to load, the game cannot start:\n  {list}',
  initStalled: "Startup stalled: init() of module '{name}' has not ended after {s} s with nothing loading. Fix what it waits for, or raise engine.loading.timeoutMs if it is only slow",
  disposed: 'engine.start(): engine.dispose() ran, so this engine will not start; a disposed engine cannot start, create a new one',
};

const disposedError = () => codedError('engine-disposed', DEV_STRINGS.disposed);

export const startupMethods = {
  /**
   * What loading is doing now: tasks with phase / error / source, view() for the summary describe().loading shows.
   * @type {Loading}
   * @example engine.loading.view().waiting   // 'decoding model "hero" (/models/hero.glb, manifest "main")'
  */
  get loading() { return this._loading ||= new Loading(this); },

  /**
   * Start the game: init modules, preload, apply scenario parameters, wait until the world is ready. A second call returns the first call's Promise.
   * dispose() rejects it at once with engine-disposed, and a start() after dispose() rejects the same way, also on an engine that had finished starting.
   */
  start() {
    this._born.start ||= performance.now();   // measure
    // raced, not only checked after each await: what _start awaits can stay pending for good after dispose (a model, a game's init), and whoever booted the engine must still hear
    return (this._starting ??= Promise.race([this._start(), new Promise((_, stop) => this.signal.addEventListener('abort', () => stop(disposedError()), { once: true }))]));
  },

  /** @internal stop the rest of _start when dispose() ran during one of its awaits */
  _alive() { if (this._closing || this.phase === 'disposed') throw disposedError(); },

  /** @internal */
  async _start() {
    this._alive();
    // Dev server only (npm run dev): if main.js forgot window.engine = engine, set it so the dev bridge and console can find the engine; leave an existing one alone (including tests with several engines)
    if (DEV_SERVER) this.host.expose(this);
    this.phase = 'starting';                   // from here until the world is built: frame hooks only, no fixed step (loop.js)
    await this._runtime.prepareState?.();             // read the save index and summaries into memory (the store is async) so saves.list is synchronous afterwards
    this._alive();
    const tSaves = performance.now();   // measure
    // WebGPURenderer: init (or fall back) before anything draws or compiles; WebGL: nothing to do. A host may return its own boot steps in ms (native: device, upscaler probe, ...)
    const hostBoot = await this.host.boot(this);
    const tBoot = performance.now();   // measure
    // createEngine({ alpha: false }): only the WebGPU backend can configure an opaque canvas. three makes every WebGL context (WebGLRenderer and the WebGL2
    // backend) with alpha on, its own alpha option only sets the clear alpha, so a material writing alpha below 1 lets the page through. A black backing under
    // the premultiplied canvas shows rgb + (1 - a) * black = rgb, the picture an opaque canvas shows
    if (this._ownsRenderer && this._createParams.alpha === false && this._backend.backend !== 'webgpu') this.renderer.domElement.style.backgroundColor = '#000';
    this._alive();
    this._checkOptional();                    // optional dependencies that affect gameplay are missing: warn once in dev (modules.js)
    if (!this._runtime.headless) this._loop();
    this.ui._check();                          // a UI part name the game set but no module declared is a typo: fail now, not silently
    touchStart(this.input);                    // on-screen stick / buttons are a UI part too, so they are drawn only once the parts are settled
    const ls = this.ui.get('loading'), t0 = performance.now(), L = this.loading;   // measure
    const ms = t => Math.round(performance.now() - t);        // measure
    const timing = {};                         // module name -> { init, ready } in ms (ready = time spent waiting for isReady)
    // In waves: a module that waited for its provider (one installed later, e.g. use(x, { replaces })) inits in the next wave, awaited like the rest,
    // so start() resolves only after it and critical still blocks (_initWaiting below does not wait)
    const due = () => [...this._modules.values()].filter(m => m.init && !this._modBlocked.has(m.name) && this._modState.get(m.name) === 'registered');
    for (let wave = due(); wave.length; wave = due()) for (const m of wave) if (this._modules.get(m.name) === m && !this._modBlocked.has(m.name) && this._modState.get(m.name) === 'registered') {   // m itself: one replaced meanwhile inits in the next wave
      const task = L._begin(m.name, 'module', { critical: !!m.critical });
      task.phase('build');
      ls?.update({ progress: 0.1, text: this.i18n.t('common.preparing', { name: this._moduleName(m) }) });
      const t = performance.now();   // measure
      this._setModState(m, 'initializing');      // no hooks until init succeeded (modules.js)
      const snap = catalogSnap(this);   // what init registers belongs to this module in engine.dev.catalog()
      const inst = this._modInst.get(m.name);   // a module removed while init awaits: its completion must not touch a same-named newcomer (modules.js)
      try {
        const initPromise = Promise.resolve(asModule(this, m, () => m.init(this, this._modCtx(m, inst))));
        const onStall = () => codedError(
          'module-not-ready',
          fmt(DEV_STRINGS.initStalled, { name: m.name, s: String(Math.round(L.timeoutMs / 1000)) }),
        );
        await L._limit(L._whileInstalled(initPromise, inst.ac.signal), () => L.lastAt, onStall);
        this._alive();
        if (!acceptInit(this, m, inst, task)) continue;
        catalogClaim(this, m.name, snap);
        this._setModState(m, 'running');
        L._done(task);
      }
      catch (e) {
        this._alive();
        if (!acceptInit(this, m, inst, task, e)) continue;
        L._fail(task, e);
        this._setModState(m, 'failed'); this._dropTracked(m.name);   // a failed module keeps no listener on half-built state
        // a critical module stops start() with the reason (below); any other failure is reported by severity and start() goes on
        if (!m.critical) reportError(this, e, fmt(DEV_STRINGS.initFailed, { name: m.name }), { module: m });
      }
      if (this._fatal().length) return this._blocked(this._fatal());
      timing[m.name] = { init: ms(t) };
      this._alive();
    }
    this.phase = 'loading';                    // a module installed from now on runs its init at once (modules.js)
    this._initWaiting();                       // one that was installed before the provider it waits for
    const tp = performance.now();   // measure
    // phases.init split: saves (index read), boot (host.boot; host: its own steps), modules (the module init waves; per module in .modules)
    const initParts = { saves: Math.round(tSaves - this._born.start), boot: Math.round(tBoot - tSaves), modules: Math.round(tp - tBoot), host: hostBoot && typeof hostBoot === 'object' ? hostBoot : null };   // measure
    const progress = p => ls?.update({ progress: 0.2 + p * 0.3, text: L.text() ?? this.i18n.t('common.loadingAssets') });
    // fonts the UI picture names (ui.fonts: asset names) load with the preload, so the first menu never flashes the fallback font;
    // an unknown name rejects here with the manifest line to add
    await Promise.all([this.assets.preload(progress), ...this.ui.fonts.map(n => this.assets.font(n))]);
    const preloadMs = ms(tp), tr = performance.now();   // measure
    this._alive();
    if (this._fatal().length) return this._blocked(this._fatal());
    let streamMs = null;                       // time until the "required nearby" builds in the stream registry finished
    await this._urlState.early();             // scenario parameters: save, position, time, weather
    this._alive();
    ls?.update({ progress: 0.5, text: this.i18n.t('common.generating', { name: this.i18n.t('common.world') }) });
    await this._waitReady(timing, tr, ms, v => { streamMs = v; }, () => streamMs).catch(why => Array.isArray(why) ? this._blocked(why) : Promise.reject(why));
    // Compile every visible material for the current lights now, behind the loading screen, instead of stalling the first frame that shows it
    // (async where the browser has KHR_parallel_shader_compile). A later change in the number of lights compiles again: see recipes/20 "Lights and stalls"
    this._checkBackendScene();                 // the scene is built now: materials the chosen backend cannot draw fail by name, not as a blank picture
    const hostFrame = this.host.nativeFrames;
    if (!hostFrame) ensureDefaultEnvironment(this);
    await this.gfx.lightmap._auto(); this._alive();   // the baked light mounts before the compile and before the first draw: uv1, lightMap and placements are in place when three builds the programs and batching groups (render/lightmap.js)
    // the light set is final before the compile: three keys every lit program on each light's id and shadow node (LightsNode), so a light or shadow
    // node that came in the first frame built every lit material again. The sun's edge-fade node goes in first; the host's prepare (native: Quality's
    // decisions, its cascades replace the fade) settles the render path; then the GI pool's light, which only a path that reads probes needs (gi.js autoLive:
    // the native ray path traces the bounce per pixel). describe().perf.compiles shows a light that came late
    if (!hostFrame) this.gfx.shadows._beforeCompile();
    await this.host.prepare(this); this._alive();
    if (!hostFrame) this.gfx.gi._beforeCompile();
    // the light watch sees the final light set (what the host's prepare added too) before the compile: a RectAreaLight's tables, and the preset's light
    // shadow hold (castShadow, map sizes: both in three's light key), so the compile builds the lit programs the frames draw with (gameLights.js)
    if (!hostFrame) this._gameLights?.sync();
    if (!PROD) await this.dev?._toolsLoad;   // the lazy inspect chunk is in before the game counts as ready (core/inspect/dev.js)
    const tc = performance.now(), programsBefore = programCount(this.renderer);   // measure
    // Everything below is handed to the parallel compile together, then awaited once: the scene, for the pass the frame draws it through (the post
    // chain's scene pass when one is built, else the canvas: render/passCompile.js)
    const r = this.renderer;
    // Warm-ups can register work and alter the scene. Finish them before Three collects compile items.
    for (const f of this._whileCompiling.splice(0)) { try { f(); } catch (err) { reportError(this, err, 'warm-up while compiling', { soft: true }); } }
    // then GI's probe capture, chained (one compileAsync at a time): its own light set and scene state, otherwise built inside the first bake's frames
    this._alive();
    const sceneAt = performance.now();   // measure
    let giAt;
    try {
      this._startupCompile = this.gfx.compileAll(this.scene).then(() => { this._alive(); giAt = performance.now(); if (!hostFrame) return this.gfx.gi._compileCapture(); });   // measure
      await this._startupCompile;
    } finally { this._startupCompile = null; }
    this._alive();
    const warmAt = performance.now();   // measure
    const programsCompiled = programCount(r);   // measure: programs built by the startup compile (describe().perf.compiles)
    this.gfx.markCompiled(this.scene);   // compiled now: content sharing these materials is shown at once (render/prepare.js)
    // One hidden frame behind the loading screen: shadow depth materials, the post passes and the background quad are programs compileAsync
    // never sees, and without this frame they compiled in the first frame the player saw (a 300 ms hitch measured; headless too: that frame had no sun shadows)
    try { this._render(0); } catch (err) { reportError(this, err, 'render (warm-up frame)', { soft: true }); }
    // and the GPU runs it behind the loading screen too: the browser's GPU process builds the pipelines the compile and that frame asked for after the calls
    // return, and without this wait the first frames shown stalled on them (seconds with auto GI)
    const waitAt = performance.now();   // measure
    await this.host.gpuIdle(this); this._alive();
    const compileMs = ms(tc), tReady = performance.now();   // measure
    // programs (three's program builds since the engine began) before and after the startup compile, after the hidden warm-up frame, after the first frame shown (loop.js): growth after ready means something
    // the compile did not see (usually the light set changed after it: describe().perf.compiles.lightKeys says which light)
    const programs = { beforeCompile: programsBefore, compiled: programsCompiled, ready: programCount(r), firstFrame: null };
    this.phase = 'ready';                     // fixed steps run from the next one on: game time starts here on every machine (loop.js)
    resetExposure(this);                      // warm-up frame above ran behind the loading screen; snap on the first shown frame
    this._commits.rebase();                     // background results registered during loading restart timing from now (see Commits.js)
    // Startup timing: totalMs from page open to playable, startMs from start() to playable
    // firstFrameMs (page open to the end of the first frame drawn after the loading screen) and its phases, which add up to it: script (page
    // open until createEngine), construct (createEngine), setup (game code until start(), installs included), init (saves, renderer, module
    // init), preload, world (scenario parameters, nearby builds), compile (shaders + hidden warm-up frame), draw (ready until that frame's
    // draw calls were submitted; loop.js). draw and firstFrameMs stay null until the frame, and with no real-time loop (headless)
    const b = this._born, d = (a, z) => Math.round(z - a);   // measure
    const compileParts = { setup: d(tc, sceneAt), scene: d(sceneAt, giAt), gi: d(giAt, warmAt), warmup: d(warmAt, waitAt), gpuWait: d(waitAt, tReady) };
    const phases = { script: Math.round(b.at), construct: d(b.at, b.built), setup: d(b.built, b.start), init: d(b.start, tp), preload: d(tp, tr), world: d(tr, tc), compile: d(tc, tReady), draw: null };
    this._runtime.startup = { totalMs: Math.round(performance.now()), startMs: ms(t0), preloadMs, streamMs, compileMs, firstFrameMs: null, phases, initParts, compileParts, programs, modules: timing };   // measure
    this._readyAt = tReady;
    this._runtime.budget?.checkStartup(this._runtime.startup);
    if (this._placeholderPicturePending) {
      this._placeholderPicturePending = false;
      let hasCustomLight = false;
      this.scene.traverse(o => { if (!hasCustomLight && o.isLight && o !== this.gfx.lights?.sun && !o.userData?.engineOwned) hasCustomLight = true; });
      const hasPicture = !!this.scene.userData?.raySky || !!this.scene.backgroundNode || (!!this.scene.background && !this.scene.background.isColor) || hasCustomLight;
      if (!hasPicture) warnOnce(NO_PICTURE);
    }
    ls?.update({ progress: 1, text: '' }); ls?.hide();
    if (this._runtime.onReady) this._runtime.onReady();
    else this.events.emit('engine:ready');   // engine:ready listeners finish setting up the game; still loading for the ops guard
    this.events.emit('state:replaced', { undone: false });   // the first state is a door too: what is derived reads it here
    this._runtime.capture?.();                   // the state engine.session.newGame() returns to: set up, nothing played yet
    this.ui.open('title');                     // the title screen, only when the game turned it on (createEngine({ ui: { title: {...} } }))   // session-scope: the title is opened in boot, which adopts nothing
    await this._urlState.late();              // scenario parameters: skip the cutscene, wait, align the time, then emit state:applied
    startHeadlessLoad(this);                  // headless: what the game sets up after start (a species, a teleport) still loads with no step() (headlessLoad.js)
    this._alive();
    this.phase = 'running';
    return this;
  },

  /**
   * @internal Initialize WebGPURenderer (or fall back to WebGL2 by createEngine({ fallback })). Whatever it falls back to is said loudly and kept in
   * describe().renderer. Why probe before init(): three falls back to WebGL2 silently and loses the reason.
   * Runs once, whoever comes first (start(), or an asset that needs the device before it, core/assets/assetLoad.js): the device is requested with the limits
   * the probe fills in, so an init() that skipped the probe would get the default 16 textures per stage.
   */
  _startRenderer() { return this._rendererStarted ||= this._startRendererOnce(); },
  async _startRendererOnce() {
    const r = this.renderer, want = this._backendWant;
    const forced = !!r.backend?.parameters?.forceWebGL;   // the game asked for the WebGL2 backend itself: not a fallback
    let reason = forced || (r.initialized && r.backend.isWebGPUBackend) ? null : await whyNoWebGPU(want.limits, r.backend?.parameters?.powerPreference, this.host.gpu());
    this._alive();
    if (reason && want.fallback === 'error') {
      throw codedError('renderer-backend', `[threedog] WebGPU unavailable (${reason}) and createEngine({ fallback: 'error' }) asked not to fall back; `
        + "fallback: 'webgl2' (the default) runs the same renderer on WebGL2 (your TSL keeps working)");
    }
    if (!r.initialized) { await r.init(); this._alive(); }
    // the device exists now: a pipeline its compiler refuses is named, running out of memory is reported (render/shaderErrors.js)
    watchPipelineBuilds(this.renderer, this.signal); watchGpuMemory(this.renderer, () => this.page._gpuMemory(), this.signal);
    const backend = backendName(this.renderer);
    // the probe said yes but three still fell back (a device lost in between): say so all the same
    if (!forced && backend === 'webgl2') reason ??= 'three fell back to its WebGL2 backend during init()';
    if (reason && want.fallback === 'error') throw codedError('renderer-backend', `[threedog] WebGPU unavailable (${reason}) and createEngine({ fallback: 'error' }) asked not to fall back`);
    this._backend = { requested: 'webgpu', backend, reason: forced ? 'forceWebGL: true (asked for by the game)' : reason };
    // loud on purpose: WebGL2 backend runs slower than native WebGPU
    if (reason && !forced) warnOnce(coded('renderer-backend', `[threedog] WebGPU unavailable (${reason}), running ${backend}; createEngine({ fallback: 'webgl2' | 'error' })`));
    // the GPU is known only now (adapterInfo after init): the device's preset (or the page's ?threedog-preset) and antialias method follow it
    const d = deviceDefaults(this.renderer, this.host);
    this.gfx.quality.rebase({ preset: this._requestedPreset ?? d.preset });
    if (this._aaFromDevice) this.gfx.post?._aaPoint.setBase(d.antialias);
    this.gfx.post?._sync();   // effects held by preset or backend (PostFX _held) are only known now
  },

  /** @internal After the world is built, before compiling: what the renderer cannot draw is an error naming it */
  _checkBackendScene() {
    // one visitor on the engine's "entered the scene" mechanism (core/scene/sceneDelta.js): the whole scene now, then only what is added later,
    // checked each frame by _checkBackendAdds; a material swapped in (mesh.material = m) counts as an add.
    // A material is read when it enters; an onBeforeCompile assigned to one already in the scene is not seen (documented in docs/THREE.md).
    const found = [];
    const visitor = { enter: o => { if (o.material) { const msg = webglOnlyOn(o); if (msg) found.push(msg); } } };
    this._webglOnlyView = sceneVisitor(this.scene, visitor);
    this._webglOnlyFound = found;
    this._webglOnlyView.sync();
    if (found.length) { const msg = found[0]; found.length = 0; throw codedError('renderer-backend', `[threedog] ${msg}`); }
    // Only a published scene replaces the old watch. Its initial walk runs on the next draw.
    const handle = this._viewSwap.onSceneSwap({ notify: scene => {
      this._webglOnlyView.remove();
      found.length = 0;
      this._webglOnlyView = sceneVisitor(scene, visitor);
    } });
    this.signal?.addEventListener('abort', handle.remove, { once: true });
  },
  /** @internal Per frame on the WebGPU route: what entered the scene since the last frame and will not draw there is an error naming it (reportError) */
  _checkBackendAdds() {
    const v = this._webglOnlyView;
    if (!v) return;
    v.sync();
    const found = this._webglOnlyFound;
    if (!found.length) return;
    const msgs = found.splice(0);
    for (const msg of msgs) reportError(this, codedError('renderer-backend', `[threedog] ${msg} (added after start())`), msg, { soft: true });   // a picture problem: reported, gameplay carries on
  },

  /** Critical items that failed: assets, track() steps and modules declared critical: true (a non-critical module's init error goes through reportError instead) */
  _fatal() { return this.loading.list({ phase: 'failed' }).filter(t => t.critical); },

  /** A critical item failed: keep the loading screen up with the failure, log it (errors.log in dev) and reject start() with every reason */
  _blocked(fatal) {
    const err = codedError(fatal.some(t => t.kind === 'module') ? 'module-critical' : 'asset-critical', fmt(DEV_STRINGS.blocked, { n: fatal.length, list: fatal.map(failureText).join('\n  ') }));
    this.ui.get('loading')?.update({ progress: 1, text: this.i18n.t('loading.failed', { name: fatal.map(t => t.name).join(', ') }), failed: fatal });
    reportError(this, err, 'engine.start()', { soft: true });   // logged once (errors.log in dev), then start() rejects with it
    throw err;
  },

  // Check every 20 ms and also at the end of each real-time frame (a software-rendered frame is long, so a timer alone often waits a whole extra frame)
  _waitReady(timing, tr, ms, setStream, getStream) {
    const ls = this.ui.get('loading');
    return new Promise((res, rej) => {
      let done = false;
      const check = () => {
        if (done) return;
        this._alive();
        // Headless mode has no real-time loop: run one frame by hand (time does not advance, jobs ignore real time) so terrain and other modules keep loading
        if (this._runtime.headless) this._frameHooks(0, true);
        const { waiting, streamReady, blockers } = readiness(this);
        for (const m of this._modules.values()) if (m.isReady && !waiting.includes(m) && timing[m.name]?.ready == null) (timing[m.name] ||= {}).ready = ms(tr);
        if (streamReady && getStream() == null) setStream(ms(tr));
        const fatal = this._fatal();   // a critical step tracked by a module can fail while we wait
        if (fatal.length || !blockers.length) { done = true; this._afterTick = null; if (fatal.length) rej(fatal); else res(); return; }
        ls?.update({ progress: 0.5 + 0.5 * (this._modules.size ? 1 - waiting.length / this._modules.size : 1), text: this.loading.text() ?? this.i18n.t('common.generating', { name: this.i18n.t('common.world') }) });
      };
      // a throw (a module's isReady) must end the wait: in a timer or a frame nothing would catch it, and start() would never settle
      const guarded = () => { try { check(); } catch (err) { done = true; this._afterTick = null; rej(err); } };
      const poll = () => { guarded(); if (!done) setTimeout(poll, 20); };   // main-loop: poll for readiness while loading (a dispose rejects on the next check)
      this._afterTick = guarded;
      poll();
      // the limit is whenSettled's, the one every wait for "ready" has
      if (!done) whenSettled(this, () => !done).catch(err => { if (!done) { done = true; this._afterTick = null; rej(err); } });
    });
  },
};
