// Optional timed, persistent and per-record policy for the same shared points.
import { Points } from './points.js';
import { codedError, coded } from '../base/errorHints.js';
import { refuseSave } from '../base/saveValues.js';
import { DEV, warnOnce } from '../base/validate.js';
const BAD_SAVED = "[saves] shared value '{name}' in the save was not restored ({why}); the save is from a build that defined it differently. The next save writes what is defined now";
// Saved: engine / game / effect entries (what the playthrough did). Not saved: system / debug (menus, cutscenes, debug: "what the
// screen is doing now", retaken after a load), settings (the settings module re-applies the player's choices from its own prefs)
const SAVED = new Set(['engine', 'game', 'effect']);
const saved = e => SAVED.has(e.layer);
const layerOf = l => (SAVED.has(l) ? l : 'game');
// a saved entry of a point not defined yet: only its shape can be checked before the point says its kind (the rest is checked when it is defined)
const OPS = ['set', 'add', 'mul', 'clamp'];
const entryShape = e => !!e && typeof e === 'object' && typeof e.owner === 'string' && !!e.owner && OPS.includes(e.op) && (e.left == null || Number.isFinite(e.left));

export class Stacks extends Points {
  _init(engine) {
    super._init(engine);
    this._pending = Object.create(null);
    this._timedDirty = false;
    return this;
  }
  /** @internal saves and world:remove. The registry is made before them (Engine.js: the drawing parts' points exist from the first drawing part on);
   *  createServices calls this once saves and events exist */
  _hook() {
    const e = this.engine;
    e.saves?.define('stacks', { scope: 'local', notAtomic: 'a mod is ended through the handle its owner keeps, which a load cannot put back', save: () => this._save(), load: d => this._load(d) });
    // input.keys and input.gate key their entries by action name, not record id: a removed record 'fire' must not unbind the action 'fire'
    // a released record (a generated cell unloaded, engine.gen) is not gone for good: its per-id entries stay and are saved, and are there when the record comes back;
    // they go when its cell runs again without making it (dropUnmade)
    e.events.on('world:remove', ({ id, released }) => { if (released) return; for (const s of this._all.values()) if (s.per && !s.byKey) s.dropId(id); });
  }
  /**
   * @internal A generated cell ran (world.genRan): it made every id under `prefix` that this version generates there, so a per-id entry under that prefix whose
   * record does not exist belongs to nothing any more (the generator changed, an override was taken away). It goes now; kept, every later save would carry it for good.
   * @param {string} prefix `kind:cx,cz:` @param {(id: string) => boolean} made whether the world has the record (live or as a let-go baseline)
   */
  dropUnmade(prefix, made) {
    for (const s of this._all.values()) {
      if (!s.per || s.byKey) continue;
      for (const id of [...s._by.keys()]) if (typeof id === 'string' && id.startsWith(prefix) && !made(id)) s.dropId(id);
    }
  }
  /** @internal entries with a `for`, as [point, entry] */
  _timed() {
    const out = [];
    for (const s of this._all.values()) for (const m of s._by.values()) for (const e of m.values()) if (e.until != null) out.push([s, e]);
    return out;
  }
  /**
   * @internal End every entry whose time is up (core/time/time.js calls it after advancing the clocks), earliest first; emits mod:end for each.
   * @returns {number} how many ended
   */
  _expire() {
    if (!this._timedDirty) return 0;
    let hasTimed = false, hasDue = false;
    for (const s of this._all.values()) {
      for (const m of s._by.values()) {
        for (const e of m.values()) {
          if (e.until == null) continue;
          hasTimed = true;
          if (this._nowOf(e.clock) - e.until >= -1e-9) { hasDue = true; break; }
        }
        if (hasDue) break;
      }
      if (hasDue) break;
    }
    if (!hasTimed) { this._timedDirty = false; return 0; }   // nothing timed: later steps return at once until the next timed mod
    if (!hasDue) return 0;
    const due = [];
    for (const s of this._all.values()) for (const m of s._by.values()) for (const e of m.values()) {
      if (e.until == null) continue;
      const over = this._nowOf(e.clock) - e.until;
      if (over >= -1e-9) due.push({ s, e, over });
    }
    if (due.length > 1) due.sort((a, b) => b.over - a.over);   // the most overdue ended first in time
    for (const { s, e } of due) {
      if (!s._drop(e.owner, e.id, e)) continue;
      this.engine.events?.emit('mod:end', { target: s.name, owner: e.owner, id: e.id });
    }
    return due.length;
  }
  /** @internal smallest time left on any timed entry, converted to calendar seconds by toGame(clock, left) (engine.time.skip ends a segment there) */
  _untilNext(toGame) {
    let best = Infinity;
    for (const [, e] of this._timed()) best = Math.min(best, toGame(e.clock, Math.max(0, e.until - this._nowOf(e.clock))));
    return best;
  }
  /** @internal a channel's clock jumped by delta (a load set its now): entries timed on it keep their time left, whichever save part loaded first */
  _rebase(clock, delta) { for (const [, e] of this._timed()) if (e.clock === clock) e.until += delta; }
  /** @internal number and value points; entries below the settings layer */
  _save() {
    // entries of a point the game has not defined yet ride along (shape-checked on load), as Time keeps channels not defined yet: else the next save lost them
    const out = { ...this._pending };
    for (const s of this._all.values()) {
      if (s.save === false || (s.kind !== 'number' && s.kind !== 'value')) continue;
      const list = [];
      for (const m of s._by.values()) for (const e of m.values()) {
        if (!saved(e)) continue;
        list.push({ owner: e.owner, id: e.id, op: e.op, value: e.value, layer: e.layer, clock: e.clock, left: e.until == null ? null : e.until - this._nowOf(e.clock) });
      }
      if (list.length) Object.defineProperty(out, s.name, { value: list, writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  /** @internal a load replaces every saved (engine..effect) entry; system / settings / debug entries stay (the menu that holds them is still up) */
  _load(d) {
    this._pending = Object.create(null);
    for (const s of this._all.values()) if (s.save !== false && (s.kind === 'number' || s.kind === 'value')) this._loadOne(s, d != null && Object.hasOwn(d, s.name) ? d[s.name] : []);   // [] only when absent: an explicit null is damage, refused by the check
    for (const [k, v] of Object.entries(d ?? {})) if (!this._all.has(k)) {
      if (Array.isArray(v) && v.every(entryShape)) this._pending[k] = v;
      else warnOnce(coded('save-value', BAD_SAVED.replace('{name}', k).replace('{why}', 'not a list of { owner, op, value } entries')));   // a stack this code no longer defines (an old save): dropped with one warning, never a reason to refuse the save
    }
  }
  /**
   * @internal Replace s's saved entries with list. An owner that holds an entry now and also in the save keeps the SAME entry object, rewritten
   * with the saved values: handles taken before the load (engine.mod, ctx.mod) still remove() / change() it. A new object here made every such
   * handle stale in silence (a slow zone's time.world mul 0.5 stayed after leaving the zone).
   * The list is checked first, as engine.mod checks (Stack._fromSave): a list that fails changes nothing on s and is reported once; the rest of the save loads.
   */
  _loadOne(s, raw) {
    let list;
    try { list = s._fromSave(raw, layerOf); }
    catch (err) { refuseSave('stacks', s.name, 'is not a valid list: ' + err.message, raw); }
    const nows = new Map();
    for (const e of list) {
      if (e.left == null || nows.has(e.clock)) continue;
      try { nows.set(e.clock, this._nowOf(e.clock)); }
      catch (err) { refuseSave('stacks', s.name, `references unknown clock '${e.clock}': ${err.message}`, raw); }
    }
    const had = new Map();
    for (const m of [...s._by.values()]) for (const e of [...m.values()]) if (saved(e)) { had.set(`${e.id ?? ''}\0${e.owner}`, e); s._drop(e.owner, e.id, e); }
    for (const e of list) {
      const m = s._map(e.id, true);
      if (m.has(e.owner)) continue;   // a non-saved layer (system / settings / debug) holds this owner: keep it instead of overwriting its handle
      const clock = e.clock, old = had.get(`${e.id ?? ''}\0${e.owner}`);
      const fields = { since: this._at(), op: e.op, value: e.value, layer: e.layer, clock, until: e.left == null ? null : nows.get(clock) + e.left };
      m.set(e.owner, old ? Object.assign(old, fields) : { owner: e.owner, id: e.id ?? null, where: null, ...fields });
      this._timedDirty = true;
      s._changed(e.id);
    }
  }
}
