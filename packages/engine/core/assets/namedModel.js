// A model, used by name: the one path for "a model made in code (or a file), reused by name". Content (props, templates, vegetation), pickups and
// vegetation.define all resolve a model name here, so caching (baked file -> dev cache -> build), the per-name prototype and the shadow rule exist once.
// It lives in core because several modules need it and none of them owns it (content, inventory, vegetation): no module depends on another for it.
import * as THREE from 'three/webgpu';
import { neutralMaterial } from '../../render/neutral.js';
import { shadowDefaults, freeRetired } from './assetEntry.js';
import { paramValues } from './assetManifest.js';
import { list } from '../base/util.js';
import { keepPart, partsOf, cloneModel } from '../base/freeParts.js';

// Capture membership before project setup. Sharing a material or geometry
// with an authored node does not make an attached child part of the model.
const authored = new WeakMap();

/** @internal A placement owns its transform and survives a change in draw count.
 * A drawable cannot serve as that container: even after all its children
 * are replaced it would still draw the old root geometry. */
export function clonePlacement(source, wrapDrawable = true) {
  const model = cloneModel(source);
  if (!wrapDrawable || !(model.isMesh || model.isPoints || model.isLine)) {
    rememberSlots(model, source);
    return model;
  }
  const placement = new THREE.Group().copy(model, false);
  // Keep the authored transform exactly once, including manual matrices.
  model.position.set(0, 0, 0);
  model.quaternion.identity();
  model.scale.setScalar(1);
  model.matrixAutoUpdate = true;
  model.updateMatrix();
  placement.matrixWorldNeedsUpdate = true;
  placement.add(model);
  rememberSlots(placement, source, model);
  return placement;
}

/** @internal The original drawable of a wrapped model, excluding project attachments. */
export function placementDrawable(root) {
  let result;
  visitAuthored(root, (node, i) => { if (i === 0) result = node; });
  return result;
}

// Membership belongs to the original placement, independent of live parenting.
export function visitAuthored(root, visit) {
  const slots = authored.get(root);
  if (!slots) return false;
  root.traverse(node => {
    const i = slots.get(node);
    if (i !== undefined) visit(node, i);
  });
  return true;
}

// Preorder within the source tree, independent of the live parent or
// child order. Cloning an existing level carries its original slots along.
function rememberSlots(root, source, model = root) {
  const prior = authored.get(source), slots = new WeakMap();
  let index = 0;
  function visit(node, original) {
    const slot = prior ? prior.get(original) : index++;
    if (slot !== undefined && (node !== root || node.isMesh || node.isPoints || node.isLine)) slots.set(node, slot);
    node.children.forEach((child, i) => visit(child, original.children[i]));
  }
  visit(model, source);
  authored.set(root, slots);
}

function syncPose(node, before, after) {
  if (node.matrixAutoUpdate !== before.matrixAutoUpdate) return;
  if (!node.matrixAutoUpdate && !node.matrix.equals(before.matrix)) return;
  const channels = ['position', 'quaternion', 'scale'];
  if (before.matrixAutoUpdate !== after.matrixAutoUpdate &&
      channels.some(k => !node[k].equals(before[k]))) return;
  for (const k of channels) if (node[k].equals(before[k]) && !before[k].equals(after[k])) node[k].copy(after[k]);
  node.matrixAutoUpdate = after.matrixAutoUpdate;
  if (node.matrixAutoUpdate) node.updateMatrix();
  else { node.matrix.copy(after.matrix); node.matrixWorldNeedsUpdate = true; }
}

/** @internal Compare source trees once per transition. Placement roots own
 * their pose, including the pose lifted out of a wrapped drawable. */
export function placementEdit(from, to, drawable) {
  const old = [], next = [];
  function compatible(a, b) {
    old.push(a); next.push(b);
    return a.type === b.type && a.children.length === b.children.length &&
      a.children.every((child, i) => compatible(child, b.children[i]));
  }
  if (!compatible(from, to)) return null;
  return (root, pair) => visitAuthored(root, (node, i) => {
    if (i !== 0) syncPose(node, old[i], next[i]);
    if (drawable(old[i])) pair(node, old[i], next[i]);
  });
}

/** @internal Install a new authored subtree without replacing the placement or its attachments. */
export function replacePlacement(assets, root, source) {
  const replacement = clonePlacement(source), previous = authored.get(root);
  function removeParts(parent, survivor = parent) {
    let anchor;
    for (const child of [...parent.children]) {
      if (previous.has(child)) {
        removeParts(child, survivor);
        if (parent === survivor) {
          parent.remove(child);
          assets.dropCopy(child);
        }
        continue;
      }
      if (parent !== survivor) {
        // The socket is leaving, but project children keep their local pose
        // and leases. Preserve the old chain as one matrix, including shear.
        if (!anchor) {
          anchor = new THREE.Group();
          anchor.matrixAutoUpdate = false;
          for (let node = parent; node !== survivor; node = node.parent) {
            if (node.matrixAutoUpdate) node.updateMatrix();
            anchor.matrix.premultiply(node.matrix);
          }
          survivor.add(anchor);
        }
        anchor.add(child);
      }
      removeParts(child);
    }
  }
  if (previous) removeParts(root);
  const slots = authored.get(replacement);
  authored.set(root, slots);
  const added = [...replacement.children], retained = root.children.length;
  for (const child of added) root.add(child);
  // Setup traverses the model before any retained attachments, as on first build.
  if (retained) root.children.sort((a, b) => Number(slots.has(b)) - Number(slots.has(a)));
  return added;
}

/**
 * A model name (name or [name, params...]) whose asset entry is a generator (an asset pack's procedural model) goes through assets.cached:
 * name = model name, params count into the cache key. Returns a Promise (geometry or Object3D); null for a file model or an unknown name (assets.model takes those)
 */
export function cachedModel(e, m) {
  const result = readCached(e, m);
  return result?.catch(err => {
    if (err !== replaced) throw err;
    return cachedModel(e, m) ?? e.assets.geometry(list(m)[0]);
  }) ?? null;
}

const replaced = Symbol('replaced cache entry');

/** @internal Withdraw the old key before starting its replacement. */
export function retireCached(a, key, entry) {
  const load = entry.load;
  entry.readers?.abort(replaced);
  if (load?.escaped) {
    // Keep the original registration alive for pending direct readers.
    // The new generation gets a distinct entry even with identical source.
    a._retired.add(load);
  } else {
    if (load) load.left = true;
    a._retire(entry);
  }
  a.entries.delete(key);
  return load?.settled ? load : null;
}

function readCached(e, m) {
  const [name] = list(m), fn = e.assets.builder(name);
  if (!fn) return null;
  // every model asked for by name is remembered, so a dev hot swap (core/assets/assetHot.js) can build the same name + params list again
  const made = (e.assets._made ||= new Map());
  (made.get(name) ?? made.set(name, new Map()).get(name)).set(JSON.stringify(m), m);
  const args = builderArgs(e, m);
  // pass the generator function to cached as is (dev cache hashes its source); wrap only when there are several params
  if (args.length < 2) return e.assets.cached(name, fn, args[0], true);
  const spread = function (p) { return fn.apply(this, p); };
  spread.toString = () => String(fn);   // the cache keys on the source text: the wrapper's own text never changes, so an edit to fn would keep serving the old model
  return e.assets.cached(name, spread, args, true);
}

/** What a generator is called with for a model name: a generator with a params schema gets one object, defaults < dev panel values < the call's own object (assetManifest.js paramValues) @internal */
export function builderArgs(e, m) {
  const [name, ...args] = list(m), entry = e.assets.entries.get(name);
  return entry?.schema ? [paramValues(entry, args[0])] : args;
}

/**
 * A vegetation model by name: { geometry } for a generator that returns geometry or for a file model (its first mesh), { model } for a generator
 * that returns an Object3D (one material per mesh kept). content's vegetation table and vegetation.define(name, { model: 'pine' }) both resolve here,
 * so a name means the same thing in data and in code. @internal
 */
export async function vegetationModel(e, m) {
  const r = await (cachedModel(e, m) ?? e.assets.geometry(list(m)[0]));
  // a fresh copy (assets.cached copies its prototype on every call) handed out like a content prop of the same name, so the game's onModel
  // (its own materials, say) is on the meshes vegetation then copies; a bare geometry has no materials for it to change
  return r?.isObject3D ? { model: e.assets.handOut(r, list(m)[0]) } : { geometry: r };
}

// One prototype per model name: a generator entry -> assets.cached (baked file / dev cache); a file entry -> assets.model. Content names models only (no paths).
// The only entry for "reuse a code-made model by name": content props / templates / vegetation and ground pickups all take it from here, so cache, bake and shadow rules exist once.
// Who owns a prototype (design.md 6.2): engine.assets, one per model key and palette, shared by every consumer. A consumer (content, pickups) is a holder:
// it asks through protoOf and lets go with holdProtos(e, holder), which it ctx.tracks, so unloading it gives back what it held. A file prototype is a bare
// copy holding a lease (Assets._copy); the last holder letting go, a palette write and a hot swap all drop it through dropProto, which returns that lease,
// so assets.release / trim can free the model afterwards. Why not one table per consumer: it would hold two copies of one model and keep an unloaded consumer's table.
/** engine.assets' prototype table: model key -> { promise, palette, holders } (holders: the consumers that asked for it, any object as the key) */
const table = e => (e.assets._protos ||= new Map());
/** Every prototype of this engine as [key, slot]. For core/assets/assetHot.js @internal */
export const protoSlots = e => [...table(e)];
/**
 * The prototype leaves the table and gives back its lease once its build settles (a generator's prototype holds none: assets.cached pins it). Returns the
 * slot's holders, so a rebuild (palette, hot swap) keeps them. after: hold the lease until that promise settles (a hot swap pairs old parts with new first) @internal
 */
function dropProto(e, key, after = null) {
  const slot = table(e).get(key);
  if (!slot) return new Set();
  table(e).delete(key);
  slot.promise.then(p => Promise.resolve(after).then(() => retire(e, p)), () => {});
  return slot.holders;
}
// What a prototype makes itself (the neutral material around a bare geometry) is the table's from build to free, held with keepPart so engine.remove and the
// engine.dispose walk leave it; no asset load owns it. A retired one that copies still draw (a palette write leaves placed props as they are) waits here
// until its last copy leaves: content and pickups report each copy that leaves (copyLeft), which frees the ones nothing draws any more.
/** Retired prototypes' parts that copies still draw: part -> its hold */
const deferredOf = e => (e.assets._deferredParts ||= new Map());
/** A retired prototype gives back its lease, and what it made waits for its last copy (sweep) */
function retire(e, p) {
  e.assets._giveBack(p.obj);
  if (!p.made.length) return;
  if (e.assets._disposed) { for (const h of p.made) { h.remove(); h.part.dispose(); } return; }
  for (const h of p.made) deferredOf(e).set(h.part, h);
  copyLeft(e);
}
// A generated copy can wait for an LOD or be detached from the scene. Follow
// its actual meshes, so swaps and project material overrides need no rebinding.
// Keep live identities outside userData: Three serializes it when copying a tree.
const placements = new WeakMap();
/** @internal Source generation and full model held by a content or pickup lease. */
export const placementOf = lease => placements.get(lease);
const generatedCopies = e => (e.assets._generatedCopies ||= new Set());
const waitingBuilds = e => (e.assets._waitingBuilds ||= new Set());

/** @internal Retired managed builds and prototype materials share one liveness test. */
export function retireBuilds(e, builds) {
  for (const load of builds) if (!load.escaped) waitingBuilds(e).add(load);
  sweep(e);
}

function sweep(e) {
  const d = deferredOf(e), builds = waitingBuilds(e);
  if (!d.size && !builds.size) return;
  const drawn = new Set();
  const collect = o => { for (const x of partsOf(o)) drawn.add(x); };
  e.scene.traverse(collect);
  for (const { copy } of generatedCopies(e)) {
    let parent = copy;
    while (parent && parent !== e.scene) parent = parent.parent;
    if (!parent) copy.traverse(collect);
  }
  for (const [x, h] of [...d]) if (!drawn.has(x)) { d.delete(x); h.remove(); x.dispose(); }
  for (const load of builds) {
    let used = false;
    load.value?.scene?.traverse(o => { if (!used && partsOf(o).some(x => drawn.has(x))) used = true; });
    if (!used) { builds.delete(load); freeRetired(e.assets, load); }
  }
}
/** A prototype's copy left the scene (content, pickups call it): once per task, the waiting parts it may have been the last to draw are freed @internal */
export function copyLeft(e) {
  const a = e.assets;
  if (a._sweepQueued || (!deferredOf(e).size && !waitingBuilds(e).size)) return;
  a._sweepQueued = true;
  queueMicrotask(() => { a._sweepQueued = false; if (e.phase !== 'disposed') sweep(e); });
}
/** engine.dispose (Assets.dispose): what every prototype made goes, live or waiting, each once @internal */
export function disposeProtos(e) {
  for (const [x, h] of deferredOf(e)) { h.remove(); x.dispose(); }
  deferredOf(e).clear();
  generatedCopies(e).clear();
  waitingBuilds(e).clear();
  for (const slot of table(e).values()) slot.promise.then(p => { for (const h of p.made) { h.remove(); h.part.dispose(); } }, () => {});
  table(e).clear();
}
/** Holders that let go, per engine: a later protoOf from one is refused (its module is gone, and nobody would give back what it took) */
// Undefined is an implicit consumer, null is closed. Reopening creates a
// distinct generation even when a module reuses the same holder object.
const holdsOf = e => (e.assets._protoHolds ||= new WeakMap());
/** Never settles: what a refused protoOf answers, as a wait in a disposed engine does (assetEntry.js), so the late caller's code after it never runs */
const NEVER = new Promise(() => {});
/**
 * A consumer's hold on the prototypes it asks for, opened here (again, for a module installed anew): remove() closes it, lets go of each prototype, and one
 * that no other consumer holds is dropped (dropProto). ctx.track it @internal
 */
export function holdProtos(e, holder) {
  const token = {}, holds = holdsOf(e);
  holds.set(holder, token);
  return { remove() {
    if (holds.get(holder) !== token) return;
    holds.set(holder, null);
    for (const [key, slot] of [...table(e)]) if (slot.holders.delete(holder) && !slot.holders.size) dropProto(e, key);
  } };
}
/**
 * The shared prototype of a model name (or [name, ...params]): { obj, size, center, fromGeometry }. fromGeometry: the generator returned a bare
 * geometry, wrapped here in a mesh of neutral gray; a caller with a material of its own (pickups) swaps that one. holder: who asks; it lets go with holdProtos. @internal
 */
export function protoOf(e, holder, model) {
  const token = holdsOf(e).get(holder);
  if (token === null) return NEVER;   // a build that resumed after its module unloaded: it takes nothing, so nothing is left unreturned
  const key = JSON.stringify(model), palette = paletteOf(e, model);
  let slot = table(e).get(key);
  // a palette written since this prototype was built: the next placement builds again, the same rule assets.cached has by its key; the holders carry over
  // A failed build owns no prototype. Keep its consumers for hot reload,
  // but never serve the rejected promise to a new request.
  const holders = slot && (slot.failed || slot.palette !== palette) ? dropProto(e, key) : null;
  if (!slot || holders) slot = startSlot(e, key, model, palette, holders);
  slot.holders.add(holder);
  // Only readers follow a replacement. Retirement observes the raw build.
  // Even a cache hit can lose its slot before the awaiting caller resumes.
  function read(pending) {
    const resume = (value, failed) => {
      if (holdsOf(e).get(holder) !== token) return NEVER;
      const live = table(e).get(key);
      if (!live?.holders.has(holder)) return NEVER;
      if (live !== pending) return read(live);
      if (failed) throw value;
      return value;
    };
    return pending.promise.then(value => resume(value, false), err => resume(err, true));
  }
  return read(slot);
}

function startSlot(e, key, model, palette, holders) {
  const slot = { promise: buildProto(e, model, key, palette), palette, holders: holders ?? new Set(), value: null };
  slot.promise.then(p => { slot.value = p; }, () => { slot.failed = true; });
  table(e).set(key, slot);
  return slot;
}

/** @internal Replace the slot atomically for all holders, independent of any one reader's lifetime. */
export function refreshProto(e, key, model, after) {
  const holders = dropProto(e, key, after);
  const next = startSlot(e, key, model, paletteOf(e, model), holders);
  const active = () => table(e).get(key) === next;
  return next.promise.then(p => () => active() ? p : null, err => {
    if (active()) throw err;
    return null;
  });
}
/**
 * The prototype protoOf would give, now: the built one, or null while it is not built yet (or its palette changed), in which case this starts building it, so
 * a later ask has it. For callers that cannot wait (world's ray provider: a cast answers at once). Same holder rule as protoOf @internal
 */
export function protoNow(e, holder, model) {
  if (holdsOf(e).get(holder) === null) return null;
  const slot = table(e).get(JSON.stringify(model));
  if (slot?.value && slot.palette === paletteOf(e, model)) { slot.holders.add(holder); return slot.value; }
  protoOf(e, holder, model).catch(() => {});   // a failed build is reported where a model build waits on it; here it only stays null
  return null;
}
const paletteOf = (e, model) => e.assets.builder(list(model)[0]) ? e.assets._paletteKey : null;

/** The one measurement of a model's size: its bounding box in the root's own space. protoOf takes it once per prototype; assetLod reads a prototype's (wrapLod's proto) and only measures for a model that has none (assets.lod() by name) @internal */
export const measureBox = obj => new THREE.Box3().setFromObject(obj);

/** One build of a prototype: the generator's result (a bare geometry wrapped in a neutral mesh) or a bare copy of the file, measured once */
function buildProto(e, model, key, palette) {
  const gen = readCached(e, model), made = [];   // made: holds on what this prototype makes itself (see deferredOf)
  return (gen ? gen.then(r => {
    const p = r.isObject3D ? r : new THREE.Mesh(r, neutralMaterial('prop', { vertexColors: !!r.attributes.color }));
    if (!r.isObject3D) made.push(keepPart(p.material));
    if (!r.isObject3D) p.userData.fromGeometry = true;
    // the generator's own castShadow / receiveShadow are kept (a decal or flat rug that must not cast); the manifest entry can set them;
    // a generator that set none gets cast + receive. Same rule as assets.model (core/assets/assetEntry.js shadowDefaults)
    return shadowDefaults(p, e.assets.entries.get(list(model)[0])?.opts);
  }) : e.assets._bare(list(model)[0], {}, 'prototype')).then(obj => {   // bare: the prototype is never shown, each clone of it gets the onModel setup
    const box = measureBox(obj);   // collision and the "build within what distance" check both use the prototype's bounding box, computed once
    obj.userData.modelKey = key;   // the scene inspector reads this label on clones; ownership stays on the lease
    return { obj, key, palette, size: box.getSize(new THREE.Vector3()), center: box.getCenter(new THREE.Vector3()), fromGeometry: !!obj.userData.fromGeometry, made, from: e.assets._instances.get(obj) ?? null };
  });
}

/**
 * A lease for a copy cloned from this prototype, on the load the prototype itself came from, taken in the same step as the clone. Why not assets.lease(name): the name may
 * point at another load by then (a hot swap, a pack registered again), and the copy would hold data it does not draw. A generator holds the live copy instead @internal
 */
export function protoLease(e, proto, by, copy, prepare = null) {
  const placement = { proto, by, copy, prepare };
  let lease;
  if (proto.from) lease = e.assets._lease(proto.from.e, proto.from.e.name, proto.from.load, by);
  else {
    const copies = generatedCopies(e);
    copies.add(placement);
    lease = { remove() { if (copies.delete(placement)) copyLeft(e); } };
  }
  placements.set(lease, placement);
  return lease;
}
