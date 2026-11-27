// Zero-overhead dirty-set watcher helpers shared by World and Containers for O(dirty) incremental state sync.

/**
 * Subscribe a watcher onto `host._watchers` (allocated lazily on first subscriber; reset to null when empty).
 * @internal
 * @param {any} host
 * @param {Record<string, any>} [extra]
 */
export function addDirtyWatcher(host, extra) {
  const w = {
    dirty: new Set(),
    all: true,
    ...extra,
    remove() {
      const ws = host._watchers;
      if (!ws) return;
      ws.delete(w);
      if (ws.size === 0) host._watchers = null;
    },
  };
  (host._watchers ??= new Set()).add(w);
  return w;
}

/** Mark one key as dirty across active watchers on `host` (zero cost when unwatched). @internal */
export function touchDirty(host, id) {
  const ws = host._watchers;
  if (!ws) return;
  for (const w of ws) if (!w.all) w.dirty.add(id);
}

/** Mark all keys for full reconciliation across active watchers on `host`. @internal */
export function touchDirtyAll(host) {
  const ws = host._watchers;
  if (!ws) return;
  for (const w of ws) { w.all = true; w.dirty.clear(); }
}
