import { native } from '../addon.js';

// Runs share one lifetime. Mapping a source to its head object (rather
// than an index) also survives a breadth-first renumbering.
export function releaseRun(view, slot) {
  const run = view.runs?.get(slot);
  if (!run) return;
  view.runs.delete(slot);
  for (const source of run.sources) view.runHeads.delete(source);
  run.release();
}

// Drain disposal listeners and the scene journal together, before any
// projection. Include coverage-only slots which have no installed packet.
export function refreshView(owner, v, changed) {
  const b = v.bindings;
  if (!native.residentLocalSlots || v.busy || !b || b.invalid || v.block) return false;
  const slots = new Set(), g = v.g;
  if (changed) {
    for (const key of owner.world.affected) {
      if (!key.isObject3D) {
        // A shared material can change admission for several live slots.
        v.live = null;
        b.invalidateResource(key);
        // Coverage can hide a mesh before its first binding exists.
        // Only a material edit needs this small set of unbound readers.
        if (v.covered) for (const [o, material] of v.covered) if (key === material) {
          const slot = owner.r.drawnAt.slots.get(o);
          if (slot === undefined) return false;
          slots.add(slot);
          v.covered.delete(o);
        }
        continue;
      }
      v.covered?.delete(key);
      v.live?.delete(key);
      const head = v.runHeads?.get(key) ?? key;
      const d = g.indices.get(head);
      const slot = owner.r.drawnAt.slots.get(head) ?? (g.objects[d] === head ? g.slots[d] : undefined);
      if (slot === undefined) continue;
      slots.add(slot);
      if (v.transparent) v.transparent[slot >>> 5] &= ~(1 << (slot & 31));
    }
  }
  for (const slot of b.dirtySlots) slots.add(slot);
  if (slots.size && !native.sceneViewRemove(owner.db.handle, v.id, Uint32Array.from(slots))) return false;
  for (const slot of slots) {
    if (!b.entries.has(slot)) continue;
    if (!b.remove(slot)) return false;
    releaseRun(v, slot);
    ++owner.stats.retiredSlots;
    ++owner.stats.localRetiredSlots;
  }
  v.content = owner.world.content;
  return b.valid;
}

function relocate(v, moves) {
  if (!v.bindings.remap(moves)) return false;
  if (!v.runs?.size) return true;
  // Move run owners only after their bindings have accepted the full permutation.
  const held = [];
  for (const [from, to] of moves) {
    const run = v.runs.get(from);
    if (!run) continue;
    held.push([to, run]);
    v.runs.delete(from);
  }
  for (const [to, run] of held) v.runs.set(to, run);
  return true;
}

// Only a structural registration builds this table. The same permutation
// drives C++ packets, JS binding owners and animator draw stamps.
export function prepareRemap(owner, tree, priorSlots) {
  if (!native.residentLocalSlots || tree.uploaded !== tree.rebuilds || !tree.nodes.length ||
      !owner.views.size || owner.world.fallback) return;
  const old = tree.nodes.slice(), revision = tree.rebuilds;
  return nodes => {
    const indices = new Map(), moves = new Map(), pairs = [];
    for (let i = 0; i < nodes.length; i++) {
      if (indices.has(nodes[i])) {
        for (const v of owner.views) v.dead = true;
        return;
      }
      indices.set(nodes[i], i);
    }
    for (let from = 0; from < old.length; from++) {
      const o = old[from], to = indices.get(o) ?? -1;
      if (to >= 0 && priorSlots.get(o) === from) owner.r.drawnAt.slots.set(o, to);
      if (to === from) continue;
      moves.set(from, to);
      pairs.push(from, to);
    }
    for (const v of owner.views) {
      if (v.dead || v.busy || !v.bindings || v.g.tree !== tree || v.registration !== revision ||
          !relocate(v, moves)) {
        v.dead = true;
        continue;
      }
      v.registration = tree.rebuilds;
      // Rebuild the mask, including transparent meshes without a packet.
      v.transparent = undefined;
    }
    return Int32Array.from(pairs);
  };
}
