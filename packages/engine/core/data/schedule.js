// Topological scheduler for systems based on reads/writes.
// Same-component writers serialize in registration order; cyclic/ambiguous dependencies throw at registration time.
import { codedError } from '../base/errorHints.js';

export function scheduleSystems(systems, addedName) {
  const n = systems.length;
  const edges = Array.from({ length: n }, () => new Set());
  const indeg = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const a = systems[i];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const b = systems[j];
      let aBeforeB = false;

      // WAW: same-component writers serialize in registration order
      if (a.reg < b.reg) {
        for (const w of a.writes) {
          if (b.writeSet.has(w)) { aBeforeB = true; break; }
        }
      }
      // RAW: writer before reader (when reader does not also write the same component)
      if (!aBeforeB) {
        for (const w of a.writes) {
          if (b.readSet.has(w) && !b.writeSet.has(w)) { aBeforeB = true; break; }
        }
      }

      if (aBeforeB && !edges[i].has(j)) {
        edges[i].add(j);
        indeg[j]++;
      }
    }
  }

  // Kahn's algorithm; tie-break by lowest registration order for determinism
  const ready = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);

  const ordered = [];
  while (ready.length) {
    ready.sort((a, b) => systems[a].reg - systems[b].reg);
    const u = ready.shift();
    ordered.push(systems[u]);
    for (const v of edges[u]) {
      if (--indeg[v] === 0) ready.push(v);
    }
  }

  if (ordered.length !== n) {
    const stuck = systems.filter((_, i) => indeg[i] > 0).map(s => `'${s.name}'`).join(', ');
    throw codedError('system-conflict', `system '${addedName}' creates an ambiguous read/write dependency cycle among ${stuck}`);
  }

  return ordered;
}
