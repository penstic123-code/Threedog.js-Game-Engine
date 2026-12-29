// engine.time: the one time source. Every other time in the engine is a read-only view of what this module counts.
//   engine.time.tick                  fixed steps run (the gameplay timeline: commits, op history, input records); stops while frozen
//   engine.time.now('real')           tick / 60 (+ the part of a skip shorter than one step): no scale, stops while frozen. Cooldowns that ignore bullet time
//   engine.time.now('ambient')        wind, water, clouds (uniforms.uTime = this + the part of a step the frame is past): moves while frozen too, unless a freezer asked freeze(owner, { still: true })
//   engine.time.now('world' | 'player' | 'enemies' ...)   channel seconds: each step adds 1/60 x the channel's speed. Movement, AI, status effects
//   engine.time.now('calendar')       calendar seconds = world seconds x the calendar rate (stack 'time.rate')
// Channel speeds change only through engine.mod (core/ops/stacks.js):
//   engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35, for: 2 });          // bullet time: enemies at 35% for 2 real seconds
//   engine.mod('time.local', { owner: 'stopwatch', id: 'e1', set: 0, layer: 'effect' });      // stop one record only
//   engine.onFixed(dt => moveEnemies(dt), { channel: 'enemies' });                     // this dt is already scaled
// Timers: one queue for every channel, written as engine.time.after(s, fnOrEvent, { data, channel }) / time.every (default channel 'calendar').
// Holds and jumps are time too: engine.time.freeze / frozen / still (core/ops/holds.js) and engine.time.skip (core/time/skip.js) are mixed in at the bottom.
//
// Why one source: separate counters for real seconds, shader time, channels and the calendar, each added to and zeroed in its own place, drift
// apart (a skip that moves some, a new game that zeroes some). So only this file adds to any of them, and three entry points move them together: a fixed step (_beginStep / _endStep), engine.time.skip
// (_skip, called by time.skip), and a new playthrough (_restart). A spec greps core/ and modules/ so no second counter comes back.
// Freeze is not "scale 0": a frozen engine runs no fixed step at all (loop.js), so tick, real, channels and timers stay put; only ambient moves.
// A plain onFixed without { channel } gets real seconds (always 1 / 60), so cooldowns and UI are never slowed by accident.
// Built in: world (the root), player (parent world), calendar (parent world, speed 'time.rate'). Physics (rapier) steps with dt('world'): to slow enemies and leave bodies alone, slow a channel of their own, not world.
import { codedError } from '../base/errorHints.js';
import { reportError } from '../base/errors.js';
import { saveValues, SAVE_MAX_SECONDS } from '../base/saveValues.js';
import { fmt } from '../base/validate.js';
import { readParams, keysSchema } from '../base/params.js';
import { freezeMethods } from '../ops/holds.js';
import { skipMethods } from './skip.js';
import { TimerQueue } from './timerQueue.js';

export const STEP = 1 / 60;
/** Same fixed-step count for a single dev step and for its tool-driven slices. @internal */
export const fixedSteps = seconds => seconds > 0 ? Math.max(1, Math.round(seconds / STEP)) : 0;
const AFTER_KEYS = ['data', 'channel', 'name'];
const EVERY_KEYS = ['channel'];
const STRINGS = {
  where: 'time timer', onMove: 'time.onMove listener',
  after: 'time.after(seconds): seconds must be a finite number of {unit} seconds, got {got}',
  every: 'time.every(seconds): seconds must be a finite number of {unit} seconds >= 0.0001, got {got}; for every fixed step use engine.onFixed(dt => ...)',
};
const EPS = 1e-9;   // float sums of STEP x scale land a hair short of a whole second: due within 1e-9 counts as due
const MIN_EVERY = 1e-4;
const MAX_FIRES_PER_STEP = 1000;
const SKIP_TIE = 1.5e-6;   // skip ends a segment 1e-6 calendar seconds past its mark; a turn due earlier than that happened before the mark, a turn at the mark itself after it (as a step runs marks, then timers)
const MAX_FIRES_PER_SKIP = 1e6;   // one segment of a skip: a 0.0001 s interval over a week would otherwise be billions of calls in one frame

export class Time {
  /** Scripted frames advance without real-time work budgets. */
  get stepping() { return this.engine._runtime.stepping; }

  constructor(engine) {
    this.engine = engine;
    /** How far the drawn frame is from the last fixed step to the next, 0-1 (real loop); 1 after step(). Holds still while frozen. For drawing fixed-step state smoothly: prev + (now - prev) * stepBlend */
    this.stepBlend = 1;
    /** @internal a time.skip is under way (one at a time) */ this._skipping = false;
    /** @internal a time.skip segment is catching up (core/time/skip.js): no fixed step comes before it returns, so a result that waits for one is asked to answer at once (far routes: modules/characters/routeWalk.js) */ this.jumping = false;
    /** @internal whole fixed steps (public: tick) */ this._tick = 0;
    /** @internal real seconds a skip moved past the last whole step (< STEP): kept so real stays exact after a skip */ this._carry = 0;
    /** @internal ambient seconds at the last fixed step (public: now('ambient')) */ this._amb = 0;
    /** @type {Map<string, { name: string, parent: string | null, now: number, stack: string }>} */
    this._ch = new Map();
    /** @internal cached channel list for zero-GC stepping */ this._chList = [];
    /** @internal reusable scale buffer for _move() */ this._scales = new Float64Array(8);
    /** @internal cached fire order for _runTimers() */ this._order = null;
    /** @internal reusable due timer scratch array */ this._due = [];
    /** @internal nested delivery batches still contain cancellable timers */ this._batches = [];
    /** @internal listeners of onMove (copy-on-write on add/remove) */ this._onMove = [];
    /** @internal the one timer queue (core/time/timerQueue.js): timers { ch, due, fn?, event?, data?, every?, dead? }, due in that channel's seconds */ this._q = new TimerQueue();
    /** @internal saved now of channels the game has not defined yet (a load before channel()): applied when it does */ this._pending = Object.create(null);
    this._local = engine.mod.define('time.local', { per: true, min: 0 }).point;
    engine.mod._nowOf = name => this.now(name);
    this.channel('world', { parent: null });
    this.channel('player');
    this.channel('calendar', { stack: 'time.rate' });
    engine.saves?.define('time', { notAtomic: 'time goes on through a failed op: going back would run timers twice',
      version: 2,
      // v1 kept the calendar in its own 'clock' part ({ now, timers }); v2 has it as the 'calendar' channel of this part
      migrate: { 1: (d, save) => {
        const c = save?.parts?.clock ?? {};
        return { channels: { ...(d?.channels ?? {}), calendar: c.now ?? 0 },
          timers: [...(d?.timers ?? []), ...(Array.isArray(c.timers) ? c.timers : []).map(t => ({ ...t, channel: 'calendar' }))] };
      } },
      // real: 'real' timers count on a clock no save restores (a new playthrough starts it from 0), so load shifts them by how far it moved
      // _pending: channels of the loaded save the game has not defined yet stay in the next save
      save: () => ({ channels: { ...this._pending, ...Object.fromEntries([...this._ch.values()].map(c => [c.name, c.now])) }, real: this.now('real'),
        timers: this._q.all().filter(t => t.event && !t.dead).map(({ ch, due, event, data, every, name }) => ({ channel: ch, due, event, data, ...(every ? { every } : null), ...(name ? { name } : null) })) }),
      load: d => this._load(d),
    });
  }
  /** @internal the save part: channel seconds and event timers come from the save; function timers (not saveable) keep their time left */
  _load(d) {
    // saved seconds pass saveValues first: a negative / non-finite channel time would run its timers backwards; clamped to >= 0, one warning
    const v = saveValues('time'), chans = Object.create(null);
    for (const [name, now] of Object.entries(d?.channels ?? {})) chans[name] = v.num(now, `channels.${name}`, { min: 0, max: SAVE_MAX_SECONDS, fallback: 0 });
    const timers = (Array.isArray(d?.timers) ? d.timers : []).filter(t => {
      if (Number.isFinite(t?.due) && t.due >= 0 && t.due <= SAVE_MAX_SECONDS && typeof t.event === 'string' && t.event && typeof t.channel === 'string' && (t.name == null || typeof t.name === 'string') && (t.every == null || t.every === 0 || (Number.isFinite(t.every) && t.every >= MIN_EVERY))) return true;
      v.drop('timers[]', t); return false;
    });
    v.done();
    // in the save but not yet defined by the game (channel('enemies') only after load): note it down, fill in when channel() defines it
    this._pending = Object.create(null);
    for (const [name, now] of Object.entries(chans)) if (!this._ch.has(name)) this._pending[name] = now;
    const delta = Object.create(null);
    for (const c of this._ch.values()) { const now = chans[c.name] ?? 0; delta[c.name] = now - c.now; c.now = now; this.engine.mod._rebase?.(c.name, delta[c.name]); }
    const fn = this._q.all().filter(t => !t.event && !t.dead);
    this._q.clear();
    for (const t of fn) { t.due += delta[t.ch] ?? 0; this._q.add(t); }
    const shift = Number.isFinite(d?.real) ? this.now('real') - d.real : 0;
    for (const { channel, due, event, data, every, name } of timers) this._q.add({ ch: channel, due: channel === 'real' ? due + shift : due, event, data, every: every > 0 ? every : 0, name });
  }
  /**
   * Define a channel (its speed stack is 'time.<name>'). parent: the channel whose speed it multiplies (default 'world').
   * @param {string} name @param {{ parent?: string | null, stack?: string }} [o]
   * @example engine.time.channel('enemies');  engine.mod('time.enemies', { owner: 'bullet-time', mul: 0.35, for: 2 });
   */
  channel(name, { parent = 'world', stack = 'time.' + name } = {}) {
    if (this._ch.has(name)) return this;
    if (name === 'real' || name === 'ambient') throw codedError('unknown-name', `engine.time.channel('${name}'): '${name}' is a built-in view of the time source, pick another name`);
    if (parent != null && !this._ch.has(parent)) throw codedError('unknown-name', `engine.time.channel('${name}', { parent: '${parent}' }): no channel '${parent}'. Channels: ${this.channels().join(', ')}`);
    const saved = this._pending[name];
    // put now in place before defining the speed stack: entries in the stack saved against this channel's clock restore the remaining time from its now
    const ch = { name, parent, now: saved ?? 0, stack };
    this._ch.set(name, ch);
    try { this.engine.mod.define(stack, { min: 0 }); }
    catch (error) { this._ch.delete(name); throw error; }
    delete this._pending[name];
    this._chList.push(ch);
    if (this._chList.length > this._scales.length) this._scales = new Float64Array(this._chList.length * 2);
    this._order = null;
    return this;
  }
  /**
   * Call fn() right after the channels moved (each fixed step, each engine.time.skip segment; not while frozen), before timed mods end and timers fire.
   * For views derived from a channel: the calendar's day and time of day are read from the 'calendar' channel, and its day:start fires here.
   * @param {() => void} fn
   * @returns {{ remove(): void }}
   * @example ctx.track(engine.time.onMove(() => { if (engine.time.now('calendar') > nextTide) tide.turn(); }))
   */
  onMove(fn) {
    const listener = () => fn();
    this._onMove = [...this._onMove, listener];
    return { remove: () => { const i = this._onMove.indexOf(listener); if (i >= 0) { const next = this._onMove.slice(); next.splice(i, 1); this._onMove = next; } } };
  }
  /** Channel names */
  channels() { return [...this._ch.keys()]; }
  /** @internal */
  _get(name) {
    const c = this._ch.get(name);
    if (!c) throw codedError('unknown-name', `engine.time: no channel '${name}'. Channels: real, ambient, ${this.channels().join(', ')}; add one with engine.time.channel('${name}')`);
    return c;
  }
  /**
   * The effective speed of a channel (parent x its own stack), times the record's own stack when id is given. Read-only: change it with engine.mod.
   * @param {string} name @param {string} [id]
   */
  scale(name, id) {
    if (name === 'real' || name === 'ambient') return 1;
    const c = this._get(name);
    let s = (c.parent ? this.scale(c.parent) : 1) * this.engine.mod.get(c.stack).value();
    if (id != null) s *= this._local.value(id);
    return s;
  }
  /** Fixed steps run since the start of this playthrough (the one counter; read-only) */
  get tick() { return this._tick; }
  /** Seconds on a view: 'real', 'ambient', 'calendar' or a channel @param {string} name */
  now(name) {
    if (name === 'real') return this._tick * STEP + this._carry;
    if (name === 'ambient') return this._amb;
    return this._get(name).now;
  }
  /** This fixed step's dt on a channel (STEP x scale), for a record when id is given @param {string} name @param {string} [id] */
  dt(name, id) { return STEP * this.scale(name, id); }

  // ---------- the one timer queue (public form: engine.time.after / every) ----------
  /** Calendar seconds per world-channel second (default 1; 0 stops the calendar). Read-only: engine.mod('time.rate', { owner, set }) changes it */
  get rate() { return this.engine.mod.get('time.rate').value(); }
  /** @internal writing rate must go through mod (several owners stack without overwriting each other); a direct assignment gets the new form instead of an opaque TypeError */
  set rate(v) { throw codedError('mod-owner', `engine.time.rate is read-only: engine.mod('time.rate', { owner, set: ${v} }) changes it (h.remove() gives it back)`); }
  /** Calendar seconds per real second right now = rate x the world channel's speed (the calendar and far NPCs advance by it) */
  get speed() { return this.scale('calendar'); }
  /**
   * Call fn after `seconds` calendar seconds; when fnOrEvent is an event name, emit that event (with { data }) when due, which can be saved.
   * { channel } counts that view instead: a time channel ('enemies': slows down in bullet time) or 'real'. Returns { left, remove() }; a removed timer never fires, not even later in the same step.
   * { name }: one timer per name, adding the same name again restarts it (the old one is removed); engine.time.left(name) reads the seconds left, so a cooldown is "left(name) === 0".
   * A named event timer is saved with its name, so the cooldown survives save, load and time.skip.
   * A timer callback that throws is a gameplay error (errors.js: frozen with engine.dev.error in dev); the other timers still run.
   * @example engine.time.after(60, 'trap:ready', { name: 'chest-1/trigger' })
   * @param {number} seconds @param {string | (() => void)} fnOrEvent @param {{ data?: any, channel?: string, name?: string }} [opts]
   */
  after(seconds, fnOrEvent, opts = {}) {
    // Why strict: data read as options would make the event fire empty, with no error
    readParams('time.after()', keysSchema(AFTER_KEYS), opts);
    const { data, channel = 'calendar', name } = opts;
    if (!Number.isFinite(seconds)) throw codedError('time-interval', fmt(STRINGS.after, { unit: channel, got: String(seconds) }));
    if (name != null && (typeof name !== 'string' || !name)) throw codedError('time-interval', `engine.time.after(): name is a non-empty string (the timer's one name), got ${JSON.stringify(name)}`, TypeError);
    const previous = name != null && this._byName(name);
    const h = this.schedule(channel, seconds, fnOrEvent, data);
    if (previous) previous.remove();
    h._timer.name = name;
    return typeof fnOrEvent === 'function' ? this._scoped(h) : h;   // an event timer is saved state (the save part brings it back); a function timer is not
  }
  /** Seconds left on the timer called `name` (made with time.after({ name })), 0 when there is none or it has fired. On the timer's own channel's seconds @param {string} name */
  left(name) { return this._byName(name)?.left ?? 0; }
  /** @internal the live timer handle with this name; the handle form is { left, remove() } */
  _byName(name) {
    const live = x => x.name === name && !x.dead;
    let t = this._q.all().find(live);
    for (let i = this._batches.length - 1; !t && i >= 0; i--) t = this._batches[i].find(live);
    return t && this._handle(t);
  }
  /** Call fn every `seconds` calendar seconds (seconds >= 1e-4); { channel } as in after @param {number} seconds @param {() => void} fn @param {{ channel?: string }} [opts] */
  every(seconds, fn, opts = {}) {
    readParams('time.every()', keysSchema(EVERY_KEYS), opts);
    const { channel = 'calendar' } = opts;
    if (!(seconds >= MIN_EVERY) || !Number.isFinite(seconds)) throw codedError('time-interval', fmt(STRINGS.every, { unit: channel, got: String(seconds) }));
    return this._scoped(this.schedule(channel, seconds, fn, undefined, seconds));
  }
  /**
   * @internal A function timer from the public door belongs to the playthrough when made outside boot (session.js scope): a state replacement removes it, a quick load too.
   * Made in boot it is part of the game's set-up: it comes back with its original delay at every new game. It leaves the scope when it ends by itself or is removed
   */
  _scoped(h) {
    const S = this.engine._runtime, t = h._timer;
    const fn = t.fn;
    if (!S.adopt(h)) { this.engine.session?._keepTimer(t); return h; }   // a set-up timer: it comes back at every new game, and remove() (_handle) takes it off that list
    if (!t.every) t.fn = () => { S.release(h); fn(); };
    return h;
  }
  /**
   * @internal Add a timer on a view ('real', a channel, 'calendar'), belonging to no playthrough (after / every are the doors that adopt it into the scope: a module's own wait uses this one). Returns { remove() }.
   * Why remove() marks the timer dead as well as dropping it: the step that fires timers takes its due list first, so a timer removed by an
   * earlier callback in that same list would fire anyway. A dead timer never fires, whatever list it is in.
   */
  schedule(ch, seconds, fnOrEvent, data, every = 0) {
    if (ch !== 'real') this._get(ch);
    if (typeof fnOrEvent !== 'function' && !(typeof fnOrEvent === 'string' && fnOrEvent)) {
      throw codedError('time-interval', 'A timer needs a function or a non-empty event name', TypeError);
    }
    const t = typeof fnOrEvent === 'string' ? { ch, due: this.now(ch) + seconds, event: fnOrEvent, data, every, dead: false }
      : { ch, due: this.now(ch) + seconds, fn: fnOrEvent, every, dead: false };
    this._q.add(t);
    return this._handle(t);
  }
  /** @internal one handle per timer shape: left = seconds to go on its channel (0 once it fired or was removed); _timer: ctx.track files it with its module (Session._keepTimer) */
  _handle(t) {
    const time = this;
    // One handle per timer: _scoped wraps its remove() for the scope, and a lookup by name (replacing a named timer) must reach that same remove, or the scope keeps a dead entry
    return t.handle ??= { _timer: t, get left() { return t.dead ? 0 : Math.max(0, t.due - time.now(t.ch)); }, remove: () => { t.dead = true; this.engine._runtime.release(t.handle); this._q.remove(t); this.engine.session?._dropTimer(t); } };   // off the set-up list too (session._keepTimer), or the next new game revives a timer the game cancelled
  }
  /** Timers in the queue (engine.dev.counts) */
  get size() { return this._q.size; }
  /** @internal timers fire per view in this order: real, the channels as defined, the calendar last (calendar timers see this step's channel results) */
  _fireOrder() {
    if (!this._order) {
      const out = ['real'];
      for (let i = 0; i < this._chList.length; i++) { const n = this._chList[i].name; if (n !== 'calendar') out.push(n); }
      out.push('calendar');
      this._order = out;
    }
    return this._order;
  }
  /** @internal */
  _runTimers(cap = MAX_FIRES_PER_STEP, deferred = undefined) {
    const q = this._q;
    if (!q.size) return;
    // Fast scan: nothing due in any view costs one look at the top of each view's heap and allocates nothing
    const order = this._fireOrder();
    let anyDue = false;
    for (let oi = 0; oi < order.length && !anyDue; oi++) { const ch = order[oi]; anyDue = (ch === 'real' || this._ch.has(ch)) && q.anyDue(ch, this.now(ch) + EPS); }
    if (!anyDue) return;
    const due = this._batches.length ? [] : this._due;
    this._batches.push(due);
    try {
      for (let oi = 0; oi < order.length; oi++) {
        const ch = order[oi], at = this.now(ch) + EPS;
        due.length = 0;
        q.takeDue(ch, at, due, !deferred?.has(ch));
        for (let i = 0; i < due.length; i++) {
          if (this.engine.phase === 'disposed') return;   // a callback of this list disposed the engine: dispose cannot reach the ones already taken out of the queue
          const t = due[i];
          if (t.dead) continue;
          if (!t.every) { t.dead = true; this._call(t); continue; }
          this._turns(t, at, cap);
        }
      }
    } finally {
      due.length = 0;
      this._batches.pop();
    }
  }
  /**
   * @internal Fire the turns of the every timer t (taken out of the queue) that are due at `at`, at most cap. How many turns are owed is worked out at once (a long skip owes
   * thousands), the next due is queued before the first call so a callback sees it (and h.remove() still works), and a callback that removes the timer ends the rest.
   * Returns the number of turns charged to this segment
   */
  _turns(t, at, cap, other = null) {
    const end = other && other.due <= at ? other.due : at;
    let n = this._owed(t, end, cap);
    // A turn exactly at a competing timer's due belongs to the older timer first.
    if (other && n > 1 && t.seq > other.seq && t.due + (n - 1) * t.every === other.due) n--;
    if (n === 0) { t.dead = true; return 0; }   // an interval too small for float seconds at this due: it would never advance
    t.due += n * t.every;
    this._q.add(t);
    for (let k = 0; k < n && !t.dead; k++) this._call(t);
    return n;
  }
  /**
   * @internal A skip segment: the turns of function every timers that fall before the segment's end happen before the marks and timers at that end, in time order
   * across the everys (two of them alternate as a stepped run does: the one due first runs its turns up to the other's due, then the other). Turns at the end itself
   * are left to _runTimers, which comes after the marks
   */
  _catchUpCounts(cap = MAX_FIRES_PER_SKIP) {
    let deferred;
    const q = this._q, order = this._fireOrder(), ts = this.speed > 0 ? this.speed : 1;   // calendar seconds per fixed second, as skip reads it (a stopped calendar skips as 1x)
    for (let oi = 0; oi < order.length; oi++) {
      const ch = order[oi];
      if (ch !== 'real' && !this._ch.has(ch)) continue;
      const bound = this.now(ch) - SKIP_TIE / ts * this.scale(ch);   // the tie in this view's seconds
      let left = cap;   // alternating timers must share a finite budget
      for (let t; (t = q.topCount(ch)) && t.due <= bound;) {
        if (this.engine.phase === 'disposed') return;
        if (!left) { (deferred ??= new Set()).add(ch); break; }
        q.remove(t);
        const other = q.topCount(ch);
        left -= this._turns(t, bound, left, other);
      }
    }
    return deferred;
  }
  /** @internal How many turns of the every timer t are due at `at` (view seconds): arithmetic, not a loop of additions. 0 when its interval is lost in float rounding at this due */
  _owed(t, at, cap = MAX_FIRES_PER_SKIP) {
    if (!(t.due + t.every > t.due)) return 0;
    // Saturate before rounding corrections: above 2^53, n-- may never change n.
    if (t.due + (cap - 1) * t.every <= at) return cap;
    let n = Math.min(cap, Math.floor((at - t.due) / t.every) + 1);
    while (n > 1 && t.due + (n - 1) * t.every > at) n--;   // the division can land one over or under
    while (n < cap && t.due + n * t.every <= at) n++;
    return n;
  }
  /** @internal a callback that throws is a gameplay error; the other timers still run */
  _call(t) {
    if (t.event) { this.engine.events.emit(t.event, t.data); return; }
    try { t.fn(); } catch (err) { reportError(this.engine, err, STRINGS.where); }
  }
  /** @internal engine.session: the function timers now, each with its time left (what a new playthrough starts with: Session._capture) @returns {{ t: any, rem: number }[]} */
  _snapshotFn() { return this._q.all().filter(t => !t.event && !t.dead).map(t => ({ t, rem: t.due - this.now(t.ch) })); }
  /** @internal engine.session: put back the snapshotted function timers `list` with their original delay; event timers (they came with the save) and the function timers made since stay (the ones made in play ended with the scope) */
  _restoreFn(list) {
    const gone = new Set(list.map(x => x.t));
    for (const t of this._q.all()) if (!t.event && gone.has(t)) this._q.remove(t);
    for (const { t, rem } of list) { this._q.remove(t); Object.assign(t, { due: this.now(t.ch) + rem, dead: false }); this._q.add(t); }
  }

  // ---------- the three ways time moves ----------
  /** @internal loop.js, at the start of a fixed step: count it, so this step's commits, ops and input records carry the new tick */
  _beginStep() { this._tick++; }
  /** @internal loop.js, after the step's gameplay: everything else moves by one step (real already moved with the tick) */
  _endStep() { this._move(STEP, null); }
  /** @internal loop.js, a frozen step: only ambient moves (and not even that while a freezer holds ambient) */
  _frozenStep(ambient) { if (ambient) this._setAmbient(this._amb + STEP); }
  /**
   * @internal engine.time.skip, one segment: `fixed` fixed seconds as if stepped (tick and real too, so skip and stepping agree on every view);
   * calendar = the calendar seconds of the segment when skip measured it itself (exact segment ends; a stopped calendar skips as if at 1x).
   */
  _skip(fixed, calendar) {
    const c = this._carry + fixed, n = Math.floor(c / STEP + EPS);
    this._tick += n; this._carry = Math.max(0, c - n * STEP);
    this._move(fixed, calendar, true);
  }
  /** @internal Shift every live timer on view `ch` by `delta` seconds so remaining time survives a clock origin reset or rollback. */
  _rebaseTimers(ch, delta) {
    if (!delta) return;
    for (const t of this._q.all()) {
      if (t.ch === ch && !t.dead) { t.due += delta; this._q.retime(t); }
    }
  }
  /**
   * @internal engine.session (new game / load / quit): tick, real and ambient start from 0 like a fresh page (channels and the calendar come
   * from the save part). Returns undo(): a refused or rolled-back load puts them back, else 'real' mods, timers and shader time restart mid-play.
   */
  _restart() {
    const was = [this._tick, this._carry, this._amb], real = this.now('real'), S = this.engine.mod;
    this._tick = 0; this._carry = 0; this._setAmbient(0);
    // Only place tick resets to 0 (newGame, load, quit): the event layer's "already fired this tick" marks are keyed by tick, so they are all void after a reset (Events._firedNow)
    this.engine.events._fired = null;
    S._rebase?.('real', -real);   // an entry no save holds (a system-layer mod, a gate) keeps its time left
    this._rebaseTimers('real', -real);
    return () => { [this._tick, this._carry] = was; this._setAmbient(was[2]); S._rebase?.('real', real); this._rebaseTimers('real', real); };
  }
  /** @internal engine.dev.checkSkip: returns undo(), which puts real back where it is now. A load cannot: no save restores this clock, it only shifts 'real' timers by what moved */
  _mark() { const was = [this._tick, this._carry]; return () => { [this._tick, this._carry] = was; }; }
  /** @internal */
  _setAmbient(v, blend = 0) { this._amb = v; const u = this.engine.gfx?.uniforms?.uTime; if (u) u.value = v + blend * STEP; }   // uTime is this view, written only here
  /**
   * @internal loop.js, once the frame's fixed steps ran: show ambient time between steps. `blend` is the real time left over after the last step, in steps
   * (acc / STEP): ambient + blend * STEP is the real time of the frame, so wind and clouds move every frame instead of 60 times a second.
   */
  _present(blend) { this._setAmbient(this._amb, blend); }
  /**
   * @internal Move ambient, channels and the calendar by `fixed` fixed seconds, end timed mods, fire timers.
   * Speeds are read once before anything moves, so every channel advances with the scales this step's gameplay saw; then timed mods end
   * (earliest first, mod:end each), then timers fire.
   */
  _move(fixed, calendar, skipping = false) {
    const list = this._chList, scales = this._scales, n = list.length;
    for (let i = 0; i < n; i++) scales[i] = this.scale(list[i].name);
    this._setAmbient(this._amb + fixed);
    for (let i = 0; i < n; i++) {
      const c = list[i];
      c.now += c.name === 'calendar' && calendar != null ? calendar : fixed * scales[i];
    }
    const deferred = skipping ? this._catchUpCounts() : undefined;
    const moves = this._onMove;
    for (let i = 0; i < moves.length; i++) {
      const fn = moves[i];
      if (this._onMove !== moves && !this._onMove.includes(fn)) continue;   // removed earlier in this pass, or by a dispose
      try { fn(); } catch (err) { reportError(this.engine, err, STRINGS.onMove); }
    }
    if (this.engine.phase === 'disposed') return;
    if (this.engine.mod._timedDirty) this.engine.mod._expire();
    this._runTimers(skipping ? MAX_FIRES_PER_SKIP : MAX_FIRES_PER_STEP, deferred);
  }
  /**
   * @internal engine.time.skip: calendar seconds until the next timer or timed mod is due, at the current speeds (a segment ends there so they fire in
   * the same order as when stepping). gamePerFixed = calendar seconds per fixed second of the skip.
   */
  _untilNext(gamePerFixed) {
    const toGame = (ch, left) => {
      if (ch === 'calendar') return left;
      const s = this.scale(ch); return s > 0 ? left / s * gamePerFixed : Infinity;
    };
    let best = Infinity;
    // a loaded timer can name a channel the game has not defined yet: it cannot fire, so it ends no segment
    for (const ch of this._q.views()) if (ch === 'real' || this._ch.has(ch)) best = Math.min(best, toGame(ch, Math.max(0, this._q.nextCut(ch) - this.now(ch))));   // function everys do not cut (the queue keeps them apart): they catch up by arithmetic at the end of each segment
    return Math.min(best, (this.engine.mod._untilNext?.(toGame) ?? Infinity));
  }
  /** describe().time.channels: { name: { scale, now, holders? } } */
  describe() {
    const out = {};
    for (const c of this._ch.values()) {
      const h = this.engine.mod.get(c.stack).holders();
      out[c.name] = { scale: Math.round(this.scale(c.name) * 1000) / 1000, now: Math.round(c.now * 100) / 100, ...(h.length ? { holders: h } : {}) };
    }
    return out;
  }
  /** Clear all timers and move listeners (engine.dispose) */
  dispose() { for (const t of this._q.all()) t.dead = true; this._q.clear(); this._onMove = []; }
}

// Mix in by property descriptor (Object.assign would evaluate getters on the spot): engine.time.freeze / frozen / still and engine.time.skip
for (const part of [freezeMethods, skipMethods]) Object.defineProperties(Time.prototype, Object.getOwnPropertyDescriptors(part));

export const handRolled = [{ kind: 'timers', seen: 'setInterval / setTimeout used for game timing', use: 'engine.time.after(seconds, fn) / engine.time.every(seconds, fn), or accumulate dt in engine.onFixed (they follow pause, step and saves); to await one: new Promise(r => engine.time.after(s, r))', code: /\b(setInterval|setTimeout)\s*\(/, not: /setTimeout\s*\([^,]*,\s*0\s*\)/ }];   // debug: words for the tools, no timer runs here
