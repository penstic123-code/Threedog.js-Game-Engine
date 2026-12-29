// Applying a save (split out of Saves.js): every part is checked and migrated before anything changes (saveVersions.js), then loaded in order;
// if anything in the load throws, every part reloads the state from just before the load (rollback), so a game is never left half-loaded.
// "Anything" is the whole load, not only load() itself: a listener of an event a part emits while loading (world:load) and the modules' afterLoad
// hooks count too. Reported on their own they let the load carry on: a hand-edited player position threw in a worldLoad hook (then a world:load listener) and left the game
// frozen half-loaded (durability audit 2026-11-02).
// The capture lasts the whole load, past every await: an async part that emits after `await` (async load(d) { apply(d); await res(); emit(...) })
// is part of the load as much as its first line. The browser has no async context to tell whose code emitted after an await, so each load
// carries its own capture scope (Events._scopes): a part's synchronous run puts its load's scope on top; between awaits the load started last
// gets the errors. Only one load runs at a time, inside its turn (stateReplace.js), so that load is this one. Everything here returns a plain value
// while it stays synchronous: a fully synchronous save ends before apply returns. An unrelated listener that throws while a load is still settling
// fails that load too; gameplay is frozen while parts load, so that is rare, and the error is reported.
// The rollback point is a copy (structuredClone of every part's save()): save() may return the live object, which load() then writes into.
// A part about to load whose save() gives nothing to copy (null) goes back to its new-game state; one whose save() threw, or with no new-game state, cannot go back, and a failed load says so (rollback-incomplete).
import { hasTyped, stringifySave } from './saveTyped.js';
import { toast } from '../../ui/UI.js';
import { fmt, warnOnce, isThenable, syncOnly } from '../base/validate.js';
import { reportError } from '../base/errors.js';
import { codedError, coded } from '../base/errorHints.js';
import { FORMAT, readSave, parseSave, fresh, upgradePart, partVersion, summarizeParts, byLoadOrder, syncPartData } from './saveVersions.js';
import { isObject } from '../base/util.js';

const DEV_STRINGS = {
  loadThrew: "load() of save part '{k}' threw ({msg}); the game was rolled back to how it was before loading '{slot}'",
  partAt: "load() of save part '{k}'", adoptAt: "load() of save part '{k}' (registered after the save was loaded)",
  rollback: "rollback of save part '{k}' after a failed load (that part may be half-loaded; the other parts rolled back)",
  noRollback: "save part '{k}' keeps what the failed load gave it: its save() gave nothing or threw before the load and it has no new-game state to go back to (the other parts rolled back)",
  changed: "save part '{k}' was unloaded or replaced while '{slot}' was loading, so its data had nobody to take it; the load failed and rolled back (the data stays in the save)",
  notData: "save() of save part '{k}' returned {got}, which a save cannot hold; return plain data, or null when there is nothing to save",
  notJson: "save() of save part '{k}' returned data a save cannot hold ({msg}); return plain data (no cycles, no BigInt), or null when there is nothing to save",
  notNumber: "save() of save part '{k}' holds {got} at {path}, which a save cannot hold (it would come back as null); save a finite number, or leave the field out",
  listener: 'a listener of event {name} threw while the part loaded: {msg}',
  hook: "afterLoad of module '{k}' threw ({msg}); the game was rolled back to how it was before loading '{slot}'",
  notPlain: "save() of save part '{k}' returned data that cannot be copied ({msg}), so loading '{slot}' could not keep a rollback point and was refused "
    + 'before anything changed. save() must return plain data (no functions, DOM nodes, three objects); return a copy of what the save needs',
};

/** A save part's load threw: the error named after the part (thrown on, so the caller can roll back) */
const loadError = (k, err, slot) => Object.assign(codedError('save-load-threw', fmt(DEV_STRINGS.loadThrew, { k, slot, msg: err?.message ?? String(err) })), { part: k, cause: err });
const ownerChanged = (k, slot) => Object.assign(codedError('save-provider-changed', fmt(DEV_STRINGS.changed, { k, slot })), { part: k });
function checkOwners(s, list, slot) {
  for (const [k, p] of list) if (s.providers.get(k) !== p) throw ownerChanged(k, slot);
}

/**
 * Implementation of saves.apply (see its JSDoc): checked first, applied part by part, rolled back to the pre-load state if any part throws.
 * Runs inside a turn of s._replace; the marker is on from the first read to the last rollback step.
 * @param {any} s  the Saves instance
 * @param {any} data
 * @param {string} slot
 * @returns {boolean | Promise<boolean>}  a plain value when nothing waited
 * @internal
 */
export function applySave(s, data, slot) {
  return marked(s, () => {
    const r = readSave(data, s.providers, slot);
    if ('reason' in r) {
      if (r.reason !== 'missing') { warnOnce(coded('save-refused', r.dev));   // handled: the player is told, nothing changed
        if (s.engine.ui) toast(s.engine, s.engine.i18n?.t('saves.' + r.reason) ?? r.reason, { kind: 'error', ms: 5000 }); }
      return false;
    }
    return applyRead(s, r, slot, false);
  });
}

/** fn under the marker, from its first line until what it returned settled (top of stateReplace.js) */
function marked(s, fn) {
  const q = s._replace, job = q.job, nested = q.replacing;
  q.begin();
  let out;
  try { out = fn(); } catch (err) { if (!nested) q.end(); throw err; }
  if (typeof out !== 'boolean') return out.finally(() => { if (!nested) q.endOf(job); });
  if (!nested) q.end();
  return out;
}

/** Apply parts already read and migrated (r.list): the one part-application protocol. late: one part registered after its save was loaded (adoptPart);
 *  it adds to the state instead of replacing it, so the parts nobody owns, background results and the saved-state generation stay, and only that part rolls back */
function applyRead(s, r, slot, late) {
  const e = s.engine, foreign0 = s._foreign;
  let before;   // the rollback point, a copy (rollbackPoint)
  try { before = rollbackPoint(s, slot, { incoming: r.list, late }); } catch (err) { reportError(e, err, `saves.apply('${slot}')`); return false; }
  const ev = e.events, scope = [];   // this load's capture scope: listener errors from now until the load settled (top of the file)
  ev._scopes.push(scope);
  // The playthrough's scope (session.js): taken now, so what a part's load() or an afterLoad makes belongs to the new playthrough; removed once the load succeeded, whichever door it came through.
  // Counted as a swap until the removals ran, so a handle a remove() makes (a closing window's listener opening another) is setup too, and stays
  // shortcut: the old playthrough's handles stay registered while the parts load, so one may still hear this load's own events (world:load); handles are arbitrary objects with only remove(), so they cannot be suspended and restored on a failed load. Upgrade when a handle kind can suspend (events listeners first)
  const S = e.session, old = late ? null : S._scopeNow();
  if (!late) S._swaps++;
  const settled = () => { const i = ev._scopes.lastIndexOf(scope); if (i >= 0) ev._scopes.splice(i, 1); };
  const finish = ok => {
    settled();
    try { if (ok && old) S._reclaim(old); } finally { if (!late) S._swaps--; }
    return ok;
  };
  let out;
  try { out = applyParts(s, e, r, slot, before, foreign0, scope, late); } catch (err) { finish(false); throw err; }
  if (typeof out !== 'boolean') return out.then(finish, err => { finish(false); throw err; });
  return finish(out);
}

/** The rest of applySave, under the load's capture scope */
const allowWrite = (e, fn) => e.ops ? e.ops.allow(fn) : fn();

function applyParts(s, e, r, slot, before, foreign0, scope, late) {
  const q = s._replace, turn = q.job.turn, generation = q.generation;
  // the playthrough's handles before any part loaded. A failed load removes every handle added after this snapshot (see fail), not only the ones its parts made: a window
  // the player opens while the load runs is closed with it, on purpose (the load holds the turn; what exists afterwards must belong to the playthrough that stays)
  const had = new Set(e._runtime.scope);
  let keepResults = () => {};
  if (!late) {
    keepResults = e._commits?.invalidate() ?? keepResults; e.ops?._mark('(load)');   // old background results die with the old world; the op log shows where the load cut in
    q.generation++; q.changed();
    s._foreign = r.foreign;
  }
  const reached = new Set();
  let view = null;   // the camera's view of the loaded state (cameras._prepareSession), given back on a rollback
  const fail = err => {
    keepResults();
    try { view?.drop(); } catch (dropError) { reportError(e, dropError, 'camera rollback', { soft: true }); }
    // the handles this load's parts made (a listener, a window) belong to a state that is not coming: removed before the rollback, whose own parts make theirs again
    e.session._reclaim([...e._runtime.scope].filter(h => !had.has(h)));
    if (!late) { q.generation = generation; q.changed(true); }   // the old world stays, and what it was waiting for with it
    // a malformed save (refuseSave, save-bad-record) is the save's fault, not the game's: refused like a corrupt save (warning + toast), so it
    // does not freeze gameplay as a code error would; a load() / listener / afterLoad that throws is reported while the rollback determines whether play can continue
    const refused = err?.cause?.code === 'save-bad-record';
    if (refused) { warnOnce(err.message); if (e.ui) toast(e, e.i18n?.t('saves.corrupt') ?? 'Unreadable save', { kind: 'error', ms: 5000 }); }
    else reportError(e, err, err?.part ? fmt(DEV_STRINGS.partAt, { k: err.part }) : `saves.apply('${slot}')`, { soft: true });
    s._foreign = foreign0;
    // A listener may have changed a part the load never reached. Restore all captured data to its original owner.
    const back = rollbackData(s, before);
    const undone = allowWrite(e, () => runParts(s, back.list, '(rollback)', scope, onRollback(e), turn));
    // a part that refused its data took none of it: it has nothing to go back from
    for (const [k] of back.gaps) if (reached.has(k) && !(refused && k === err.part)) reportError(e, codedError('rollback-incomplete', fmt(DEV_STRINGS.noRollback, { k })), `saves.apply('${slot}')`);
    // a session door announces its own failure, after its clocks came back
    const failed = () => { if (!e.session.replacing && !late) e.events.emit('session:failed', { kind: 'quick', slot }); return false; };
    if (undone === true) return failed();
    q.hold();   // a rollback that waits on an async part holds gameplay too, whichever way the load failed
    return undone.then(failed);
  };
  // a load is a state change: ops.revision moves. afterLoad belongs to the load (Saves.apply doc): a hook that throws fails it like a part's load()
  const partsDone = () => {
    if (e.ops) e.ops.revision++;
    // An earlier owner can disappear during the last load or a rebuild. Check again before publishing.
    const complete = () => { checkOwners(s, r.list, slot); return true; };
    try {
      checkOwners(s, r.list, slot);
      // Prepare the camera before afterLoad so a halted world rebuilds near the loaded view.
      if (!late) view = e.cameras?._prepareSession(e.session.replacing);
      const hooks = afterLoad(s, e, slot, scope);
      return hooks === true ? complete() : hooks.then(complete).catch(fail);
    } catch (err) { return fail(err); }
  };
  let out;
  try { out = allowWrite(e, () => runParts(s, r.list, slot, scope, null, turn, reached)); } catch (err) { return fail(err); }   // loading writes state outside ops on purpose (guard allows it)
  if (out === true) return partsDone();
  q.hold();   // a part still loading (its load() returned a Promise): gameplay waits until every part is applied. A fully sync load never takes it
  return out.then(partsDone, fail);
}

// structuredClone preserves NaN and aliases, but a shared buffer still aliases the live bytes.
// Isolate each shared backing store once, retaining the offsets of views in plain save records.
function copySnapshot(data) {
  const copy = structuredClone(data);
  if (!copy || typeof copy !== 'object' || typeof SharedArrayBuffer !== 'function') return copy;
  const seen = new Map();
  function isolate(v) {
    if (!v || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    let out = v;
    if (v instanceof SharedArrayBuffer) out = v.slice(0);
    else if (ArrayBuffer.isView(v)) {
      if (!(v.buffer instanceof SharedArrayBuffer)) return v;
      const view = /** @type {any} */ (v);
      out = new view.constructor(isolate(view.buffer), view.byteOffset, view instanceof DataView ? view.byteLength : view.length);
    } else if (v instanceof Map) {
      // In-memory snapshots can have collection entries invisible to Object.keys.
      seen.set(v, out = new Map());
      for (const [key, value] of v) out.set(isolate(key), isolate(value));
      return out;
    } else if (v instanceof Set) {
      seen.set(v, out = new Set());
      for (const value of v) out.add(isolate(value));
      return out;
    } else {
      seen.set(v, v);
      for (const k of Object.keys(v)) v[k] = isolate(v[k]);
      return v;
    }
    seen.set(v, out);
    return out;
  }
  return isolate(copy);
}

// A rollback belongs to the providers that made the snapshot. Foreign records belong to disk
// and may contain a different version even under a registered key. Late adoption owns one part.
export function rollbackPoint(s, slot, { incoming = [], late = false, atomic = false } = {}) {
  const entries = late ? incoming : [...s.providers].filter(([, p]) => !atomic || p.atomic);
  const wanted = new Set(incoming.map(([k]) => k)), values = [], gaps = [], opening = s.engine.session?._base;
  checkOwners(s, incoming, slot);
  for (const [k, p] of entries) {
    if (s.providers.get(k) !== p) throw ownerChanged(k, slot);
    let data;
    try { data = p.save(); }
    catch (err) {
      if (atomic) throw err;
      // Unknown state cannot be replaced with the opening value. Report it only if reached.
      gaps.push([k, p, err]);
      continue;
    }
    syncPartData(k, data);
    if (data == null && !atomic && !wanted.has(k)) continue;
    try { values.push([k, p, data == null ? null : copySnapshot(data)]); }
    catch (err) { throw Object.assign(codedError('save-part-threw', fmt(DEV_STRINGS.notPlain, { k, slot, msg: err?.message ?? String(err) })), { cause: err }); }
  }
  checkOwners(s, entries, slot);
  return { values, gaps, opening, count: entries.length };
}

// The session's opening save is immutable text. Successful operations never parse or migrate it.
// A bad fallback concerns its own part only. It must not prevent valid snapshots from loading.
function rollbackData(s, point, atomic = false) {
  const list = [], gaps = [...point.gaps];
  let base;
  for (const [k, p, value] of point.values.sort(byLoadOrder)) {
    if (value != null) { list.push([k, p, value]); continue; }
    try {
      // A refused op must not give an unchanged empty part its opening value.
      // Probe only these parts on failure. A bad probe cannot block other restores.
      if (atomic && s.providers.get(k) === p && syncPartData(k, p.save()) == null) continue;
      if (point.opening && s.providers.get(k) === p) {
        base ??= parseSave(point.opening);
        const v = partVersion(base.versions, k);
        if (Object.hasOwn(base.parts, k) && v <= p.version) {
          const data = upgradePart(k, p, base.parts[k], v, base);
          if (data != null) { list.push([k, p, copySnapshot(data)]); continue; }
        }
      }
      gaps.push([k, p]);
    } catch (err) { gaps.push([k, p, err]); }
  }
  return { list, gaps };
}

/** A listener error collected in scope since index from: the first counts as the load throwing (and the scope forgets them) */
function takeListenerError(scope, from) {
  if (scope.length <= from) return;
  const { name, err } = scope[from];
  scope.length = from;
  throw Object.assign(new Error(fmt(DEV_STRINGS.listener, { name, msg: err?.message ?? String(err) })), { cause: err });
}

/** Run one part's load with event-listener errors collected in the load's scope (on top while it runs synchronously, see the top of the file);
 *  an async load is checked once it settled, so a listener that throws after its await fails the part too */
function callLoad(s, fn, scope) {
  const ev = s.engine.events, from = scope.length;
  ev._scopes.push(scope);
  let r;
  try { r = fn(); } catch (err) { scope.length = from; throw err; } finally { ev._scopes.splice(ev._scopes.lastIndexOf(scope), 1); }
  if (isThenable(r)) return Promise.resolve(r).then(v => { takeListenerError(scope, from); return v; }, err => { scope.length = from; throw err; });
  takeListenerError(scope, from);
  return r;
}

/**
 * The one loop that calls a part's load(): a load, its rollback, a late part, an atomic op's rollback. Parts load in order; a part returning a Promise makes
 * the rest wait for it, except with sync (an atomic op's rollback): there a Promise is refused as at the other sync-only sites (syncOnly), reported, and the
 * next part loads at once. That rollback has to be whole before the op returns: the outer op of a nested failure goes on, commits and runs its after hooks
 * right after, and a part load still pending would then write the old value over it, its change events past the mute. A failing part throws (or rejects) with the part named, unless onFail is given (rollback): then onFail(err) is called and the next
 * part loads anyway. A part whose provider is no longer the one registered under its key (its module unloaded or replaced while an earlier part awaited)
 * cannot take the data read for that provider (review l2 #4): the load fails with save-provider-changed and rolls back, a rollback reports it and goes on. turn: the replacement's identity for load(); none outside one (an atomic op's rollback).
 */
function runParts(s, list, slot, scope, onFail, turn, reached, sync = false) {
  const failed = (k, err, own) => { const er = own ? Object.assign(own, { part: k }) : loadError(k, err, slot); if (!onFail) throw er; onFail(er); };
  const step = i => {
    for (; i < list.length; i++) {
      const [k, p, d] = list[i];
      if (s.providers.get(k) !== p) { failed(k, null, ownerChanged(k, slot)); continue; }
      let r;
      reached?.add(k);   // a part that started loading may hold half of the new data; one never reached holds nothing of it
      try { r = callLoad(s, () => s._replace.withTurn(turn, () => p.load(d, turn)), scope); } catch (err) { failed(k, err); continue; }
      if (!isThenable(r)) continue;
      if (sync) {
        r.catch(() => {});   // the protocol error below already reports this async load
        try { syncOnly(r, `save part '${k}' load() in ${slot}`, true); } catch (err) { failed(k, null, err); }
        continue;
      }
      return r.then(() => {
        if (s.providers.get(k) !== p) failed(k, null, ownerChanged(k, slot));
        return step(i + 1);
      }, err => { failed(k, err); return step(i + 1); });
    }
    return true;
  };
  return step(0);
}

/** A rollback goes past a part that throws again: reported once (a gameplay error: engine.dev.error / engine:error, not soft, an incomplete rollback is a broken state), and the rest still go back */
const onRollback = e => er => reportError(e, er, fmt(DEV_STRINGS.rollback, { k: er.part }));

/**
 * Put plain part data back outside a load (an atomic op's rollback, core/ops/opsAtomic.js): the same loop, past a part that throws, synchronous only:
 * a part whose load() returns a Promise is reported (engine-misuse) and not waited for. Return unresolved empty states to the op.
 * @param {any} s  the Saves instance
 * @param {ReturnType<typeof rollbackPoint>} point
 * @param {string} where
 * @internal
 */
export function restoreParts(s, point, where) {
  const e = s.engine, ev = e.events, errors = [], missing = [];
  const { list, gaps } = rollbackData(s, point, true);
  for (const [k, p, cause] of gaps) {
    if (s.providers.get(k) !== p) { errors.push(ownerChanged(k, where)); continue; }
    missing.push([k, cause]);
  }
  ev.muted = (ev.muted || 0) + 1;
  try { allowWrite(e, () => runParts(s, list, where, [], err => errors.push(err), undefined, undefined, true)); }
  finally { ev.muted--; }
  errors.forEach(onRollback(e));
  return missing;
}

/**
 * A part registered after a save was loaded (a module installed later): hand it its data from that save in a turn of its own. Idle that is now. During a
 * replacement it is after it, whole: its first line would write into a half-loaded state, and a newer load waits for it instead of having this older data
 * land on top. A load that replaced the state while it waited took this data with it. The data stays unattached until then, so a save still carries it.
 * @param {any} s  the Saves instance
 * @param {string} key
 * @internal
 */
export function adoptPart(s, key, part) {
  const f = s._foreign, q = s._replace, where = fmt(DEV_STRINGS.adoptAt, { k: key }), L = s.engine.loading;
  // engine.loading.wait() waits for it: use(mod); await loading.wait() says the module runs with its data back, and gameplay is no longer held for it.
  // Its own set, not the inits': a failed replaces tells module:fresh once the inits are done, and its content must land on the line after use() threw
  const adoption = q.run(null, () => {
    // the provider this data was kept for: one removed meanwhile, or another under the same key, does not get it (review l2 #4)
    if (s._foreign !== f || s.providers.get(key) !== part || !Object.hasOwn(f.parts, key)) return;
    const d = f.parts[key], v = f.versions[key] ?? 1;
    delete f.parts[key]; delete f.versions[key];
    // data the part could not take stays unattached, and collectParts writes it instead of the part's empty state: the next save must not lose it
    const back = () => { if (s._foreign === f && !Object.hasOwn(f.parts, key)) { f.parts[key] = d; f.versions[key] = v; } };
    let list;
    try {
      if (v > part.version) throw codedError('save-refused', `save part '${key}' is version ${v}, this build reads up to ${part.version}`);
      list = [[key, part, upgradePart(key, part, d, v, f.whole)]];
    } catch (err) {
      back();
      if (err?.code === 'save-refused') warnOnce(err.message);   // handled like an ordinary load's version refusal: newer data kept, nothing reported as an engine error
      else reportError(s.engine, err, where);
      return;
    }
    // the protocol of a load: marker, freeze while it waits, a rollback point of this part, afterLoad. Called bare, ops and fixed steps would read a half-loaded part
    part.adopting = true;   // a remove() meanwhile keeps this data, not the half-loaded state (Saves.define)
    const done = ok => { part.adopting = false; if (!ok) back(); return ok; };
    let out;
    try { out = marked(s, () => applyRead(s, { list }, `(late part '${key}')`, true)); } catch (err) { done(false); throw err; }
    return typeof out === 'boolean' ? done(out) : out.then(done, err => { done(false); throw err; });
  });
  if (L) L._track(adoption, L._parts);
  else adoption.catch(err => reportError(s.engine, err, where, { soft: true }));
}


/**
 * Load a slot; with base (a collect() result) the save goes on top of it, so a part missing from the save gets base's state (session.load).
 * @param {any} s  the Saves instance
 * @param {string} slot
 * @param {any} [base]
 * @returns {Promise<boolean>}
 * @internal Runs inside a turn of s._replace
 */
export async function loadSlot(s, slot, base, announce = true, read = null) {
  // memory holds no save text: read it from the store, inside the turn the load already holds. The marker is up from the call, not from the first part:
  // an answer or write landing while the text is read is a landing during the load (refused), and the caller's next line already runs in it
  // read: the caller (session.load) already read the record inside this turn: nothing waits here, so no marker is needed (and the hold its reset took stays up)
  let rec = read?.rec;
  if (!read) {
    const q = s._replace, nested = q.replacing, job = q.job;
    q.begin();
    try { rec = await s._record(slot); } finally { if (!nested) q.endOf(job); }   // applySave raises it again for the parts
  }
  let data = rec?.json ?? null;
  const rev = rec?.rev;
  if (base && data != null) {
    try {
      const sv = read?.parsed ?? parseSave(data);
      if (isObject(sv?.parts) && (sv.versions === undefined || isObject(sv.versions))) {   // other shapes go on as they are: apply refuses them with the reason
        const own = Object.fromEntries(Object.keys(sv.parts).map(k => [k, partVersion(sv.versions, k)]));   // a part without a version is version 1, not base's
        data = fresh({ ...sv, parts: { ...base.parts, ...sv.parts }, versions: { ...base.versions, ...own } });   // sv and base are both fresh parses: the read after this one needs no copy
      }
    } catch { /* unreadable: apply refuses the text itself with the reason */ }
  }
  if (!announce) {
    const applied = applySave(s, data, slot);
    if (applied === false) return false;
    return Promise.resolve(applied).then(ok => { if (ok) s._adopt(slot, rev); return ok; });
  }
  return applyAnnounced(s, data, slot, () => s._adopt(slot, rev));   // continuing from it: this tab may overwrite it now (Saves._put)
}

/**
 * Apply a save onto the running playthrough and say so: what is not saved ends on save:loaded, derived state rebuilds on it (session:start { kind: 'quick', slot } follows, so a thing a session replaced is built again by the one handler that builds it at every start), and the playthrough runs from here, whichever door the save came through (session.js lists them).
 * @param {any} s  the Saves instance
 * @param {any} data
 * @param {string} slot
 * @param {() => void} [done]  on success, before the event
 * @returns {Promise<boolean>}
 * @internal Runs inside a turn of s._replace
 */
export function applyAnnounced(s, data, slot, done) {
  const q = s._replace, job = q.job, applied = applySave(s, data, slot);
  if (applied === false) return false;
  if (typeof applied === 'boolean') q.hold();   // Keep the simulation paused through publication.
  return Promise.resolve(applied).then(ok => {   // apply already ran the modules' afterLoad hooks
    // Publish only from the owning turn while the host is still alive.
    if (ok && q.job === job && !q.closed && !s.engine.signal?.aborted) { done?.(); s.engine.session._started(); s.engine.events.emit('save:loaded', slot); s.engine.events.emit('session:start', { kind: 'quick', slot }); }
    return ok && !q.closed;
  }).finally(() => { if (typeof applied === 'boolean') q.endOf(job); });
}

/** Modules with an afterLoad hook rebuild what the loaded state needs nearby (models and the colliders their build adds); gameplay waits frozen
 *  until every one resolves, so the first step after `await saves.load()` never runs on missing ground or walls.
 *  applySave runs it (not only saves.load): session.newGame() / quit() apply the base data the same way and need the same rebuild.
 *  Every hook settles before the result (allSettled): a rollback must not start while another hook is still building the state being replaced.
 *  The first failure rejects, named after its module (save-load-threw), and applySave rolls back. Rollback itself does not rerun afterLoad
 *  (the world rebuilds nearby models over the next frames).
 *  The hooks run side by side, so a listener error in this phase is not pinned on one hook: once all settled, any error the load's scope
 *  collected since its parts finished fails the load (the last check before apply resolves true).
 *  Returns true when no module has a hook. Otherwise keep this turn frozen until the hooks finish, starting on the next microtask. */
function afterLoad(s, e, slot, scope) {
  const has = (e._moduleOrder ?? []).map(n => e._modules.get(n)).filter(m => m?.afterLoad), q = s._replace;   // in module order, like every reset step (session.js)
  if (!has.length) { takeListenerError(scope, 0); return true; }
  const job = q.job;
  q.hold();
  let hooks = [];
  const run = async () => {
    if (q.closed || q.job !== job) return null;
    // the loop hooks' gate (_runsHooks): a failed, blocked, disabled or still initializing module rebuilds nothing, so no afterLoad reads what its init has not
    // built (review l2 #10). Not waited for: an init that defines a save part (a late job holding the turn) and then awaits a load would wait for this very job.
    // Its init builds for the state that stands when it runs
    hooks = has.filter(m => e._runsHooks(m.name));
    return Promise.allSettled(hooks.map(m => Promise.resolve().then(() => q.withTurn(job.turn, () => m.afterLoad(e, job.turn)))));
  };
  return Promise.resolve().then(run).then(res => {
    // A closed turn cannot roll back another state. Still report its listener errors.
    if (!res) { for (const { name, err } of scope.splice(0)) e.events.onError(name, err); return; }
    const i = res.findIndex(r => r.status === 'rejected');
    if (i >= 0) {
      scope.length = 0;
      const err = /** @type {PromiseRejectedResult} */ (res[i]).reason, k = hooks[i].name;
      throw Object.assign(codedError('save-load-threw', fmt(DEV_STRINGS.hook, { k, slot, msg: err?.message ?? String(err) })), { cause: err });
    }
    takeListenerError(scope, 0);
  });
}

/** Where inside a part's data JSON would turn a number into null, as 'pos[0]', else null. seen: a cycle is JSON.stringify's to refuse, not this walk's to chase */
function badNumberAt(v, path = '', seen = new Set(), key = '') {
  // JSON writes what toJSON returns, so that is what is checked: a class whose toJSON() gives [this.x, this.y] with x NaN is a null in the text
  if (v !== null && typeof v === 'object' && !ArrayBuffer.isView(v) && typeof v.toJSON === 'function') v = v.toJSON(key);
  if (typeof v === 'number') return Number.isFinite(v) ? null : { path, got: String(v) };
  if (v === null || typeof v !== 'object' || ArrayBuffer.isView(v) || seen.has(v)) return null;   // a typed array is stored as bytes: a NaN in it comes back as the same NaN
  seen.add(v);
  const list = Array.isArray(v);
  for (const k of Object.keys(v)) {
    const bad = badNumberAt(v[k], list ? `${path}[${k}]` : path ? `${path}.${k}` : k, seen, k);
    if (bad) return bad;
  }
  return null;
}

/**
 * What a part's save() gave, once it passed what a save can hold; throws save-part-threw otherwise. Everything that keeps a part's data goes through here, so no path turns a number into null.
 * @param {string} k
 * @param {{ save(): any }} p
 * @param {{ json?: string }} [out]  when given, out.json receives the serialized part so _save reuses it without a second stringify
 * @returns {any}
 * @internal
 */
export function partData(k, p, out) {
  const d = syncPartData(k, p.save());
  // what JSON turns into null (read back as damage, so the whole save would never load again) or drops is not save data
  if (typeof d === 'function' || typeof d === 'symbol' || typeof d === 'bigint' || (typeof d === 'number' && !Number.isFinite(d))) throw codedError('save-part-threw', fmt(DEV_STRINGS.notData, { k, got: String(d) }));
  if (d != null && (typeof d === 'object' || out)) {
    // a whole save is not given up for a field: the slot keeps its last good save, by name, the way a part whose save() threw does. A silent null reads back as hp null, position null
    let json;
    // a cycle or BigInt makes JSON.stringify throw: said as save-part-threw here, so a late part is reported at define() like every other unstorable part
    // a part holding typed arrays is written with them as base64 (saveTyped.js); the replacer cost is paid by that part only
    try { json = hasTyped(d) ? stringifySave(d) : JSON.stringify(d); }
    catch (err) { throw Object.assign(codedError('save-part-threw', fmt(DEV_STRINGS.notJson, { k, msg: err?.message ?? String(err) })), { cause: err }); }
    if (json === undefined || json === 'null') throw codedError('save-part-threw', fmt(DEV_STRINGS.notData, { k, got: `toJSON() giving ${json}` }));
    // plain stringify keeps V8's fast path (a replacer function is several times slower on a big part); NaN / Infinity become null in the text,
    // so only a text with a null in it is walked to find out whether one of them was a number
    if (json.includes('null')) {
      const bad = badNumberAt(d);
      if (bad) throw codedError('save-part-threw', fmt(DEV_STRINGS.notNumber, { k, ...bad }));
    }
    if (out) out.json = json;
  }
  return d;
}

/**
 * Takes a save part by part: each next() takes one part (its save() and, with json, its text); the return value is the whole save { data, failed, json? } (json: the save's text as a Blob, built part by part).
 * collectParts runs it to the end at once; saves.save runs it as an engine.jobs generator while gameplay is frozen (Saves.js), so every part is of the same moment.
 * @param {any} s the Saves
 * @param {{ json?: boolean }} [o]
 * @returns {Generator<void, { data: any, failed: [string, any][], json?: Blob, summary?: { v: Record<string, number>, parts: Record<string, any> } }, void>}
 * @internal
 */
export function* partSteps(s, { json = false } = {}) {
  const f = s._foreign, failed = [], partJson = json ? {} : null, partBlob = json ? {} : null;
  const providers = new Map(s.providers);
  const data = { format: FORMAT, savedAt: Date.now(), versions: { ...f.versions }, parts: { ...f.parts } };   // wall-clock: real time of the save
  for (const [k, p] of providers) {
    // a part with nothing to save (save() returns null / undefined) is left out, so a null part in a save always means damage (readSave refuses it);
    // loading a save without it keeps that part as it is (saves.load) or gives it its new-game state (session.load)
    // data this part could not take when it joined (adoptPart) rides along until a load replaces it; a part removed since the walk began is not asked
    if (!Object.hasOwn(f.parts, k) && s.providers.get(k) === p) {
      try {
        const box = partJson ? {} : null;
        const d = partData(k, p, box);
        if (d == null) { delete data.parts[k]; delete data.versions[k]; }
        else { data.parts[k] = d; data.versions[k] = p.version; if (box) { partJson[k] = box.json; partBlob[k] = new Blob([JSON.stringify(k), ':', box.json]); } }   // the text becomes a Blob here, a part per frame: all of it at once is one ~60 ms frame
      } catch (e) { failed.push([k, e]); delete data.parts[k]; delete data.versions[k]; }
    }
    yield;
  }
  // A sliced write must not combine one provider's bytes with another one's version or summary.
  if (json) for (const [k, p] of providers) if (s.providers.get(k) !== p) {
    failed.push([k, codedError('save-provider-changed', `Save part '${k}' changed during collection. Retry the save.`)]);
  }
  if (!partJson || failed.length) return { data, failed };
  const entries = [];
  for (const k of Object.keys(data.parts)) {
    const j = Object.hasOwn(partBlob, k) ? partBlob[k] : stringifySave(data.parts[k]);   // unattached data was read with typed arrays revived: they go back as markers, not {"0":..}
    if (j !== undefined) entries.push(typeof j === 'string' ? `${JSON.stringify(k)}:${j}` : j);
  }
  // the summary parts as they read back from their own text: a copy, so what the game changes after the freeze does not reach the summary kept beside the save
  const summary = summarizeParts(providers, Object.fromEntries([...providers].filter(([k, p]) => p.summary && Object.hasOwn(partJson, k) && partJson[k] !== undefined).map(([k]) => [k, parseSave(partJson[k])])));
  // the save's text is a Blob of the parts' Blobs: joining them copies nothing, and the store writes a Blob without cloning 20 MB of string on the frame
  const body = entries.flatMap((e, i) => i ? [',', e] : [e]);
  return { data, failed, summary, json: new Blob([`{"format":${FORMAT},"savedAt":${data.savedAt},"versions":${JSON.stringify(data.versions)},"parts":{`, ...body, '}}']) };
}

/** Collect every part at once: { data, failed: [[key, error]], json? }. Parts of the loaded save that no module owns are carried along. */
export function collectParts(s, o) {
  const it = partSteps(s, o);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}
