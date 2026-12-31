// What entered and left a scene since the last frame, so systems that must reach every object in the scene (the cascades patching
// materials, night glow finding its materials, the room map waiting for a material that reads it) visit only the new subtrees instead of
// each walking the whole scene after any change. While streaming, something is added almost every frame; four full walks of a 1000+
// object scene per such frame cost more than the frame's game code.
// One mechanism, shared: a system registers a visitor ({ enter(o), leave?(o) }) on a scene; enter runs once for every object in the
// scene (a full walk when the visitor is new or asks rescan(), then only objects that entered since), leave once when an entered object
// leaves. What is seen, and why each hook is there:
// - Object3D.prototype.add / remove (attach, clear and removeFromParent go through these): a game adds with scene.add, group.add,
//   engine.add or a loader, at any depth, and three's 'childadded' event only fires on the direct parent, so a listener on the scene
//   misses nested adds. The hook wraps three's own method, changes nothing else and is installed once per page. An add whose parent
//   chain does not reach a watched scene is ignored: a subtree built off-scene is visited whole when its root is attached.
// - mesh.material = other on an object the scene has seen (watchMaterial, put on every object with a material as it enters): an own
//   accessor on that one object (calling the class's own material getter / setter when it has one); the object leaves and enters again.
//   Swapping an entry inside a material array in place (mesh.material[1] = m) is not seen; assign a new array instead.
// A visitor keeps its own per-object / per-material state (Maps, WeakMaps); nothing here holds an object after it left the scene.
import * as THREE from 'three/webgpu';
import { useSceneVisitor } from '../../render/backend.js';
import { notePatch, patchOn } from './threePatches.js';

const KEY = Symbol.for('threedog.sceneDelta');
const P = THREE.Object3D.prototype;
/** scene -> its tracker (one per scene, made when the first visitor registers, dropped with the last) */
const shared = globalThis[KEY] ??= { trackers: new WeakMap() };

/** The tracker of the scene this object is in, if that scene is watched (O(depth) parent walk) */
function trackerOf(o) {
  let r = o;
  while (r.parent) r = r.parent;
  return shared.trackers.get(r);
}

// Three mutates parent/children before notifying listeners, which may throw.
// Follow actual membership even when a move stopped after detaching the child.
function attached(parent, child) {
  if (child?.parent !== parent) return;
  const t = trackerOf(parent);
  if (!t) return;
  t.pending.add(child);
  child.matrixWorldNeedsUpdate = true;   // hand-set matrices need a world update too
  // Immediate adoption lets engine.thing(obj) work on the next line and keeps
  // a plain add during session:start in the setup phase.
  if (t.roots.size && parent === t.scene) for (const f of t.roots) f(child);
}

const ORIG = Symbol.for('threedog.sceneDelta.orig');   // three's own add / remove / attach, for threePatches.off('scene-add-hook')
if (!P[KEY] && patchOn('scene-add-hook')) {
  const add = P.add, remove = P.remove, attach = P.attach;
  Object.defineProperty(P, KEY, { value: true, configurable: true });
  Object.defineProperty(P, ORIG, { value: { add, remove, attach }, configurable: true });
  P.add = function (...a) {
    // switched off, or multi-arg: three's add loops and calls single-arg this.add(arg) for each child, which runs this hook once per child
    if (!patchOn('scene-add-hook') || a.length > 1) return add.apply(this, a);
    try { return add.apply(this, a); }
    finally { attached(this, a[0]); }
  };
  P.remove = function (...a) {
    // switched off, or multi-arg: three's remove loops and calls single-arg this.remove(arg) for each child, which runs this hook once per child
    if (!patchOn('scene-add-hook') || a.length > 1) return remove.apply(this, a);
    const t = trackerOf(this);
    if (!t) return remove.apply(this, a);
    const child = a[0];
    if (child?.parent !== this) return remove.apply(this, a);
    try { return remove.apply(this, a); }
    finally {
      t.left(child, true, true);   // even if only descendants remain counted after a material swap
      // A removed listener may reattach and flush the destination before this leave.
      if (child.parent && trackerOf(child) === t) t.pending.add(child);
      if (t.rootLeaves.size && this === t.scene && child.parent !== this) for (const f of t.rootLeaves) f(child);
    }
  };
  P.attach = function (c) {
    // three r188 attach(child) calls child.removeFromParent() (which runs P.remove above), then pushes child directly without calling this.add()
    if (!patchOn('scene-add-hook')) return attach.call(this, c);
    try { return attach.call(this, c); }
    finally { attached(this, c); }
  };
  P[ORIG].ours = { add: P.add, remove: P.remove, attach: P.attach };   // to tell at off() whether they are still the outermost
}
notePatch('scene-add-hook', 'Object3D.prototype.add / remove / attach: wrapped once per page to see what enters and leaves a watched scene at any depth (three\'s childadded fires on the direct parent only)',
  () => {
    // a wrapper another library put on top of ours stays: taking it off would undo that library too. Ours then only passes calls through (patchOn above).
    const o = P[ORIG]; if (!o?.ours) return;
    if (P.add === o.ours.add) P.add = o.add;
    if (P.remove === o.ours.remove) P.remove = o.remove;
    if (P.attach === o.ours.attach) P.attach = o.attach;
    if (P.add === o.add && P.remove === o.remove && P.attach === o.attach) { delete P[KEY]; delete P[ORIG]; }
  },
  { lost: 'plain scene.add is no longer adopted like engine.add, and cascades, night glow and light counts miss objects added later; an added subtree whose matrices were set by hand (matrixAutoUpdate off) without matrixWorldNeedsUpdate keeps stale world matrices' });

// Changing an existing data property into an accessor puts the entire mesh
// into dictionary mode on V8. Even reading .children in updateMatrixWorld
// then costs more. Share the descriptor from the first assignment in r188's
// Mesh constructor. Only watch it once the object enters a tracked scene.
const meshProto = THREE.Mesh.prototype;
const MATERIAL = shared.materialKey ??= Symbol('material');
const plain = shared.plain ??= {
  configurable: true, enumerable: true,
  get() { return this[MATERIAL]; },
  set(m) {
    if (m === this[MATERIAL]) return;
    if (Object.hasOwn(this, KEY)) swap(this, m, null);
    else this[MATERIAL] = m;
  },
};
const initMaterial = shared.initMaterial ??= function (m) {
  const proto = Object.getPrototypeOf(this);
  if (proto !== meshProto && proto !== THREE.InstancedMesh.prototype) {
    Object.defineProperty(this, 'material', { value: m, writable: true, enumerable: true, configurable: true });
    return;
  }
  definePlain(this, m);
};
function definePlain(o, m) {
  Object.defineProperty(o, MATERIAL, { value: m, writable: true, configurable: true });
  Object.defineProperty(o, 'material', plain);
}
notePatch('mesh-material-accessor', 'New Mesh and InstancedMesh share an own material accessor. A watched scene observes swaps, preserving library accessors.',
  () => {
    if (Object.getOwnPropertyDescriptor(meshProto, 'material')?.set === initMaterial) delete meshProto.material;
  },
  { scope: 'Mesh.prototype after first scene tracker and objects in the scene', lost: 'mesh.material = other on objects entering from now on is not seen: the new material misses cascades until the object re-enters' });

/** The accessor (get / set) `material` resolves to on this object or up its prototype chain, or null when it is a plain value */
function materialAccessor(o) {
  for (let p = o; p; p = Object.getPrototypeOf(p)) {
    const d = Object.getOwnPropertyDescriptor(p, 'material');
    if (d) return d.get || d.set ? d : null;
  }
  return null;
}

function swap(o, m, acc) {
  const t = trackerOf(o), was = t?.seen.has(o);
  if (was) t.left(o, false);   // leave sees the old material
  // A library setter can throw before or after changing its derived material.
  try { if (acc) acc.set.call(o, m); else o[MATERIAL] = m; }
  finally { if (was) t.pending.add(o); }
}

/**
 * Make `o.material = x` on this object count as it leaving and entering again (idempotent; three still reads and writes o.material as usual).
 * A plain Mesh keeps material as a value: the own accessor below stores it. A class with its own material accessor (troika-three-text
 * derives the material it renders from the one assigned; other libraries do the same) keeps it: the own accessor calls the original getter
 * and setter, so the library's logic still runs, and only adds the leave / enter around the set. Such a getter may return a derived
 * material that is never === the one assigned, so there every set counts as a swap (one extra re-enter, harmless).
 */
function watchMaterial(o) {
  if (Object.prototype.hasOwnProperty.call(o, KEY)) return;
  if (Object.getOwnPropertyDescriptor(o, 'material')?.configurable === false) return;   // cannot be redefined: swaps on it are not seen
  const acc = materialAccessor(o);
  if (acc && !acc.set) return;   // getter only: assigning throws (strict mode) and nothing can swap it, so there is nothing to watch or to change
  Object.defineProperty(o, KEY, { value: true });
  if (acc?.get === plain.get && acc.set === plain.set) return;
  if (!acc) return definePlain(o, o.material);
  Object.defineProperty(o, 'material', {
    configurable: true, enumerable: true,
    get() { return acc.get?.call(this); },
    set(m) { swap(this, m, acc); },
  });
}

class Tracker {
  /** @param {THREE.Object3D} scene */
  constructor(scene) {
    if (patchOn('mesh-material-accessor') && !('material' in meshProto) && Object.isExtensible(meshProto))
      Object.defineProperty(meshProto, 'material', { configurable: true, set: initMaterial });
    this.scene = scene;
    /** objects in the scene that every visitor has been shown (a WeakSet: an object that left and was dropped is not held) */
    this.seen = new WeakSet();
    /** subtree roots attached since the last flush (may have left again: flush checks) */
    this.pending = new Set();
    this.visitors = new Set();
    /** onSceneRoot listeners: called synchronously for each object added directly under the scene */
    this.roots = new Set();
    /** onSceneRoot leave listeners: called synchronously for each object taken off directly from under the scene */
    this.rootLeaves = new Set();
    this._walk(scene, null);   // what is in the scene already counts as seen; each new visitor gets its own full walk
  }
  /** Visit a subtree: objects not yet seen get seen and shown to the visitors (only `only` when given) */
  _walk(root, only) {
    const stack = [root];
    while (stack.length) {
      const o = stack.pop();
      if (only) only.enter(o);
      else if (!this.seen.has(o)) {
        this.seen.add(o);
        if (o.material !== undefined && patchOn('mesh-material-accessor')) watchMaterial(o);
        for (const v of this.visitors) if (!v.full) v.spec.enter(o);
      }
      for (const c of o.children) stack.push(c);
    }
  }
  /** An object left (removed, or its material swapped when deep = false): every seen object in its subtree leaves */
  left(root, deep = true, detached = false) {
    const stack = [root];
    while (stack.length) {
      const o = stack.pop();
      // Attachment lifetime is independent of visitor membership. This
      // includes unflushed additions and objects awaiting a material swap.
      if (detached && this.detach?.size) for (const fn of this.detach) fn(o);
      if (this.seen.has(o)) {
        this.seen.delete(o);
        for (const v of this.visitors) if (!v.full) v.spec.leave?.(o);
      }
      if (deep) for (const c of o.children) stack.push(c);
    }
  }
  /** Show the visitors what entered since the last flush (the first visitor to sync in a frame pays for all) */
  flush() {
    if (!this.pending.size) return;
    const batch = [...this.pending];
    this.pending.clear();
    for (const r of batch) {
      let top = r;
      while (top.parent) top = top.parent;
      if (top === this.scene) this._walk(r, null);   // left again before the frame, or attached to an off-scene group: nothing to show
    }
  }
}

/**
 * Register a visitor on a scene. enter(o) runs once for every object in the scene and every object that enters it later, leave(o) once
 * for each of those that leaves (o.material is still the old one when a material swap is the reason). Call sync() on the frame the
 * visitor needs to be up to date; it costs one size check when nothing entered.
 * detach is for attachment lifetime only. It includes unflushed removals and excludes material swaps and reenter().
 * @param {THREE.Object3D} scene
 * @param {{ enter(o: THREE.Object3D): void, leave?(o: THREE.Object3D): void, detach?(o: THREE.Object3D): void }} spec
 */
export function sceneVisitor(scene, spec) {
  const t = shared.trackers.get(scene) ?? new Tracker(scene);
  shared.trackers.set(scene, t);
  const v = {
    spec, full: true,
    /** full walks this visitor ran (tests read it: a quiet frame or an add must not add one) */
    walks: 0,
    /** Bring the visitor up to date: what entered since the last flush, or the whole scene once after creation / rescan() */
    sync() {
      t.flush();
      if (v.full) { v.full = false; v.walks++; t._walk(scene, spec); }
    },
    /** Show this visitor the whole scene again at the next sync (its own rules changed); it resets its own state first */
    rescan() { v.full = true; },
    /** Stop visiting; the scene stops being watched when no visitor is left */
    remove() {
      t.visitors.delete(v);
      if (v.detach) t.detach.delete(v.detach);
      if (!t.visitors.size && !t.roots.size && shared.trackers.get(scene) === t) shared.trackers.delete(scene);
    },
  };
  if (spec.detach) {
    v.detach = o => spec.detach(o);
    (t.detach ??= new Set()).add(v.detach);
  }
  t.visitors.add(v);
  return v;
}
/**
 * Call fn(obj) synchronously each time an object is added directly under scene (scene.add, engine.add, attach), from any code. The thing
 * registry uses it so a plain three.js scene.add is adopted like engine.add. leave(obj), when given, runs each time one is taken off from
 * directly under scene (scene.remove, removeFromParent, attach elsewhere). Returns { remove() }.
 * @param {THREE.Object3D} scene @param {(o: THREE.Object3D) => void} fn @param {(o: THREE.Object3D) => void} [leave]
 */
export function onSceneRoot(scene, fn, leave) {
  const t = shared.trackers.get(scene) ?? new Tracker(scene);
  shared.trackers.set(scene, t);
  t.roots.add(fn);
  if (leave) t.rootLeaves.add(leave);
  return {
    remove() {
      t.roots.delete(fn);
      if (leave) t.rootLeaves.delete(leave);
      if (!t.visitors.size && !t.roots.size && shared.trackers.get(scene) === t) shared.trackers.delete(scene);
    },
  };
}
/**
 * Run fn, which moves o, with o counted as leaving before it and entering after it: every visitor's leave sees where it was, its enter where it is (a static
 * prop moved through its handle redraws the GI cover at both places, render/giLayout.js _watchStatics). An object no watched scene has seen just runs fn.
 * @param {THREE.Object3D} o @param {() => void} fn
 */
export function reenter(o, fn) {
  const t = trackerOf(o);
  if (!t?.seen.has(o)) { fn(); return; }
  t.left(o);
  try { fn(); } finally { t.pending.add(o); }
}
useSceneVisitor(sceneVisitor);   // render/backend.js sceneLights: the lights of a scene without a walk per frame
