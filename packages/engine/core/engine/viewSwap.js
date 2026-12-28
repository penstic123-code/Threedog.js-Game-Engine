// Four-step view swap transaction bus for `engine.scene` and `engine.camera`:
//   Step 0: validate candidate & reject re-entrant swaps before running any subscriber
//   Step 1: prepare candidate bindings (reversible; rolls back in reverse order on any error)
//   Step 2: commit pointers, core bindings and temporal/exposure history resets synchronously
//   Step 3: notify post-commit observers (errors isolated per observer and reported softly)
//   Step 4: retire outgoing transient resources (errors isolated per step and reported softly)
import { codedError } from '../base/errorHints.js';
import { isThenable, syncOnly } from '../base/validate.js';
import { reportError } from '../base/errors.js';

/**
 * Normalize a subscriber into `{ prepare, notify }`.
 * A function subscriber `(next, prev) => step` participates in `prepare` and may return
 * `{ rollback?(), commit?(), notify?(), retire?() }`. Commit is synchronous and reversible
 * until publication. Use notify for work that needs the published owner.
 * @param {any} sub
 */
function normalizeSubscriber(sub) {
  if (typeof sub === 'function') return { prepare: sub, notify: null };
  if (sub && typeof sub === 'object') {
    return {
      prepare: typeof sub.prepare === 'function' ? sub.prepare.bind(sub) : null,
      notify: typeof sub.notify === 'function' ? sub.notify.bind(sub) : null,
    };
  }
  throw codedError('engine-misuse', 'View swap subscriber must be a function or { prepare?, notify? } object', TypeError);
}

/**
 * Create the per-engine 4-step scene/camera swap transaction coordinator.
 * @param {any} engine
 */
export function createViewSwapBus(engine) {
  const sceneSubs = new Set();
  const cameraSubs = new Set();
  let activeKind = null;

  const swapErrorCode = () => (
    engine.host?.prepareSceneSwap || engine.host?.acceptScene ||
    engine.host?.prepareCameraSwap || engine.host?.acceptCamera
      ? 'native-view-swap'
      : 'engine-misuse'
  );

  function subscribe(set, sub) {
    const entry = normalizeSubscriber(sub);
    set.add(entry);
    return { remove() { set.delete(entry); } };
  }

  /**
   * Execute a 4-step view swap transaction (`prepare -> commit -> notify -> retire`).
   * @param {'scene' | 'camera'} kind
   * @param {any} prev
   * @param {any} next
   * @param {{
   *   validate: (next: any) => void,
   *   builtInPrepares?: (((next: any, prev: any) => any) | null | undefined)[],
   *   stageBegin?: (next: any) => void,
   *   stageEnd?: () => void,
   *   commitCore: (next: any, prev: any) => void,
   *   retireCore?: (next: any, prev: any) => void,
   * }} spec
   */
  function runSwap(kind, prev, next, spec) {
    if (activeKind !== null) {
      const msg = kind === 'scene' && activeKind === 'scene'
        ? 'Cannot replace a scene while validating another scene'
        : `Cannot replace engine.${kind} while an engine.${activeKind} swap is already in progress`;
      throw codedError(swapErrorCode(), msg);
    }
    if (next === prev) return false;

    // Step 0: Pure validation before any prepare subscriber runs.
    spec.validate(next);

    const subs = kind === 'scene' ? [...sceneSubs] : [...cameraSubs];
    const staged = [];
    activeKind = kind;

    const sync = (value, phase) => {
      if (isThenable(value)) {
        // The swap cannot await a hook. Observe its eventual rejection as well as rejecting the contract violation.
        Promise.resolve(value).catch(err => reportError(engine, err, `${kind} swap ${phase}`, { soft: true }));
        syncOnly(value, `${kind} swap ${phase}`, true);
      }
      return value;
    };
    const stage = prepare => {
      if (!prepare) return;
      const step = sync(prepare(next, prev), 'prepare');
      if (step && typeof step === 'object') staged.push(step);
    };
    const failures = [];
    const isolated = (step, phase) => {
      try { sync(phase === 'notify' ? step.notify?.(next, prev) : step[phase]?.(), phase); }
      catch (err) {
        if (phase === 'commit') failures.push(err);
        else reportError(engine, err, `${kind} swap ${phase}`, { soft: true });
      }
    };
    try {
      let builtIns = 0;
      try {
        try {
          spec.stageBegin?.(next);
          for (const prep of spec.builtInPrepares ?? []) stage(prep);
          builtIns = staged.length;
          for (const sub of subs) stage(sub.prepare);
          // Subscriber failure must still be reversible: the old stream, batches and bindings are live here.
          for (let i = builtIns; i < staged.length; i++) sync(staged[i].commit?.(), 'commit');
        } finally { spec.stageEnd?.(); }

        spec.commitCore(next, prev);
      } catch (err) {
        if (engine[kind] !== next) {
          for (let i = staged.length - 1; i >= 0; i--) isolated(staged[i], 'rollback');
          throw err;
        }
        failures.push(err);
      }

      // Once published, finish the host and post stack even if another binding failed.
      for (let i = 0; i < builtIns; i++) isolated(staged[i], 'commit');
      // Observers cannot veto the published view or prevent outgoing resources from retiring.
      for (const step of staged) isolated(step, 'notify');
      for (const sub of subs) isolated(sub, 'notify');
      for (const step of staged) isolated(step, 'retire');
      if (spec.retireCore) isolated({ retire: () => spec.retireCore(next, prev) }, 'retire');
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, `${kind} swap failed after publication`);
    } finally {
      activeKind = null;
    }
    return true;
  }

  return {
    get activeKind() { return activeKind; },
    onSceneSwap: sub => subscribe(sceneSubs, sub),
    onCameraSwap: sub => subscribe(cameraSubs, sub),
    runSwap,
  };
}
