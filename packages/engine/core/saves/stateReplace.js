import { reportError } from '../base/errors.js';
// State replacement transactions (saves.apply / load, session.newGame / load / quit, applyState):
// - Serialized queue: one replacement runs at a time in request order; same-key requests join the tail.
// - Idle jobs apply synchronous parts immediately. Their turn includes afterLoad, rollback and publication.
// - Lifecycle markers: `replacing` spans save reading through part loads, afterLoad, and rollback; `hold()` freezes fixed steps only while awaiting; `restoring` keeps the marker and freeze until rollback completes.
// - Turn identity: `load(data, ctx)` and `afterLoad(engine, ctx)` receive the job's frozen turn token (an empty object). Pass it as `{ turn }` to `level.load`, `content.load`, `saves.load`, `session.newGame` and the like: a request carrying the running job's turn runs inside it (`whenTurnFree`); a new replacement asked with it inlines only inside an outer whole container (e.g. UrlState) when no replacement is running, and otherwise queues after the current job.
// - Completion: jobs that changed state emit `state:replaced { undone }` at the end of their turn; `stateTurn()` pauses autosave across multi-step transitions.
import { DEV, warnOnce } from '../base/validate.js';
import { coded, codedError } from '../base/errorHints.js';

const NESTED = "something has waited long behind a state replacement that has not ended. If it was asked inside a save part's load() or a module's afterLoad and awaited, it waits for itself: "
  + 'pass the turn they get to level.load / content.load ({ turn }) and it goes at once; a new saves.apply / load / save or session.newGame / load / quit starts after the running one, so do '
  + 'not await it there, or ask from a save:loaded or session:start listener';
const STALL_MS = 3000;   // a dev hint only: a slow download behind a load is told too, and the words say "if"
const FREEZE = 'threedog:state-replace';   // a namespaced owner: a game's own freeze('load') must not be released by (or release) the engine's

/** @internal One state replacement at a time, and the marker that says one is under way (top of the file) */
export class StateReplace {
  constructor(engine) {
    this.engine = engine;
    /** The job holding the turn, or null */ this.job = null;
    /** Jobs waiting for the turn, oldest first */ this.waiting = [];
    /** When the turn last changed hands (performance.now) */ this.moved = 0;
    /** True from reading a save until its load or rollback ended */ this.replacing = false;
    /** The freeze while the replacement waits on something */ this.freeze = null;
    /** How many stateTurns are open */ this.turns = 0;
    /** Restore jobs (restoring) not ended yet: while any is, end() leaves the marker and the freeze on */ this.restores = 0;
    /** Which saved state the game holds: moves when a load starts changing parts, goes back when it fails. A level change does not move it, so what a level load's caller asked next survives (commits.epoch moves for both) */ this.generation = 0;
    /** @internal Turn currently running synchronously inside load() / afterLoad(): detects missing { turn } immediately in dev */ this._syncTurn = null;
  }

  /** A replacement might still require another frame. A writer taking a read turn can finish on halt. */
  get pendingReplacement() { return !!(this.replacing || this.turns || this.job?.turn || this.waiting.some(job => job.turn)); }

  /** @internal Run fn synchronously while recording its active turn (for instant dev diagnostics if a nested request forgets { turn }) */
  withTurn(turn, fn) {
    const prev = this._syncTurn;
    this._syncTurn = turn;
    try { return fn(); } finally { this._syncTurn = prev; }
  }

  /**
   * Run fn when its turn comes: at once when idle, else after the jobs before it. Returns what fn returned, as a Promise.
   * @param {string | null} key  same key as the last job in line: join it instead of running again
   * @param {() => any} fn
   * @param {{ turn?: object }} [o]
   *   turn: the turn of the request asking. When it is the running one, fn is part of that request and runs now, inside it: in line it would wait for itself
   * @returns {Promise<any>}
   */
  run(key, fn, { turn } = {}) {
    if (this.closed) return Promise.resolve(false);
    if (turn && this.job?.turn === turn && !this.replacing) {
      try { return Promise.resolve(fn()); } catch (err) { return Promise.reject(err); }
    }
    const last = this.waiting.at(-1) ?? this.job;
    if (key && last?.key === key) return last.done;
    const job = { key, fn, done: null, settle: null, turn: Object.freeze({}) };
    job.done = new Promise(res => { job.settle = res; });
    if (this.job) this._line(job); else this._start(job);
    return job.done;
  }

  /** @internal Wait for an in-flight async host fixed step and sync any GPU-resident data columns before reading or replacing state; null when ready synchronously. */
  _beforeAccess() {
    const rt = this.engine._runtime;
    const sync = () => {
      if (this.closed || this.engine.signal?.aborted) throw codedError('state-closed', 'State access ended with the engine.');
      if (rt.failure) throw rt.failure;
      return rt.sync();
    };
    return rt.busy ? Promise.resolve(rt.whenIdle()).then(sync) : sync();
  }

  /** Publish requests in call order at commit. Never report acceptance as completion. */
  submit(fn) {
    const e = this.engine, rt = e._runtime;
    const closed = () => this.closed || rt.closed || e.signal?.aborted || rt.failure;
    if (closed()) return Promise.resolve(false);
    if (!rt.busy) return fn();
    if (!rt.calling) return rt.whenIdle().then(() => closed() ? false : fn());
    let settle, fail;
    const receipt = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
    // Fire-and-forget hooks still report unexpected errors. Observers get the original rejection.
    receipt.catch(error => reportError(e, error, 'State request after commit', { soft: true }));
    rt.afterCommit(() => {
      try { settle(closed() ? false : fn()); } catch (err) { fail(err); }
    }, receipt, () => settle(false));
    return receipt;
  }

  close() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) (job.cancel ?? job.settle)(false);
  }

  /** @internal Build a read job whose collect runs inside the turn while its result settles outside it; whole: the turn lasts until fn's Promise settled. onTurn: see read */
  _readJob(fn, whole = false, onTurn = null) {
    let give, given = false;
    const resolveOnce = v => { if (!given) { given = true; give(v); } };
    return {
      key: null,
      onTurn,
      fn: () => { let out; try { out = fn(); } catch (err) { out = Promise.reject(err); } resolveOnce(out); return whole ? out : undefined; },
      done: new Promise(res => { give = res; }),
      settle(p) { Promise.resolve(p).catch(err => { if (!given) resolveOnce(Promise.reject(err)); }); },
      cancel: value => resolveOnce(value),
    };   // a throw reaches the one who asked, and the line goes on
  }

  /**
   * Read the whole state when no replacement is under way or waiting: at once when idle, else in line (top of the file).
   * whole: the turn is held until fn's Promise settled, so no load, newGame or door trip starts while a read spread over several frames (saves.save) is half done.
   * onTurn: called the moment the turn is this read's, before it waits for access (an async data step, a GPU readback). saves.save freezes gameplay there: frozen
   * earlier, a replacement ahead in line that waits for a fixed step (a door trip waiting a tick) would never get it, and both would wait until the line's timeout
   * @param {() => Promise<any>} fn  its collect runs in the turn; what it returns settles outside it (inside it with whole)
   * @param {{ whole?: boolean, onTurn?: (() => void) | null }} [o]
   * @returns {Promise<any>}
   */
  read(fn, { whole = false, onTurn = null } = {}) {
    if (this.closed) return Promise.reject(codedError('state-closed', 'State access ended with the engine.'));
    if (!this.job) {
      onTurn?.();
      let wait;
      try { wait = this._beforeAccess(); } catch (err) { return Promise.reject(err); }
      if (!wait && !whole) return fn();
      const job = this._readJob(fn, whole);
      // Hold this.job while awaiting _beforeAccess so GPU steps and replacements cannot interleave.
      this._start(job, wait ?? null);
      return job.done;
    }
    const job = this._readJob(fn, whole, onTurn);
    this._line(job);
    return job.done;
  }

  /**
   * A failed pack is putting the old state back: gameplay and everything in line wait until p settled (top of the file). Next in line, so the transaction it ends is not overtaken.
   * @param {Promise<any>} p
   */
  restoring(p) {
    // the job ends itself once p settled and its turn came (_start's next). Asked while another job runs (an atomic op inside applyState), that job's own end()
    // must not drop the marker, and nothing else would raise it again: restores keeps it on until this one ends
    // Undo already started. Its caller sees its result even when our queue closes before its turn.
    const done = Promise.resolve(p);
    done.catch(() => { /* the caller owns the rejection, even if our queued restore is cancelled */ });
    if (this.closed) return;
    const job = { key: null, fn: () => done, done, settle() {}, restoring: true,
      cancel: () => { this.restores--; this.end(); } };
    this.restores++; this.begin(); this.hold();
    if (this.job) this.waiting.unshift(job); else this._start(job);
  }

  /**
   * Wait in line. An awaited request a load() made without its turn waits for itself, and nothing can tell it from a click: dev says so when it stalls, and with no sign of
   * life for loading.timeoutMs the job fails, in every build. Life is the line moving or a load task's phase: a replacement awaiting something no task reports shows none.
   */
  _line(job) {
    const L = this.engine.loading, since = performance.now();   // measure: the limit is a wall clock, a stepped or frozen engine runs no frames
    this.waiting.push(job);
    if (DEV && this._syncTurn && this.job?.turn === this._syncTurn) warnOnce(coded('save-nested', NESTED), 'save-nested');
    if (L) job.done = L._limit(job.done, () => (this.waiting.includes(job) ? Math.max(since, this.moved, L.lastAt) : null), () => {
      const i = this.waiting.indexOf(job); if (i >= 0) this.waiting.splice(i, 1);
      return codedError('save-nested', NESTED);
    });
    if (DEV && !this.engine.signal?.aborted) {
      const sig = this.engine.signal;
      let timer;
      const stop = () => { clearTimeout(timer); sig?.removeEventListener('abort', stop); };
      timer = setTimeout(() => { stop(); if (this.waiting.includes(job)) warnOnce(coded('save-nested', NESTED), 'save-nested'); }, STALL_MS);   // debug: a dev hint on real time, gameplay never reads it
      sig?.addEventListener('abort', stop, { once: true });
      job.done.then(stop, stop);
    }
  }

  /** Start a job; its turn ends when fn's result settled, whichever way (a failed job must not block the next) */
  _start(job, preWait = undefined) {
    this.job = job;
    this.moved = performance.now();   // measure: a sign of life for those in line
    const next = () => {
      if (this.job !== job) return;
      if (job.restoring) job.cancel();
      // the notice is still this job's turn: a load asked in a state:replaced listener goes in line. Were the turn cleared first, that load would start at once and the
      // job in line beside it right after (review l2 #1).
      if (job.changed && !this.closed && !this.engine.signal?.aborted) {
        this.engine.events.emit('state:replaced', { undone: job.changed === 'undone' });
      }
      if (this.job !== job) return;
      this.job = null;
      this._next();
    };
    let wait;
    try {
      job.onTurn?.();
      wait = job.restoring ? null : (preWait !== undefined ? preWait : this._beforeAccess());
    } catch (err) { wait = Promise.reject(err); }
    if (!wait) {
      let out;
      try { out = job.fn(); } catch (err) { out = Promise.reject(err); }
      if (typeof out?.then === 'function') Promise.resolve(out).then(next, next);
      else next();
      job.settle(out);
      return;
    }
    const hold = this.engine.time.freeze('threedog:state-access');
    const out = wait.then(() => this.closed ? (job.cancel?.(false), false) : job.fn())
      .finally(() => hold.remove());
    out.then(next, next);
    job.settle(out);
  }
  /** The one place the next job starts: only when no job holds the turn, so a job ending inside another's notice cannot start a second one beside it */
  _next() {
    if (this.job || this.closed) return;
    const n = this.waiting.shift();
    if (n) this._start(n);
  }

  /** The state starts being replaced (the marker's span: top of the file) */
  begin() { this.engine._runtime.replacing = this.replacing = true; }
  /** This turn's job changed the state, or (undone) put the old one back: state:replaced says so when it ends */
  changed(undone = false) {
    this.job.changed = undone ? 'undone' : true;
  }
  /** Only the turn that raised the marker can release it. */
  endOf(job) { if (this.job === job) this.end(); }
  /** The replacement waits on something: stop fixed steps until end() */
  hold() { this.freeze ??= this.engine.time.freeze(FREEZE); }
  /** The load or its rollback ended */
  end() { if (this.restores) return; this.engine._runtime.replacing = this.replacing = false; this.freeze?.remove(); this.freeze = null; }
}

/**
 * @internal A change of several steps is under way until the handle's remove() (top of the file).
 * @param {any} e
 * @returns {{ remove(): void }}
 */
export function stateTurn(e) {
  const q = e.saves?._replace;
  if (!q) return { remove() {} };
  let open = true;
  q.turns++;
  return { remove() { if (open) { open = false; q.turns--; } } };
}

/**
 * @internal A failed pack is putting the old state back: everything in line and gameplay wait until p settled (top of the file).
 * @param {any} e
 * @param {Promise<any>} p
 */
export function whileRestoring(e, p) { e.saves?._replace?.restoring(p); }

/**
 * @internal Run fn behind the replacements in line (at once when none is), or at once when turn is the one running (top of the file).
 * @template T
 * @param {any} e
 * @param {() => T | Promise<T>} fn
 * @param {object} [turn]  what the caller's load() or afterLoad was given
 * @returns {T | Promise<T>}
 */
export function whenTurnFree(e, fn, turn) {
  if (!e.saves?._replace) return fn();
  return liveTurn(e, turn) ? fn() : e.saves._replace.read(fn);
}

/** @internal Is this the turn of the replacement running now? A turn kept after its load ended is an outside request, like no turn at all @param {any} e @param {object} [turn] */
export const liveTurn = (e, turn) => !!turn && e.saves?._replace?.job?.turn === turn;

