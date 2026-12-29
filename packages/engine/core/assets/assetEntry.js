// The life of one engine.assets entry, split from Assets.js (which keeps the public API and the manifest):
//   load: fetchEntry runs the load as a task in engine.loading and, for a registered non-critical file that fails, falls back (gray placeholder / silence / the entry's fallback)
//   free: freeEntry gives the GPU memory back, deferred while model copies are still in the scene; share marks what a load owns so engine.remove and engine.dispose never dispose it
//   sounds: freeing one needs no count. A playing voice holds its own buffer, so it plays on and the memory goes when it ends; the next play loads the file again
// Plain functions that take the Assets instance, so they stay out of the class's public surface.
//
// Who decides what a failed file means: the caller. An entry only says what it can fall back to, because it cannot know who asks: a prop on a gray box is a game that goes on, a level on a gray box
// is not a level. A caller that cannot use a stand-in waits with { whole: true } (Assets.wholeModel); e.fellBack is the failure the stand-in hides, and such a caller gets that instead, and tries the file
// again on its next ask. Internal on purpose: a game names `critical` for start(), and asks for a stand-in or not by what it does with the result.
//
// Who owns what. An entry is a name; a load is one attempt at its data, and the load is what owns that data:
//   { owner, type, task, stop, value, users, settled, pinned }, reached as e.load.
//   - One rule for freed, replaced and disposed: whoever ends a load aborts `stop`; a result arriving for an aborted load is freed and never written
//     back. Why a record per load and not a counter on the entry: a palette write, a hot swap and a release all leave a load behind while the
//     name moves on, and only the load knows which copies still hold its data.
//   - Each copy counts on the load its data came from, so a name that fell back to another (e.load is then the other entry's load, e.value stays null)
//     keeps that entry's data alive, and freeing the data sends every name reading it back to a fresh load.
//   - e.users is the count Assets._users reads: leases (takeLease) asked for by this name plus leases that borrow its data; a model copy is one lease. load.users frees an old build.
//
// A caller already awaiting a load that was ended:
//   - release, trim, a palette write, a name registered again: the game is alive and asked for this asset, so the wait carries on with a fresh load
//     (release says "reloaded on next use", and a wait is a use). It gets a live value, or the failure of that fresh load. Why not reject: every
//     model() in the game would need a catch for a normal level change, and a rejected promise stays cached in the prototype tables.
//   - the limit: a load that shows no sign of life for engine.loading.timeoutMs fails, by the path any failure takes (fallback, or asset-load). The limit sits on the load and not on each
//     waiter, so every wait above it, a level, a pack, a preload, a save's part, ends by inheritance and none needs a timer of its own. Silence and not total time: a big file on a slow
//     network that still arrives is not stuck.
//   - leaving: a waiter with a signal (waitLoad) may stop waiting. When every waiter on a load has left, nobody wants it and it is aborted; a load shared with a waiter that stays goes on.
//   - assets.dispose: the promise stays pending for good. Why not reject or resolve null: `model(x).then(add)` with no catch would be an unhandled
//     rejection in teardown, and null would be a TypeError in the same place; the code after the await belongs to a disposed engine.
import { warnOnce, fmt } from '../base/validate.js';
import { codedError, coded } from '../base/errorHints.js';
import { trackModelMaterial } from '../../render/terms.js';
import { loadGltf, loadTexture, loadFont, loadAudio, generated, placeholder } from './assetLoad.js';
import { failureText } from '../engine/Loading.js';
import { paramValues, textureEntry } from './assetManifest.js';
import { loadPart } from './assetPart.js';
import { needsProblems, needsText } from './modelNeeds.js';
import { freeParts, kept } from '../base/freeParts.js';
import { createLeaseRegistry } from '../base/lease.js';
import { textureBytes } from '../inspect/textureBytes.js';

const STRINGS = {
  failed: 'Asset failed to load: {what}',
  fellBack: '; using {fallback} instead, the game continues (mark it critical: true if the game cannot start without it)',
  cycle: '; its fallbacks loop back on themselves ({chain}). Break the loop: give one of them no fallback, or a fallback that is a different file',
  missingRefs: 'Asset loaded with missing references: {what} (missing {list}); materials show without those files',
};

/** From this many seconds a decoded sound is music or a long loop, worth loading again; shorter ones are effects, played often and small, and stay */
const LONG_SOUND = 10;
/** Decoded long sounds kept at once, in bytes: about 6 minutes of stereo at 48 kHz (a decoded minute is 21 MB, whatever the file's size) */
const SOUND_BUDGET = 128 * 2 ** 20;
const soundBytes = b => b.length * b.numberOfChannels * 4;
/** A decoded long sound trim and the budget may free; preload: true keeps it, as it keeps a model */
const longSound = e => e.type === 'sound' && e.value?.duration >= LONG_SOUND && !e.opts.preload;

/** What a caller holds once the engine is gone: never settles, so nothing runs against a disposed engine (the rule is at the top of this file) */
export const NEVER = new Promise(() => {});

/**
 * Mark what a load owns as shared: a model template's geometry, materials and their textures (copies share them), or a loaded texture. engine.remove and
 * engine.dispose never dispose a shared part; freeValue frees it, once (design.md 6.2: an asset load owns what it loaded)
 */
function share(a, load, v) {
  if (!v || v.fileLease || !(v.isTexture || v.scene)) return v;
  // One snapshot per result, never per copy. A timed-out loader can return
  // a second value after its placeholder has already been handed out.
  const leases = a._parts ||= createLeaseRegistry({ onRetain: x => a.shared.add(x) });
  const tokens = load.parts ||= new WeakMap();
  if (tokens.has(v)) return v;
  const token = leases.acquireOwner(load.of);
  tokens.set(v, token);
  if (v.isTexture) leases.retain(token, v);
  else v.scene.traverse(o => {
    leases.retain(token, o.geometry);
    for (const m of [].concat(o.material || [])) retainMaterial(a, token, m);
  });
  return v;
}

function retainMaterial(a, token, m) {
  if (!m) return;
  trackModelMaterial(a.engine, m);
  for (const k in m) if (m[k]?.isTexture) a._parts.retain(token, m[k]);
  a._parts.retain(token, m);
}

/**
 * Shadow flags of a model copy, one rule for files, generators and content props: an explicit castShadow / receiveShadow (the model() call,
 * then the manifest entry) wins; otherwise a generator that set either flag on any of its meshes decided for itself and is kept as built
 * (a decal that must not cast stays that way); otherwise (a file, or a generator that set nothing) every mesh casts and receives.
 * @param {import('three/webgpu').Object3D} root
 * @param {{ castShadow?: boolean, receiveShadow?: boolean }} [set]
 */
export function shadowDefaults(root, { castShadow, receiveShadow } = {}) {
  let decided = false;
  root.traverse(o => { if (/** @type {any} */ (o).isMesh && (o.castShadow || o.receiveShadow)) decided = true; });
  const cast = castShadow ?? (decided ? null : true), recv = receiveShadow ?? (decided ? null : true);
  root.traverse(o => { if (/** @type {any} */ (o).isMesh) { if (cast != null) o.castShadow = cast; if (recv != null) o.receiveShadow = recv; } });
  return root;
}

/** A model entry's declared nodes and clips (manifest `needs`) against what loaded: one warning naming each missing one. A warning, not a throw, like a missing reference: the model still shows; `threedog assets check` is the gate that fails a build */
function checkNeeds(name, e, g) {
  const nodes = [];
  g.scene.traverse(o => { if (o !== g.scene && o.name) nodes.push(o.name); });
  const miss = needsProblems(e.opts.needs, { nodes, clips: (g.animations ?? []).map(c => c.name) });
  if (miss.length) warnOnce(coded('asset-needs', needsText(name, e.url, miss)));
}

/** Load an entry as a task in engine.loading; a registered, non-critical file that fails resolves to its fallback */
function fetchEntry(a, e) {
  if (a._disposed) return NEVER;
  // A hot edit can turn overrides into defaults or replace a file with
  // one generated texture. Pending readers follow the same key as new ones.
  if (e.variantOf) {
    const current = textureEntry(a, e.variantOf, e.overrides);
    if (current !== e) {
      const ready = fetchEntry(a, current);
      e.load = current.load;
      return ready;
    }
  }
  if (a._stale(e)) retireEntry(a, e);
  if (e.promise) { if (e.load) e.load.waits++; return e.promise; }
  e.palette = a._paletteKey;
  const L = a.engine.loading, name = e.variantOf ?? e.name ?? e.url;
  const t = L._begin(name, e.type, { critical: e.opts.critical === true, url: e.opts.build || e.opts.texture ? null : e.url, manifest: e.manifest ?? null });
  const load = e.load = { owner: e, of: assetOf(e.name ?? e.url), type: e.type, task: t, stop: new AbortController(), value: null, users: 0, settled: false, pinned: false, waits: 1, left: false, stuck: false, whole: false };
  t.signal = load.stop.signal;   // the loaders read it between phases, and a download passes it to fetch
  // A decoder can produce a value before upload, metadata restoration or
  // worker teardown fails. Use the same shared-part owner on both exits.
  let work, decoded, restored = false;
  const received = value => {
    decoded = share(a, load, value);
    // Restoration edits the same tree. Include each newly created material
    // immediately, even if a later slot fails before the array is installed.
    return material => {
      restored = true;
      retainMaterial(a, load.parts.get(value), material);
    };
  };
  const publish = value => {
    if (!decoded || (decoded === value && !restored)) return share(a, load, value);
    // A baked geometry can discard its carrier mesh, and an in-place
    // restoration can replace materials. Acquire the final set first.
    const original = load.parts.get(decoded);
    load.parts.delete(decoded);
    try { return share(a, load, value); }
    finally { releaseParts(a, original); }
  };
  const failed = err => {
    if (decoded) freeValue(a, load, decoded);
    throw err;
  };
  if (e.type === 'model') {
    const got = e.opts.build ? (t.phase('build'), new Promise(res => res(generated(a, e.url, e.opts.build, e.schema ? paramValues(e) : e.opts.params, t, received))))   /* a sync throw takes the failure path below */ : e.opts.node ? loadPart(a, e, t) : loadGltf(a, e.url, t, received);
    work = got.then(publish, failed);
  } else if (e.type === 'texture') work = loadTexture(a, e, t, received).then(publish, failed);
  else if (e.type === 'font') work = loadFont(a, e, t);
  else if (e.type === 'sound' && e.opts.build) work = Promise.resolve(e.opts.build);   // a synth function: nothing to download
  else if (e.type === 'sound') work = loadAudio(a, e, t);
  // a._disposed too: an entry a hot swap dropped from the table is not reached by dispose, so its load was never aborted
  const ended = () => superseded(a, e, load);
  e.promise = limited(a, load, work).then(v => {
    if (ended()) { freeValue(a, load, v); return again(a, e, load); }
    L._done(t);
    const what = `${e.type} "${name}" <- ${e.url}`;
    if (t.missing.length) warnOnce(coded('asset-missing-ref', fmt(STRINGS.missingRefs, { what, list: t.missing.join(', ') })));
    if (e.type === 'model' && e.opts.needs) checkNeeds(name, e, v);
    load.settled = true;
    load.value = e.value = v;
    if (!a._staged?.has(e)) capCache(a, e);
    return v;
  }, err => (ended() ? again(a, e, load) : failedEntry(a, e, load, err)));   // a failure nobody wants any more is not reported
  return e.promise;
}

/** A load ended under its waiters: they carry on with a fresh one (top of the file). Not when every waiter left: that is why it ended, and nobody is here to answer */
function again(a, e, load) {
  if (load.left || a._disposed) return NEVER;
  const result = fetchEntry(a, e);
  // One shared promise restarts for all its readers. fetchEntry counted
  // one of them; transfer the others and let each abort follow its own chain.
  const next = e.load;
  if (next && next !== load) {
    load.next = next;
    next.waits += load.waits - 1;
    if (load.whole) next.whole = true;
    if (load.escaped) next.escaped = next.pinned = true;
  }
  return result;
}

/** Someone ended this load on purpose. A load stopped by its limit is aborted too, and that one failed: it takes the failure path */
const cancelled = load => load.stop.signal.aborted && !load.stuck;

// Timing out aborts the original request, but its fallback may still be in
// flight. Only the current attempt can publish or clear this registration.
const superseded = (a, e, load) => a._disposed || e.load !== load || load.left || cancelled(load);

/** The one limit on a load (top of the file). A build that ignores the abort may still answer: what it gives then is freed */
function limited(a, load, work) {
  const t = load.task, L = a.engine.loading;
  work.then(v => { if (load.stuck) freeValue(a, load, v); }, () => {});
  return L._limit(work, () => cancelled(load) ? null : t.at, () => {
    load.stuck = true;
    queueMicrotask(() => load.stop.abort());   // after the failure below won the race, so a download that rejects on abort is not what the waiters hear
    return new Error(`no answer for ${Math.round(L.timeoutMs / 1000)} s (engine.loading.timeoutMs)`);
  });
}

/**
 * The one wait on an entry that can say more than "give me what you have" (top of the file).
 * @param {any} a  the Assets instance
 * @param {any} e
 * @param {{ whole?: boolean, signal?: AbortSignal | null, escaped?: boolean }} [o]  whole: a stand-in is no answer; signal: this waiter may leave, rejecting with its reason
 * @returns {Promise<any>}
 * @internal
 */
export function waitLoad(a, e, { whole = false, signal = null, escaped = false } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (whole && e.fellBack) retireEntry(a, e);   // the last answer was a stand-in: this caller wants the file
  const got = fetchEntry(a, e), load = e.load;
  if (whole && load) load.whole = true;
  // Direct cache readers require this exact generation from the first
  // await. Releasing its key must not restart a build after it is retired.
  if (escaped && load) load.escaped = load.pinned = true;
  if (!signal) return got;
  return new Promise((res, rej) => {
    const leave = () => {
      rej(signal.reason);
      let active = load;
      while (active?.next) active = active.next;
      if (active && --active.waits === 0 && !active.settled) {
        active.left = true;
        letGoAll(a, active);
        cancelLoad(a, active);
      }
    };
    if (signal.aborted) return leave();
    signal.addEventListener('abort', leave, { once: true });
    const stay = fn => v => { signal.removeEventListener('abort', leave); fn(v); };
    got.then(stay(res), stay(rej));
  });
}

/** The fallback chain from e if it comes back to a name already on it (e -> ... -> e or into a ring), as names; null if it ends */
function fallbackCycle(a, e) {
  const chain = [e.name ?? e.url];
  for (let x = e; x?.opts.fallback;) {
    const next = a.entries.get(x.opts.fallback);
    chain.push(x.opts.fallback);
    if (chain.indexOf(x.opts.fallback) < chain.length - 1) return chain;
    x = next;
  }
  return null;
}

/** A load failed: a registered file entry degrades (warn + fallback); anything else is recorded and rethrown to the caller */
function failedEntry(a, e, load, err) {
  a._retired.delete(load);   // an in-flight direct cache read may already have lost its key
  const t = load.task;
  e.promise = null;
  const degrade = e.named && !e.opts.build && !e.opts.critical;
  const fb = degrade ? (e.opts.fallback ?? (e.type === 'sound' ? 'silence' : e.type === 'font' ? 'the system font' : 'gray placeholder')) : null;
  a.engine.loading._fail(t, err, load.whole ? null : fb);   // whole: its caller says what the failure means, no stand-in is promised to the reader
  const msg = fmt(STRINGS.failed, { what: failureText(t) });
  const loop = degrade && e.opts.fallback ? fallbackCycle(a, e) : null;
  // A -> B -> A: each would wait for the other's fallback forever, so fail once and name the chain (the fix is in the manifest)
  if (loop) { e.load = null; throw codedError('asset-fallback-cycle', msg + fmt(STRINGS.cycle, { chain: loop.join(' -> ') })); }
  if (!degrade) { e.load = null; throw codedError('asset-load', msg); }
  e.fellBack = codedError('asset-load', msg);
  if (!load.whole) warnOnce(coded('asset-load', msg + fmt(STRINGS.fellBack, { fallback: e.opts.fallback ? `"${fb}"` : fb })));
  if (e.opts.fallback) return (e.promise = borrow(a, e, load, a._resolve(e.opts.fallback, e.type)));
  load.settled = true;
  load.value = e.value = share(a, load, placeholder(e.type));
  return (e.promise = Promise.resolve(e.value));
}

/** e falls back to `from`: until `from` answers, e's own failed load stays the token a release ends; then e reads from's load, which owns the data */
function borrow(a, e, load, from) {
  const ended = () => superseded(a, e, load);
  return fetchEntry(a, from).then(v => {
    if (ended()) return again(a, e, load);
    if (from.load?.value !== v) { letGo(e); return again(a, e, load); }   // released between its load finishing and this line
    // Keep only the intermediate hops. A release may detach one of
    // them while downstream readers continue to use the final owner.
    e.via = from === from.load.owner ? null : { entry: from, next: from.via };
    e.load = from.load;
    return v;
  }, err => {
    if (ended()) return again(a, e, load);
    letGo(e);   // not kept as a rejected promise: the next use tries again
    throw err;
  });
}

/** This name reads nothing now; its next use loads again */
function letGo(e) { e.via = e.load = e.value = e.promise = e.fellBack = null; e.releasePending = false; }
/** Every name reading this load, the owner and any that fell back to it, lets go of it */
function letGoAll(a, load) { for (const x of a.entries.values()) if (x.load === load) letGo(x); }

/** End a load still running. Its task goes too: nobody is waiting for that attempt, and a loading screen must not stay on it */
function cancelLoad(a, load) {
  load.stop.abort();
  a.engine.loading._drop(load.task);
}

/** Give back what one load made. A font that never reached document.fonts is a no-op here */
function freeValue(a, load, v) {
  if (!v) return;
  if (load.type === 'font') { v.release?.(); return; }
  if (v.fileLease) { v.fileLease.remove(); return; }
  if (load.type !== 'texture' && load.type !== 'model') return;
  if (!load.parts?.has(v)) share(a, load, v);
  releaseParts(a, load.parts.get(v));
}

function releaseParts(a, token) {
  a._parts.releaseOwner(token, parts => freeParts(parts, x => !kept(x) && !a._gameTextures?.has(x)));
}

/** Free an entry's GPU memory; while model copies are still in use it waits (releasePending) and the last engine.remove frees it. A load in flight ends here */
export function freeEntry(a, e) {
  const load = e.load;
  if (!load) return;
  if (load.owner !== e) { letGo(e); return; }   // fell back: the data is the other entry's, and this name only stops reading it
  if (!load.settled) { letGoAll(a, load); cancelLoad(a, load); return; }
  // Entry counters include copies from earlier registrations. Only this load
  // owns the data being released. Final teardown overrides both pins and leases.
  if (!a._disposed && load.pinned) return;
  if (!a._disposed && load.users > 0) { e.releasePending = true; return; }
  freeValue(a, load, load.value);
  letGoAll(a, load);
  e.releasePending = false;
}

/**
 * The name moves on from its current load (a palette write, a new registration, tuned params): an unfinished load ends, and finished data goes as soon as
 * nothing holds it. Only what is counted can be judged: copies and leases count and geometry() pins. A texture is handed out uncounted, so without a lease a material may still show it: it
 * is left to the game. Loads kept here wait in a._retired for their last copy, and for dispose
 */
export function retireEntry(a, e) {
  const load = e.load;
  if (!load) return;
  if (load.owner !== e) { letGo(e); return; }
  letGoAll(a, load);
  if (!load.settled) cancelLoad(a, load);
  else if (load.users > 0 || load.pinned) a._retired.add(load);
  else if (load.type === 'model' || load.type === 'texture' || load.type === 'font') {
    // A replaced, unleased texture may still be in a project material.
    // Transfer ownership before returning its token, even if a model shares it.
    if (load.type === 'texture') (a._gameTextures ||= new WeakSet()).add(load.value);
    freeValue(a, load, load.value);
  }
}

/** A retired load that the caller has seen nothing draws any more is freed now instead of waiting for engine.dispose (a hot swap's old generated builds, which stay pinned) */
export function freeRetired(a, load) {
  if (load.escaped || load.users > 0) return;
  if (a._retired.delete(load)) freeValue(a, load, load.value);
}

/**
 * The one count of who holds an entry's data: a model copy holds a lease (Assets._copy, ended by engine.remove), and assets.lease hands one to a module (content models). Why one count and not
 * a lease table beside the copies: release, trim and a retired build would then have two answers to "is anybody using this". The handle is idempotent, so a module may
 * end it itself and still have it tracked.
 * inherited: the load the holder's data came from (a copy cloned from a prototype holds the prototype's load, not whatever the name reads by the time it asks)
 * @returns {{ name: string, remove(): void }}
 */
export function takeLease(a, e, name = e.name, inherited, by = 'unnamed') {
  const load = inherited ?? e.load, owner = load.owner, who = load.holders ||= new Map();
  who.set(by, (who.get(by) ?? 0) + 1);   // by: a label set once here (a module, 'content:<id>', 'model copy'); explain({ asset }) reads it, so "why is this still in memory" needs no stack
  load.users++; e.users = (e.users || 0) + 1;
  if (owner !== e) owner.users = (owner.users || 0) + 1;
  // A clone extends the lifetime of existing data. It is not a fresh request for the name.
  if (!inherited) e.releasePending = owner.releasePending = false;
  e.usedAt = owner.usedAt = performance.now();   // presentation: which unused model goes first when the cache is over budget (capCache); a model never asked for has none and is not freed by it
  let held = true;
  return { name, by, remove() {
    if (!held) return;
    held = false;
    if (who.get(by) > 1) who.set(by, who.get(by) - 1); else who.delete(by);
    load.users--; e.users--;
    if (owner !== e) owner.users--;
    e.usedAt = owner.usedAt = performance.now();   // presentation (see takeLease)
    if (load.users <= 0 && !load.pinned && a._retired.delete(load)) freeValue(a, load, load.value);
    if (owner.load === load && load.users <= 0 && owner.releasePending) freeEntry(a, owner);
  } };
}

const HOLDERS_SHOWN = 10;
/** The asset name behind a table key: a generated build is keyed 'cached:<name>:<params>:...' and its entry goes when the name is rebuilt, but its retired load still belongs to <name> */
const assetOf = k => typeof k === 'string' && k.startsWith('cached:') ? k.slice(7, k.indexOf(':', 7)) : k;
const holderText = who => {
  const all = [...(who ?? [])].map(([k, n]) => n > 1 ? `${k} x${n}` : k);
  return all.slice(0, HOLDERS_SHOWN).concat(all.length > HOLDERS_SHOWN ? [`+${all.length - HOLDERS_SHOWN} more (detail.holders)`] : []);
};
/**
 * engine.explain({ asset: name }): who holds an entry's data and why it is still in memory. Reads the lease labels (takeLease) of the current build and of
 * retired builds, and says in one line why a pinned or retired build stays. text is short; detail has every label.
 */
export function explainAsset(a, name) {
  const e = a.entries.get(name), of = assetOf(name);
  const retired = [...a._retired].filter(l => l.of === of);   // by the name it was made for: its entry may be gone (rebuilt generated model)
  if (!e && !retired.length) return { ok: false, text: `asset '${name}': nothing is registered under that name. Names: ${[...a.entries.keys()].slice(0, 8).join(', ') || '(none)'}`, detail: null };
  const cur = e?.load;
  const lines = [];
  const build = (l, head) => {
    lines.push(`${head}: ${l.users} holder${l.users === 1 ? '' : 's'}${l.users ? '' : ', nothing holds it'}`);
    for (const t of holderText(l.holders)) lines.push(`  ${t}`);
    if (l.pinned) lines.push('  pinned: generated model prototypes and handed-out geometry stay until engine.dispose (nobody counts who draws them)');
  };
  if (!e) lines.push(`${name}: no entry under this key any more`);
  else if (!cur) lines.push(`${name}: not loaded`);
  else build(cur, `${name} (${cur.settled ? 'loaded' : 'loading'}${cur.owner !== e ? `, data owned by '${cur.owner.name}'` : ''})`);
  for (const l of retired) { build(l, 'retired build'); lines.push(l.pinned ? '  retired: replaced (hot swap, palette write) but pinned: stays until engine.dispose' : '  retired: replaced (hot swap, palette write, release); freed when its last holder lets go'); }
  if (e?.releasePending) lines.push('release() was asked: the data is freed when the last holder lets go');
  else if (cur?.value && !cur.users && !cur.pinned) lines.push('nothing holds it: assets.release(name) or trim() frees it');
  const tell = l => ({ users: l.users, holders: Object.fromEntries(l.holders ?? []), pinned: !!l.pinned });
  return { ok: true, text: lines.join('\n'), detail: { name, current: cur ? tell(cur) : null, retired: retired.map(tell), releasePending: !!e?.releasePending } };
}

/** Bytes of the model's vertex data and textures, counted once each however many meshes share them (an estimate, as textureBytes is); the data never changes after the load, so it is read once */
function modelBytes(load) {
  if (!load.value) return 0;   // do not memoize zero for an unfinished retired build
  if (load.bytes != null) return load.bytes;
  const seen = new Set();
  let n = 0;
  const once = (o, bytes) => { if (o && !seen.has(o)) { seen.add(o); n += bytes(); } };
  if (load.value?.fileLease) return load.bytes = 0;   // one node of a file shares the file's geometry, which the file's own entry counts
  load.value?.scene?.traverse(o => {
    const g = o.geometry;
    if (g) { for (const k in g.attributes) once(g.attributes[k].data ?? g.attributes[k], () => (g.attributes[k].data?.array ?? g.attributes[k].array)?.byteLength ?? 0); once(g.index, () => g.index.array.byteLength); }
    for (const m of [].concat(o.material || [])) for (const k in m) if (m[k]?.isTexture) once(m[k], () => textureBytes(m[k]));
  });
  return load.bytes = n;
}

/** What nothing holds and may be freed to get under a budget: a model with no copy, lease or pin, a long sound (preload: true keeps either). trim() frees the same set */
export const idle = (a, e) => (e.type === 'model' ? !!e.value && !e.load?.users && !e.load?.pinned && !e.opts.preload && !batched(a, e) : longSound(e) && !e.users);

/** A batch (engine.gfx.batching) still draws one of the model's geometries or materials: freeing it would make the next frame upload freed data again */
function batched(a, e) {
  const held = a.engine.gfx?.batching?.held;
  let any = false;
  if (held?.size) e.value.scene?.traverse(o => { if (held.has(o.geometry) || [].concat(o.material || []).some(m => held.has(m))) any = true; });
  return any;
}

/** The models whose data this entry owns (a name that fell back reads another's) */
const cachedModels = a => [...a.entries.values()].filter(x => x.type === 'model' && x.value && x.load?.owner === x);

/** Models the cache holds, with the bytes they take and the budget: the device's memory (host.memoryGB) times the running preset's assetMemory share, 64 MB per GB at the top */
export function modelCache(a, models = cachedModels(a)) {
  if (typeof a.engine.host.memoryGB !== 'function') throw codedError('asset-load', 'the host has no memoryGB(): the model cache budget needs the device memory in GB. Fix: add memoryGB: () => 4 (a number of GB) to the custom host');
  let bytes = models.reduce((n, x) => n + modelBytes(x.load), 0);
  for (const load of a._retired) if (load.type === 'model') bytes += modelBytes(load);
  return { bytes, budget: Math.round(a.engine.host.memoryGB() * 64 * 2 ** 20 * a.engine.gfx.quality.shareOf('assetMemory')) };
}

/** Memory the generated outputs (engine.assets.store, what engine.gen holds) may take: what the models leave of the one budget, but never less than a quarter of it, so a full model cache does not turn gen into a loop of regenerating */
export function outputBudget(a) {
  const { bytes, budget } = modelCache(a);
  return Math.max(budget - bytes, budget / 4);
}

/**
 * e just loaded: while the cache is over its budget, what nobody holds and was asked for longest ago goes (never e itself). Two kinds count apart, each against
 * its own budget: decoded long sounds (SOUND_BUDGET) and models (modelCache). What a copy, a lease or a pin holds counts toward the total but is never freed:
 * the budget is a ceiling for what is cached, not for what the level needs
 */
export function capCache(a, e) {
  if (e.type !== 'sound' && e.type !== 'model') return;
  const model = e.type === 'model';
  const list = model ? cachedModels(a) : [...a.entries.values()].filter(longSound);
  const size = model ? x => modelBytes(x.load) : x => soundBytes(x.value);
  const cache = model ? modelCache(a, list) : null;
  const budget = cache ? Math.max(cache.budget - a.store.held, cache.budget * 3 / 4) : SOUND_BUDGET;
  let bytes = cache ? cache.bytes : list.reduce((n, x) => n + size(x), 0);
  for (const x of list.filter(x => idle(a, x) && (x.type === 'sound' || x.usedAt != null)).sort((p, q) => (p.usedAt ?? 0) - (q.usedAt ?? 0))) {
    if (bytes <= budget) break;
    if (x !== e) { bytes -= size(x); freeEntry(a, x); }
  }
}

/** Everything goes, copies or not, and no load finishing later may bring anything back (engine.dispose) */
export function disposeEntries(a) {
  a._disposed = true;
  for (const e of a._staged ?? []) freeEntry(a, e);
  a._staged?.clear();
  for (const e of a.entries.values()) { e.users = 0; freeEntry(a, e); }
  // Removing a file part can release its parent. Detach the set before
  // finalizing so that path cannot finalize a second copy of the same load.
  const retired = [...a._retired];
  a._retired.clear();
  for (const load of retired) {
    if (load.settled) freeValue(a, load, load.value);
    else cancelLoad(a, load);
  }
}

/** Load the entries preload() wants and report progress; returns { loaded, failed, ok } (Assets.preload documents it) */
export async function preloadEntries(a, onProgress, onlyMarked) {
  // generators and fonts only when marked: a font pack may hold many faces, and only those ui.fonts names (or preload: true) are wanted
  const list = [...a.entries.entries()].filter(([, e]) => e.opts.build || e.type === 'font' ? e.opts.preload : !onlyMarked || e.opts.preload);
  let done = 0;
  onProgress?.(list.length ? 0 : 1, '');
  // critical failures are reported by start(); others not already warned about (generated models) are warned here
  await Promise.all(list.map(([name, e]) => fetchEntry(a, e).catch(err => { if (!e.opts.critical) warnOnce(err.message); }).finally(() => {
    done++;
    onProgress?.(done / list.length, name);
  })));
  const failed = list.filter(([name, e]) => a.engine.loading.get(name, e.type)?.phase === 'failed').map(([name]) => name);
  return { loaded: list.length - failed.length, failed, ok: !failed.length };
}
