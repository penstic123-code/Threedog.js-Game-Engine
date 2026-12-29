// One registry for input holds, graphics choices and value changes.
import { codedError } from '../base/errorHints.js';
import { DEV, warnOnce } from '../base/validate.js';
import { Stack, showValue } from './sharedPoint.js';
const KEYS = ['owner', 'set', 'add', 'mul', 'clamp', 'value', 'for', 'clock', 'id', 'layer'];
/**
 * engine.mod: every shared point by name; engine.mod(name, o) is the one way to change one. The constructor returns a function whose prototype is this
 * class, so the registry and its call form are one object (a second `stacks` name next to `mod` was one job under two names).
 */
export class Points {
  constructor(engine) {
    const self = Object.setPrototypeOf((name, o) => self.mod(name, o), new.target.prototype);
    return self._init(engine);
  }
  /** @internal builds the registry on the callable object the constructor made */
  _init(engine) {
    this.engine = engine;
    /** @type {Map<string, Stack>} */ this._all = new Map();
    this._version = 0;
    /** @internal now on a clock ('real' or a channel); core/time/time.js replaces it */ this._nowOf = (_clock) => 0;
    // since = game clock time of the take (calendar seconds), not engine.time.now('real'): session.newGame resets the clock, so an entry a fresh
    // playthrough makes reads the same in every new game
    this._at = () => this._nowOf('calendar');
    return this;
  }
  /**
   * Define a shared point (engine modules and games use the same call). kind: 'number' (default; base 1), 'value' (any data, set only), 'any'
   * (true while held), 'top' (highest priority wins, the latest among equals), 'one' (an exclusive slot; modules take theirs with `provides`).
   * per: true = one value per record id (mod with { id }); per: 'optional' = an entry with { id } is that record's, one without is every record's
   * (move.speed: haste on the player, mud on everyone). save: false keeps it out of saves (screen state like the camera holder).
   * manual: the copyable takeover call the conflict error offers (a drawing part's manual()).
   * byKey: the ids are names (an action, a player), not world record ids, so removing a record of that name leaves the entries.
   * @param {string} name @param {{ kind?: 'number' | 'value' | 'any' | 'top' | 'one', base?: any, min?: number, max?: number, per?: boolean | 'optional', byKey?: boolean, save?: boolean, manual?: string, settingsSet?: boolean, important?: boolean, levels?: string[], choices?: () => { value: any, why?: string }[], onChange?: (id: string | null) => void }} [o]
   * @returns {{ point: Stack, remove(): void }} the definer's handle: point is the shared point, remove() undoes the define (a module tracks it:
   * ctx.track(engine.mod.define(...))). Only the definer holds remove: engine.mod.get(name) gives the point alone, so a reader cannot take a point away from its owner.
   * A name under 'gfx.' is a precision point (render/graphics.js): it gives levels (low to high, from low | medium | high | ultra) and the rest is fixed:
   * kind 'value', not saved (the settings file keeps the player's choice), the settings layer sets it (the player's level is a choice, not a cap),
   * and its base is the level the device's preset gives it (engine.gfx.quality), so a game's own effect joins the presets, the menu and auto like the engine's.
   * @example engine.mod.define('damageTaken', { per: true, min: 0 }); engine.mod('damageTaken', { owner: 'shield', id: 'player', mul: 0.5, for: 3 });
   * @example engine.mod.define('gfx.myGlow', { levels: ['low', 'high'], switch: null }).point.watch(() => glow.samples.value = engine.mod.get('gfx.myGlow').value() === 'low' ? 8 : 16);
   */
  define(name, o = {}) {
    if (this._all.has(name)) throw codedError('engine-misuse', `engine.mod.define('${name}'): already defined; read it with engine.mod.get('${name}')`);
    if (name.startsWith('gfx.')) o = this.engine.gfx.quality.pointOptions(name, o);
    const s = new Stack(this, name, o);
    this._all.set(name, s);
    if (this._pending && Object.hasOwn(this._pending, name)) {
      // A deferred value is checked only now that the kind is known. Leave it available for a corrected definition.
      try { this._loadOne(s, this._pending[name]); }
      catch (error) { this._all.delete(name); throw error; }
      delete this._pending[name];
    }
    if (name.startsWith('gfx.')) this.engine.gfx.quality._changedPoints(name, true);
    return { point: s, remove: () => this._undefine(s) };
  }
  /** @internal the define handle's remove(): only the point still registered under its name leaves (a stale handle of a name defined again ends nothing) @param {Stack} s */
  _undefine(s) {
    if (this._all.get(s.name) !== s) return;
    this._all.delete(s.name);
    if (s.name.startsWith('gfx.')) this.engine.gfx.quality._changedPoints(s.name, false);
  }
  /**
   * @internal The reader behind ctx.rule: a replaceable rule is a plain shared point (kind 'value', per: 'optional', save: false), so owners, conflict
   * errors, layers, cleanup with the module and describe().shared are the ones every other point has; nothing here is a second registry.
   * Why the default lives in the reader and not in the point: two systems may share one rule ('fall' covers bodies and characters) and a module can be
   * replaced and installed again, so asking for a rule that exists is normal, and each reader keeps its own default.
   * Not saved because a function cannot be; whoever set one still holds it after a load, like a control hold.
   * @param {string} name @param {any} def @param {string[] | null} [names] the built-in names a decision may be; default just def when def is a name
   * @returns {{ name: string, value(id?: string): any, decide(id: string | undefined | null, facts: any): any }}
   */
  rule(name, def, names = typeof def === 'string' ? [def] : null) {
    const s = this.has(name) ? this.get(name) : this.define(name, { kind: 'value', per: 'optional', save: false }).point;
    if (s.kind !== 'value' || s.per !== 'optional') throw codedError('engine-misuse', `ctx.rule('${name}'): '${name}' is already a shared point of another shape (kind ${s.kind}), not a rule; pick another name`);
    const value = id => s.value(id ?? undefined, def);
    return { name, value,
      // the check runs at the decision, not at engine.mod: the point is plain and takes any value, and a function's answer can only be checked here anyway
      decide: (id, facts) => {
        const v = value(id), d = typeof v === 'function' ? v(facts, this.engine) : v;
        if (typeof d === 'string' && names && !names.includes(d)) throw codedError('unknown-name', `rule '${name}'${id == null ? '' : ` for '${id}'`}: '${d}' is not one of its built-in names (${names.join(', ')}). Fix: engine.mod('${name}', { owner, set: ${names.map(n => `'${n}'`).join(' | ')} | false | (facts, engine) => decision })`);
        return d;
      } };
  }
  /** @param {string} name @returns {Stack} */
  get(name) {
    const s = this._all.get(name);
    if (!s) throw codedError('unknown-name', `engine.mod: no shared point '${name}'. Known: ${[...this._all.keys()].join(', ')}. Define your own with engine.mod.define('${name}', { base })`);
    return s;
  }
  /** @param {string} name */
  has(name) { return this._all.has(name); }
  /** Names of every point */
  list() { return [...this._all.keys()]; }
  /**
   * @internal The entry behind engine.mod (services.js hands it out): games and modules call engine.mod / ctx.mod; stacks.define, get, changed and describe stay public.
   * The one entry: change a shared point; returns a handle whose remove() ends only this owner's entry.
   * @param {string} name @param {{ owner: string, set?: any, add?: number, mul?: number, clamp?: { min?: number, max?: number }, value?: any, for?: number, clock?: string, id?: string, layer?: 'engine' | 'game' | 'effect' | 'system' | 'settings' | 'debug' }} o
   * @returns {{ owner: string, remove(): void, change(value: any): boolean }} remove() ends it; change(v) rewrites its value in place (same op, layer)
   */
  mod(name, o) {
    if (DEV) { const bad = Object.keys(o ?? {}).filter(k => !KEYS.includes(k)); if (bad.length) warnOnce(`engine.mod('${name}'): unknown option ${bad.join(', ')}; known: ${KEYS.join(', ')}`); }
    return this.get(name).take(o ?? {});
  }
  /**
   * describe().shared: one row per point that has entries (or that the engine yielded to a three.js write):
   * { 'time.enemies': { value, writer, layer?, at?, how?, also: [{ owner, layer, op, value, left?, at?, hidden? }] } }.
   * Per-record points show as 'move.speed[player]'; a per: 'optional' point's every-record entries as 'move.speed[*]'.
   */
  describe(rows = this._rows()) { return Object.fromEntries(rows.filter(x => x.has).map(x => [x.label, x.row])); }
  /** @internal one snapshot of every point's row (describe() and changed() take it, so a describe builds the rows once). has = the point has entries */
  _rows() {
    const out = [], add = (label, s, row, has) => out.push({ label, s, row, has });
    for (const s of this._all.values()) {
      if (s.per) {
        for (const id of s.ids()) add(`${s.name}[${id}]`, s, s.row(id), true);
        if (s.size()) add(`${s.name}[*]`, s, s.row(), true);
      } else add(s.name, s, s.row(), s.size() > 0);
    }
    return out;
  }
  /**
   * The values being changed now: [{ name, base, now, how, text }], at most `max`, the furthest from base first. A point is in when its value is off
   * its base (the base the record is read with, e.g. the character's own speed), a settings entry caps it, or it was defined with
   * { important: true } (then also at base). Only number / value points: a hold or the camera slot has no base to be off. Two owners setting one
   * layer throws at take, so a conflict never exists to list here.
   * describeText's "Values being changed now" line and the dev panel's folder both read this, nothing computes it a second way.
   * @param {number} [max] @param {ReturnType<Points['_rows']>} [snap] rows already taken (describe passes its own)
   * @example engine.mod.changed() // [{ name: 'move.speed[player]', base: 6, now: 4.2, how: 'default 6 × haste 1.4 × mud 0.5' }]
   */
  changed(max = 5, snap = this._rows()) {
    const same = (a, b) => {
      if (Object.is(a, b)) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
    };
    const rows = [];
    for (const { label: name, s, row: r, has } of snap) {
      if (s.kind !== 'number' && s.kind !== 'value') continue;
      const off = has && !same(r.value, r.base), capped = r.layer === 'settings' || r.also.some(h => h.layer === 'settings');
      if (!off && !capped && !s.important) continue;
      const far = off ? (s.kind === 'number' ? Math.abs(r.value - r.base) / Math.max(Math.abs(r.base), 1) : 1) : 0;
      rows.push({ name, base: r.base, now: r.value, how: r.how, text: `${name} ${showValue(r.base)} → ${showValue(r.value)}${r.how ? ` (${r.how})` : ''}`, far, keep: s.important });
    }
    // important points are picked first (they must not fall off the cap), then the list is ordered by distance from base
    const pick = rows.sort((a, b) => b.keep - a.keep || b.far - a.far).slice(0, max);
    return pick.sort((a, b) => b.far - a.far).map(r => ({ name: r.name, base: r.base, now: r.now, how: r.how, text: r.text }));
  }
  /**
   * Everything one owner changes now, grouped the other way round from describe().shared: "what did rainyNight change?"
   * @param {string} owner a module name, a game owner ('bullet-time'), 'settings', ...
   * @returns {string[]} e.g. ['time.world (mul 0.8, effect)', 'inventory (holds)']
   * @example engine.mod.of('weather')
   */
  of(owner) {
    const out = [];
    for (const s of this._all.values()) for (const [id, m] of s._by) {
      const e = m.get(owner);
      if (e) out.push(`${id ? `${s.name}[${id}]` : s.name} (${e.op ? `${e.op} ${JSON.stringify(e.value)}, ${e.layer}` : 'holds'})`);
    }
    return out;
  }
}
Object.setPrototypeOf(Points.prototype, Function.prototype);
