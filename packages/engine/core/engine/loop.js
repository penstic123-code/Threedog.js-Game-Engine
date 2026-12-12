// Main loop (part of Engine, mixed into Engine.prototype): fixed step + per-frame hooks + render, adaptive resolution. The deterministic step() and the hook timing
// profile() are engine.dev's (core/inspect/dev.js); the hook timing rings (closeProfFrame) stay here, next to the hooks they time.
//
// Hook errors: onFixed / onFrame callbacks and module fixed / frame / afterRender hooks each run in try/catch and are handled by error tier (errors.js):
// picture / ui modules are disabled, errors elsewhere freeze gameplay in dev / tests and are recorded in engine.dev.error, core steps such as render
// report only once; input.endFrame() sits in finally so "just pressed" always clears.
//
// What freezing (engine.time.freeze) stops: the whole fixed step is skipped (onFixed, module fixed, tick and every time view but ambient stop);
// frame hooks, stream / jobs and render keep going (the picture and UI stay usable). So gameplay logic (movement, timers, quest checks, cutscene
// waits) belongs in fixed,
// or must check engine.time.frozen first inside frame.
//
// The host (core/engine/browserHost.js, types EngineHost) supplies five actions around this loop: frames.request (the clock), poll (events, once per frame
// cycle), drawReady (a Promise while the host cannot draw yet: that frame is not drawn, fixed steps and frame hooks still run), render and present (after the
// afterRender hooks). The browser answers poll / present with nothing and drawReady with null. A step of the data world (engine.data) may be a Promise:
// then the frame's draw half waits for it (_tickInFlight), see _fixedStep and _loop.
//
// Determinism: in engine.dev.step() and headless loading frames, jobs ignore the real-time budget and drain the queue (see Jobs.js),
// and stream's synchronous builds are attached to the scene before step returns: same input and same seed (engine.random) give the same result.
import { reportError } from '../base/errors.js';
import { DEV, fmt, syncOnly } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { watchLights } from '../inspect/lightWatch.js';
import { watchGeometries } from '../inspect/geometryWatch.js';
import { watchStatic } from '../inspect/staticWatch.js';
import { STEP } from '../time/time.js';   // fixed step length: 60 per second
import { adapt } from '../scene/adaptive.js';
import { advanceUiClock } from '../time/uiClock.js';
import { resetStats, programCount, advanceFrame, freshFrame, holdRenderer, releaseRenderer } from '../../render/backend.js';
import { engineDraws } from '../../render/ownFrame.js';
import { writeDaylight } from '../../render/daylight.js';
import { advancePhases } from '../../render/effects.js';
import { unsettled } from './headlessLoad.js';
// Most real time one frame may turn into fixed steps (6 steps). A longer hitch slows the game for that frame
// instead of replaying it in a burst (no spiral of death, no jump after a stall).
const MAX_CATCHUP = 0.1;
// Module hook timing keeps each module's ms of the last PROF_FRAMES frame-hook cycles: median (steady cost, what budgets judge), mean (what a
// benchmark run averages) and p95 (spikes). 300 cycles = 5 s live, 10 s of step(), enough for the benchmark pages; each ring is allocated once
// per module and read on demand, so the sort costs nothing per frame
const PROF_FRAMES = 300;
/** Timing judges play, not start-up: the first frame after ready at which loading is done and nothing is unsettled (modules' isReady, the stream's
 * queued builds: the same answer start() and the tools' waits use) clears the module timing ring and the frame-time window, once. Start-up chunk
 * builds would otherwise sit in the median window and read as spikes; a chunk built while walking later still counts */
function startPlayTiming(e) {
  if (!e.ready || !e.loading.view().done || unsettled(e).length) return;
  e._playTiming = true;
  if (e._prof) e.dev.profile(true);
  e.dev.budget._clearFrames();
}
/** Close one frame-hook cycle of module timing: each module's ms of the cycle goes into its ring (0 for a module whose hooks did not run).
 *  Each ring counts its own samples: a module first timed late (a level's module, a late use()) is judged on its cycles only, not on zeros for
 *  the cycles before it existed.
 *  Fixed hooks count one step: the cycle's dearest step (_runHooks keeps it). Why: a slow frame runs several catch-up steps and step() runs
 *  frameEvery per cycle, so the summed ms grew with the frame rate, not with the module: the open-world physics read median 0.7 / p95 3.9 ms
 *  ("spiky: rigid") on a slow software-rendered page while one step cost about 0.2 ms. The dearest, not the average: a step that itself spikes
 *  (a chunk's collider built) still shows in full */
function closeProfFrame(p) {
  for (const k in p.fix) { p.cur[k] = (p.cur[k] || 0) + p.fix[k]; p.fix[k] = 0; }
  for (const k in p.cur) if (!p.ring[k]) p.ring[k] = { buf: new Float32Array(PROF_FRAMES), i: 0, n: 0 };
  for (const k in p.ring) {
    const r = p.ring[k];
    r.buf[r.i] = p.cur[k] || 0; p.cur[k] = 0;
    r.i = (r.i + 1) % PROF_FRAMES;
    if (r.n < PROF_FRAMES) r.n++;
  }
}
// Most milliseconds one frame spends on catch-up steps (two steps' worth of real time, one 30 fps frame). Why a time budget on top of the
// step cap: after a hitch in a heavy scene, 6 steps of 13 ms made a 77 ms fixed phase, so the next frame was long too and caught up again
// (a hitch cascade). Judged by the step just measured, so cheap steps still catch up all 6; the time left over is dropped (a brief slow-down)
const CATCHUP_MS = STEP * 2000;
// Dev message (console): which hook failed
const STRINGS = {
  onFixed: 'onFixed callback', onFrame: 'onFrame callback', animate: 'animator update', onBeforeDraw: 'onBeforeDraw callback', onRender: 'onRender callback', clock: 'clock timer', afterStep: 'end-of-step callback', render: 'render',
  hook: '{kind} hook of module {name}', data: 'data world step', frame: 'frame after an async data step',
};

export const SOFT = { soft: true };   // core steps (render, stream): report once only
/** Call a hook fn.call(self, a, b); errors go to reportError for tiering.
 *  opts: { module } the failing module / SOFT / null (game callback, counts as gameplay).
 *  Takes no ...args and needs no caller closure: the main loop calls this many times a frame, so it must not allocate each time. */
export function safe(engine, key, fn, opts, self, a, b) {
  try { syncOnly(fn.call(self, a, b), opts?.module ? `${key} of module ${opts.module}` : key); } catch (err) { reportError(engine, err, key, opts ?? undefined); }
}
/**
 * One engine.onRender hook. What a hook borrows to draw (the target, viewport, scissor, autoClear, scene.overrideMaterial, camera.layers) it gives back on its last lines, which a
 * throw skips, and the engine's frame then draws into an 8-pixel corner or in one flat material from there on. So a hook that throws has them put back (every field
 * render/backend.js holdRenderer lists, scene and camera included). One that returns
 * is taken at its word: what it left is the game's choice.
 */
function drawHook(f, ctx) {
  const held = holdRenderer(ctx.renderer, { scene: ctx.scene, camera: ctx.camera });
  let threw = true;
  try { syncOnly(f(ctx), STRINGS.onRender); threw = false; } finally { releaseRenderer(held, threw); }
}
/** Run one game callback list. remove() replaces the list, so a hook an earlier one removed in this pass (or a dispose) is skipped: it may sit on what its remover just tore down */
function runList(e, name, key, a) {
  const list = e[name];
  for (const f of list) if (live(e, name, list, f)) safe(e, key, f, null, undefined, a);
}
/** Whether f still belongs to holder[name]: the list was replaced (remove, dispose) and f is not in the new one = skip it. Shared by runList and the engine.onRender passes */
const live = (holder, name, list, f) => holder[name] === list || holder[name].includes(f);

/** The one context object the draw hooks (_beforeDraw, _lateDraw, onRender) receive: made once, refilled each frame. Shared with the native frame loop, which draws without _render */
function drawContext(e, renderer, dt) {
  const c = (e._renderCtx ??= { renderer, scene: e.scene, camera: e.camera, dt });
  c.renderer = renderer; c.scene = e.scene; c.camera = e.camera; c.dt = dt;
  return c;
}

/** Run one draw-hook list (e._beforeDraw or e._lateDraw) with ctx; a hook removed by an earlier one in the same pass is skipped. Shared with the native frame loop */
function runDrawList(e, name, list, ctx) {
  for (const f of list) if (live(e, name, list, f)) safe(e, STRINGS.onBeforeDraw, f, null, undefined, ctx);
}

// The first frame drawn after ready ends the first-frame measure (engine.dev.startup.firstFrameMs, startup.js); one compare per frame after that
function firstFrame(e, at) {
  const s = e.dev.startup;
  e._readyAt = null;
  if (s) { s.phases.draw = Math.round(at - (s.phases.script + s.phases.construct + s.phases.setup + s.phases.init + s.phases.preload + s.phases.world + s.phases.compile)); s.firstFrameMs = Math.round(at); s.programs.firstFrame = programCount(e.renderer); }
}

export const loopMethods = {
  /**
   * One fixed step. Returns undefined when it finished, or a Promise (also kept in engine._tickInFlight) when the data world's step is async: the rest of the step
   * (onFixed 'late', the clock's end of step, input.endFixed) runs when it settles, and that Promise never rejects (a failed data step is reported, the step
   * still ends). Whoever steps next waits for it: the real loop (_loop), dev.step, StateReplace (stateReplace.js _beforeAccess).
   * @returns {Promise<void> | undefined}
   */
  _fixedStep() {
    // No game time while start() loads (engine.phase): loading takes as long as the machine needs, so a step during it would make the opening
    // tick and clock depend on machine speed. step() during loading (headless scenario settling) still runs frame
    // hooks. An engine never started ('constructed': no loop, nothing loading) steps by hand only, for tests and tools that need no world
    if (this._inStart) return undefined;
    // input snapshot for this step: keys read in fixed depend only on the step count, not on how many steps a frame ran
    this.input.beginFixed();
    let flight = null;
    try {
      // gameplay frozen: no clock moves, no channel, no mod({ for }) timer (frame hooks and render continue). uTime is the ambient clock (wind, water,
      // clouds): it keeps moving behind a pause menu, the common expectation, unless a freezer asked freeze(owner, { still: true })
      if (this.time.frozen) { this.time._frozenStep(!this.time.still); return undefined; }
      this.time._beginStep();                  // the one counter (core/time/time.js): this step's commits, ops and input records carry the new tick
      this._played = true;                     // a step that really ran: what ends "start-up code" for the session scope (the one place this is written)
      this._inFixed = true;                    // ops log phase 'fixed' and the dev guard lets gameplay writes through
      // due background results first, so this step's gameplay sees them; an engine stepped by hand before start() applies none (start() rebases them)
      if (this.ready) this._commits.tick(this.time.tick);
      runList(this, '_fixed', STRINGS.onFixed, STEP);
      this._runHooks('fixed', STEP);
      flight = this._dataStep();
      if (flight) return flight;               // the flight's tail ends the step (finally below must not)
      this._fixedTail(true);
    } finally { if (!flight) { this._inFixed = false; this.input.endFixed(); } }
    return undefined;
  },
  /** After the module fixed hooks: onFixed({ phase: 'late' }) reads this step's result (late false: the data step failed, so there is none), then the clock's end of step */
  _fixedTail(late) {
    if (late) runList(this, '_fixedLate', STRINGS.onFixed, STEP);
    safe(this, STRINGS.clock, this.time._endStep, null, this.time);   // ambient, channel and calendar seconds; timed mods end; timers fire
    if (this._afterFixed.length) for (const f of this._afterFixed.splice(0)) safe(this, STRINGS.afterStep, f, null);   // the step is whole now: what asked for a moment between steps (a stepped save)
  },
  /** One step of the data world (engine.data, null on the browser). Sync: undefined. Async: the Promise of the step's tail, already in _tickInFlight @returns {Promise<void> | undefined} */
  _dataStep() {
    const data = this.data;
    if (!data) return undefined;
    let p;
    try { p = data.step(STEP); } catch (err) { reportError(this, err, STRINGS.data); return undefined; }   // a throwing sync step is a step that failed: reported, the step goes on
    if (!p || typeof p.then !== 'function') return undefined;
    const end = late => { try { if (this.phase !== 'disposed') this._fixedTail(late); } finally { this._inFixed = false; this.input.endFixed(); } };
    const tracked = p.then(() => end(true), err => { reportError(this, err, STRINGS.data); end(false); })
      .finally(() => { if (this._tickInFlight === tracked) this._tickInFlight = null; });
    return this._tickInFlight = tracked;
  },
  /** @internal The loop and the dev tools. Per frame: onFrame callbacks, module frame, stream, jobs. With deterministic true (step, headless loading) jobs ignore real time. */
  _frameHooks(dt, deterministic = false) {
    if (this.phase === 'disposed') return;   // a fixed step of this frame disposed the engine (step() checks the same)
    // one profile frame = one frame-hook cycle (the real loop: one per rendered frame; step(): one per frameEvery fixed steps). Counting rendered frames
    // instead made step(render: false) divide by zero frames and report the whole run's milliseconds as one frame's
    if (this._prof) closeProfFrame(this._prof);
    this._picture?.frameStart();
    this.rays.fresh = -1;   // frames advance while time is frozen (tick stays): the next ray re-reads the statics' matrices
    advanceUiClock(this, dt);   // headless pages: UI display timers run on the stepped time (core/time/uiClock.js)
    writeDaylight(this);   // before the hooks: an onFrame reads this frame's signal
    advancePhases(this);   // wind / cloud / wave phases follow the ambient time shown this frame (render/effects.js)
    // before the onFrame callbacks, not only the module hooks: work a system paces by real time reads it, and engine systems register through onFrame too
    // (render/gi.js bakes by a per-frame ms budget; a stepped frame must finish its batch, or a stepped page waits one frame per capture chunk)
    this.jobs.stepping = deterministic;
    try {
      runList(this, '_frame', STRINGS.onFrame, dt);
      // after every onFrame, whoever registered first: an anim.sync / go / set made this frame shows this frame. Before the module frame hooks, which read the pose
      runList(this, '_animate', STRINGS.animate, dt);
      this.cameras._frame(dt);   // before the module frame hooks: what reads the camera this frame (prompts, markers, culling) sees the live camera's pose
      this._runHooks('frame', dt);
      safe(this, 'stream.update', this.stream._update, SOFT, this.stream);
      this.jobs.run({ deterministic });
    } finally { this.jobs.stepping = false; }   // true only inside a stepped frame: left on, the first fixed steps after step() ended (a save asked there) would still read it
    safe(this, 'stream.settle', this.stream._settle, SOFT, this.stream);   // after every loader ran: readiness of stream sources
    safe(this, 'batching.update', this.gfx.batching.update, SOFT, this.gfx.batching);   // last before rendering: picks up everything built this frame
    safe(this, 'audio.tick', this.audio._tick, SOFT, this.audio, dt);   // positional sounds follow their objects (returns at once when there are none)
    // every 30th cycle: loading.view() and unsettled() build arrays, and a game that never settles would pay that every frame
    if (!this._playTiming && (this._settleTick = ((this._settleTick ?? 0) + 1) % 30) === 1) startPlayTiming(this);
  },
  /** @internal The loop and the dev tools: one whole engine frame (onRender hooks, own-frame yielding, per-frame bookkeeping). engine.gfx.renderOnce stays the public draw: photo mode needs its picture even from a game that owns the frame, and a game may call it inside a hook.
   *  @param {number} dt @param {boolean} [hooks] false: draw without the game's onRender hooks (the picture check's probe renders: picture code
   *  run there wrote back the light it had just turned off) */
  _render(dt, hooks = true) {
    const r = this.renderer;
    resetStats(r);
    advanceFrame(r);   // the frame's node frame starts here: a before hook that draws into its own target, and every node that updates once per frame, see this frame's id, not the last one's
    this._gameLights?.frame();   // plain PointLight / SpotLight at intensity 0 stop redrawing their shadow map (gameLights.js)
    writeDaylight(this);   // again: a time jump in onFrame / a module's frame hook after the first write must reach uDaylight / uTimeOfDay in the frame that draws it, with uSunDir
    const t0 = performance.now();   // measure
    const gpu = this.view.adaptive.on ? this._gpu : null;   // GPU time feeds adaptive resolution only; no queries while it is off
    gpu?.begin();
    // engine.onRender: camera and batching are final here. 'before' may render into its own targets (counted in renderer.info and the render phase)
    const before = hooks ? this._onRender.before : [], after = hooks ? this._onRender.after : [];
    const beforeDraw = this._beforeDraw?.length ? this._beforeDraw : null;   // the engine's own pre-draw work (swarm matrices, occlusion): every drawn frame, the picture check's too; hooks false skips only the game's
    const lateDraw = hooks && this._lateDraw?.length ? this._lateDraw : null;
    const ctx = beforeDraw || lateDraw || before.length || after.length ? drawContext(this, r, dt) : null;
    // the game drew the canvas itself since the last engine frame (own composer / render loop): it holds the frame, the engine yields (render/ownFrame.js)
    const draws = engineDraws(this), own = this._ownFrame;
    if (own) own.inside++;
    this._poses.draw();   // moving things draw between the last two fixed steps (stepPoses.js); undone below, gameplay never sees it
    try {
      if (beforeDraw) runDrawList(this, '_beforeDraw', beforeDraw, ctx);
      for (const f of before) { if (!live(this._onRender, 'before', before, f)) continue; safe(this, STRINGS.onRender, drawHook, null, undefined, f, ctx); r.setRenderTarget(null); }
      if (lateDraw) runDrawList(this, '_lateDraw', lateDraw, ctx);
      this.gfx.shadows._frame();   // a game light's cascades, after 'before': picture code aims its light there, and the placement must be what is drawn (render/shadows.js)
      this._checkBackendAdds();   // WebGPU route: a WebGL-only material added since the last frame is named, not drawn blank (startup.js)
      freshFrame(r);   // WebGPU: a renderOnce() or probe draw earlier in this frame must not share its node frame with this scene pass (a no-op when nothing drew since advanceFrame)
      if (this._picture) this._picture.drawing = true;
      if (draws) { this.gfx.batching.skip(); try { this.host.render(this, dt, null); } finally { this.gfx.batching.unskip(); } }
      if (this._picture) this._picture.drawing = false;
      for (const f of after) if (live(this._onRender, 'after', after, f)) safe(this, STRINGS.onRender, drawHook, null, undefined, f, ctx);
    } finally { this._poses.undraw(); if (own) own.inside--; this._picture?.frameEnd(); }
    gpu?.end();
    this._gpu?.computeFrame();   // compute passes by name: a cheap poll every 4 frames, nothing when the renderer has no timestamps
    // frames that first draw new objects pay their GPU upload here (Budget.js ApplyCost); a frame that compiled shaders is not judged by adaptive resolution
    this._compiled = this.dev.budget.cost.rendered(performance.now() - t0, programCount(r) ?? -1, t0 / 1000);   // measure
    if (DEV && this.ready && !this._probing) {
      watchLights(this);   // dev: a light added / removed mid-play compiled new shaders (one long frame): say so (lightWatch.js)
      watchGeometries(this, dt);   // dev: geometries piling up that nothing in the scene uses (geometryWatch.js)
      watchStatic(this);   // dev: static content written directly instead of through its handle does not move: say so (staticWatch.js)
    }
    this._records?.step(dt);   // WebGPU: free the records of meshes that left the scene, a slice per frame (render/recordSweep.js)
  },
  _runHooks(kind, dt) {
    const p = this._prof;
    const was = this._curModule, list = this._hooks[kind];
    for (const h of list) {
      if (this._hooks[kind] !== list && !this._hooks[kind].includes(h)) continue;   // its module went earlier in this pass (unuse, disabled): no hook after its dispose
      const key = h.key ??= fmt(STRINGS.hook, { name: h.name, kind });   // build the key once
      const opts = h.opts ??= { module: h.mod };
      this._curModule = h.mod;   // the module type checks (moduleTypes.js) know whose hook is writing
      if (!p) { safe(this, key, h.fn, opts, undefined, dt, this); continue; }
      const t0 = performance.now();   // measure
      safe(this, key, h.fn, opts, undefined, dt, this);
      const into = kind === 'fixed' ? p.step : p.cur;   // fixed hooks: this step's ms, kept below as the cycle's dearest step (closeProfFrame)
      into[h.name] = (into[h.name] || 0) + performance.now() - t0;   // measure
    }
    if (p && kind === 'fixed') for (const k in p.step) { if (p.step[k] > (p.fix[k] || 0)) p.fix[k] = p.step[k]; p.step[k] = 0; }
    this._curModule = was;
  },
  // ---------- nextFixed (halt / step / runState live in engine.dev, core/inspect/dev.js; freeze in holds.js) ----------
  /**
   * Run fn at the start of the next fixed step (before that step's fixed hooks), from any callback (UI click, promise, worker result): gameplay state is safe to write there.
   * Returns a Promise of fn's value (rejects if fn throws). Waits while frozen or loading. Built on engine._commits: applies in request order and survives save loads.
   * @template T
   * @param {() => T} fn
   * @returns {Promise<T>}
   * @example engine.nextFixed(() => engine.ops.run('door.open', { id: 'gate' }));
   */
  nextFixed(fn) {
    return new Promise((resolve, reject) => {
      const t = this._commits.request({ lag: 1, valid: () => true, fallback: () => undefined, apply: () => { try { resolve(fn()); } catch (err) { reject(err); } } });
      t.resolve(undefined);   // nothing to wait for: otherwise the fallback would count as late
    });
  },

  /**
   * Real loop only (step() never comes here, so it stays deterministic): turn this frame's real time dt into fixed steps. At least one step
   * runs when one is due; another runs only while this frame's fixed work, plus the cost of the step just run, stays within CATCHUP_MS.
   * Returns how many ran (tests read it). When the last one is async its Promise is in this._stepFlight (else null).
   */
  _catchUp(dt) {
    const want = (this._acc || 0) + dt;
    let acc = Math.min(want, MAX_CATCHUP), n = 0, lost = want - acc;   // lost: real time the fixed steps will not run (over MAX_CATCHUP, or dropped for the budget below)
    const f0 = performance.now();   // measure
    let s0 = f0;
    this._stepFlight = null;
    while (acc >= STEP && this.phase !== 'disposed') {   // a hook may dispose the engine
      const flight = this._fixedStep(); acc -= STEP; n++;
      // an async data step ends the catch-up: later steps need its result, and the frame's draw half waits for it (_loop). What is left of acc stays for the next frame
      if (flight) { this._stepFlight = flight; break; }
      const t = performance.now();   // measure
      if (acc >= STEP && t - f0 + (t - s0) > CATCHUP_MS) { lost += acc - acc % STEP; acc %= STEP; break; }   // the next one would go over: drop the rest
      s0 = t;
    }
    this._acc = acc;
    this._gameDt = Math.max(0, dt - lost);   // the one time frame hooks get this frame: what the fixed steps took of dt, minus every drop (hooks never run ahead of game logic)
    // held while frozen: with no fixed steps positions stand still, and a moving ratio would make interpolated things shake in place
    if (!this.time.frozen) this.time.stepBlend = acc / STEP;
    // uTime shows the real time past the last step. A still freeze holds it (and so every phase advanced from it); a plain freeze lets ambient keep moving
    if (!this.time.still) this.time._present(acc / STEP);
    this.dev.budget.noteSteps(dt, lost);
    return n;
  },

  _loop() {
    if (this._looping) return;
    this._looping = true;
    this._acc = 0;   // real time not yet turned into fixed steps
    let last = performance.now();   // main-loop
    const tick = now => {
      if (this.phase === 'disposed') return;
      this._raf = this.host.frames.request(tick);
      this.host.poll();   // the host's events (a window's, a native one's): once a frame, also while halted, so a halted window still closes
      // The last frame is still waiting for its async data step: no second frame starts on top of it. `last` stays, so the real time that passes
      // adds to the next dt (capped below), the same as a frame that took long
      if (this._tickInFlight) return;
      const dt = Math.min(0.25, Math.max(0, now - last) / 1000); last = now;   // max: the first frame's timestamp can be older than the performance.now() above
      if (this.dev.halted) { this._acc = 0; return; }        // halted: no advance, no render
      // Adaptive resolution judges the frames up to the last one (cpuMs, GPU time and _compiled still describe it) and changes the
      // render scale here, before this frame draws. Why not after the render: a canvas resize clears its drawing buffer, so a change made
      // after the draw handed the compositor a blank frame (R2: a screenshot caught the 1 -> 0.9 frame black). Not counted in cpuMs
      this._adapt(dt);
      this._compiled = false;
      // CPU time of one frame = main-thread work from here to the end of the afterRender hooks, in four phases (engine._cpuPhases):
      // fixed (input poll + fixed steps), frame (onFrame + module frame hooks + stream / jobs / batching), render (submitting the draw
      // calls: three.js CPU work, upload of new objects, shader compiles; not GPU time), afterRender (module hooks). Adaptive resolution
      // (before, above), the startup readiness check (after), the wait for an async data step and present (the host may block on vsync) are not counted.
      // Budget is sampled last so it sees this frame, not the previous one.
      const c0 = performance.now();   // measure
      let gameDt = 0, flight = null;
      try {
        this.input.poll(dt);
        // coming back from a hidden tab drops the time spent away, so play resumes without a burst of steps (page.js)
        // gameDt: the time the fixed steps took this frame (_catchUp: minus MAX_CATCHUP and budget drops; none after a resync), so frame hooks (tweens, cutscenes) never move more than game logic does
        if (this.page.consumeResync()) this._acc = 0;
        else { this._catchUp(dt); gameDt = this._gameDt; flight = this._stepFlight; }
      } catch (err) { this.input.endFrame(); throw err; }
      const c1 = performance.now();   // measure
      if (!flight) { this._liveFrame(dt, gameDt, c0, c1, c1); return; }
      // Fixed half done, draw half after the async data step: every frame that ran an async step still draws, however many steps are async
      flight.then(() => {
        if (this.phase === 'disposed' || this.dev.halted) { this.input.endFrame(); return; }   // halted or disposed while waiting: no draw
        this._liveFrame(dt, gameDt, c0, c1, performance.now());   // measure
      }).catch(err => reportError(this, err, STRINGS.frame));
    };
    this._raf = this.host.frames.request(tick);
  },
  /**
   * The draw half of a real-time frame: frame hooks, the draw (unless the host is not ready to), afterRender hooks, timing, then the host's present.
   * c0..c1 is the fixed half (timed), cs where this half began (after any wait for an async data step, which is not timed)
   * @param {number} dt @param {number} gameDt @param {number} c0 @param {number} c1 @param {number} cs
   */
  _liveFrame(dt, gameDt, c0, c1, cs) {
    let c2, c3, drawn = false;
    try {
      this._frameHooks(gameDt);
      c2 = performance.now();   // measure
      // Before ready only the loading screen (DOM) is on screen: a scene frame there is never seen, but it compiled shaders and uploaded
      // geometry in the middle of loading (cold start measured 2.9 s -> 1.6 s without it). start() draws one hidden warm-up frame itself
      // A hidden page shows nothing: a browser runs no frames for a hidden tab, a native host keeps ticking while its window is minimised, and its
      // frames skip the draw (and so the present) instead of keeping the GPU busy on a picture nobody sees. engine.dev.step still draws
      if (this.ready && this.page.visible) {
        const wait = this.host.drawReady();   // a Promise while the host's draw pipeline is not ready: this frame is not drawn, the next one asks again
        if (wait) wait.then(undefined, err => reportError(this, err, STRINGS.render, SOFT));
        else { safe(this, STRINGS.render, this._render, SOFT, this, dt); drawn = true; }
      }
      c3 = performance.now();   // measure
      if (drawn && this._readyAt != null) firstFrame(this, c3);
    } finally { this.input.endFrame(); }
    if (drawn) this._runHooks('afterRender', dt);
    const c4 = performance.now(), P = this._cpuPhases;   // measure
    P.fixed = c1 - c0; P.frame = c2 - cs; P.render = c3 - c2; P.afterRender = c4 - c3;
    this._cpuMs = c1 - c0 + c4 - cs;
    this.dev.budget.sample(dt);
    this.dev.fps += (1 / Math.max(dt, 1e-3) - this.dev.fps) * 0.05;
    if (this.phase !== 'disposed') this.host.present();   // after the timing: a host that waits for the display's refresh does not count as CPU time
    this._afterTick?.();
  },

  /**
   * @internal Lightweight pre-draw callback: runs in _render right after _poses.draw() and before external onRender hooks, without holdRenderer.
   * For internal subsystems that update scene/uniform/cull state without changing render targets or viewports. Returns a handle { remove() }.
   * late: after the game's 'before' onRender hooks instead (game frames only, not the picture check's probe draws), for work that must see what picture
   * code writes there (the sky's environment map blends in the fog colour a picture sets in its onRender)
   * @param {(ctx: { renderer: any, scene: any, camera: any, dt: number }) => void} fn
   * @param {{ late?: boolean }} [opts]
   * @returns {{ remove(): void }}
   */
  onBeforeDraw(fn, { late = false } = {}) {
    if (typeof fn !== 'function') throw codedError('engine-misuse', `onBeforeDraw(fn) (engine-internal): fn must be a function, got ${typeof fn}`);
    const key = late ? '_lateDraw' : '_beforeDraw';
    (this[key] ??= []).push(fn);
    return { remove: () => { if (this[key]) this[key] = this[key].filter(f => f !== fn); } };
  },

  // Adaptive quality (core/scene/adaptive.js): judged on frame cost; tests drive it with explicit cost / compiled values. It runs on every host: the effects' steps are the same everywhere,
  // only the resolution step differs (a host that sizes its picture itself, native, says so with canAdaptResolution() and gives its own step: adaptive.js stepOf)
  _adapt(dt, cost = Math.max(this._cpuMs, this._gpu?.ms ?? 0), compiled = !!this._compiled, gpuKnown = this._gpu?.ms != null) { adapt(this, dt, cost, compiled, gpuKnown); },
};

export const handRolled = [{ kind: 'loop', seen: 'a requestAnimationFrame game loop of its own', use: 'engine.onFrame(dt => ...) for what is seen, engine.onFixed(dt => ...) for rules: pause, step, tests and saves follow them', code: /\brequestAnimationFrame\s*\(\s*[\w.]+\s*\)|\.setAnimationLoop\s*\(/ }];
