// engine.dev: the tools a test, the dev bridge or an AI uses on a running game, in one place and apart from the gameplay services (see docs/plans/done/2026-12-03-api-surface-redesign.md).
//   look        inspect, catalog, counts, profile, budget, fps, startup, error, runState, moduleOrder, headless
//   stop / go   halt (the loop stops until step()), halted, step
//   reproduce   state.apply / define / applied / refused (scenarios), pose (a camera pose for a picture)
//   verify      checkSave, checkSkip
//   picture     viewMode, defineViewMode, override, clear, overrides, watch, reloadAssets, panel
// halt / step / profile / runState and the data fields live here; the rest calls the one implementation that stays in its own file (checks.js, catalog.js, lifecycle.js counts).
// The overrides: diagnostic changes with an owner ("show me this without X") and the diagnostic view modes. They change only what the screen shows
// (and hot-swap an asset or a shader in place, which assetHot.js does), never the game state or a save, and describe().scene.overrides lists them so an AI knows the picture is not the real state. Why an owner: a tool
// (view mode, probe, AI session) removes everything it set with one clear(owner), whatever it forgot to remove(); a tool never touches another owner's.
// Generic on purpose: a patch is { visible?, material?, apply? }, and apply(obj) -> undo covers any other picture (the view modes in debugView.js use it).
// All of engine.dev is core (it works without the debug panel); the F3 panel module only adds engine.dev.panel next to it (composition).
// One chain: every material / visibility change, from override() and from a view, is an entry in this._l. Removing any entry undoes the whole chain
// in reverse and re-applies the rest in order, so a view and an override on the same mesh can never restore each other's stale material, and nothing
// here disposes a material it did not create (stand-ins are cached on the original, so the original is never touched).
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { allowOwned } from '../ops/owned.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { DebugView } from './debugView.js';
import { reloadAssets } from '../assets/assetHot.js';
import { hex } from './MaterialInfo.js';
import { isUnder } from '../base/util.js';
import { warnOnce, DEV, PROD } from '../base/validate.js';
import { coded } from '../base/errorHints.js';
import { quantile } from '../base/math.js';
import { ownerArgs } from '../ops/sharedPoint.js';
import { safe, SOFT } from '../engine/loop.js';
import { STEP } from '../time/time.js';
import { headlessSettled } from '../engine/headlessLoad.js';
import { checkSave, checkSkip } from './checks.js';
import { counts } from '../engine/lifecycle.js';
import { inspect } from './Inspect.js';
import { readPixels } from '../../render/backend.js';

const KEYS = ['visible', 'material', 'apply'];
const STEP_START = 'engine.dev.step() ran while start() is still loading: no game time passes, only frame hooks run. Wait for it first: await engine.start(); engine.dev.step(1)';
const STEP_SESSION = 'engine.dev.step() ran while a new game, load or quit is still replacing the state: the step plays on a half-replaced world. Wait for it first: await engine.session.load(slot); engine.dev.step(1)';
const MATERIALS = ['flat', 'wire'];   // 'cost' (the shaderCost view) is internal: it needs patch.colorOf

/** Drawable parts under obj (obj itself included) */
function meshes(obj) { const out = []; obj.traverse(o => { if (o.isMesh || o.isPoints || o.isLine) out.push(o); }); return out; }
const patchInfo = p => ({ ...p, ...(p.apply && { apply: 'function' }) });
/** A value in describe(): plain data as is, a three.js object by its type (describe() stays JSON) */
const plain = v => (v === null || typeof v !== 'object' ? v : v.isColor ? hex(v) : `<${v.type ?? 'object'}>`);

export class Dev {
  /**
   * @internal Made once by the Engine constructor, before the services; the events hook and the budget are put in by createServices (wire)
   * @param {any} e @param {{ headless?: boolean }} [o]
   */
  constructor(e, { headless = false } = {}) {
    /** @internal */ this.e = e;
    /** The page is driven by a tool (?threedog-headless or createEngine({ headless })): no real-time loop until a tool resumes it @type {boolean} */
    this.headless = headless;
    /** True while the real-time loop does not advance (a halt is held, or a headless page); only step() moves time then @type {boolean} */
    this.halted = headless;
    /** Smoothed frames per second of the real loop (0 before the first frame and while halted) @type {number} @internal */
    this.fps = 0;
    /** Gameplay error in dev / tests: { where, message, code, fix, docs }; gameplay is frozen (core/base/errors.js) @type {any} */
    this.error = null;
    /** Startup timing report, set once start() finishes (core/engine/startup.js) @type {any} */
    this.startup = null;
    /** Performance budget (core/inspect/Budget.js), made by createServices @type {import('./Budget').Budget} */
    this.budget = /** @type {any} */ (null);
    /** @internal the override chain, in apply order */ this._l = [];
    /** @internal material -> { kind: stand-in } */ this._stands = new WeakMap();
    /** @internal object -> key -> { was, vals }: the game's value under the stack of overrides on that key (_value) */ this._held = new WeakMap();
    /** @internal every stand-in made and not yet freed: stand-in -> [original, kind]. Whoever makes a GPU part frees it (design 6.2) */ this._made = new Map();
    /** @internal */ this._view = new DebugView(e, this);
    /** The F3 debug panel (the debug() module), or null when it is not installed @type {any} */
    this.panel = null;
    /**
     * What is around the player and what the player can do now; inspect('npc_3') for another actor, inspect([x, z]) for a spot. .scene() says why a mesh is not drawn,
     * .seen(target) the picture facts of one object (drawn, inView, screen, visible, lit, lights, shadow, each with why: what `threedog expect seen.<target>.<fact>` checks),
     * .materials() lists color space and maps, .perf() the frame cost by module and program, .hdr({ width, height }) the frame as linear float radiance before tone mapping (threedog shot --hdr)
     * @type {((at?: string | { x: number, z: number } | number[], opts?: { radius?: number }) => any) & { scene: (opts?: any) => any, seen: (target: any) => any, materials: (opts?: any) => any, perf: (opts?: any) => any }}
     */
    /** @internal the heavy inspect readers (core/inspect/inspectTools.js), a lazy chunk: null until loaded */ this._tools = null;
    /** @internal the load of that chunk, started by the first call (or at once in dev and tests) @type {Promise<any> | null} */ this._toolsLoad = null;
    /**
     * Resolves when engine.dev.inspect.scene / seen / materials / perf / gi / hdr and engine.dev.catalog can be called. In dev and tests it is already loaded when start() resolves;
     * in a production build the first call starts the load and throws inspect-loading, so `await engine.dev.loadTools()` first (the dev bridge does)
     * @returns {Promise<void>}
     */
    // a failed load (a chunk gone after a new deploy, a dropped connection) is forgotten, so the next call tries again instead of failing for the rest of the page
    this.loadTools = () => (this._toolsLoad ??= import('./inspectTools.js').then(m => { this._tools = m; }, err => { this._toolsLoad = null; throw err; }));
    /** @internal one reader of the lazy chunk, called with the engine first; before the chunk is in, starts its load and throws inspect-loading */
    this._tool = name => (...a) => { if (this._tools) return this._tools[name](e, ...a); this.loadTools().catch(() => { /* this call reports inspect-loading below; a failed load is tried again on the next call */ }); throw codedError('inspect-loading', `engine.dev.${name === 'catalog' ? 'catalog' : 'inspect'}: the inspect tools are still loading (production build: they are a separate chunk). Await engine.dev.loadTools() first, then call it again`); };
    const tool = this._tool;
    const scene = tool('inspectScene'), seen = tool('inspectSeen'), materials = tool('inspectMaterials'), perf = tool('inspectPerf'), gi = tool('inspectGi'), hdr = tool('inspectHdr');
    this.inspect = Object.assign((at, opts) => inspect(e, at, opts), { scene, seen, materials, perf, gi, hdr });
    if (!PROD) this.loadTools();   // dev server, tests and plain Node: loaded before start() resolves (core/engine/startup.js), so a call never meets the loading error
    /**
     * Scenarios (core/inspect/UrlState.js): apply({ time, weather, pos, at, save, wait, cutscene, cam, play, fresh, state }) sets one up and resolves to { ok, refused };
     * define(name, params) names one for apply({ state: name }); applied is true once start() has finished, the parameters are applied and the world is settled;
     * refused lists what the last request could not do
     */
    this.state = {
      apply: params => e._urlState.apply(params),
      define: (name, params, opts) => e._urlState.define(name, params, opts),
      get applied() { return e.ready && e._urlState.applied && headlessSettled(e); },
      get refused() { return e._urlState.refused; },
    };
  }
  /**
   * @internal A module names a compute pass so its GPU time shows by that name in describe().perf.compute and inspect perf, until the handle is removed
   * @param {any} node a three ComputeNode (named by its node.name) @returns {{ remove(): void }}
   */
  timeCompute(node) { return this.e._gpu.track(node); }
  /** @internal GPU ms per compute pass from the last poll, by name (core/scene/adaptive.js WebGpuTimer) @type {Record<string, number>} */
  get computeMs() { return this.e._gpu?.compute ?? {}; }
  /** @internal createServices, once events exist: a load can replace the objects a thing id names, so an override still holding the old object would show on nothing and lie in describe */
  wire() { this.e.events.on('state:replaced', () => this._prune()); }

  // ---------- look ----------
  /**
   * What this game can do, read from the registrations (see core/inspect/catalog.js): no argument = short list, a module id or op name = that entry expanded.
   * `{ find: 'word' }` searches. Everything it lists is installed now; a module that is not installed is listed with its use() line.
   * In the lazy inspect chunk with inspect.scene and the rest: a production build throws inspect-loading until `await engine.dev.loadTools()`.
   * @param {string | { find?: string }} [id] @param {any} [o]
   * @example engine.dev.catalog();  engine.dev.catalog('sky');  engine.dev.catalog('shop.buy');  engine.dev.catalog({ find: 'buy' })
   */
  catalog(id, o) { return this._tool('catalog')(id, o); }
  /** Counts for leak hunting (listeners, hooks, timers, statics, stream entries, jobs, geometries, textures, plus each module's counts hook): after entering and leaving levels they should not keep growing */
  counts() { return counts(this.e); }
  /** The names of the installed modules in the order their hooks run (who goes first when two modules hook the same stage) @type {string[]} */
  get moduleOrder() { return this.e._moduleOrder ?? []; }
  /**
   * Time module hooks (fixed + frame + afterRender): on by default in dev builds, off in production. profile(true) starts afresh, profile(false) stops;
   * profile() returns { moduleName: { ms, mean, p95 } } per frame over the last 300 frame-hook cycles: ms is the median (null when off); fixed hooks
   * count one fixed step per frame (the frame's dearest), so a slow frame's catch-up steps do not read as the module's cost. Only the
   * module's own hooks count, not engine.jobs / stream work it hands off. Without cross-origin isolation the browser rounds performance.now() to 0.1 ms
   * @param {boolean} [on]
   */
  profile(on) {
    const e = this.e;
    if (on !== undefined) { e._prof = on ? { cur: {}, step: {}, fix: {}, ring: {} } : null; return this; }
    const p = e._prof;
    if (!p) return null;
    const r = {};
    const r2 = v => Math.round(v * 100) / 100;
    for (const k in p.ring) {
      const a = p.ring[k].buf.subarray(0, p.ring[k].n);
      r[k] = { ms: r2(quantile(a, 0.5)), mean: r2(a.reduce((s, v) => s + v, 0) / a.length), p95: r2(quantile(a, 0.95)) };
    }
    return r;
  }
  /**
   * The one answer to "why is the page (not) advancing"; the dev bridge and the MCP tools copy it as-is.
   * state: 'loading' | 'title-frozen' (a freeze of kind 'title' is up, waiting for start) | 'halted' (the loop is stopped: a test, the bridge, a headless page)
   *   | 'frozen' (gameplay stopped by the owners in `owners`: a menu, the page, an error) | 'running';
   * owners: every halt and freeze owner, so closing one part's menu can be told from a player's;
   * blockedBy: what keeps the player's input from driving the game: each opaque input context ('ui-settings', 'ui-title', 'dialogue', 'cutscene'...),
   *   'error' (a gameplay error froze the game) and 'loading' (the loading screen blocks).
   * @returns {{ state: 'loading' | 'title-frozen' | 'halted' | 'frozen' | 'running', owners: string[], blockedBy: string[] }}
   */
  get runState() {
    const e = this.e, F = e.mod.get('freeze'), owners = [...e.mod.get('halt').names(), ...F.names()];
    const lv = e.loading?.view();
    const state = !e.ready || !lv?.done ? 'loading' : F.entries().some(d => d.value?.kind === 'title') ? 'title-frozen'
      : this.halted ? 'halted' : F.size() ? 'frozen' : 'running';
    const blockedBy = e.input.blockedBy();
    if (F.has('error')) blockedBy.push('error');
    if (lv?.blocked) blockedBy.push('loading');
    return { state, owners, blockedBy };
  }

  // ---------- stop and go ----------
  /**
   * Stop the real-time loop for a test or a tool: nothing advances and nothing is drawn until step(), so this is not how a game pauses (engine.time.freeze, flow 'paused').
   * owner names who stopped it (default 'game'; halt({ owner }) works too): the loop stays stopped until every owner has let go.
   * Returns a handle: remove() lets go for this owner.
   * @param {string | { owner?: string }} [owner]
   * @returns {{ owner: string, remove(): void }}
   * @example const h = engine.dev.halt('perf-test'); engine.dev.step(1); h.remove();
   */
  halt(owner) {
    const a = ownerArgs(owner);
    const held = this.e.mod.get('halt').take({ owner: a.owner, value: true });   // the stack's onChange sets this.halted (defineHoldStacks), same as engine.mod('halt')
    return { owner: a.owner, remove: () => held.remove() };   // this hold, not the name: a handle kept from an earlier one must not end a later one
  }
  /**
   * @internal The dev bridge and tests (engine._tools.resume): end owner's halt (the handle's remove() ends it too); with no halt held (a headless engine) it starts live running.
   * A call by a non-owner while others hold a halt is ignored with a dev warning (a halt that silently stays stops even rendering).
   * @param {string | { owner?: string }} [owner]
   */
  _unhalt(owner) {
    const e = this.e, { owner: o } = ownerArgs(owner);
    const P = e.mod.get('halt');
    if (P.size() && !P.has(o)) { warnOnce(coded('halt-owner', `ending the halt of '${o}': halted by ${P.names().map(n => `'${n}'`).join(', ')}, not by '${o}'. End a halt with the handle engine.dev.halt() returned (h.remove()), or the loop stays stopped`)); return this; }
    // with holders the stack's onChange restarts the loop; with none (headless start) this call starts it
    // an explicit resume (the bridge's threedog resume): live once no one holds a halt, also where releasing the last one gave back a headless page's stepped state
    const had = P.release(o);
    if (!P.size() && e.phase !== 'disposed' && (!had || this.halted)) { this.halted = false; e._loop(); }
    return this;
  }
  /**
   * Advance synchronously by seconds of real (fixed-step) time; channels and the calendar advance by their own scales (core/time/time.js): fixed hooks run at 60 Hz;
   * frame hooks run once per frameEvery fixed steps (default 2, i.e. 30 Hz, dt = 1/30),
   * so fast-forwarding 600 seconds runs only 18000 frame-hook calls with no rendering and finishes in seconds. Renders one frame at the end when
   * render is true.
   * Input is read as usual: set engine.input.autopilot = { x, y, speed } to make the player walk by itself.
   * Jobs ignore real time inside step and drain the queue each frame; stream's synchronous builds are attached before it returns (stream.ready and
   * handle built are correct immediately).
   * Note: step is synchronous unless the data world (engine.data) has an async step or the host is not ready to draw (host.drawReady): only then it returns
   * a Promise of the result, and the rest of the steps go on when it settles. Otherwise Promise continuations (the next timeline segment, await, async build)
   * resume only after step returns; split a long cutscene across several step calls.
   * seconds must be a finite number >= 0: step(0) advances nothing (no fixed step, no render), a negative or non-finite value throws; any positive
   * value runs at least one fixed step. While start() is still loading it runs frame hooks only (no game time passes until engine.phase is
   * 'ready'); in dev that, and a step during a session change nobody awaited, warns once.
   * Returns the result of describe() (null with { describe: false }, which callers that ignore it pass to skip the work).
   * @param {number} seconds @param {{ render?: boolean, frameEvery?: number, describe?: boolean }} [opts]
   */
  step(seconds, { render = true, frameEvery = 2, describe = true } = {}) {
    const e = this.e;
    if (e.phase === 'disposed') return null;            // nothing advances after dispose
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      throw codedError('step-seconds',
        `engine.dev.step(${String(seconds)}): seconds must be a finite number >= 0, e.g. engine.dev.step(0.5) (real seconds; 1 / 60 is one fixed step)`);
    if (seconds === 0) return describe ? e.describe() : null;   // 0 advances nothing (a tiny positive value still runs one fixed step)
    if (DEV && (e._inStart || e.session._busy)) warnOnce(coded('step-during-load', e._inStart ? STEP_START : STEP_SESSION), 'step-during-load');
    e._followBox();   // a viewport change while frozen / stepped: canvas, camera and UI root follow before this step reads them
    const n = Math.max(1, Math.round(seconds / STEP));
    e.time.stepBlend = 1;   // step() takes the state to the end of each step, so the latest state is what cameras read and what gets drawn
    let i = 0, since = 0;
    // After the last step: draw once (waits for the host when it is not ready to), present, answer. Each of the three may be a Promise, only on a host that needs it
    const finish = () => {
      if (e.phase === 'disposed') return null;
      if (render) {
        const wait = e.host.drawReady();
        if (wait) return wait.then(finish);
        safe(e, 'render', e._render, SOFT, e, STEP);
        e._runHooks('afterRender', STEP);
        e.host.present();
      }
      return describe ? e.describe() : null;   // describe: false for internal loops that ignore the result (describe() walks every module)
    };
    const frame = () => {   // one frame-hook cycle per frameEvery steps (and after the last)
      if (++since >= frameEvery || i === n) {
        try { e._frameHooks(since * STEP, true); } finally { e.input.endFrame(); }
        since = 0;
      }
    };
    const next = () => {
      while (i < n && e.phase !== 'disposed') {   // a hook may dispose the engine
        if (since === 0) e.host.poll();   // the host's events, once per frame-hook cycle
        const flight = e._fixedStep();
        i++;
        if (flight) return flight.then(() => { frame(); return next(); });   // an async data step: the rest of the steps go on when it ends
        frame();
      }
      return finish();
    };
    return next();
  }
  /**
   * The pixels of the canvas (no target) or of a render target, RGBA, row 0 = the top row and rows packed (width * 4 values) on WebGPU and WebGL2 alike.
   * Read the canvas in the same task as the draw: right after engine.dev.step(), no await in between (the copy is taken before this returns its promise).
   * A target comes back in its own type (Uint8Array, Uint16Array half floats, Float32Array); the canvas as 8-bit values.
   * @example engine.dev.step(1 / 60); const { width, data } = await engine.dev.pixels(); const red = data[(y * width + x) * 4];
   * @param {any} [target] a three.js RenderTarget; omitted or null: the canvas
   * @param {{ x?: number, y?: number, width?: number, height?: number, layer?: number }} [region] x, y from the top left; default all of it
   * @returns {Promise<{ width: number, height: number, data: any }>}
   * @task Picture views, overrides, watch a value
   * @recipe 26-judge-picture.md §"How to judge"
   */
  pixels(target, region) { return readPixels(this.e.renderer, target ?? null, region); }
  /** A camera pose for a picture: { position, target?, fov? } puts the camera there and keeps it there (a shot camera of priority 1000 in engine.cameras) until the handle's remove(), so the camera that was live gets the view back @param {{ position: number[], target?: number[], fov?: number }} pose @returns {{ remove(): void }} */
  pose(pose) { return this.e._pose.show(pose); }

  // ---------- verify ----------
  /**
   * Is skipping time the same as living through it? Saves the state, runs engine.time.skip({ seconds }), saves it again, rewinds to the first state, steps the same
   * span in fixed steps (engine.dev.step, no rendering) and compares the two end states. The world is left at the stepped state, so call it on a scratch playthrough
   * or a test, not in the middle of a real one. A diff usually means a module that keeps its own time lacks (or has a wrong) skip hook.
   * Refuses (failure: { ok: false, code: 'frozen' | 'rate0', facts, nextActions, diffs }) while gameplay is frozen, or the calendar is stopped.
   * @param {number} seconds calendar seconds, > 0
   * @param {{ ignore?: string[] }} [opts] ignore: state paths (or their prefix, e.g. 'random') not to compare
   * @returns {Promise<{ ok: boolean, code?: string, diffs: { path: string, a: any, b: any }[] }>} a = after skip, b = after stepping
   * @example const r = await engine.dev.checkSkip(600); if (!r.ok) console.log(r.diffs);
   */
  checkSkip(seconds, opts) { return checkSkip(this.e, seconds, opts); }
  /**
   * Does save -> load give the same state back? Collects the state, applies it as a load and compares with a second collect (nothing is written to the browser).
   * A diff names a save part whose load() does not restore what its save() wrote.
   * @param {{ ignore?: string[] }} [opts] ignore: state paths (or their prefix) not to compare
   * @returns {Promise<{ ok: boolean, diffs: { path: string, a: any, b: any }[] }>} a = before the load, b = after
   * @example const r = await engine.dev.checkSave(); if (!r.ok) console.log(r.diffs);
   */
  checkSave(opts) { return checkSave(this.e, opts); }

  /**
   * Diagnostic view: 'albedo' | 'lighting' | 'shadow' | 'normals' to look at one part of the render, 'overdraw' (bright = many layers on a pixel),
   * 'shaderCost' (materials green -> red by compiled program cost, approximate), 'off' to restore; modules add their own (triggers: 'triggers' draws
   * the trigger zones); an unknown mode warns and lists every mode there is. Temporary and owner-scoped; never saved
   * (describe().render says which view is active, so it is not mistaken for the real picture). While one owner's view is on, another owner can neither switch it
   * nor turn it off without force: true; engine.dev.clear(owner) turns that owner's view off too. With no mode it only reports the active one.
   * @example engine.dev.viewMode('normals');   // look at the screenshot, then engine.dev.viewMode('off')
   * @param {'albedo' | 'lighting' | 'shadow' | 'normals' | 'overdraw' | 'shaderCost' | 'off' | string} [mode] @param {{ owner?: string, force?: boolean }} [opts]
   * @returns {{ mode: string, owner: string | null, what?: string, note?: string }}
   * @task Picture views, overrides, watch a value
   * @recipe 26-judge-picture.md §"How to judge"
   */
  viewMode(mode, opts) { return mode === undefined ? this._view.state() : this._view.set(mode, opts); }
  /**
   * Add a view mode for engine.dev.viewMode (a module's overlay: zones, paths, volumes). apply(scene) draws it and returns the undo; it may run again
   * when the debug chain re-applies, so it builds from scratch each time. Returns { remove() }.
   * @example engine.dev.defineViewMode('paths', { what: 'patrol paths as lines', apply: scene => { scene.add(g); return () => scene.remove(g); } });
   * @param {string} name @param {{ what: string, apply: (scene: import('three/webgpu').Scene) => () => void }} def
   * @returns {{ remove(): void }}
   * @task Picture views, overrides, watch a value
   * @recipe 26-judge-picture.md §"How to judge"
   */
  defineViewMode(name, def) { return this._view.define(name, def); }
  /**
   * Every mode engine.dev.viewMode accepts now (built-in and module-added) @returns {string[]}
   * @task Picture views, overrides, watch a value
   * @recipe 26-judge-picture.md §"How to judge"
   * @internal
   */
  viewModes() { return this._view.modes(); }
  /**
   * Asset hot swap: register the asset packs again (the new module of an edited assets.js) and build what changed (a new generator function,
   * url or params schema); every live copy swaps geometry and material in place, the page, player, clock and world state stay. The vite preset
   * calls it when an art module imported by the game's assets.js is saved; returns what was swapped (also in describe().assetSwaps).
   * @example import packs from '../assets.js'; if (import.meta.hot) import.meta.hot.accept('./assets.js', m => engine.dev.reloadAssets(m.default));
   * @param {any} packs @returns {Promise<{ why: string, names: string[], copies: Record<string, number>, ms: number, partsChanged?: string[] }>}
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   */
  reloadAssets(packs) { return reloadAssets(this.e, packs); }
  /**
   * Watch one value the engine does not watch by default, on the dev server: who writes it (file:line, frame) goes into engine.explain({ value: name }), and two writers fighting
   * over it give a one-line hint. It observes; every write goes through. In a release build it does nothing: watching is false.
   * Only watched values are seen, and a write that leaves the value unchanged is not: a value that shows no conflict may still have one.
   * @example engine.dev.watch('boss.hp', boss, 'hp'); engine.dev.watch('player.pos', player, 'position');
   * @param {string} name what explain and describe('picture').picture.writers call it; a name already in use is refused (watching false)
   * @param {any} object the object, or a Color, Vector or rotation itself
   * @param {string} [key] a plain property; a Color, Vector or rotation held there is watched inside. A property behind a class accessor cannot be hooked (watching false)
   * @returns {{ watching: boolean, remove(): void }} remove() forgets the name; the accessor stays until reload and passes values through
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   */
  watch(name, object, key) { return this.e._picture?.watchNamed(name, object, key) ?? { watching: false, remove() {} }; }

  /**
   * Change how an object looks for diagnosis, owned by `owner`. Returns { remove() }. Never saved, never part of the game state; listed in
   * describe().scene.overrides while active. A thing id is remembered as the id: when that thing is removed, or a load replaces it, the override is dropped.
   * Any three.js value: override(owner, object, key, value) writes object[key] and keeps it there every frame, above picture code that writes it in
   * onRender, so "show me this with exposure 3" holds; remove() puts the old value back.
   * @param {string} owner who sets it (a tool or session name); engine.dev.clear(owner) removes all of that owner's overrides
   * @param {any} target a thing id (engine.thing), an object name or any Object3D; with a key, any three.js object (renderer, scene, a light, a material) is that part's set() values, written on its debug layer above every game owner
   * @param {string | { visible?: boolean, material?: 'flat' | 'wire', apply?: (obj: any) => (() => void) | void }} patch flat = unlit base colour, wire = wireframe, apply = your own change (return its undo); a string: the property to write
   * @param {any} [value] with a property name: its value, of the type the property holds (null works: scene.fog off)
   * @example const h = engine.dev.override('ai-session', 'windmill', { material: 'flat' }); h.remove();   // or engine.dev.clear('ai-session')
   * @example engine.dev.override('ai-session', engine.renderer, 'toneMappingExposure', 3);
   * engine.dev.override('ai-session', engine.scene, 'fog', null);   // the same picture with no fog
   * @returns {{ remove(): void }}
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   */
  override(owner, target, patch, value) {
    if (!owner || typeof owner !== 'string') throw codedError('debug-override', "engine.dev.override(owner, target, patch): owner is a non-empty string naming who sets it, e.g. 'ai-session', so engine.dev.clear(owner) can remove it");
    if (typeof patch === 'string') return this._value(owner, target, patch, value);
    if (!patch || typeof patch !== 'object') throw codedError('debug-override', `engine.dev.override(owner, target, patch): patch is a field name with a value, or { ${KEYS.join(', ')} }; got ${patch}`);
    for (const k of Object.keys(patch)) if (!KEYS.includes(k)) throw codedError('debug-override', `engine.dev.override: unknown field '${k}'. Fields: ${KEYS.join(', ')}, e.g. { visible: false } or { material: 'flat' }`);
    if (patch.material !== undefined && !MATERIALS.includes(patch.material)) throw codedError('debug-override', `engine.dev.override: material must be ${MATERIALS.map(m => `'${m}'`).join(' or ')} (unlit base colour / wireframe), got ${JSON.stringify(patch.material)}`);
    const byId = typeof target === 'string';
    const obj = /** @type {any} */ (target)?.isObject3D ? target : this.e.thing(target).object;
    const id = byId ? target : this.e._things.entryOf(obj)?.[0].id ?? (obj.name || obj.type);
    return this._add({ owner, id, byId, obj, patch: { ...patch }, undo: null });
  }
  /**
   * Remove every override of one owner (nothing else), and its view; returns how many were removed
   * @param {string} owner
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   */
  clear(owner) {
    const mine = this._l.filter(o => o.owner === owner && !o.view);
    if (mine.length) this._rebuild(() => { this._l = this._l.filter(o => !mine.includes(o)); });
    const view = this._view.releaseOwner(owner) ? 1 : 0;
    return mine.length + view;
  }
  /**
   * Active overrides as plain data (describe().scene.overrides)
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   */
  overrides() {
    this._prune();
    return this._l.filter(o => !o.view).map(o => ({ owner: o.owner, target: o.id, ...patchInfo(o.patch) }));
  }
  /** @internal One three.js value on the chain: written now and again before each draw, so picture code that writes it per frame does not end the diagnosis */
  _value(owner, obj, key, value) {
    const say = why => codedError('debug-override', `engine.dev.override(owner, object, key, value): ${why}`);
    if (obj === null || typeof obj !== 'object') throw say(`object is the three.js object itself (engine.renderer, engine.scene, a light, a material), got ${JSON.stringify(obj)}`);
    const label = obj === this.e.renderer ? 'renderer' : obj.type ?? 'object';   // a class name is minified in a built page
    if (!(key in obj)) throw say(`${label} has no property '${key}'`);
    const now = obj[key];
    if (now != null && value != null && typeof now !== typeof value) throw say(`'${key}' holds a ${typeof now}, got ${typeof value}${now.isColor ? ': pass a THREE.Color' : ''}`);
    if (value === undefined) throw say(`give the value for '${key}' (null to clear it)`);
    const apply = o => {
      // allowed: a diagnostic is no game write, so the engine keeps driving an owned value (camera.far, tone) once the override ends
      // put is the exemption's owner: one per override, so two overrides of one key on two objects do not end each other's
      // The diagnostic wins while it is on, so a game write meanwhile is overwritten before the next draw. `was` is therefore the game's LATEST value, not the one at the
      // start: whatever stands there that is not ours is a game write, read before each re-write and once more at the end, and that is what comes back
      // One record per object and key, shared by every override on it: the game's value under the whole stack, and the values the stack writes (so one override does not take
      // another's value for a game write). Only the last release puts the game's value back; an earlier one shows the override that is left
      let rec = this._held.get(o)?.get(key);
      if (!rec) { rec = { was: o[key], vals: [] }; if (!this._held.has(o)) this._held.set(o, new Map()); this._held.get(o).set(key, rec); }
      const put = () => { o[key] = value; }, seen = () => { if (!rec.vals.includes(o[key])) rec.was = o[key]; };
      seen();   // a game write since the last frame (before this override joins the stack) is the game's value too
      rec.vals.push(value);
      allowOwned(put, [o]);
      put();
      const h = this.e.onRender(() => { seen(); put(); });
      return () => {
        h.remove(); seen();
        rec.vals.splice(rec.vals.indexOf(value), 1);
        if (rec.vals.length) o[key] = rec.vals[rec.vals.length - 1];
        else { o[key] = rec.was; this._held.get(o)?.delete(key); }
        allowOwned(put, false);
      };
    };
    return this._add({ owner, id: `${label}.${key}`, byId: false, obj, patch: { key, value: plain(value), apply }, undo: null });
  }
  /**
   * Active overrides on one object, for engine.explain({ thing: id })
   * @task Picture views, overrides, watch a value
   * @recipe 21-picture-code.md §"Who writes it"
   * @internal
   */
  overridesOn(obj) { this._prune(); return this._l.filter(o => o.obj === obj && !o.view).map(o => ({ owner: o.owner, ...patchInfo(o.patch) })); }
  /** @internal Undo everything, drop / restore what the views put back, re-apply (the engine calls it on dispose) */
  _dispose() { this._rebuild(() => { this._l = []; }); this._view.active = null; }

  /** @internal Add one entry at the end of the chain: applied all-or-nothing, pushed only once it applied */
  _add(o) {
    this._apply(o);   // throws with nothing left changed (see _apply)
    this._l.push(o);
    return { remove: () => this._drop(o) };
  }
  /** @internal */
  _drop(o) { if (this._l.includes(o)) this._rebuild(() => { this._l = this._l.filter(x => x !== o); }); }
  /** @internal Undo the whole chain newest first, change the list, re-apply in order: no entry ever restores a value another entry set after it */
  _rebuild(change) {
    for (const x of [...this._l].reverse()) { try { x.undo?.(); } catch (err) { reportError(this.e, err, `undo of debug override ${x.id ?? x.owner}`, { soft: true }); } x.undo = null; }
    change();
    const keep = [];
    for (const x of this._l) { try { this._apply(x); keep.push(x); } catch { /* an apply that throws now (its object was disposed) is dropped */ } }
    this._l = keep;
    this._freeStands();
  }
  /** @internal Dispose the stand-ins no active entry puts on a mesh any more (the next use makes a new one), so a closed diagnostic leaves no compiled program behind */
  _freeStands() {
    const live = new Set();
    for (const x of this._l) if (x.patch?.material) for (const m of meshes(x.obj)) for (const s of [].concat(m.material)) live.add(s);
    for (const [s, [orig, kind]] of this._made) if (!live.has(s)) { s.dispose(); this._made.delete(s); delete this._stands.get(orig)?.[kind]; }
  }
  /** @internal Drop overrides set by thing id whose thing is gone: removed (detached from the scene) or the id now names another object (a load rebuilt it) */
  _prune() {
    const live = id => this.e._things?.live?.(id);
    const gone = this._l.filter(o => o.byId && (!inScene(o.obj, this.e.scene) || (live(o.id) ?? o.obj) !== o.obj));
    if (gone.length) this._rebuild(() => { this._l = this._l.filter(o => !gone.includes(o)); });
  }
  /** @internal Apply one entry; when a step throws, the steps already done are undone before the error goes on (all-or-nothing) */
  _apply(o) {
    const { patch, obj } = o, undos = [];
    const undo = () => { for (const u of undos.reverse()) u(); };
    try {
      // each undo puts back only what is still ours: a swap the game made meanwhile (a hit flash, a model change) stays
      if (patch.visible !== undefined) { const was = obj.visible; obj.visible = patch.visible; undos.push(() => { if (obj.visible === patch.visible) obj.visible = was; }); }
      if (patch.material) {
        for (const m of meshes(obj)) {
          const was = m.material;
          if (!was) continue;
          m.material = Array.isArray(was) ? was.map(x => this._stand(x, patch.material, patch.colorOf)) : this._stand(was, patch.material, patch.colorOf);
          const put = m.material;
          undos.push(() => { if (m.material === put) m.material = was; });
        }
      }
      if (patch.apply) { const u = patch.apply(obj); if (typeof u === 'function') undos.push(u); }
    } catch (err) { undo(); throw err; }
    o.undo = undo;
  }
  /** @internal One cached unlit stand-in per material and kind. Beside the material, not on its userData: the stand-in points back (_dbgOf), and cloning a material
   *  writes userData through JSON, which threw on the circle for the rest of the session */
  _stand(m, kind, colorOf) {
    if (m.userData._dbgOf) m = m.userData._dbgOf;   // already a stand-in (a view under an override): derive from the original, never stack copies
    let cache = this._stands.get(m);
    if (!cache) this._stands.set(m, cache = {});
    if (cache[kind]) { if (colorOf) cache[kind].color.setHex(colorOf(m)); return cache[kind]; }
    // a plain material on purpose: a diagnostic stand-in must not depend on the style it is diagnosing (rule 1 allows dev-only debug overlays)
    // on WebGPURenderer a MeshBasicNodeMaterial carrying the material's shape nodes (a NodeMaterial's own, or a patched material's tsl chain): a
    // plain stand-in would drop positionNode / vertexNode, so swaying trees froze and TSL-displaced meshes changed shape in the very view meant to
    // show them; colorNode is its base color (not for cost)
    const Node = MeshBasicNodeMaterial;
    const s = new Node({ color: colorOf ? colorOf(m) : m.color ?? 0xffffff, map: colorOf ? null : m.map ?? null, alphaMap: m.alphaMap ?? null, vertexColors: !!m.vertexColors,
      transparent: !!m.transparent, opacity: m.opacity ?? 1, side: m.side, alphaTest: m.alphaTest ?? 0, wireframe: kind === 'wire', fog: false });
    s.positionNode = m.positionNode ?? null; s.vertexNode = m.vertexNode ?? null; s.opacityNode = m.opacityNode ?? null; s.alphaTestNode = m.alphaTestNode ?? null; if (!colorOf) s.colorNode = m.colorNode ?? null;
    s.name = `debug:${kind}:${m.name || ''}`; s.userData._dbgOf = m;
    this._made.set(s, [m, kind]);
    return cache[kind] = s;
  }
}

/** True while obj hangs under the scene (a removed thing is detached) */
function inScene(obj, scene) { return !scene || isUnder(obj, scene); }
