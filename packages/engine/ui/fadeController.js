// Host-agnostic screen fade controller: one cover per owner, showing the darkest, driven by engine.onFrame.
import { codedError } from '../core/base/errorHints.js';
import { readParams, keysSchema } from '../core/base/params.js';

const FADE_SCREEN_SCHEMA = keysSchema(['seconds', 'owner'], {}, { seconds: { type: 'number', min: 0, optional: true } });   // non-number becomes NaN: promise never resolves and hook runs forever

/**
 * Validate fadeScreen arguments and parse options.
 * @param {any} _engine
 * @param {number} to
 * @param {{ seconds?: number, owner?: string }} [opts]
 * @returns {{ seconds: number, owner: string }}
 * @internal
 */
export function parseFadeScreen(_engine, to, opts) {
  const { seconds = 0.5, owner = 'game' } = readParams('fadeScreen()', FADE_SCREEN_SCHEMA, opts);
  if (!(Number.isFinite(to) && to >= 0 && to <= 1)) {
    throw codedError('engine-misuse', `fadeScreen(engine, to): to is a number from 0 (clear) to 1 (fully covered), got ${JSON.stringify(to) ?? typeof to}`);
  }
  return { seconds, owner };
}

/**
 * Create a per-engine fade controller that drives `applyOpacity(top)` from 0..1 across owners.
 * @param {any} engine
 * @param {(top: number) => void} applyOpacity
 * @returns {{ run(to: number, seconds: number, owner: string): Promise<void>, dispose(): void }}
 * @internal
 */
export function createFadeController(engine, applyOpacity) {
  const by = new Map();
  let hook = null, lastTop = -1;
  const hasPending = () => {
    for (const f of by.values()) if (f.done) return true;
    return false;
  };
  const detach = () => {
    if (!hook) return;
    hook.remove();
    hook = null;
  };
  const stepEntry = (f, k) => {
    f.value = f.from + (f.to - f.from) * k;
    if (k >= 1 && f.value <= 0) by.delete(f.owner);   // cleared owner holds nothing
    let top = 0;
    for (const x of by.values()) if (x.value > top) top = x.value;
    if (top !== lastTop) {
      lastTop = top;
      applyOpacity(top);
    }
    if (k >= 1) f.done?.();
  };
  const attach = () => {
    if (hook) return;
    hook = engine.onFrame(dt => {
      for (const f of by.values()) {
        if (!f.done) continue;
        f.t += dt;
        stepEntry(f, f.t >= f.d ? 1 : f.t / f.d);
      }
      if (by.size === 0 || !hasPending()) detach();
    });
  };
  return {
    run(to, seconds, owner) {
      let f = by.get(owner);
      if (!f) by.set(owner, f = { owner, value: 0, from: 0, to: 0, t: 0, d: 0, done: null });
      f.done?.();
      Object.assign(f, { from: f.value, to, t: 0, d: seconds, done: null });
      const p = new Promise(res => { f.done = () => { f.done = null; res(); }; });
      if (seconds <= 0) stepEntry(f, 1);
      if (by.size > 0 && hasPending()) attach();
      else detach();
      return p;
    },
    dispose() {
      detach();
      for (const f of by.values()) f.done?.();
      by.clear();
      lastTop = -1;
    },
  };
}
