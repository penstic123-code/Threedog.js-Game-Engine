// Who registered which op, save part and describe name (engine.dev.catalog() reads it, core/inspect/catalog.js): engine.use and module init take a snapshot
// of the names before and after. It runs on every install, so it is in the first load; the catalog reader that shows it is in the lazy inspect chunk.
/** @internal every op / save part / describe name registered now, as 'op:x' / 'save:x' / 'describe:x' @param {any} e */
export const keysOf = e => [
  ...[...e.ops.defs.keys()].map(k => 'op:' + k),
  ...[...e.saves.providers.keys()].map(k => 'save:' + k),
  ...[...(e.describe?._extras?.keys() ?? [])].map(k => 'describe:' + k),
];
/** @internal the record of who registered what, on the engine @param {any} e */
export const track = e => e._catalog ??= { core: null, owner: new Map() };

/** @internal before a module's install / init: names registered so far (the first call also fixes what counts as core) */
export function catalogSnap(e) {
  const c = track(e), now = new Set(keysOf(e));
  c.core ??= now;
  return now;
}
/** @internal after it: the names that appeared since snap belong to that module */
export function catalogClaim(e, name, snap) {
  const c = track(e);
  for (const k of keysOf(e)) if (!snap.has(k) && !c.owner.has(k)) c.owner.set(k, name);
}
