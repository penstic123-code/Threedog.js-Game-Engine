// Asset hot swap (dev): an edited generator (art/tree.js, a function in assets.js), a file model whose path changed or a generator's params tuned
// in the dev panel is built again and every live copy changes in place: content props and template instances, pickups, vegetation instances,
// assets.model() copies (characters included). The page does not reload, so the player, the clock and world state stay as they were.
// Why in place, not "remove and place again": game code, colliders, interactions and things hold the copy objects; their authored parts and poses
// follow the edited model while the placement stays in the scene. Why not a page reload: an art iteration loop of one save -> one look needs the
// same camera, time of day and weather every time.
// The vite preset (tools/vite/vite-threedog-live.js) makes the game's assets.js accept its own updates and calls engine.dev.reloadAssets(packs)
// with the new module; a test or a tool can call it directly. Plain Vite + three.js equivalent: import.meta.hot.accept on the module that builds
// the meshes, then mesh.geometry = newGeometry on each copy you kept.
// Limits (said in the report): a copy's collision box keeps the size it was placed with until the next load; an InstancedMesh or a merged batch
// the game built itself from a geometry is not found (only engine paths are).
import { capCache, freeEntry, waitLoad } from './assetEntry.js';
import { registerManifest, paramValues } from './assetManifest.js';
import { freezeContent, thawContent, FROZEN } from '../../render/staticGeometry.js';
import { visitAuthored, placementEdit, protoSlots, refreshProto, cachedModel, retireCached, retireBuilds, placementOf, protoLease, replacePlacement } from './namedModel.js';
import { list } from '../base/util.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { note, warnOnce } from '../base/validate.js';
import { modelRoot, refreshLevels, releaseLod, detachPaint } from './assetLod.js';

// a failed rebuild is reported (soft: the old copies stay on screen) and the swap goes on with the other names
const failWith = e => (err, what) => reportError(e, err, `asset hot swap: ${what}`, { soft: true });
// A palette write affects future placements only. A stale generated copy
// cannot be rebuilt with another palette without repainting it.
const compatible = (from, to) => from.palette == null || to.palette == null || from.palette === to.palette;
const drawable = o => o.isMesh || o.isPoints || o.isLine;
const meshesOf = o => { const out = []; o?.traverse?.(x => { if (drawable(x)) out.push(x); }); return out; };
// A second edit may start after the first has cleared the registration
// but before it has migrated the scene. Keep the last published source.
const publishing = new WeakMap();
const samePaint = (live, source) => live === source || (Array.isArray(live) && Array.isArray(source) &&
  live.length === source.length && live.every((m, i) => m === source[i]));
/** cached entries are keyed 'cached:<name>:<params>:<palette>:<source hash>'; without the hash, the same build of a new source pairs with the old */
const unhashed = k => k.slice(0, k.lastIndexOf(':'));
const LAST = 10;   // swaps kept for describe().assetSwaps

/**
 * The swap: old model values of `names` (asset entries already replaced by the caller, cached builds and prototypes) are built again and paired
 * with the new ones mesh by mesh; every scene mesh using an old geometry / material gets the new one.
 * @param {any} e @param {{ name: string, key?: string, type: string, old: any }[]} changed @param {string} why for the report ('edit', 'params')
 */
async function swapModels(e, changed, why = 'edit', prepared = null) {
  const t0 = performance.now(), a = e.assets, fail = failWith(e);   // measure
  const names = new Set(changed.filter(c => c.type === 'model').map(c => c.name));
  const geo = new Map(), mat = new Map(), tex = new Map(), protoNew = new Map(), structure = new Set(), copies = {};
  // A shared material can split into several targets. Only use a global replacement when every occurrence agrees.
  const byRoot = new Map(), byMesh = new Map(), byGeometry = new Map();
  const pair = (from, to, name) => {
    if (!from || !to) return;
    const m0 = meshesOf(from), m1 = meshesOf(to);
    // Different structures are rebuilt as a unit. There is no positional
    // correspondence to publish to the later in-place mesh pass.
    if (m0.length !== m1.length) { structure.add(name); return; }
    byRoot.set(from, { m0, m1, name, to, edit: placementEdit(from, to, drawable) });
    pairMeshes(m0, m1, name);
  };
  const pairMeshes = (m0, m1, name) => m0.forEach((m, i) => {
    const n = m1[i]; if (!m || !n) return;
    geo.set(m.geometry, geo.has(m.geometry) && geo.get(m.geometry)?.to !== n.geometry ? null : { to: n.geometry, name });
    byGeometry.set(m.geometry, byGeometry.has(m.geometry) ? null : { m, n, name });
    const a0 = list(m.material), a1 = list(n.material);
    for (let j = 0; j < a0.length; j++) {
      const x = a0[j], y = a1[j];
      if (a0.length !== a1.length) { mat.set(x, null); continue; }
      if (x && y) mat.set(x, mat.has(x) && mat.get(x)?.to !== y ? null : { to: y, name });
    }
  });

  // Registrations are edited in place. Keep their input identities so a
  // slow sibling cannot retire a newer edit's caches or publish its old data.
  const inputs = new Map();
  for (const { key, name } of changed) {
    const id = key ?? name, entry = a.entries.get(id);
    const { opts, tuned } = entry;
    inputs.set(id, () => a.entries.get(id) === entry && entry.opts === opts && entry.tuned === tuned);
  }
  const prune = () => { for (const name of names) if (!inputs.get(name)()) names.delete(name); };
  const loaded = [];
  const read = (key, type, name) => a._fetch(a.entries.get(key)).catch(err => {
    fail(err, `${type} "${name}"`);
    return null;
  });
  for (const { name, key = name, old } of changed) {
    const entry = a.entries.get(key);
    if (!publishing.has(entry) && old?.load?.value) publishing.set(entry, old.load);
  }
  // 1. named entries (assets.model copies) and textures: the caller replaced the entry; load the new one if the old was in use
  for (const { name, key = name, type } of changed) {
    const old = publishing.get(a.entries.get(key));
    // An alias may have lost its cache entry when the provider retired.
    // Its copies still own that earlier build and pair by their own records.
    if ((!old && !a.entries.get(key)?.users) || !inputs.get(key)()) continue;
    const neu = prepared ? a.entries.get(key).value : await read(key, type, name);
    if (neu && old) {
      const entry = a.entries.get(key), provider = entry?.load?.owner;
      loaded.push({ type, name, key, old, provider, source: provider?.opts });
    }
    else if (inputs.get(key)()) publishing.delete(a.entries.get(key));
  }
  prune();
  // 2. cached builds (what content, pickups and vegetation got): drop them, build every name + params asked for so far again
  const oldCached = new Map(), builds = [];
  for (const [k, ent] of [...a.entries]) {
    const n = k.startsWith('cached:') ? k.slice(7, k.indexOf(':', 7)) : null;
    if (n == null || !names.has(n) || prepared?.targets.get(k) === ent) continue;
    if (ent.value) oldCached.set(unhashed(k), ent.value);
    // retired, not just dropped: the load is pinned (Assets.cached), so it waits in a._retired where dispose reaches it, and is freed below once nothing draws it
    const load = retireCached(a, k, ent); if (load) builds.push(load);
  }
  if (prepared) for (const [key, entry] of prepared.targets) a.entries.set(key, entry);
  for (const n of names) a._cachedSrc?.delete(n);   // a new source under the same name is not a name clash
  // Publish the new slots before an interrupted reader resumes. Never wait
  // for a generator that ignored cancellation. Its late result is retired separately.
  let swapped; const offScene = new Promise(r => { swapped = r; });
  const pending = [];
  for (const [key, slot] of protoSlots(e)) {
    const model = JSON.parse(key), name = list(model)[0];
    if (!names.has(name)) continue;
    const old = slot.value;
    pending.push(refreshProto(e, key, model, offScene).then(
      current => ({ current, key, name, old }), err => fail(err, `model "${name}"`)));
  }
  for (const n of names) for (const m of a._made?.get(n)?.values() ?? []) {
    if (!inputs.get(n)()) break;
    try { await cachedModel(e, m); } catch (err) { fail(err, `model ${JSON.stringify(m)}`); }
  }
  const ready = await Promise.all(pending);
  // A provider replacement clears its borrowers. Re-enter the normal
  // resolution path before publication, even if no game reader did so.
  // A release alone must not start a new request.
  for (const { key, type, name, provider, source } of loaded) {
    if (!inputs.get(key)() || !provider || provider.opts === source) continue;
    const entry = a.entries.get(key);
    if (provider !== entry && !entry.load?.value) await read(key, type, name);
  }
  // No awaits between validating the destinations and migrating the scene.
  prune();
  for (const { type, name, key, old } of loaded) {
    if (!inputs.get(key)()) continue;
    // A fallback provider can retire and reload while sibling builds finish.
    // Publish the same current load that tracked copies resolve below.
    const entry = a.entries.get(key), current = entry.load, neu = current?.value;
    if (!neu) continue;
    publishing.delete(entry);
    if (old.owner !== entry) continue;
    if (type === 'texture' && neu.isTexture) tex.set(old.value, { to: neu, name });
    if (type === 'model') {
      if (old.pinned) current.pinned = true;
      pair(old.value.scene, neu.scene, name);
    }
  }
  for (const item of ready) {
    if (!item?.current || !names.has(item.name)) continue;
    const { key, name, old } = item, neu = item.current();
    if (!neu) continue;
    protoNew.set(key, { neu, name });
    if (old && compatible(old, neu)) pair(old.obj, neu.obj, name);
  }
  for (const [k, ent] of a.entries) if (k.startsWith('cached:') && ent.value && oldCached.has(unhashed(k))) {
    const o = oldCached.get(unhashed(k)), name = k.slice(7, k.indexOf(':', 7));
    if (names.has(name)) pair(o.scene, ent.value.scene, name);
  }

  if (prepared) for (const { from, key, name } of prepared.pairs) {
    const next = prepared.targets.get(key);
    if (from && names.has(name) && a.entries.get(key) === next) pair(from.scene, next.value.scene, name);
  }

  // Keep ambiguous and identity mappings out of module hooks as well.
  for (const [old, swap] of geo) if (!swap || swap.to === old) geo.delete(old);
  for (const [old, swap] of mat) if (!swap || swap.to === old) mat.delete(old);

  // 4. the scene: batches dissolve first (their InstancedMeshes hold copies of the old geometry) and form again after
  const b = e.gfx.batching, batched = !!b?.enabled;
  try {
    if (batched) b.enabled = false;
    const count = n => { copies[n] = (copies[n] || 0) + 1; };
    // A detached copy may have skipped one or more reloads. Pair its own
    // build with the destination instead of assuming it held the previous one.
    const transitions = new Map();
    const matchRoots = (from, to, name) => {
      const pair = byRoot.get(from);
      if (pair?.to === to && pair.name === name) return pair;
      // Fallback loads may have multiple destinations. A detached placement
      // can also predate the last successful build of the same parameter key.
      if (!transitions.has(to)) transitions.set(to, new Map());
      const previous = transitions.get(to);
      if (!previous.has(from)) previous.set(from, { m0: meshesOf(from), m1: meshesOf(to), name, edit: placementEdit(from, to, drawable) });
      return previous.get(from);
    };
    const transition = (load, name) => {
      if (!names.has(name)) return null;
      const next = a.entries.get(name)?.load;
      if (!next?.value || next === load) return null;
      return matchRoots(load.value.scene, next.value.scene, name);
    };
    const rebuilt = new WeakSet(), moved = new Map(), lods = new Map(), paints = new Map(), repaint = new Set();
    const frozen = new Set(), statics = new Set(), borrowed = new WeakSet();
    try {
      e.scene.traverse(o => {
        const ud = o.userData;
        // a model() copy whose parts do not pair 1:1 (2 parts became 1) is rebuilt whole from the new load, like the prototype copies below: never a mix of old and new parts
        const rec = a._instances.get(o);
        const placement = placementOf(ud.lease);
        const candidate = placement && protoNew.get(placement.proto.key);
        const target = candidate && compatible(placement.proto, candidate.neu) ? candidate : null;
        const root = placement?.copy ?? o;
        const source = target ? matchRoots(placement.proto.obj, target.neu.obj, target.name)
          : rec ? transition(rec.load, rec.e.name) : null;
        // A provider edit must not rewrite a fallback copy whose alias still
        // leases the previous build. The alias follows its own registration.
        const origin = placement?.proto.from ?? rec;
        if (!source && origin && origin.load.owner !== origin.e && names.has(origin.load.owner.name)) {
          visitAuthored(root, node => { if (drawable(node)) borrowed.add(node); });
        }
        if (target) {
          const prepare = placement.prepare && (() => placement.prepare(root, target.neu));
          moved.set(ud, { placement, next: target.neu, prepare, inPlace: !!source.edit });
          if (o.isLOD) lods.set(o, null);
        }
        if (source) {
          for (let node = root; node; node = node.parent) if (FROZEN.has(node)) {
            frozen.add(node);
            thawContent(node);
          }
          statics.add(root);
          if (root.parent?.isLOD) statics.add(root.parent);
        }
        const whole = rec && source && !source.edit ? a.entries.get(rec.e.name) : null;
        if (rec && names.has(rec.e.name) && o.parent?.isLOD) {
          const lod = o.parent;
          if (!lods.has(lod)) lods.set(lod, null);
        }
        if (rec?.materialLoad) {
          // An adopted level gets geometry from its own build and paint from the
          // corresponding full mesh. Shared material identity alone cannot resolve splits.
          const paint = transition(rec.materialLoad, rec.materialLease.name);
          const low = meshesOf(o).filter(mesh => rec.materialSlots.has(mesh));
          if (paint && !whole && paint.m0.length === paint.m1.length && paint.m0.length === low.length) {
            for (const mesh of low) {
              const i = rec.materialSlots.get(mesh);
              paints.set(mesh, { m: paint.m0[i], n: paint.m1[i], name: paint.name });
            }
            repaint.add(rec);
          }
        }
        if (source?.edit) {
          const bind = (mesh, m, n) => {
            if (m && mesh.geometry === m.geometry) byMesh.set(mesh, { m, n, name: source.name });
          };
          if (!source.edit(root, bind)) meshesOf(root).forEach((mesh, i) => bind(mesh, source.m0[i], source.m1[i]));
        }
        if (source && !source.edit) {
          const fresh = target?.neu.obj ?? whole?.load?.value?.scene;
          if (fresh) {
            structure.add(source.name);
            rebuildCopy(a, root, source.name, fresh, whole?.load?.value?.animations ?? fresh.animations, count, fail, lods, rebuilt, moved.get(ud)?.prepare);
          }
        }
      });
      const seenMat = new Set();
      e.scene.traverse(o => {
        // Only old drawables need migration. A sibling asset may map a resource
        // the new subtree intentionally reuses, even when this model changed shape.
        if (!drawable(o) || rebuilt.has(o)) return;
        const held = borrowed.has(o) && !byMesh.has(o);
        const match = byMesh.get(o) ?? (held ? null : byGeometry.get(o.geometry));
        const g = match ? (match.n.geometry === o.geometry ? null : { to: match.n.geometry, name: match.name }) : held ? null : geo.get(o.geometry);
        if (g) { o.geometry = g.to; count(g.name); }
        const paint = paints.get(o) ?? match;
        if (!held || paint) {
          const changed = swapPaint(o, paint, mat);
          if (changed && !g) count(changed);
        }
        if (tex.size) for (const m of list(o.material)) {
          if (!m || seenMat.has(m)) continue;
          seenMat.add(m);
          for (const k of Object.keys(m)) { const t = tex.get(m[k]); if (t) { m[k] = t.to; m.needsUpdate = true; count(t.name); } }
        }
      });
      for (const { prepare, inPlace } of moved.values()) if (inPlace && prepare) {
        try { prepare(); } catch (err) { fail(err, 'model material setup'); }
      }
      for (const [lod, finish] of lods) {
        refreshLevels(a, lod);
        finish?.();
      }
      for (const root of statics) a.restatic(root);
    } finally {
      for (const root of frozen) freezeContent(root);
    }
    // Leases follow the data: every copy now draws only the new load (a copy whose parts do not pair 1:1 was rebuilt whole above), so its lease moves with it, at this moment
    const stale = [];
    const migrate = (holder, key) => {
      const lease = holder[key];
      if (!lease || typeof lease.remove !== 'function' || !names.has(lease.name)) return;
      const own = a.entries.get(lease.name);
      if (!own?.load?.value) return;
      stale.push(lease);
      holder[key] = a._lease(own, lease.name, undefined, lease.by);
      return own.load;
    };
    e.scene.traverse(o => {
      const rec = a._instances.get(o);
      // Borrowed paint belongs to specific low meshes. A structural edit
      // can replace all of them even when the draw count stays the same.
      if (rec?.materialSlots && !meshesOf(o).some(mesh => rec.materialSlots.has(mesh))) {
        stale.push(detachPaint(rec));
      } else if (repaint.has(rec)) {
        rec.materialLoad = migrate(rec, 'materialLease') ?? rec.materialLoad;
      }
      const next = rec && names.has(rec.e.name) ? a.entries.get(rec.e.name) : null;
      if (next?.load?.value && next.load !== rec.load) { a._instances.set(o, { ...rec, e: next, load: next.load, lease: a._lease(next, undefined, undefined, rec.lease.by) }); stale.push(rec.lease); }
      const ud = o.userData, change = moved.get(ud);
      if (change) {
        const { placement, next } = change;
        stale.push(ud.lease);
        ud.lease = protoLease(e, next, placement.by, placement.copy, placement.prepare);
        if (ud.proto) ud.proto = next;
      } else if (ud.lease && !placementOf(ud.lease)) migrate(ud, 'lease');
    });
    // the copy as it stands now (what its setup added stays on it), by the rule content measures every build with: never the bare prototype
    for (const ud of moved.keys()) ud.remeasure?.();
    swapped();
    for (const l of stale) l.remove();
    // 5. module hooks: vegetation rebuilds its species from the new models (its materials are patched copies, not found above)
    for (const fn of a._swapHooks ?? []) {
      try { const r = await fn({ names, geometry: geo, material: mat }); for (const [n, k] of Object.entries(r ?? {})) copies[n] = (copies[n] || 0) + k; }
      catch (err) { fail(err, "a module's own copies"); }
    }
  } finally {
    // Failed migration must release waiting prototypes and restore batching.
    swapped();
    if (batched) b.enabled = true;
  }
  if (builds.length) retireBuilds(e, builds);

  const report = {
    why, names: [...new Set(changed.map(c => c.name))], copies, ms: Math.round(performance.now() - t0),   // measure
    ...(structure.size && { partsChanged: [...structure] }),
    note: 'collision boxes keep the size they were placed with until the next load',
  };
  remember(e, report);
  return report;
}

// Material arrays are copied by Three. Compare the slot identities, then
// replace the entire layout only if the project still uses every source slot.
function swapPaint(o, paint, mat) {
  if (paint && samePaint(o.material, paint.m.material)) {
    o.material = Array.isArray(paint.n.material) ? paint.n.material.slice() : paint.n.material;
    return paint.name;
  }
  if (!Array.isArray(o.material)) {
    const swap = mat.get(o.material);
    if (swap) o.material = swap.to;
    return swap?.name;
  }
  // Adopted levels can borrow paint from a different build. Preserve local
  // overrides, matching untouched slots before global material identities.
  const before = paint && list(paint.m.material), after = paint && list(paint.n.material);
  if (paint && Array.isArray(paint.m.material) && o.material.length === before.length) {
    const slots = after.map((m, i) => i < before.length && o.material[i] !== before[i] ? o.material[i] : m);
    o.material = Array.isArray(paint.n.material) ? slots : slots[0];
    return paint.name;
  }
  let changed;
  const slots = o.material.map(m => {
    const swap = mat.get(m);
    if (swap) changed = swap.name;
    return swap?.to ?? m;
  });
  if (changed) o.material = slots;
  return changed;
}

/**
 * The one rebuild of a copy whose parts changed (model() copies, content props, pickups): the old parts go through dropCopy (leases, cloned bones, instance buffers),
 * the new ones are cloned (clonePlacement), and the same steps a first build runs follow: the game's onModel setup (the copy root is the same object) and the static rays.
 * An Animator drives the old skeleton: it is stopped, and unless the setup made a new one the game animates again (one dev warning). Why not rebind: a Character
 * holds that Animator object and its hooks, and hot reload is a dev aid, so the simplest rule that is never wrong wins.
 */
function rebuildCopy(a, o, name, fresh, clips, count, fail, lods, rebuilt, prepare) {
  const lod = o.parent?.isLOD && modelRoot(o.parent) !== o.parent ? o.parent : null;
  if (lod) {
    releaseLod(lod);
    if (!lods.has(lod)) lods.set(lod, null);
  }
  const full = lod && modelRoot(lod) === o, root = full ? lod : o;
  const was = a.animatorOf(root);
  if (was) { was.dispose(); a._animators.delete(root); }
  if (full) { a.animatorOf(o)?.dispose(); a._animators.delete(o); }
  for (const child of replacePlacement(a, o, fresh)) {
    child.traverse(node => { if (drawable(node)) { rebuilt.add(node); count(name); } });
  }
  o.animations = clips;
  // Only the wrapper was handed out. Its setup and static rays must see
  // the finished level table after both source and far meshes have changed.
  if (lod && !full) return;
  const finish = () => {
    try {
      const finishSetup = prepare?.();
      a._setup?.(root, name);
      finishSetup?.();
    } catch (err) { fail(err, `onModel for "${name}"`); }
    if (was && !a.animatorOf(root)) warnOnce(`asset hot swap: "${name}" has new parts, so its animation was stopped (it drove the old skeleton). Call assets.animate() on the copy again, or reload the page`);
  };
  if (lod) lods.set(lod, finish); else finish();
}

/** Keep the last swaps for describe().assetSwaps, say it in the console and as a toast (dev aid: the AI and the person both see it) */
function remember(e, r) {
  const a = e.assets;
  if (!a._swaps) {
    a._swaps = [];
    e.describe?.add?.('assetSwaps', () => a._swaps.slice(-3));
  }
  a._swaps.push({ ...r, at: e.time.now('calendar') });
  if (a._swaps.length > LAST) a._swaps.shift();
  const n = Object.values(r.copies).reduce((s, x) => s + x, 0);
  const text = `asset hot swap (${r.why}): ${r.names.join(', ')} -> ${n} mesh(es) in ${r.ms} ms${r.partsChanged ? ` (parts changed: ${r.partsChanged.join(', ')})` : ''}`;
  note(text);
  try { e.ui?.get?.('toast')?.show({ text, kind: 'info', ms: 1800 }); } catch { /* the toast part may be off */ }
}

/**
 * engine.dev.reloadAssets(packs): register the packs again (the new module of the game's assets.js) and swap what changed. Entries whose
 * build function, url and params are the very objects already registered keep their loaded value: an edited art module re-runs only the modules that
 * import it, so only its generators are new functions.
 * @param {any} e @param {any} packs
 */
export async function reloadAssets(e, packs) {
  const hot = { changed: [] };
  registerManifest(e.assets, packs, hot);
  if (!hot.changed.length) return { why: 'edit', names: [], copies: {}, ms: 0 };
  return swapModels(e, hot.changed, 'edit');
}

/**
 * engine.assets.setParams(name, values): tuned params of a generator (dev panel); the entry keeps them (defaults < tuned < a call's own values)
 * and every copy is built again.
 * @param {any} e @param {string} name @param {Record<string, any>} values
 */
export async function setParams(e, name, values) {
  const ent = e.assets.entries.get(name);
  if (!ent?.schema) throw codedError('asset-misuse', `assets.setParams('${name}'): ${ent ? 'this model declares no params schema ({ build, params: { height: { type: \'number\', default: 2 } } })' : 'no model of that name'}`);
  paramValues(ent, values);   // a typo or a wrong type throws here, before anything is rebuilt
  return tune(e, ent, name, values);
}


// Stage all requested variants off the live table. A bad variant leaves both
// the published controls and every existing copy on the previous generation.
async function tune(e, ent, name, values) {
  const a = e.assets, previous = ent.tuning, stop = new AbortController();
  const { opts, tuned } = ent, palette = a._paletteKey;
  const next = { ...(previous?.opts === opts ? previous.next : tuned), ...values };
  ent.tuning = { stop, opts, next };
  previous?.stop.abort();
  const staged = a._staged ||= new Set(), owned = [], pending = [];
  const targets = new Map(), pairs = [], seen = new Set();
  const stage = entry => {
    staged.add(entry);
    owned.push(entry);
    pending.push(waitLoad(a, entry, { signal: stop.signal }));
    return entry;
  };
  const reusable = entry => entry?.value && entry.opts.build === opts.build &&
    !entry.readers?.signal.aborted && !a._retired.has(entry.load);
  const buildTarget = params => stage({ type: 'model', url: name, opts: { build: opts.build, params } });
  const needsDirect = () => ent.load || ent.users > 0;
  const skipped = { why: 'params', names: [], copies: {}, ms: 0 };
  try {
    const candidate = { ...ent, tuned: next };
    let direct;
    // Readers can arrive while a build is pending. Extend the same plan,
    // including newly opened direct reads, without replaying earlier builds.
    do {
      if (!direct && needsDirect()) direct = stage({ type: 'model', name, url: ent.url, opts, schema: ent.schema, tuned: next });
      for (const [id, model] of a._made?.get(name) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const given = list(model)[1], build = opts.build;
        const before = a._cachedKey(name, build, paramValues(ent, given));
        const params = paramValues(candidate, given), key = a._cachedKey(name, build, params);
        pairs.push({ name, from: a.entries.get(before)?.value, key });
        if (targets.has(key)) continue;
        const live = a.entries.get(key);
        targets.set(key, reusable(live) ? live : buildTarget(params));
      }
      await Promise.all(pending.splice(0));
      if (stop.signal.aborted || a._disposed || a.entries.get(name) !== ent ||
          opts !== ent.opts || tuned !== ent.tuned || palette !== a._paletteKey) return skipped;
      // A concurrent source reload can retire a cache hit while another
      // target is building. Never restore its cancelled readers or old load.
      for (const [key, entry] of targets) {
        if (staged.has(entry)) continue;
        if (a.entries.get(key) !== entry || !reusable(entry)) targets.set(key, buildTarget(entry.opts.params));
      }
    } while (pending.length || (!direct && needsDirect()) || seen.size < (a._made?.get(name)?.size ?? 0));
    const old = { ...ent };
    ent.tuned = next;
    let publishingLease;
    if (direct && needsDirect()) {
      a._retire(ent);
      direct.load.owner = ent;
      if (old.load?.pinned) direct.load.pinned = true;
      Object.assign(ent, { load: direct.load, promise: direct.promise, value: direct.value, palette });
      staged.delete(direct);
      publishingLease = a._lease(ent, name, direct.load, 'parameter edit');
    }
    // Like Assets.cached, pin each published cache generation before a
    // concurrent trim can observe it. A direct model only needs a bridge
    // until the scene and module copies acquire their own leases.
    for (const entry of targets.values()) {
      entry.load.pinned = true;
      staged.delete(entry);
    }
    return swapModels(e, [{ name, type: 'model', old }], 'params', { targets, pairs })
      .then(report => {
        if (!a._disposed && ent.tuned === next) capCache(a, ent);
        return report;
      }).finally(() => publishingLease?.remove());
  } catch (err) {
    if (stop.signal.aborted) return skipped;
    throw err;
  } finally {
    if (ent.tuning?.stop === stop) delete ent.tuning;
    stop.abort();
    for (const entry of owned) if (staged.delete(entry) && entry.load?.settled) freeEntry(a, entry);
  }
}
