// Atomic ops (op definition atomic: true): world records, inventory / containers and vars written during run are kept or all undone.
// How: the save parts declared atomic are copied before run and loaded back (as an op write) if run fails or throws. Honest limits, also in recipe 03:
//   - it costs one save of those parts per run. A failed op checks whether an empty part stayed empty.
//   - events already emitted, and anything outside the atomic parts (sound, animation, DOM, other modules' saves), are NOT undone: put such side effects in the op's `after`;
//   - ops called from an atomic run join it: their `after` hooks wait for the outermost commit.
// Which parts: the ones whose module declared saves.define(key, { atomic: true }) (core names no module; a game's own part can opt in the same way). An engine part that does
// not says why in notAtomic: a part nobody asked stays changed while the rest rolls back (rule R67).
// Rollback does not run afterLoad hooks (no model rebuild): atomic state must be plain data a load restores by itself. Events the load would emit are muted
// (the run's own events already went out and cannot be recalled), the trace gets one 'ops:rollback' note, and once events are on again one public 'op:rolledBack' { op, parts }
// goes out, for what is derived from the run's events.
// The parts go back through the loop every load uses (restoreParts, saveApply.js): a part that throws is reported and the rest still go back. The rollback is
// synchronous, like run, can and the hooks: an atomic part's load() that returns a Promise is refused (engine-misuse) and not waited for. Were it waited for,
// the outer op of a failed nested one would commit first and the pending load write the old value over it later, its change events past the mute. The world keeps the models of records that came back unchanged (world/persist.js), so a failed shop op does not tear down the scene.

import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { rollbackPoint, restoreParts } from '../saves/saveApply.js';

/** Copy the atomic parts before the run. @internal */
export function snapshot(e) { return e.saves ? rollbackPoint(e.saves, 'atomic op', { atomic: true }) : { count: 0 }; }

/** Put a snapshot back (guarded writes allowed, change events muted) @internal */
export function rollback(e, snap, op) {
  const ev = e.events, parts = snap.count;
  if (parts) for (const [k, cause] of restoreParts(e.saves, snap, 'atomic op rollback')) {
    const detail = cause ? `could not be restored: ${cause.message ?? cause}` : 'keeps what the op wrote: its save() gave nothing before the op and it has no new-game state to go back to';
    const err = codedError('rollback-incomplete', `atomic op rollback: save part '${k}' ${detail}`);
    reportError(e, Object.assign(err, { part: k, cause }), `ops rollback of '${k}'`);
  }
  if (ev.traceSize > 0) ev.note('ops:rollback', { data: { parts } });
  // the run's own events (quest:step, ...) went out and cannot be recalled: this one tells what is derived from them (a HUD marker) to read the state again
  e.ops._rolled.push(() => ev.emit('op:rolledBack', { op, parts }));   // told by runOp once the failed run is off the stack and out of the transaction: a listener's op is then an ordinary top-level one
}

/** Mark the history entries a rolled-back run left behind (committed nested ops deeper than it) as failed with code 'rolledBack' @internal */
export function markRolledBack(ops, seq, depth) {
  for (const h of ops._ring) if (h.seq > seq && h.depth > depth && h.ok) { h.ok = false; h.code = 'rolledBack'; }
}
