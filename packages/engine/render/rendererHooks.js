// One hook per device or renderer, with a lifetime spanning all its engines. Calls without a
// signal are renderer-scoped (including repeated registration by a standalone tool).
export function subscribe(table, target, signal, renderer, value, install) {
  if (signal?.aborted) return;
  let entry = table.get(target);
  if (!entry) {
    const owners = new Map();
    entry = { owners, remove: install(target, owners) };
    table.set(target, entry);
  }
  const key = signal ?? renderer;
  if (entry.owners.has(key)) return;
  entry.owners.set(key, value);
  signal?.addEventListener('abort', () => {
    entry.owners.delete(key);
    if (!entry.owners.size) {
      table.delete(target);
      entry.remove();
    }
  }, { once: true });
}

// A borrowed instance may inherit its method. Never shadow it on release or
// undo a later assignment by the game. Retained wrappers become pass-throughs.
export function hookRendererMethod(table, target, key, signal, renderer, wrap) {
  if (!target) return;
  subscribe(table, target, signal, renderer, renderer, () => {
    const before = target[key], own = Object.hasOwn(target, key);
    let active = wrap(before);
    function hooked(...args) { return (active ?? before)?.apply(this, args); }
    target[key] = hooked;
    return () => {
      active = null;
      if (target[key] !== hooked) return;
      if (own) target[key] = before;
      else delete target[key];
    };
  });
}
