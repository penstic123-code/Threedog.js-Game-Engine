// engine.jobs: a frame-sliced job scheduler and the one per-frame budget for build work. Streaming (stream entries and their async results, terrain chunk results,
// vegetation placement), prop instancing, merging, cache reads are steps in this queue, and each frame spends at most budgetShare of the measured frame interval on them.
//   await engine.jobs.add(() => buildHouse());                       // plain function: runs to completion in one go
//   engine.jobs.add(function* () { for (const p of props) { place(p); yield; } });   // generator: may pause at each yield until the next frame
//   engine.jobs.add(fn, { priority: 10 })                            // higher priority first (FIFO within a priority)
//   engine.jobs.add(() => unload(obj), { release: true })            // frees something: behind every build, but one runs each frame even while builds fill the budget
// Returns a Promise of the job's result (a returned Promise is awaited). Runs after the frame hooks each frame.
// Jobs that change gameplay state pass apply: the result takes effect on a fixed tick through engine._commits, not on whichever frame the work finished (machine speed must not affect gameplay):
//   engine.jobs.add(function* () { ...compute...; yield; ...; return result; }, { apply: result => changeGameplayState })
//   If the job is not done by the due tick, the remaining steps run to completion on the spot, so such a job must be a plain function or generator (it cannot return a Promise).
//   Those steps are capped by maxSteps too: a generator that never ends would hang the fixed step, so past the cap its promise rejects with jobs-endless and apply does not run.
//   With apply, the returned Promise resolves when the work finishes, which may be before apply runs (it waits for the fixed tick); put anything that needs "state already changed" inside apply, do not assume it after await.
// Steps are packed by time, not by count: a frame runs as many next() calls as fit in the budget, so one yield per unit of work is enough and there is no row count to guess.
// The budget is a share of the frame interval measured between frames (smoothed), never more than the target frame (createEngine's targetFps): a 144 Hz display gets
// 1.2 ms, not the 3 ms a 55 fps frame allows, and a machine already slower than its target gets no bigger slice (that would only slow it further).
// One step over slowStepMs (half the frame interval, real-time loop) is only a reminder: it warns once in dev, so add more yields to slice that step (the budget cannot split one step).
// Two ways to advance:
//   Real-time loop: at most budgetShare of a frame (loadingShare while the loading screen is up), always at least one step so a slow job cannot starve;
//     with release jobs queued, that one step is a release one, so builds that keep coming never hold back freeing memory.
//   Deterministic (engine.dev.step(), headless loading): ignores real time and drains the queue on each run (generators run to the end);
//     to stop jobs that keep adding jobs from hanging, one run takes at most maxSteps steps (default 100000), warns once past that, and continues next frame.
// The queue is a binary heap (priority, then insertion order), so thousands of queued builds stay fast.
import { warnOnce, fmt } from '../base/validate.js';
import { codedError, coded } from '../base/errorHints.js';
import { Heap } from '../base/heap.js';

const STRINGS = { slow: 'engine.jobs: a step of {who} took {ms} ms (over {max}) and may delay a frame. Split long loops with yield or move pure CPU work to a worker', async: 'engine.jobs.add(..., { apply }): a job that changes gameplay state cannot return a Promise (it must be finishable on the spot when due); make it a plain function or generator', endless: 'engine.jobs: {who} with apply was due and did not finish within {n} steps (engine.jobs.maxSteps), so it was stopped and its apply will not run. Make the generator end, or give it a later lag', tooMany: 'engine.jobs: deterministic advance (step / headless) did not finish within {n} steps, next up {who}; the rest continues next frame. If that job adds new jobs each time, end the chain' };

/** A job as a message names it: the function it was given */
const jobName = j => j.label ? 'job ' + j.label : j.work?.name ? `job ${j.work.name}` : 'an unnamed job';

// Fail the job synchronously. A later rejection belongs to the same invalid return.
function rejectAsync(value, message) {
  Promise.resolve(value).catch(() => { /* expected: the job already reports the protocol error below */ });
  throw codedError('engine-misuse', message);
}

// a runs before b: higher priority first, then earlier insertion
const before = (a, b) => a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq);

/**
 * engine.jobs queues build work in a binary heap (higher priority first, FIFO within a priority).
 * In the real-time loop each frame spends at most budgetShare of the measured frame interval (capped by the target frame); engine.dev.step() and headless loading ignore real time and drain the queue each frame (reproducible results).
 */
export class Jobs {
  /** @internal */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** Share of a frame the queue may spend (the frame interval measured between frames, at most 1000 / createEngine's targetFps ms), default 1/6: 1.2 ms at 144 Hz, 3 ms at the default target 55 fps @experimental */
    this.budgetShare = 1 / 6;
    /** Share of a frame while the loading screen is up, default 2/3 (12 ms at 55 fps) @experimental @internal */
    this.loadingShare = 2 / 3;
    /** Max steps per deterministic run (stops jobs that keep adding jobs from hanging), default 100000 @experimental @internal */
    this.maxSteps = 100000;
    /** A step slower than this share of the frame interval warns in dev (default 1/2: 3.5 ms at 144 Hz, 9 ms at 55 fps) @experimental @internal */
    this.slowStepShare = 1 / 2;
    /** @internal Smoothed real-time interval between run() calls in ms (0 until two real-time frames ran) */ this._interval = 0;
    /** @internal performance.now() of the last real-time run (0 after a deterministic one: a stepped frame is not a frame interval) */ this._lastRun = 0;
    /** @internal Holders that want loadingShare of the frame though the game is ready (saves.save while gameplay is frozen for it: the fixed step takes no time then) */ this._wide = 0;
    /** @internal */ this.heap = new Heap(before);
    /** @internal Release jobs (add(..., { release: true })): their own heap, so the per-frame floor can pick one without a scan */ this.releases = new Heap(before);
    /** @internal */ this._seq = 0;
    /** @internal Total finished jobs (for describe) */ this.doneCount = 0;
    /** @internal Synchronous prepare work since the last run, in ms. */ this._prepareMs = 0;
    /** @internal The queue or a fixed-tick fallback owns the current step. */ this._running = false;
    /** @internal ms the steps of this run declared for work later in the frame (add's cost); run() counts it against the budget */ this._later = 0;
    /** @internal jobs whose still() is false while saves.replacing is true, deferred until the run ends so rollback can restore them without stepping them invalidly */ this._deferred = [];
  }
  /** @internal The frame the budget is a share of, in ms: the measured interval, capped by the target frame (the target until frames were measured) */
  get frameInterval() { const target = 1000 / (this.engine.view?.adaptive?.target || 55); return this._interval ? Math.min(this._interval, target) : target; }
  /** @internal Milliseconds this frame's queue may spend: a share of the measured frame interval, so a 144 Hz game is not pushed past its frame */
  get frameMs() { return (this.engine.ready && !this._wide ? this.budgetShare : Math.max(this.budgetShare, this.loadingShare)) * this.frameInterval; }
  /** @internal A step longer than this warns in dev: slowStepShare of the frame interval, so the reminder means the same at 30 and 144 Hz */
  get slowStepMs() { return this.slowStepShare * this.frameInterval; }
  /** @internal Can work awaited outside a frame rely on another automatic frame to drain it? */
  get live() {
    const e = this.engine, r = e._runtime;
    return !!(e._looping && e.page?.visible && !e.time.stepping && !r?.halted && !r?.closed && !r?.replacing && !e.dev?.halted);
  }
  /** Number of jobs not yet finished @returns {number} @experimental */
  get pending() { return this.heap.size + this.releases.size; }
  /** @internal Drop queued jobs (called by engine.dispose; their Promises never settle) */
  dispose() { this.heap.clear(); this.releases.clear(); this._deferred.length = 0; this._prepareMs = 0; }
  /** @internal Reserve at most the next slice for work already done between frames. */
  _chargePrepare(ms) {
    if (this.engine.ready && !this._wide && !this.engine._runtime?.headless && this.live)
      this._prepareMs = Math.min(this.frameMs, this._prepareMs + ms);
  }
  /**
   * Add a job: a plain function runs in one go, a generator may pause at each yield until the next frame; higher priority runs first; returns the job's result.
   * release: true marks work that frees something (an unload): it runs behind every other job, but each real-time frame runs one release step first, so a
   * queue that keeps filling with builds never holds memory release back.
   * A job that changes gameplay state passes apply: the result takes effect on a fixed tick (lag fixed steps later, default 30), and is finished on the spot if not done by then, so machine speed does not affect gameplay.
   * Such a job must be a plain function or generator (it cannot return a Promise). With apply, the returned Promise resolves when the work finishes, before apply may have run; put logic that needs "state already changed" inside apply. A step over slowStepMs warns in dev to slice it with yield.
   * @template [T=any]
   * @param {(() => T) | (() => Generator<any, T, any>) | Generator<any, T, any>} work
   * valid (with apply): still wanted when due? Default: dropped when a save load or level change happened since add.
   * label: identify a job step in engine.dev.inspect.perf() and slow-step warnings (defaults to the function name).
   * stats: an object the job fills as it runs ({ maxStepMs }: its dearest step so far), for a caller that reports how long its steps are (saves: the budget metric autosaveMs).
   * cost: ms of work a step sets off that runs later in the same frame, outside the queue (the sky's environment prefilter, encoded in a draw hook): a number, or a function
   * read at each step; the frame's budget counts it, so the steps behind it wait for the next frame instead of stacking on top of it. Infinity: the rest of the frame.
   * @param {{ label?: string, priority?: number, release?: boolean, apply?: ((result: T) => void) | null, lag?: number, valid?: () => boolean, signal?: AbortSignal, stats?: { maxStepMs?: number }, cost?: number | (() => number) }} [opts]
   * @returns {Promise<T>}
   * @example await engine.jobs.add(function* () { for (const p of props) { place(p); yield; } }, { priority: 10 });
   */
  add(work, opts = {}) {
    const { priority = 0, release = false, apply = null, lag, valid, signal, stats, cost } = opts, c = this.engine._commits, epoch = c.epoch;
    return new Promise((res, rej) => {
      const j = { work, label: typeof opts.label === 'string' ? opts.label : '', priority, seq: this._seq++, res, rej, it: null, ticket: null, still: null, signal, stats, cost, heap: release ? this.releases : this.heap };
      const still = () => !j.failed && !signal?.aborted && (valid ? valid() : c.epoch === epoch);
      // dropped when due only if it asked to be (apply, valid or signal): a plain job is work the caller awaits (a stream build), and dropping it left its promise hanging
      if (apply || valid || signal) j.still = still;
      if (apply) j.ticket = c.request({ apply, lag, fallback: () => this._finishNow(j), valid: still });
      j.heap.push(j);
    });
  }
  /** @internal Not done by the due tick: run the remaining steps now and return the result */
  _finishNow(j) {
    const running = this._running;
    this._running = true;
    try { return this._completeDue(j); } finally { this._running = running; }
  }
  /** @internal */
  _completeDue(j) {
    // same cap as run(): the fixed step cannot wait for "next frame", so an endless generator fails here instead of hanging the page
    for (let n = 0; !j.finished && !j.failed; n++) {
      if (n >= this.maxSteps) { this._fail(j, codedError('jobs-endless', fmt(STRINGS.endless, { who: jobName(j), n: this.maxSteps }))); break; }
      this._step(j);
    }
    // A job that fails here already told its caller through the promise (j.rej). Throwing again from the fixed step would freeze the game a second time
    // for the same error, and apply(undefined) must not run: cancel the ticket, and Commits.tick drops a canceled request after its fallback
    if (j.failed) { j.ticket?.remove(); return undefined; }
    return j.value;
  }
  /**
   * Run the queue (the engine calls this each frame): by millisecond budget by default; deterministic: true ignores real time and drains it (used by step)
   * @param {{ deterministic?: boolean }} [opts]
   */
  run(opts = {}) {
    // The current job stays on the heap through next(). A nested drain
    // would run it twice and reset the frame's measured and reserved costs.
    if (this._running) return;
    this._running = true;
    try { this._drain(opts); } finally { this._running = false; }
  }
  /** @internal */
  _drain(opts) {
    const { deterministic = false } = opts;
    const prepareMs = this._prepareMs;
    this._prepareMs = 0;   // even an idle or stepped frame retires the charge
    const budget = this.engine._runtime?.workBudget;
    const last = this._lastRun;
    if (deterministic) this._lastRun = 0;
    else this._measure();
    const elapsed = !deterministic && last ? this._lastRun - last : 0;
    if (deterministic) budget?.frame(true, 0, 0, 0);
    if (!this.pending) {
      if (!deterministic) budget?.frame(false, elapsed, this.frameMs, prepareMs);
      return;
    }
    const slice = deterministic ? 0 : this.frameMs;
    try {
      if (deterministic) {
        let n = 0;
        while (this.pending && n++ < this.maxSteps) this._stepTop();
        if (this.pending) warnOnce(coded('jobs-slow', fmt(STRINGS.tooMany, { n: this.maxSteps, who: jobName(this._top()) })));
        return;
      }
      const end = performance.now() + slice;   // measure: frame budget
      this._later = 0;
      // the floor: one release step before any build, so a stream of builds that fills every frame never leaves far objects loaded for good
      let first = true;
      // A cancelled unload frees nothing. Skip stale entries within the
      // original slice so busy builds cannot permanently pin valid releases.
      while (this.releases.size && (first || performance.now() + this._later < end)) {   // measure
        first = false;
        if (this._step(this.releases.top())) break;
      }
      if (prepareMs && this.engine.ready && !this._wide) {
        // Cancelled or deferred entries are not builds. Skip them only while
        // the original budget allows, preserving one actual build step.
        while (this.heap.size && (first || performance.now() + this._later < end)) {   // measure
          first = false;
          if (this._step(this.heap.top())) break;
        }
        this._later += prepareMs;
      }
      while (this.pending && (first || performance.now() + this._later < end)) { first = false; this._stepTop(); }   // measure: frame budget
    } finally {
      // Restore rollback candidates before a budget callback can start
      // other work, dispose the queue, or throw.
      if (this._deferred.length) {
        const list = this._deferred.splice(0);
        for (const j of list) if (!j.finished && !j.failed) j.heap.push(j);
      }
      if (!deterministic && budget) budget.frame(false, elapsed, slice, performance.now() - this._lastRun + this._later);   // measure
    }
  }
  /** @internal Time since the last real-time run, smoothed: the frame interval the budget is a share of. Down fast, up slow: a shorter frame is taken at once
   *  (the budget must shrink as soon as the display runs faster), a longer one only creeps in, and a sample is capped by the target frame, so one hitch
   *  (or a tab coming back) does not hand the next frames a bigger budget */
  _measure() {
    const now = performance.now(), last = this._lastRun;   // measure: frame interval
    this._lastRun = now;
    if (!last) return;
    const d = Math.min(now - last, 1000 / (this.engine.view?.adaptive?.target || 55));
    this._interval = !this._interval || d < this._interval ? d : this._interval + (d - this._interval) * 0.05;
  }
  /** @internal The job that runs next: builds first, then releases */
  _top() { return this.heap.size ? this.heap.top() : this.releases.top(); }
  /** @internal Advance the next job by one step */
  _stepTop() { this._step(this._top()); }
  /** @internal True when a step ran, false for discarded or deferred entries. */
  _step(j) {
    const t0 = performance.now();   // measure: step time
    try {
      // While a load is in flight, a rollback can still restore the old epoch: defer instead of stepping an invalidated job.
      if (j.still && !j.still()) {
        if (j.signal?.aborted || !this.engine.saves?.replacing) {
          j.heap.remove(j);
          j.ticket?.remove();
          j.it?.return?.();
          j.finished = true;
          j.res(undefined);
        } else {
          j.heap.remove(j);
          this._deferred.push(j);
        }
        return false;
      }
      if (j.cost != null) this._later += typeof j.cost === 'function' ? j.cost() : j.cost;
      if (!j.it) {
        const r = typeof j.work === 'function' ? j.work() : j.work;
        if (typeof r?.next !== 'function') this._finish(j, r);
        else {
          if (r[Symbol.asyncIterator]) throw codedError('engine-misuse', 'jobs.add expects a synchronous generator. Await I/O separately and schedule the CPU work after it.');
          j.it = r;
        }
      }
      if (j.it) {
        const s = j.it.next();
        if (typeof s?.then === 'function') rejectAsync(s, 'jobs.add cannot step a Promise. Use a synchronous iterator.');
        if (s.done) this._finish(j, s.value);
      }
    } catch (err) { this._fail(j, err); }
    const ms = performance.now() - t0;   // measure: step time
    const profile = this.engine._prof;
    if (profile) {
      // Reuse the existing step timer. No work closures, game objects or errors in the ring.
      const ring = profile.jobs ??= { rows: [], next: 0 };
      const row = ring.rows[ring.next] ??= {};
      ring.next = (ring.next + 1) % 64;
      row.label = j.label || j.work?.name || 'anonymous';
      row.frame = profile.frame;
      row.seq = j.seq;
      row.ms = ms;
    }
    if (j.stats) j.stats.maxStepMs = Math.max(j.stats.maxStepMs ?? 0, ms);
    const slow = this.slowStepMs;
    if (ms > slow && this.engine.ready) warnOnce(coded('jobs-slow', fmt(STRINGS.slow, { who: jobName(j), ms: Math.round(ms), max: Math.round(slow * 10) / 10 })));
    return true;
  }
  /** @internal */
  _fail(j, err) { j.heap.remove(j); j.ticket?.remove(); j.failed = true; j.error = err; j.rej(err); }
  /** @internal */
  _finish(j, v) {
    if (j.ticket && typeof v?.then === 'function') rejectAsync(v, STRINGS.async);
    j.heap.remove(j); this.doneCount++; j.finished = true; j.value = v; j.ticket?.resolve(v); j.res(v);
  }
}

// Why these signals: size cannot be read from source, so the hint wants a nested loop whose bound names a size (res, segments, subdiv, detail, count, verts,
// cells, grid, one capital letter like N) or is 64 or more, geometry written near it, and no jobs / threads / yield / Worker anywhere in the file. A small rock in one frame is fine: hint-off(meshloop).
export const handRolled = [{ kind: 'meshloop', docRef: 'recipes/27-perf.md §"Parts you can use alone"', seen: 'a big mesh built in nested loops in one go on the main thread', use: 'engine.jobs.add(function* () { for (...) { build(i); yield; } }) spreads it over frames; engine.threads.lane runs it in a worker', quiet: /\bjobs\.add\b|\bthreads\.(?:lane|pure)\b|\byield\b|\bnew\s+Worker\b/, code: /\bfor\s*\([^;]*;\s*[\w.]+\s*<=?\s*(?:\d{3,}|[6-9]\d\b|[A-Z]\b|[\w.]*(?:[rR]es|[rR]esolution|[sS]egments?|[sS]ubdiv\w*|[dD]ivisions|[dD]etail|[gG]rid\w*|[cC]ount|[vV]erts?|[vV]ertices|[cC]ells|[fF]aces)\b)/, near: [{ re: /\bfor\s*\([\s\S]*?\bfor\s*\(/, lines: 2 }, { re: /\.setAttribute\s*\(|\bnew\s+(?:THREE\.)?(?:Float32)?BufferAttribute\b|\.setIndex\s*\(/, lines: 30 }] }];

/** Share one frame budget across installed producers, even without world streaming. */
export function acquireJobs(e) {
  const jobs = e.jobs ??= new Jobs(e);
  if (e.threads || e.stream) return { remove() {} }; // owned until engine disposal
  jobs._users = (jobs._users ?? 0) + 1;
  let live = true;
  return { remove() {
    if (!live) return;
    live = false;
    if (--jobs._users === 0 && e.jobs === jobs) {
      delete e.jobs;
      jobs.dispose();
    }
  } };
}
