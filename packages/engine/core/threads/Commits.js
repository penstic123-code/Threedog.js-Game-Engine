// How background results take effect: engine._commits.
// Background results that affect gameplay (chunk collision, spread-over-frames jobs that change gameplay state, future navmesh, entity spawns...) do not take effect "whenever they finish" --
// that depends on machine speed and background-thread queueing -- but on a fixed-step tick decided when the request is made:
//   const t = engine._commits.request({ apply: r => change gameplay state with the result, fallback: () => compute the same result on the main thread now, valid: () => still wanted? });
//   when the background work finishes: t.resolve(result); when no longer wanted: t.remove()
// At the due tick (engine.time.tick at request + lag, default 30 steps = 0.5 s) requests take effect in a stable order (due tick, then request order):
//   finished -> apply(result); not finished -> apply(fallback()) (stats.late +1; a background result that arrives later is ignored); valid() false -> dropped.
// A save load or level change (invalidate) drops the requests that have no valid: they were made for the old world (a load that fails gives them back: the old world stays). A request with valid decides itself
// (terrain colliders survive a load because the terrain is the same; pass valid when your result belongs to state a load replaces).
// So sync, async, delayed or out-of-order returns all give the same gameplay state at the same tick for the same input. Fixed steps do not run while frozen, so due time stops too.
// Requests registered during loading (before engine.ready): start() calls rebase() when done and timing restarts from the playable moment (load time varies by machine and must not count); lag 0 takes effect right then.
// Results that only affect visuals (model upload, far scenery, particles) need not go through here; show them when ready.

import { Heap } from '../base/heap.js';

// Without a host that has an error log (data-core worlds), a failing apply or a missing fallback is a plain exception.
const DEFAULT_HOOKS = {
  report: (_host, err) => { throw err; },
  noFallback: () => new TypeError('commits.request() needs a fallback: it is computed on the main thread when due and the result is not ready'),
};

/**
  * engine._commits: background results that affect gameplay take effect on a fixed-step tick decided at request time, in a stable order; if not finished when due, the fallback is computed on the main thread.
  * Sync, async, delayed and out-of-order returns give the same gameplay state at the same tick for the same input. Results that only affect visuals need not go through here.
 */
// Host-agnostic on purpose: error reporting is injected (services.js passes the engine's), so this file imports nothing from the engine
// and data-core can reuse it with a plain host.

export class Commits {
  /**
   * @internal
   * @param {{ time: { tick: number } }} engine the host: only time.tick is read
   * @param {{ report: (host: any, err: any, key: string) => void, noFallback: () => Error }} [hooks] report: where a throwing apply goes; noFallback: the error for a request without fallback
   */
  constructor(engine, hooks = DEFAULT_HOOKS) {
    /** @internal */ this.engine = engine;
    /** @internal */ this.hooks = hooks;
    /** Default delay (fixed steps); 30 = 0.5 s */
    this.lag = 30;
    /** @internal ordered by due, then seq */ this.queue = new Heap((a,b) => a.due < b.due || (a.due === b.due && a.seq < b.seq));
    /** @internal */ this._seq = 0;
    /** @internal bumped by invalidate (save load, level change); requests without valid from an older epoch are dropped */ this.epoch = 0;
    /** @internal Rolling back the current world must never recycle a previously issued epoch. */ this._issued = 0;
    /** Totals: applied, fallbacks used because not finished when due, dropped because valid() was false */
    this.stats = { applied: 0, late: 0, dropped: 0 };
  }
  /** Number of requests not yet applied @returns {number} */
  get pending() { return this.queue.size; }
  /**
   * Register a request: resolve(result) when the background work finishes, remove() if no longer wanted. apply changes gameplay state with the result; fallback computes the same result on the main thread (required); valid says whether it is still wanted when due
   * @template [T=any]
   * @param {{ apply: (result: T) => void, fallback: () => T, valid?: (() => boolean) | null, lag?: number }} opts
   * @returns {{ due: number, resolve: (result: T) => void, remove: () => void }}
   * @example const t = engine._commits.request({ apply: r => { state.path = r; }, fallback: () => computePath() });
   * pathWorker.then(r => t.resolve(r));
  */
  request(opts) {
    const { apply, fallback, valid = null, lag = this.lag } = opts;
    if (typeof fallback !== 'function') throw this.hooks.noFallback();
    if (!Number.isFinite(lag) || lag < 0 || typeof apply !== 'function') throw TypeError('commits.request() expects a finite nonnegative lag and an apply function');
    const t = { hi: -1, due: this.engine.time.tick + Math.max(1, lag), lag, seq: this._seq++, apply, fallback, valid, epoch: this.epoch, done: false, result: undefined, canceled: false };
    this.queue.push(t);
    const remove = () => {
      if (t.hi >= 0) { this.queue.remove(t); this.stats.dropped++; }
      t.canceled = true;
    };
    return { due: t.due, resolve: r => { if (!t.done && !t.canceled && t.hi >= 0) { t.done = true; t.result = r; } }, remove };
  }
  /** @internal Called by the engine at the start of each fixed step: due requests take effect in order */
  tick(now) {
    while (this.queue.size && this.queue.top().due <= now) {
      const t = this.queue.pop();
      // each request on its own: one that throws must not push the next ones due to a later tick, or to never, in a frozen dev game
      try {
        if (t.canceled || (t.valid ? !t.valid() : t.epoch !== this.epoch)) { this.stats.dropped++; continue; }
        if (!t.done) { t.result = t.fallback(); t.done = true; this.stats.late++; }
        if (t.canceled) { this.stats.dropped++; continue; }   // the fallback itself gave up on the request (a job that failed): nothing to apply
        t.apply(t.result);
        this.stats.applied++;
      } catch (err) { this.hooks.report(this.engine, err, 'background result apply (commits)'); }
    }
  }
  /** @internal Called when start() finishes loading and when a new playthrough restarts the tick: pending requests restart timing from now (due = now + lag); lag 0 takes effect immediately */
  rebase() {
    const now = this.engine.time.tick, list = this.queue.a.slice();
    this.queue.clear();
    for (const t of list) { t.due = now + t.lag; this.queue.push(t); }
    this.tick(now);
  }
  /** @internal Drop all requests (engine.dispose calls it) */
  dispose() { this.queue.clear(); }
  /** @internal A save load or level change replaced the world: results requested for the old one must not land on the new one (counted as dropped).
   *  Returns undo() for a load that failed; a level change since then keeps them dropped, the world they were for has been rebuilt */
  invalidate() { const was = this.epoch, mine = ++this._issued; this.epoch = mine; return () => { if (this.epoch === mine) this.epoch = was; }; }
}
