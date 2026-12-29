// One ownership model for every property the engine writes on its own (a sky's background, the shadow box's center, camera, pixel ratio ...).
//
//   const o = defineOwned(engine, { id: 'view.far', part: 'view', key: 'far', read: () => camera.far, write: v => { camera.far = v; },
//     levels: { manual: "engine.view.manual('far')" } });
//   per frame:  o.check();  if (o.on) target.position.copy(focus);  o.mark();      (or o.drive(v) when the write is one value: needs write)
//
// Why "the engine yields" (user decision 1, 2026-11-02): a game that writes sun.target.position directly means it. Silently writing the old value
// back every frame is the "my change does nothing" bug; warning and still overwriting only moves it. So the first outside write hands the property
// to the game (mode 'yielded'), the value stays, and one warning names the explicit takeover and the hand-back. Detection runs in release builds too
// (a few number compares per frame), so the game behaves the same with and without dev checks; only the warning text is dev-only.
//
// Modes per property: 'engine' (the engine writes it) | 'manual' (engine.view.manual(key), or the entry that hands the value to the game) | 'yielded'
// (the game wrote it directly). engine.view.manual(key, false) hands any of them back. describe().owned lists them all.
import { warnOnce, DEV, fmt } from '../base/validate.js';
import { codedError, coded } from '../base/errorHints.js';

const STRINGS = {   // yielded: the prefix up to "stopped writing it" is matched by tests (the owned-prop tag carries the fix); the rest leads with the next calls
  yielded: '{id} was changed outside the engine, so the engine stopped writing it (your value stays). Next: {manual} to own it on purpose (no warning);{set} ' +
    '{back} to give it back to the engine{from}',
  from: '. Written at {at}',
  set: ' {set} to let the engine drive it and only adjust it;',
};

// Page-wide like the rest of the dev checks (validate.js): a tween anywhere names the objects it animates, and only properties on those objects
// skip detection. Why per object, not per owner: one owner-wide exemption would switch every check off (a tween on a door would turn off the sky guard).
const exempt = new Map();   // owner -> Set of ids (strings) and objects
const live = new Set();     // every registered property on the page: ending an exemption re-reads the ones it covered
/** The `read` of an owned row that holds a vector (a position, a direction): fills `out` (a 3-array) or returns a new array. `get` returns the live vector each time @param {() => { x: number, y: number, z: number, toArray(): number[] }} get */
export const vec3Read = get => out => { const v = get(); return out ? (out[0] = v.x, out[1] = v.y, out[2] = v.z, out.length = 3, out) : v.toArray(); };

/**
 * Exempt properties from outside-write detection while owner animates them (a timeline tweening a light): neither a warning nor a yield.
 * @param {any} owner a name or any unique key @param {Iterable<any> | false} [what] ownership rows, ids ('sun.intensity') or the three.js objects being animated; false ends it
 */
export function allowOwned(owner, what) {
  if (what === false || what == null) {
    // the animation's last value is the game's choice, not an outside write: take it as the new reference
    const s = exempt.get(owner); exempt.delete(owner);
    if (s) for (const o of live) if (o._hasSnap && covers(s, o)) o.mark();
    return;
  }
  exempt.set(owner, new Set(what));
}
const covers = (s, entry) => s.has(entry) || s.has(entry.id) || entry.objects.some(o => s.has(o));
function isExempt(entry) {
  for (const s of exempt.values()) if (covers(s, entry)) return true;
  return false;
}

const sameVal = (a, b) => a === b || Object.is(a, b);

class Owned {
  constructor(e, spec) {
    /** @type {string} */ this.id = spec.id;
    /** @type {string} */ this.part = spec.part;
    /** @type {string} */ this.key = spec.key ?? spec.id;
    /** @type {{ set?: string, manual?: string, back?: string }} */ this.levels = spec.levels ?? {};
    this._read = spec.read; this._write = spec.write; this._e = e;
    /** objects this property lives on (allowOwned matches them) */ this.objects = spec.objects ?? [];
    /** 'engine' | 'manual' | 'yielded' */ this.mode = 'engine';
    /** who took it: 'game' (manual()), or 'three' for a direct write */ this.by = 'engine';
    /** @type {string | null} the line that made the engine yield, when the dev server saw it */ this.writtenAt = null;
    this._hasSnap = false;
    this._isArr = false;
    this._snap = null;
    this._snapArr = null;
    this._cur = [];
    this._onChange = spec.onChange;
    this._revision = 0;
    /** @type {'play' | 'always' | 'game'} who ends a takeover with the playthrough (see defineOwned) */ this.scope = spec.scope ?? 'play';
    /** @type {{ remove(): void } | null} the takeover's entry in the session scope, while the game holds the property */ this._held = null;
    // once: the engine never writes it, it only keeps the value read here (renderer.toneMapping). So a direct write is the documented way to change it (yielding warns
    // nothing), and handing it back writes that value again (spec.write)
    this._once = spec.once ? { value: this._read(this._cur) } : null;
  }
  /** Does the engine write this property now */
  get on() { return this.mode === 'engine'; }
  /** Before the engine writes: a value different from the last mark() was written by someone else, so yield to it (once per takeover) */
  check() {
    if (this.mode !== 'engine' || !this._hasSnap) return;
    const v = this._read(this._cur);
    let diff;
    if (this._isArr) {
      const snap = this._snap;
      if (!Array.isArray(v) || v.length !== snap.length) diff = true;
      else {
        diff = false;
        for (let i = 0; i < v.length; i++) if (!sameVal(v[i], snap[i])) { diff = true; break; }
      }
    } else {
      diff = Array.isArray(v) || !sameVal(v, this._snap);
    }
    if (!diff || isExempt(this)) return;
    this._set('yielded', 'three');
    if (DEV) this.writtenAt = this._e._picture?.outside(this.id) ?? null;   // dev server only: who took it, as the writers tool saw it (core/inspect/pictureWriters.js)
    if (DEV && this._e._validate && !this._once) {
      const L = this.levels, back = L.back ?? L.manual.replace(/\(([^()]*)\)\s*$/, (_, a) => `(${a ? a + ', ' : ''}false)`);
      warnOnce(coded('owned-prop', fmt(STRINGS.yielded, { id: this.id, manual: L.manual, set: L.set ? fmt(STRINGS.set, { set: L.set }) : '', back, from: this.writtenAt ? fmt(STRINGS.from, { at: this.writtenAt }) : '' })));
    }
  }
  /**
   * After the engine wrote (or chose not to): remember what is there now.
   * @param {any} [reference] what the engine left there, when that is not what is there now: a property registered after the game could already write it
   *   (a sky installed once picture code ran), so the first check() still sees that write
   */
  mark(reference = this._read(this._cur)) {
    if (Array.isArray(reference)) {
      this._isArr = true;
      const dst = this._snapArr ?? (this._snapArr = new Array(reference.length));
      dst.length = reference.length;
      for (let i = 0; i < reference.length; i++) dst[i] = reference[i];
      this._snap = dst;
    } else {
      this._isArr = false;
      this._snap = reference;
    }
    this._hasSnap = true;
  }
  /** check, write when the engine owns it, mark. Needs spec.write */
  drive(v) { this.check(); if (this.on) this._write(v); this.mark(); }
  /** Take over (on) or hand back (false). A hand-back starts a new observation interval. */
  manual(on = true, by = 'game') {
    if (on) this._set('manual', by);
    else {
      if (this._once) this._write?.(this._once.value);
      // A change watcher may immediately drive() the shared value. It must not
      // yield to the previous owner's last write, and its fresh mark must survive.
      this._hasSnap = false;
      this._snap = null;
      this._set('engine', 'engine');
      if (this._once) this.mark();
    }
  }
  _set(mode, by) {
    const was = this.mode, writer = this.by, at = this.at;
    this.mode = mode; this.by = by; this.at = this._e.time?.tick ?? null;
    // The callback observes the proposed writer. A refusal keeps the previous
    // writer and scope so the same owner can retry the hand-back.
    try { if (was !== mode) this._onChange?.(this); }
    catch (error) { this.mode = was; this.by = writer; this.at = at; throw error; }
    this._revision++;
    this._scope(was);
  }
  /**
   * A takeover made in play belongs to the playthrough: the scope hands the property back when it ends (session.js). 'always' also hands back a direct write made in boot (a title's camera pose),
   * 'game' never (a display setting the game's own menu changes). Handed back by the game before, the entry leaves the scope with it
   */
  _scope(was) {
    const S = this._e._runtime;
    if (this.mode === 'engine') { if (this._held) { S.release(this._held); this._held = null; } return; }
    if (was !== 'engine' || this.scope === 'game') return;
    const h = { remove: () => this.manual(false) };
    if (S.adopt(h, this.scope === 'always' && this.mode === 'yielded')) this._held = h;
  }
  /** describe().owned row: writer = who writes it now ('engine' | 'manual:<who>' | 'three (engine yielded)') */
  info() {
    return ({ part: this.part, key: this.key, writer: this.mode === 'engine' ? 'engine' : this.mode === 'yielded' ? 'three (engine yielded)' : `manual:${this.by}`, ...(this.mode === 'yielded' && this.writtenAt ? { writtenAt: this.writtenAt } : {}), ...(this.levels.manual ? { manual: this.levels.manual } : {}) });
  }
}

/**
 * Values the engine only keeps and never writes (toneMapping) meet no engine write that would notice a takeover, so describe() looks before any section reads
 * them. Why one place: the render section checked on its own, after the picture section had read the stale writer, and describe('owned') alone
 * said 'engine' for a curve the game had set
 * @param {any} engine @internal
 */
export function checkWrittenOnce(engine) { for (const o of engine._owned?.values() ?? []) if (o._once) o.check(); }

/**
 * Register one engine-written property. The id is unique per engine (a second defineOwned with the same id replaces the first: a module reinstalled).
 * @param {any} engine
 * @param {{ id: string, part: string, key?: string, read: () => any, write?: (v: any) => void, objects?: any[],
 *   levels: { manual: string, set?: string, back?: string }, onChange?: (o: Owned) => void, once?: boolean, scope?: 'play' | 'always' | 'game' }} spec
 *   part: the group whose manual() takes it (engine.view.manual(key)); key: the name manual() matches (prefix match on dots: 'sun' takes
 *   'sun.intensity' and 'sun.color'); once: written only at creation (read now is the creation value; needs write for the hand-back); levels: the copyable calls the warning quotes (manual is required); onChange: mode changed (the sky hides its dome when the game
 *   takes scene.background); scope: who hands a takeover back when a playthrough ends: 'play' (default: one made in play, a boot-time one is the game's set-up), 'always' (a direct write made in boot too),
 *   'game' (never: display settings)
 * @returns {Owned}
 */
export function defineOwned(engine, spec) {
  if (!spec?.id || !spec.part || typeof spec.read !== 'function') throw codedError('owned-misuse', 'defineOwned(engine, { id, part, read, write?, levels }): id, part and read are required');
  // the yield warning leads with this call, so a property nobody can take on purpose cannot be registered
  if (typeof spec.levels?.manual !== 'string' || !spec.levels.manual) throw codedError('owned-misuse', `defineOwned(engine, { id: '${spec.id}', levels: { manual } }): levels.manual is required, the copyable takeover call the warning quotes, e.g. levels: { manual: "engine.view.manual('far')" }`);
  const reg = engine._owned ??= new Map();
  const o = new Owned(engine, spec);
  const old = reg.get(spec.id); if (old) dropOwned(engine, [old]);
  reg.set(spec.id, o); live.add(o);
  engine._picture?.owned(o);   // dev server only: who writes it (core/inspect/pictureWriters.js)
  return o;
}
/**
 * An object a property lives on was replaced (start() fell back to another renderer, a game assigned engine.camera): each row follows it, the writers tool watches the new one, and
 * what is there now is the new reference, because a replacement is not an outside write. The mode stays: a value the game took stays the game's.
 * @param {any} engine @param {Map<any, any>} moved old object -> new object
 */
export function movedOwned(engine, moved) {
  for (const o of engine._owned?.values() ?? []) {
    if (!o.objects.some(x => moved.has(x))) continue;
    o.objects = o.objects.map(x => moved.get(x) ?? x);
    engine._picture?.owned(o);
    if (o._hasSnap) o.mark();
  }
}
/** Remove registrations (a module disposed) @param {any} engine @param {Iterable<{ id: string }>} list */
export function dropOwned(engine, list) {
  for (const o of list) {
    live.delete(o);
    if (o._held) { engine._runtime.release(o._held); o._held = null; }
    if (engine._owned?.get(o.id) === o) engine._owned.delete(o.id);
  }
}

/** Registered properties of one part whose key is `key` or starts with `key.` (no keys: all of the part) */
function ownedOf(engine, part, keys) {
  const all = [...(engine._owned?.values() ?? [])].filter(o => o.part === part);
  if (keys == null) return all;
  return all.filter(o => [].concat(keys).some(k => o.key === k || o.key.startsWith(k + '.')));
}

/**
 * manual(keys?, on?) of a group (engine.view.manual): the game takes these properties (the engine stops writing them) or hands them back (on false).
 * Throws with the part's takeable keys when nothing matches, so a typo does not silently do nothing.
 * @returns {{ remove(): void }} remove() hands them back
 */
export function manualVerb(engine, part, keys, on = true, by = 'game') {
  if (typeof keys === 'boolean') { on = keys; keys = undefined; }
  const hit = ownedOf(engine, part, keys);
  if (!hit.length) {
    const known = [...new Set(ownedOf(engine, part).map(o => o.key))];
    throw codedError('owned-misuse', `engine.${part}.manual(${keys === undefined ? '' : JSON.stringify(keys)}): ${known.length ? `no engine-written key matches; keys: ${known.join(', ')}` : 'the engine writes nothing of this part on its own right now (nothing to take over)'}`);
  }
  const revisions = hit.map(o => { o.manual(on, by); return o._revision; });
  return { remove: () => {
    if (!on) return;
    for (const [i, o] of hit.entries()) {
      if (engine._owned?.get(o.id) === o && o._revision === revisions[i]) o.manual(false);
    }
  } };
}

/** describe().owned: { id: { part, key, writer, manual? } } (undefined when nothing is registered) */
export function describeOwned(engine) {
  if (!engine._owned?.size) return undefined;
  return Object.fromEntries([...engine._owned].map(([id, o]) => [id, o.info()]));
}
