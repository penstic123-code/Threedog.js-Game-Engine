import { codedError } from '../base/errorHints.js';
import { reportError } from '../base/errors.js';
// Fixed-step publication and lifetime. No graphics, game services or persistence dependencies.
export class Runtime {
  constructor(headless) {
    this.headless = this.halted = headless;
    this.failure = this.error = this.startup = this.flight = null;
    this.stepping = this.calling = false;
    this.busy = this.closed = this.replacing = false;
    this.committed = 0;
    this.scope = new Set();
    this.beforeSceneChange = this.streamState = null;
    this.compute = this.prepareRead = this.view = this.build = this.settle = this.sound = null;
    this._pending = [];
    this._waiters = [];
  }

  // A handle may move to a longer-lived owner before this scope ends.
  adopt(handle, always = false) {
    if (this.closed) { handle.remove(); return false; }
    if (!always && this.isSetup?.()) return false;
    this.scope.add(handle);
    return true;
  }
  release(handle) { this.scope.delete(handle); return handle; }
  reclaim(tidy) {
    for (const handle of [...this.scope].reverse()) {
      if (this.scope.delete(handle)) tidy(() => handle.remove());
    }
  }

  sync() { return this.prepareRead?.() ?? null; }
  whenIdle() {
    if (!this.busy) return this.failure ? Promise.reject(this.failure) : Promise.resolve();
    return new Promise((resolve, reject) => this._waiters.push({ resolve, reject }));
  }
  // A synchronous hook can hand its caller a receipt for work scheduled by this step.
  // The loop never waits on that receipt: only the end of the step can start the work.
  ownsReceipt(value) {
    return this._pending.some(job => job.receipt === value);
  }
  afterCommit(fn, receipt = null, cancel = null) {
    if (this.closed || this.failure) return false;
    if (this.busy) this._pending.push({ fn, receipt, cancel });
    else fn();
    return true;
  }

  // Direct JS writes cannot be undone in general. A failed step poisons publication until
  // the owner disposes and rebuilds. Recoverable operations roll back their own write set.
  advance(owner, dt) {
    if (this.failure) throw this.failure;
    if (this.closed) return;
    if (this.busy) throw codedError('engine-misuse', 'A simulation step is already in flight');
    this.busy = true;
    try {
      this.calling = true;
      owner._beginFixed(dt);
      const wait = this.closed ? null : this.compute?.(dt);
      this.calling = false;
      if (wait && typeof wait.then === 'function') {
        this.flight = Promise.resolve(wait).then(
          () => this._finish(owner), error => this._fail(owner, error));
        return this.flight;
      }
    } catch (error) { return this._fail(owner, error); }
    this._finish(owner);
  }

  _finish(owner) {
    if (this.closed) return this._end(owner);
    try {
      this.calling = true;
      owner._fixedTail();
      if (!this.closed) this.committed = owner.time.tick;
    } catch (error) { return this._fail(owner, error); }
    this._end(owner);
  }

  _fail(owner, error) {
    this.halted = true;
    this.failure = error instanceof Error ? error : new Error(String(error));
    if (!this.failure._reported && owner?.events && owner?.host) {
      this.failure._reported = true;
      reportError(owner, this.failure, 'fixed step');
    }
    this._end(owner);
    throw this.failure;
  }

  _end(owner) {
    const failed = this.failure || this.closed;
    this.calling = this.busy = false;
    this.flight = null;
    owner.input.endFixed();
    if (this._waiters.length) for (const w of this._waiters.splice(0)) {
      if (failed) w.reject(this.failure ?? new Error('Runtime closed')); else w.resolve();
    }
    if (this._pending.length) {
      const jobs = this._pending.splice(0);
      let i = 0;
      try {
        if (!failed) while (i < jobs.length && !this.closed) jobs[i++].fn();
      } finally {
        // A failed step, teardown or a throwing earlier hook must settle every skipped receipt.
        while (i < jobs.length) jobs[i++].cancel?.();
      }
    }
  }
}

// Modules borrow a handle lifetime without access to the step, save or renderer internals.
export function adoptTransient(e, handle) { return e._runtime.adopt(handle); }
export function releaseTransient(e, handle) { e._runtime.release(handle); }
