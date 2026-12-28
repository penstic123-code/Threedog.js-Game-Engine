// Who registered which op, save part and describe name (engine.dev.catalog() reads it, core/inspect/catalog.js): engine.use and module init take a snapshot
// of the names before and after. It runs on every install, so it is in the first load; the catalog reader that shows it is in the lazy inspect chunk.
/** @internal every op / save part / describe name registered now, as 'op:x' / 'save:x' / 'describe:x' @param {any} e */
export const keysOf = e => [
  ...[...(e.ops?.defs.keys() ?? [])].map(k => 'op:' + k),
  ...[...(e.saves?.providers.keys() ?? [])].map(k => 'save:' + k),
  ...[...(e.describe?._extras?.keys() ?? [])].map(k => 'describe:' + k),
];
// Keep ownership on the registration identity. A released provider must not keep an object
// alive or give its module credit for a later use of the same public name.
const track = e => e._catalog ??= { started: false, owners: new WeakMap() };
function registration(e, key) {
  const i = key.indexOf(':'), kind = key.slice(0, i), id = key.slice(i + 1);
  return (kind === 'op' ? e.ops.defs : kind === 'save' ? e.saves.providers : e.describe._extras).get(id);
}
function claim(c, value, key, owner) {
  let names = c.owners.get(value);
  if (!names) c.owners.set(value, names = new Map());
  if (!names.has(key)) names.set(key, owner);
}
export const catalogOwner = (e, key) => track(e).owners.get(registration(e, key))?.get(key);

/** @internal Registrations before install or init. The first snapshot identifies the core. */
export function catalogSnap(e) {
  if (!e.dev) return null;
  const c = track(e), now = new Map();
  for (const k of keysOf(e)) {
    const value = registration(e, k);
    now.set(k, value);
    if (!c.started) claim(c, value, k, 'core');
  }
  c.started = true;
  return now;
}
/** @internal Nested installs keep their own claims. */
export function catalogClaim(e, name, snap) {
  if (!snap) return;
  const c = track(e);
  for (const k of keysOf(e)) {
    const value = registration(e, k);
    if (snap.get(k) !== value) claim(c, value, k, name);
  }
}
