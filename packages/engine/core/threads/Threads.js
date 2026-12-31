// engine.threads: a small worker pool. createEngine({ threads: 'auto' | number | false }) sets ONE budget of workers for the whole engine (default 'auto');
// lanes borrow from it as their tasks need, and the Draco / KTX2 decoders take their share from the same budget (threads.decoder), so the page never runs more than that many workers
// (the one exception: a decoder cannot run without its worker, so it gets one even with threads: false or a full budget; it hands it back when it has been idle, see assetLoad.js).
// When the budget is smaller than the number of lanes in use, the lanes with the highest `priority` (then the earliest created) keep their workers and the rest run on the main thread
// for good: a lane is never taken back from the one that took it, so no two lanes trade a worker (each trade replays the lane's whole setup).
// Among the lanes that are working the budget is shared out by weight (Threads._shares): each gets at least one worker, the rest follow priority; a worker of a lane that is not working, or
// beyond its share, goes to a lane below its share at once (when its task ends), not after idleMs, so a lane that works all the time never keeps the others on the main thread.
//   const lane = engine.threads.lane({ create: () => new Worker(new URL('../myWorker.js', import.meta.url), { type: 'module' }), local: makeHandler });
//   lane.broadcast({ type: 'init', cfg }, 'init');   // every worker (and the local handler) gets it, also workers started later
//   const r = await lane.run({ type: 'job', x: 1 });  // least busy worker answers
// The worker file is two lines: import { serve } from 'threedog/worker'; serve(makeHandler());   (the worker-safe entry: serve and compilePure, no three.js or DOM)
// makeHandler() returns msg => reply, the SAME code runs on the main thread when there are no workers (threads: false, Worker unsupported, or the worker crashed),
// (a worker that fails is restarted alone; only repeated failures move the lane to the main thread), so callers never write a second code path. Typed arrays in a reply are transferred (no copy).
// Gameplay must not depend on when a reply arrives: hand results to engine._commits (fixed-tick effect, main-thread fallback), see Commits.js.
// Workers start lazily on the first run / broadcast, so threads: 'auto' costs nothing in a game that never uses a lane; threads: false never creates one.
// shared: true when the page is cross-origin isolated (COOP/COEP headers); then array() hands out SharedArrayBuffer-backed arrays every worker reads without a copy.
import { compilePure, pureHandler } from './threadPure.js';
import { codedError, coded } from '../base/errorHints.js';
import { warnOnce, fmt } from '../base/validate.js';

const STRINGS = { crashed: '[threads] a worker of lane {lane} failed ({msg}); it is restarted alone, and after {n} failures in a row the lane runs on the main thread (same code, slower)',
  transfer: 'lane.run(): the worker died after this task moved its buffers (transfer), so it cannot rerun on the main thread with the same data; send it again',
  bad: 'createEngine({ threads }): use \'auto\', a worker count (0 = none) or false; got {v}' };

/**
 * Can a SharedArrayBuffer be shared with other threads here? A page must be cross-origin isolated (crossOriginIsolated === false means it is not);
 * hosts without the property (Node) always can. Used by engine.threads and the data world, so the rule exists once.
 */
export const sharedMemory = () => typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated !== false;

/** Resolve the threads option to a worker count per lane. 'auto' leaves one core for the main thread, capped at 4 (more rarely helps a browser game and costs memory). */
function threadCount(v = 'auto', cores = 2) {
  if (v === false || v === 0) return 0;
  if (v === 'auto' || v === true) return Math.max(1, Math.min(4, cores - 1));
  if (typeof v === 'number' && v >= 0) return Math.floor(v);
  throw codedError('threads-option', fmt(STRINGS.bad, { v: String(JSON.stringify(v)) }));
}

const IDLE_STEAL_MS = 2000;   // a worker idle this long may be taken from a lane that does not need it (see Threads._grant) or returned when decoders put the pool over budget
const ACTIVE_MS = 300;         // a lane counts as working until this long after its last task was sent or answered, so gaps between a steady lane's batches do not make it look finished (workers would be handed away and back)
const TASK_LIMIT = 10;         // a task open longer than timeout x this is failed even if its worker keeps sending heartbeats
const MAX_FAILS = 3;           // consecutive worker failures (no good reply in between) before the lane gives up and runs on the main thread

/**
 * One kind of worker (one script). It borrows workers from engine.threads' one budget as its tasks need them: the first on the first run, more only while every
 * worker is busy (up to max). run() goes to the least busy one; with no worker the local handler answers on a microtask.
 * Watchdog: a busy worker that sends no reply and no heartbeat for `timeout` ms is restarted alone (its tasks go to the new worker); after MAX_FAILS failures
 * in a row the lane runs on the main thread for good.
 */
class Lane {
  /** @internal construct through engine.threads.lane() (the class stays in the declarations because lane() returns it) */
  constructor(threads, options) {
    const { create, local, name = 'lane', max = Infinity, timeout = 20000, priority = 0 } = options;
    this.threads = threads; this.create = create; this.local = local; this.name = name;
    this.priority = priority; this._n = threads._made++;   // who keeps workers when the budget is short: higher priority, then created earlier
    this.wants = false;           // has asked for a worker at least once: counts as "in use" when the budget is shared out
    // A worker that never answers (stuck loop, lost message) would leave its tasks pending forever; past this many ms without any reply or heartbeat it counts as failed
    this.timeout = timeout; this._watch = 0;
    this.max = Math.min(threads.size, max);
    /** @internal */ this._autoExpand = threads._automatic && options.max === undefined && options.priority === undefined;
    /** @type {{ w: Worker, busy: number, last: number, drain?: boolean }[]} */ this.workers = [];
    this.handler = null;          // the main-thread handler, built when first needed
    this.tasks = new Map();       // id -> { msg, res, rej, moved, slot }
    this.bcast = new Map();       // key -> message, replayed to workers started later and to the local handler
    this._id = 0; this._k = 0; this._seen = -Infinity;   // when a task was last sent or answered (see working)
    this.fails = 0; this.restarts = 0;   // consecutive failures / all restarts, for describe()
  }
  /** Workers actually running in this lane (0 = main thread) @returns {number} */
  get size() { return this.workers.length; }
  /** @internal state for engine.describe().threads */
  describe() { return { workers: this.workers.length, max: this.max, busy: this.workers.filter(s => s.busy).length, open: this.open, where: this.max > 0 && !this.pinned ? 'workers' : 'main-thread', restarts: this.restarts }; }
  /** Does the lane have work: a task open, or one sent / answered within ACTIVE_MS @returns {boolean} */
  get working() { return this.open > 0 || performance.now() - this._seen < ACTIVE_MS; }   // wall-clock
  /** True when the budget is too small for this lane: it runs on the main thread and never takes a worker from a lane that outranks it @returns {boolean} */
  get pinned() { return this.wants && !this.threads._entitled(this); }
  /** Borrow one worker from the budget and start it; null when none is free (then the task runs on the main thread this time) */
  _spawn() {
    if (this.max <= 0 || this.workers.length >= this.max) return null;
    this.wants = true;
    if (!this.threads._grant(this, !this.workers.length)) return null;
    let slot;
    try { slot = { w: this.create(), busy: 0, last: performance.now() }; } catch (err) { this._fallback(err.message); return null; }   // wall-clock
    slot.w.onmessage = e => {
      if (e.data?.hb) slot.last = performance.now();   // heartbeat from a long async task: alive, only slow   // wall-clock
      else this._reply(slot, e.data);
    };
    slot.w.onerror = e => { e.preventDefault?.(); this._fail(slot, e.message || 'error'); };
    // a reply that cannot be deserialized never reaches onmessage, so its task would hang: same handling as a crash
    slot.w.onmessageerror = () => this._fail(slot, 'a reply could not be deserialized');
    this.workers.push(slot);
    // A worker which failed to receive its setup is as unusable as one that failed to start.
    try { for (const m of this.bcast.values()) slot.w.postMessage({ id: 0, data: m }); }
    catch (err) { this._fallback(err.message); return null; }
    this._dropLocal();   // the lane has a worker again: the main-thread copy would only keep receiving every broadcast
    return slot;
  }
  _reply(slot, { id, data, error }) {
    if (this._gone) return;
    const t = this.tasks.get(id); if (!t) return;
    this.tasks.delete(id); slot.busy--; slot.last = this._seen = performance.now(); this.fails = 0;   // wall-clock: the worker watchdog counts real time
    if (error) t.rej(new Error(error)); else t.res(data);
    if (!slot.busy) this.threads._rebalance(this, slot);   // an empty worker is the moment to hand it to a lane that is short
  }
  /** One worker failed (crash, silence, bad reply): replace only that one and send its tasks again; too many in a row -> the whole lane goes to the main thread */
  _fail(slot, msg) {
    if (this._gone || !this.workers.includes(slot)) return;
    warnOnce(coded('threads-crash', fmt(STRINGS.crashed, { msg, lane: this.name, n: MAX_FAILS })));
    slot.w.terminate(); this.workers.splice(this.workers.indexOf(slot), 1);
    this.restarts++;
    if (++this.fails >= MAX_FAILS) return this._fallback(msg);
    this._resend(slot);
  }
  /** Remove the entire affected queue before starting a replacement. If startup
   * falls back, it cannot take the tail of this queue ahead of its first task. */
  _resend(slot = null) {
    const pending = [];
    for (const [id, t] of this.tasks) if (!slot || t.slot === slot) {
      this.tasks.delete(id);
      pending.push(t);
    }
    for (const t of pending) {
      if (t.moved) t.rej(codedError('threads-transfer', STRINGS.transfer));
      else (this._send(t.msg) ?? this._runLocal(t.msg)).then(t.res, t.rej);
    }
  }
  /** Give up on workers: stop them all and finish every open task on the main thread (results are the same, only slower); a task that transferred buffers rejects instead (its data is gone) */
  _fallback(msg) {
    if (this.max <= 0) return;   // already on the main thread (a lane on workers, even with a main-thread handler left from an earlier "this time", must still give up)
    if (!this.fails) warnOnce(coded('threads-crash', fmt(STRINGS.crashed, { msg, lane: this.name, n: MAX_FAILS })));
    for (const s of this.workers) s.w.terminate();
    this.workers = []; this.max = 0; this.wants = false; clearTimeout(this._watch); this._watch = 0;
    this._resend();
  }
  /** @internal Tests: kill every worker of the lane at once, as if it had failed for good (the lane runs on the main thread from now on) @param {string} msg */
  crash(msg) { this._fallback(msg); }
  _local() {
    if (!this.handler) {
      // Reserve the setup order now, but only construct a handler for a live lane.
      const init = Promise.resolve().then(() => {
        if (this.handler !== init) return;
        try { return this.local(); }
        catch (err) {
          // Only tasks have a reply. Reject each of them without rejecting a trailing broadcast.
          this.handler = null;
          return () => { throw err; };
        }
      });
      this.handler = this._localReady = init;
      for (const m of this.bcast.values()) this._queueLocalBcast(m);
    }
  }
  /** Forget the main-thread handler once the lane has a worker and no local task is open (it is rebuilt, with the broadcasts, if the lane ever needs it again) */
  _dropLocal() { if (this.handler && !this._localOpen) { this.handler = null; this._localReady = null; } }
  _queueLocalBcast(m) {
    const copy = structuredClone(m), handler = this.handler;
    this._localReady = this._localReady.then(async fn => {
      if (this.handler !== handler) return fn;
      try { await fn(copy); }
      catch (err) { warnOnce(coded('threads-crash', fmt(STRINGS.crashed, { msg: err?.message ?? String(err), lane: this.name, n: MAX_FAILS }))); }
      return fn;
    });
  }
  // The message is cloned like postMessage would, so a handler that changes its input behaves the same in both places
  // A lane disposed meanwhile answers nothing, like a worker it terminated: the code after this wait belongs to a dead engine (lifecycle.js)
  _runLocal(msg) {
    // Subscribe to the current setup chain at dispatch. A later broadcast must follow this call.
    let copy;
    try { copy = structuredClone(msg); this._local(); }
    catch (err) { return Promise.reject(err); }
    this._localOpen = (this._localOpen || 0) + 1;   // counted for open: a local answer also comes back only after the synchronous step() returns
    const done = () => { this._localOpen--; if (this.workers.length) this._dropLocal(); };
    return new Promise((res, rej) => {
      this._localReady
        .then(handler => (this._gone ? undefined : handler(copy)))
        .finally(done)
        .then(v => { if (!this._gone) res(v); }, err => { if (!this._gone) rej(err); });
    });
  }
  /** @internal tasks sent and not yet answered (workers and the local handler) */
  get open() { return this._gone ? 0 : this.tasks.size + (this._localOpen || 0); }
  /**
   * Send a task; resolves with the handler's reply. Typed arrays you list in transfer move to the worker (unusable here afterwards);
   * if that worker then crashes, the task rejects (code threads-transfer) instead of rerunning on the main thread with emptied buffers.
   * The task may be sent again if its worker fails, so do not change msg after run() and make the handler safe to run twice on the same input.
   * @param {any} msg plain data
   * @param {Transferable[]} [transfer]
   * @returns {Promise<any>}
   */
  run(msg, transfer) {
    if (this._gone) return new Promise(() => {});
    this._seen = performance.now();   // wall-clock
    return this._send(msg, transfer) ?? this._runLocal(msg);
  }
  /** Post the task to the least busy worker, borrowing another one while all are busy; null when this lane has no worker (the caller runs it on the main thread) */
  _send(msg, transfer) {
    let slot = this.workers.find(s => !s.drain);   // a worker being handed to another lane (drain) gets no new task, so it can empty
    for (const s of this.workers) if (!s.drain && s.busy < slot.busy) slot = s;
    // Pressure can defer expansion only if an existing worker can take
    // this message. Never force a main-thread fallback or withhold a first worker.
    if (!slot || (slot.busy && !(this._autoExpand && this.workers.length < this.max &&
        this.threads._workBudget?.deferExpansion()))) slot = this._spawn() ?? slot;
    if (!slot || this.max <= 0) return null; // an unsuccessful expansion can also have retired the previous slot
    const id = ++this._id;
    return new Promise((res, rej) => {
      slot.w.postMessage({ id, data: msg }, transfer || []);   // first: a message that cannot be sent rejects here and leaves no task for the watchdog to call stuck
      this.tasks.set(id, { msg, res, rej, moved: !!transfer?.length, slot, t0: performance.now() });   // wall-clock
      // the clock counts from the last reply or heartbeat (or from going busy), not per task: tasks queued behind a long one are not stuck
      if (!slot.busy++) slot.last = performance.now();   // wall-clock
      this._arm();
    });
  }
  // One timer per lane while tasks are open: a busy worker silent (no reply, no heartbeat) for longer than timeout -> that worker is restarted.
  // Two guards against judging wrongly: a heartbeat only proves the worker is alive, so a task open for TASK_LIMIT x timeout fails anyway (a loop that never ends);
  // and when this timer itself came much later than due, the main thread was stalled (a long frame, a paused tab), so the replies and heartbeats waiting in its queue are not counted as silence.
  _arm() {
    if (this._watch || !(this.timeout > 0)) return;
    const due = performance.now() + this.timeout / 2;   // wall-clock
    this._watch = setTimeout(() => {   // wall-clock
      this._watch = 0;
      if (this._gone) return;
      const now = performance.now();   // wall-clock
      if (now - due > this.timeout / 2) { for (const s of this.workers) if (s.busy) s.last = now; }
      else {
        const over = [...this.tasks.values()].find(t => now - t.t0 >= this.timeout * TASK_LIMIT);
        const stuck = over?.slot ?? this.workers.find(s => s.busy > 0 && now - s.last >= this.timeout);
        if (stuck) this._fail(stuck, over ? `a task open for ${this.timeout * TASK_LIMIT} ms` : `no reply or heartbeat for ${this.timeout} ms`);
      }
      if (!this._gone && this.tasks.size) this._arm();
    }, this.timeout / 2);
    this._watch.unref?.();
  }
  /**
   * Send setup data to every worker (no reply). With a key, a later broadcast of the same key replaces it for workers started afterwards.
   * @param {any} msg
   * @param {string} [key]
   */
  broadcast(msg, key = '#' + this._k++) {
    if (this._gone) return;
    msg = structuredClone(msg);   // later workers must receive the same snapshot
    if (!this.workers.length) this._spawn();   // first: a worker started here replays what was broadcast before, then gets this one below, once
    this.bcast.delete(key); this.bcast.set(key, msg);   // workers started later replay it
    for (const s of this.workers) s.w.postMessage({ id: 0, data: msg });
    if (this.handler) this._queueLocalBcast(msg);
  }
  /**
   * Like broadcast(msg, key), but the workers are replaced by fresh ones that start from the broadcasts (this one included): what a worker had loaded is freed with it, which a message to
   * the same worker cannot do for modules. Work still open on a replaced worker runs again on a new one, so use it for pure work only; a task that moved its buffers rejects
   * (the same as a crashed worker). New workers start lazily, with the next run.
   * @param {any} msg @param {string} key
   */
  restart(msg, key) {
    if (this._gone || !this.workers.length) return this.broadcast(msg, key);
    msg = structuredClone(msg);
    this.bcast.delete(key); this.bcast.set(key, msg);
    const old = this.workers; this.workers = [];
    for (const s of old) s.w.terminate();
    // An existing handler needs the new setup first. A handler created during
    // retry reads the saved broadcasts itself and must not get this one twice.
    if (this.handler) this._queueLocalBcast(msg);
    this._resend();
  }
  /** Stop the workers; open tasks never settle */
  dispose() { if (this._gone) return; this._gone = true; clearTimeout(this._watch); this._watch = 0; for (const s of this.workers) s.w.terminate(); this.workers = []; this.tasks.clear(); this.bcast.clear(); this.handler = null; this._localReady = null; this.max = 0; this.threads.lanes.delete(this); }
}

/**
 * engine.threads: worker pool behind createEngine({ threads }). Lanes start their workers lazily; size 0 means everything runs on the main thread.
 * @experimental
 */
export class Threads {
  /** @internal */
  constructor(opt, cores) {
    /** The one worker budget of the engine: lanes and the Draco / KTX2 decoders together never hold more (0 = main thread only) */
    this.size = threadCount(opt, cores);
    /** @internal */ this._workBudget = null;
    /** @internal */ this._automatic = opt == null || opt === true || opt === 'auto';
    /** True when SharedArrayBuffer can be shared with workers (page is cross-origin isolated) */
    this.shared = this.size > 0 && sharedMemory();
    /** @internal */ this.lanes = new Set(); this._made = 0;
    /** @internal ms a worker must be idle before it may be taken or returned (a property so tests can shorten it) */ this.idleMs = IDLE_STEAL_MS;
    this._sweepTimer = 0;
    /** @internal */ this._pure = null;
    /** @internal decoder name -> true: the Draco / KTX2 loaders each hold one worker out of the budget */ this.decoders = new Set();
  }
  /** @internal Workers alive now: every lane's plus the decoders' (never above size, except a decoder, which cannot run without its one worker) @returns {number} */
  get used() { let n = this.decoders.size; for (const l of this.lanes) n += l.workers.length; return n; }
  /** @internal Lanes in use (asked for a worker once or hold one), best first: higher priority, then created earlier */
  _order() { return [...this.lanes].filter(l => l.wants || l.workers.length).sort((a, b) => b.priority - a.priority || a._n - b._n); }
  /** @internal Does the budget (minus what the decoders hold) have a place for this lane? The first `size - decoders` lanes in use do; the rest are pinned to the main thread */
  _entitled(lane) { return this._eligible().includes(lane); }
  _eligible(order = this._order()) { return order.slice(0, Math.max(0, this.size - this.decoders.size)); }
  /**
   * @internal A lane (null: a decoder, which must have one) asks for one more worker. Free budget is always given. Otherwise only a lane the budget has a place for may take a
   * worker, and only an idle one (idleMs) from a lane that does not need it: one the budget has no place for, or the spare workers (beyond its first) of a lane that ranks lower.
   * A lane never loses its last worker to a lane it outranks, and one that was pinned never takes one back, so lanes do not trade workers.
   * A decoder may take any idle worker. False: the task runs on the main thread this time.
   */
  _grant(lane, first) {
    if (this.used < this.size) return true;
    const order = this._order(), mine = order.indexOf(lane), eligible = this._eligible(order);
    if (lane && !eligible.includes(lane)) return false;
    if (lane && this._takeFair(lane, eligible)) return true;
    const now = performance.now();   // wall-clock
    for (const l of this.lanes) {
      if (l === lane) continue;
      const spare = l.workers.length > 1 && (first || order.indexOf(l) > mine);
      if (lane && !spare && eligible.includes(l)) continue;
      const idle = l.workers.find(s => !s.busy && now - s.last >= this.idleMs);
      if (idle) { idle.w.terminate(); l.workers.splice(l.workers.indexOf(idle), 1); return true; }
    }
    return false;
  }
  /** @internal Lanes sharing the budget now: those the budget has a place for that are working (open tasks or very recent ones), plus `also` (the one asking) @returns {Lane[]} */
  _active(also, eligible = this._eligible()) { return eligible.filter(l => l.working || l === also); }
  /**
   * @internal Workers each active lane should hold: 1 each, the rest of the budget (minus the decoders') by weight 1 + priority (priority below 0 counts as 0), rounding left over to the earlier lanes.
   * No lane's share is over its `max`: a lane that would get more is held at its max and the rest is shared again among the others (a share it cannot use would make the pool
   * end another lane's worker for it, fail to start one, and start it again in the donor later).
   * The budget is one number whatever the machine: more cores only make the shares bigger.
   * @param {Lane[]} active @returns {Map<Lane, number>}
   */
  _shares(active) {
    const got = new Map();
    let open = active, budget = this.size - this.decoders.size;
    for (;;) {   // each round holds at least one more lane at its max, so it ends within active.length rounds
      const extra = Math.max(0, budget - open.length), w = open.map(l => 1 + Math.max(0, l.priority)), sum = w.reduce((a, b) => a + b, 0);
      const out = open.map((l, i) => 1 + Math.floor(extra * w[i] / sum));
      let left = budget - out.reduce((a, b) => a + b, 0);
      for (let i = 0; left > 0 && out.length; i = (i + 1) % out.length, left--) out[i]++;
      const over = open.filter((l, i) => out[i] > Math.max(0, l.max));
      if (!over.length) { open.forEach((l, i) => got.set(l, out[i])); break; }
      for (const l of over) { got.set(l, Math.max(0, l.max)); budget -= Math.max(0, l.max); }
      open = open.filter(l => !over.includes(l));
    }
    return new Map(active.map(l => [l, got.get(l)]));
  }
  /**
   * @internal The budget is full and this lane is below its share: take an idle worker now from a lane that has no open task or holds more than its share. True: one was freed for the caller.
   * A lane the budget has no place for never gets here (it is pinned to the main thread), so this keeps "no lane takes one back from a lane that outranks it".
   */
  _takeFair(lane, eligible) {
    const shares = this._shares(this._active(lane, eligible));
    if (lane.workers.length >= shares.get(lane)) return false;
    for (const l of this.lanes) {
      if (l === lane) continue;
      const idle = l.workers.find(s => !s.busy);
      const over = l.workers.length - (l.working ? shares.get(l) ?? 0 : 0);
      if (idle && over > 0) { idle.w.terminate(); l.workers.splice(l.workers.indexOf(idle), 1); return true; }
      // every worker of the donor is busy (a steady lane never empties one): stop feeding the least busy so it empties, then _rebalance hands it over
      const draining = l.workers.filter(s => s.drain).length;
      if (over > draining) { const s = l.workers.filter(x => !x.drain).sort((a, b) => a.busy - b.busy)[0]; if (s) s.drain = true; }
    }
    return false;
  }
  /** @internal A worker of `lane` just finished its last task: when the lane holds more than its share and another working lane is below its own, the worker moves there (it starts a new one) */
  _rebalance(lane, slot) {
    if (this.used < this.size) { slot.drain = false; return; }
    const shares = this._shares(this._active());
    // A handoff terminates and starts a worker. Apply the same expansion rule
    // as _send, continuing past deferred lanes to preserve first/manual grants.
    const need = lane.workers.length <= (shares.get(lane) ?? 0) ? null : [...shares].find(([l, n]) =>
      l !== lane && l.workers.length < n &&
      !(l._autoExpand && this._workBudget && l.workers.some(s => !s.drain) && this._workBudget.deferExpansion()));
    if (!need) { slot.drain = false; return; }   // nobody short (any more): the worker takes tasks again
    slot.w.terminate(); lane.workers.splice(lane.workers.indexOf(slot), 1);
    need[0]._spawn();
  }
  // A decoder may put the pool one over budget (it cannot run without its worker): idle lane workers are returned, one check per idleMs, until the pool fits again
  _sweep() {
    // Mandatory decoders cannot be reclaimed by the lane sweep.
    if (this._sweepTimer || this.used <= Math.max(this.size, this.decoders.size)) return;
    this._sweepTimer = setTimeout(() => {   // wall-clock
      this._sweepTimer = 0;
      const now = performance.now();   // wall-clock
      for (const l of this.lanes) for (const s of [...l.workers]) {
        if (this.used <= this.size) break;
        if (!s.busy && now - s.last >= this.idleMs) { s.w.terminate(); l.workers.splice(l.workers.indexOf(s), 1); }
      }
      this._sweep();
    }, this.idleMs);
    this._sweepTimer.unref?.();
  }
  /**
   * @internal The worker limit for a three.js decoder (DRACOLoader / KTX2Loader setWorkerLimit): each holds one worker out of this budget, so decoders and lanes
   * add up to threads.size. A decoder cannot run with none, so it always gets 1: it takes an idle lane worker, else the pool goes over by one until a lane worker has been idle
   * for idleMs and is returned. Call release when the decoder is disposed (assetLoad.js does so when it has been idle for a while).
   * @param {string} name 'draco' | 'ktx2'
   * @returns {number}
   */
  decoder(name) {
    if (!this.decoders.has(name) && this.used >= this.size) this._grant(null, true);
    this.decoders.add(name); this._sweep(); return 1;
  }
  /** @internal @param {string} name the decoder given to decoder() */
  release(name) { this.decoders.delete(name); }
  /** @internal what engine.describe().threads shows: the budget, who holds it, and every lane's state (workers, main-thread fallback, restarts) */
  describe() {
    return { budget: this.size, used: this.used, shared: this.shared, decoders: [...this.decoders],
      lanes: Object.fromEntries([...this.lanes].map((l, i) => [l.name + (this._dup(l) ? '#' + i : ''), l.describe()])) };
  }
  _dup(l) { return [...this.lanes].filter(o => o.name === l.name).length > 1; }
  /**
   * A lane of workers running one script. create must contain the literal new Worker(new URL('../file.js', import.meta.url), { type: 'module' }) so bundlers find the file.
   * local builds the same handler on the main thread (used when there are no workers).
   * name: shown in engine.describe().threads. priority (default 0): when the budget is smaller than the lanes in use, higher priority keeps its workers, then the lane created first; the others run on the main thread. max: most workers this lane may hold at once (all lanes share the one budget, threads.size).
   * timeout (ms, default 20000, 0 = never): a busy worker with no reply and no heartbeat that long is restarted alone and its tasks go to the new worker; after 3 failures in a row
   * the lane runs on the main thread (one warning, code threads-crash). serve() sends a heartbeat while an async task runs, so a task that is only slow is not stuck.
   * @param {{ create: () => Worker, local: () => (msg: any) => any, name?: string, max?: number, timeout?: number, priority?: number }} opts
   * @returns {Lane}
   * @example
   * const lane = engine.threads.lane({ create: () => new Worker(new URL('../chunkWorker.js', import.meta.url), { type: 'module' }), local: chunkHandler });
   * lane.run({ cx: 0, cz: 0 }).then(r => engine._commits ...);
   */
  lane(opts) { const l = new Lane(this, opts); this.lanes.add(l); return l; }
  /**
   * A typed array other threads can read without a copy: on a SharedArrayBuffer when shared, else an ordinary one (postMessage then copies it).
   * @template {Float32ArrayConstructor | Int32ArrayConstructor | Uint8ArrayConstructor | Uint16ArrayConstructor | Float64ArrayConstructor} T
   * @param {T} Type
   * @param {number} length
   * @returns {InstanceType<T>}
   * @example const heights = engine.threads.array(Float32Array, 256 * 256);
   * @internal
   */
  array(Type, length) {
    const bytes = length * Type.BYTES_PER_ELEMENT;
    return /** @type {any} */ (new Type(this.shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes)));
  }
  /**
   * Turn a self-contained function into one that can run in a worker. It is recompiled from its source text, so it sees only its parameters and globals like Math:
   * a closure variable fails here with a pure-function error naming it (threads on or off behave the same). Used by world.define(kind, { simulate: { far, worker: true } }).
   * @param {Function} fn
   * @param {string} label where it came from, used in error messages
   * @returns {{ fn: Function, src: string, label: string }}
   * @example const grow = engine.threads.pure((rec, dt) => { rec.growth = Math.min(1, rec.growth + dt / 600); }, "world.define('crop', { simulate }) far");
   */
  pure(fn, label) { return compilePure(fn, label); }
  /** @internal the shared lane that runs pure functions (core/threads/pureWorker.js) */
  pureLane() {
    return this._pure ??= this.lane({ name: 'pure', create: () => new Worker(new URL('./pureWorker.js', import.meta.url), { type: 'module' }), local: pureHandler });
  }
  /** @internal tasks open in every lane (tools' stepping waits for them, core/inspect/toolDoor.js) */
  get open() { let n = 0; for (const l of this.lanes) n += l.open; return n; }
  /**
   * @internal Resolve once no lane has an open task or limitMs has passed (true = none open), yielding one macrotask at a time, at least once, so replies that
   * already arrived and the code awaiting them run. Why a MessageChannel and not setTimeout(0): a chain of timers is clamped to 4 ms each
   */
  async idle(limitMs = 2000) {
    const end = performance.now() + limitMs;   // wall-clock: a worker answers in real time
    const ch = new MessageChannel();
    try {
      do await new Promise(r => { ch.port1.onmessage = r; ch.port2.postMessage(0); });
      while (this.open && performance.now() < end);   // wall-clock
      return !this.open;
    } finally { ch.port1.close(); }
  }
  /** @internal engine.dispose calls it */
  dispose() { for (const l of [...this.lanes]) l.dispose(); this._workBudget = this._pure = null; clearTimeout(this._sweepTimer); this._sweepTimer = 0; }
}
