// StepPoses.draw runs after the renderer opens a frame. A solver can also
// stop blending, teleport or leave without a scene edit. Keep only slot
// membership here. SceneWorld still owns all local and world pose values.
export class StepInputs {
  constructor() {
    this.roots = new Set();
    this.animated = new Set();
    this.slots = new Set();
    this.settled = new WeakMap();
  }

  // Stock skins may share the same bones and be siblings of the armature.
  // Record each input chain once, without including its static siblings.
  animate(i, parents) {
    while (i > 0 && !this.animated.has(i)) {
      this.animated.add(i);
      i = parents[i];
    }
  }

  matches(source) {
    const map = source?.map;
    if (this.roots.size !== (map?.size ?? 0)) return false;
    for (const o of this.roots) if (!map.has(o)) return false;
    // A pre-draw hook can remove an owner before undraw releases its matrix.
    if (source?.held?.length) for (const o of source.held) if (!this.roots.has(o)) return false;
    return true;
  }

  sync(source, world, fresh) {
    if (!fresh && this.matches(source)) return this.slots;
    if (fresh) this.settled = new WeakMap();
    this.roots.clear();
    const old = this.slots;
    const slots = this.slots = new Set();
    if (source?.map?.size) for (const o of source.map.keys()) this.roots.add(o);
    if (source?.held?.length) for (const o of source.held) this.roots.add(o);
    if (this.roots.size) {
      for (const o of this.roots) {
        const i = world.slots.get(o);
        if (i !== undefined) slots.add(i);
      }
      // The engine can pose child parts independently of the solver root
      // (hips, limbs, wheels). Set iteration expands just those branches
      // in the existing breadth-first tree, including nested owners once.
      const links = world.tree.links;
      for (const i of slots) {
        const end = links[3*i] + links[3*i+1];
        for (let j = links[3*i]; j < end; ++j) slots.add(j);
      }
    }
    for (const i of this.animated) slots.add(i);
    if (fresh || !old.size) return slots;
    // One last read restores automatic matrices after undraw(), even if
    // the object is still in the scene but its owner was removed.
    for (const i of slots) old.add(i);
    return old;
  }

  // Only a solver-owned leaf can rest. A character can animate even on a
  // frame without a fixed step. Keep checking blends, manual matrices and
  // placements outside the last solver sample until they settle again.
  idle(source, o) {
    const p = source?.map.get(o);
    return !!p && !p.moved && this.settled.get(p) === p.revision;
  }

  sample(source, o) {
    const p = source?.map.get(o);
    if (!p?.place) return;
    if (!p.moved && !o.children.length && !o.isLight && !o.isCamera &&
        o.matrixAutoUpdate && o.matrixWorldAutoUpdate && o.position.equals(p.pos) && o.quaternion.equals(p.rot))
      this.settled.set(p, p.revision);
    else this.settled.delete(p);
  }
}
