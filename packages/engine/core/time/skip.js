// engine.time.skip: jump time in segments.
// Skipping time (mixed into Time, core/time/time.js): engine.time.skip({ to: '06:00' }) for "sleep until morning", { seconds } for "wait a while".
// Why not step(): a long skip can be hours of fixed steps. skip moves calendar seconds in segments that end at each timed thing that must happen in order
// (an after, an event timer, a calendar clock mark: midnight, an at time, a between edge), so after / calendar.add / day:start / season:change
// fire in the same order as when stepping. A function every does not cut a segment: at the end of each segment it is caught up in one go, the number of
// turns owed worked out by arithmetic (core/time/time.js _owed), so a week with every(5) is one catch-up of 120960 calls, not 120960 segments.
// A callback of such an every reads the clock at the end of its segment, not at its own turn. The world catches up once at the end: every record with far
// gets the whole span as one far(rec, dt) (records added by a timer mid-skip owe only from when they were added).
// The jump is a generator that yields after each segment (jumpSteps). With a fade it runs as an engine.jobs job behind the black screen, a few segments
// per frame, so a long skip never holds a frame; without a fade it is run to its end before skip() returns, as the doc of skip() says.
// What does not run while skipping: onFixed callbacks, module fixed hooks, physics and near simulation.
// Every time view (core/time/time.js) moves as if stepped: tick and real by the skipped fixed seconds, ambient too, each channel by those x its speed,
// so timers on any channel fire and mods with `for` end in order (a segment also ends at each of those). One call per segment: time._skip.
// Modules that keep their own time implement the hook skip(dt, e, done): dt is the segment in fixed seconds, done is true on the last segment (do expensive catch-up once there).
// The data world (engine.data) has the same hook per system: world.system(name, { skip(dt, done) }, fn); a system without one warns once at skip time.
// The jump itself is the op 'time.skip' (logged, replayable, allowed to write saved state); skip() adds the 'skip' input context, optional fade and autosave around it.
import { parseClock } from './dayTime.js';
import { runToEnd } from '../base/util.js';
import { asModule } from '../engine/moduleTypes.js';
import { readParams, keysSchema } from '../base/params.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { SAVE_MAX_SECONDS } from '../base/saveValues.js';
import { fmt, warnOnce } from '../base/validate.js';

const NUDGE = 1e-6;   // calendar seconds past each mark: land just after it, so float error never leaves a mark uncrossed
const MAX_SEGMENTS = 100000;   // a guard against a loop that cannot advance: the last segment takes what is left
const STRINGS = {
  amount: 'engine.time.skip(): pass { to: "06:00" } (until the calendar clock next reads 06:00) or { seconds: 600 } (calendar seconds, > 0); got {got}',
  noSkip: "engine.time.skip(): module '{name}' has a fixed hook but no skip hook and no skipKind, so the skipped time does not advance it (its own timers and cooldowns stay behind). Add skip(dt, e, done), or skipKind: 'none' if it should not move",
  dataSkip: "engine.time.skip(): data world system(s) {names} have no skip hook, so a skip does not advance them (they integrate step by step, and one step of hours of dt would compute wrong). Add skip(dt, done) to world.system(name, { ..., skip }) that catches the columns up from dt, or step instead of skipping",
  noCalendar: 'engine.time.skip({ to }) needs the calendar module (it reads the calendar clock: engine.use(calendar({ dayLength: 360 }))); without one pass { seconds } (calendar seconds)',
  fixedDay: 'engine.time.skip({ to }): the calendar time of day never moves (calendar({ dayLength: Infinity })), so the clock never reads that time; pass { seconds } (calendar seconds)',
  hook: 'skip hook of module {name}',
  dataHook: 'skip hook of the data world',
};

/** Calendar seconds to skip for opts ({ seconds } or { to } = the next time the calendar clock reads that time; the current time itself means a full day) */
function amount(e, o) {
  const bad = () => codedError('skip-amount', fmt(STRINGS.amount, { got: String(JSON.stringify(o)) }));
  if (o.seconds != null) { if (!(o.seconds > 0) || !Number.isFinite(o.seconds) || o.seconds > SAVE_MAX_SECONDS) throw bad(); return o.seconds; }
  if (o.to == null) throw bad();
  // engine.calendar is whatever module meets modules/calendar/contract.js (timeOfDay, dayLength, hoursPerDay, untilMark): core reads only those
  const cal = e.usable('calendar') ? e.calendar : null; if (!cal) throw codedError('skip-amount', STRINGS.noCalendar);
  if (!Number.isFinite(cal.dayLength)) throw codedError('skip-amount', STRINGS.fixedDay);   // the clock never reaches that time: an endless skip otherwise
  const f = parseClock(o.to, cal.hoursPerDay) % 1;
  if (!Number.isFinite(f)) throw bad();
  // + NUDGE: land just past the mark, like every segment end. Without it the float sums of the segments could stop a hair short, and the clock
  // read 05:59 instead of 06:00
  return ((((f - cal.timeOfDay) % 1) + 1) % 1 || 1) * cal.dayLength + NUDGE;
}

/**
 * Advance calendar seconds in segments (see the top of the file), yielding after each one; returns what skip() resolves with (null when the playthrough ended mid-skip).
 * @returns {Generator<void, { seconds: number, clock: string | null, day: number | null } | null>}
 */
function* jumpSteps(e, seconds) {
  const cal = e.usable('calendar') ? e.calendar : null, time = e.time;
  let left = seconds, ended = false;
  const generation = e.saves?.generation ?? 0;
  for (const h of e._hooks.fixed) if (!h.mod.skip && !h.mod.skipKind && !h.mod.noSkip) warnOnce(fmt(STRINGS.noSkip, { name: h.name }));   // said at skip time, once per module: a skip that silently leaves a module behind
  const bare = e.data?.describe().systems.filter(s => !s.skip).map(s => s.name);
  if (bare?.length) warnOnce(fmt(STRINGS.dataSkip, { names: bare.join(', ') }));   // skipped time passes these by: said once, with the way out
  const off = e.events.on('session:end', () => { ended = true; });   // a timer callback ended the playthrough mid-skip: the new one must not be skipped
  try {
    let segs = 0;
    while (left > 0 && !ended && e.phase !== 'disposed') {
      // a quick load (saves.load) landed between two segments: it sends no session:end, and the rest of the jump would push the loaded state on
      if ((e.saves?.generation ?? 0) !== generation) { ended = true; break; }
      // calendar seconds per fixed second, read per segment (an ended mod changes it); a stopped calendar (0) would need infinite fixed seconds: skip as if at 1x
      const r = time.speed, ts = r > 0 ? r : 1;
      const minStep = Math.max(NUDGE, left * Number.EPSILON * 4);
      let seg = Math.min(left, Math.max(minStep, Math.min(cal ? cal.untilMark() + NUDGE : Infinity, time._untilNext(ts) + NUDGE)));
      if (++segs >= MAX_SEGMENTS) seg = left;
      left -= seg;
      if (left < NUDGE) { seg += left; left = 0; }   // no sliver segment at the end
      const dt = seg / ts, done = left === 0;
      // jumping: no fixed step comes before this segment's catch-up returns, so whatever would wait for one (a far walker's route) is asked to answer now (routeWalk.js)
      time.jumping = true;
      try {
        for (const h of [...e._hooks.skip]) {
          if (e.phase === 'disposed') break;
          if (!e._hooks.skip.includes(h)) continue;
          try { asModule(e, h.mod, () => h.fn(dt, e, done)); } catch (err) { reportError(e, err, fmt(STRINGS.hook, { name: h.name }), { module: h.mod }); }
        }
        if (e.data) try { e.data.skip(dt, done); } catch (err) { reportError(e, err, STRINGS.dataHook); }
        if (e.phase === 'disposed') break;
        time._skip(dt, seg);
      } finally { time.jumping = false; }
      if (!done) yield;
    }
  } finally { off.remove(); }
  if (ended || (e.saves?.generation ?? 0) !== generation || e.phase === 'disposed') return null;   // also a quick load that landed after the last segment: the jump did not touch the new state
  e.events.emit('time:skip', { seconds });
  return { seconds, clock: cal?.clock ?? null, day: cal?.day ?? null };
}

/** Register the op behind engine.time.skip (called once by the Engine constructor) */
export function defineSkipOp(e) {
  e.ops.define('time.skip', {
    desc: 'Skip game time forward by that many calendar seconds (timers, calendar clock events and world far simulation catch up in order); sliced: true spreads it over frames as an engine.jobs job and returns a Promise',
    args: { seconds: 'number', sliced: 'bool?' },
    can: (_, a) => a.seconds > 0 ? true : 'notForward',
    // sliced: allow() keeps the guarded writes of the segments open until the job settles, though they happen in later frames
    run: (eng, a) => a.sliced ? eng.ops.allow(() => eng.jobs.add(function* skipTime() { return yield* jumpSteps(eng, a.seconds); })) : runToEnd(jumpSteps(eng, a.seconds)),
    reasons: { notForward: 'seconds must be > 0 (time only skips forward)' },
  });
}

export const skipMethods = {
  /**
   * Skip game time forward (sleep until morning, wait an hour) without stepping every fixed step.
   * Timers fire in time order as if stepped: time.after / every, calendar.add, day:start, season:change (each crossing once; catchUp does not apply).
   * World records with far catch up the whole span in one far(rec, dt) (dt in fixed seconds = calendar seconds / (time.rate x world speed)); growth and respawns measured with time.now('calendar') are exact.
   * Not run while skipping: onFixed, module fixed hooks, physics, near simulation. Input is blocked (an opaque 'skip' input context) and gameplay frozen for the whole skip; emits time:skip { seconds } after the jump.
   * With fade 0 (default) the time has already moved when skip returns; with fade > 0 it fades out, jumps (spread over frames as a job, behind the black), (saves), fades in (through flow.transition when flow is installed),
   * and the Promise resolves after the fade in, which needs frames: in a paused test keep calling engine.dev.step while waiting.
   * @example await engine.time.skip({ to: '06:00' });                        // sleep: until the calendar clock next reads 06:00
   * @example engine.time.skip({ seconds: 600 });                             // wait 600 calendar seconds
   * @example await engine.time.skip({ to: '06:00', fade: 0.6, save: true }); // fade to black, jump, autosave into saves.autoSlot(), fade in
   * Bad arguments throw at the call, before any fade (`[skip-amount]`, `[module-params]`); a skip already under way rejects.
   * @param {{ to?: string | number, seconds?: number, fade?: number, save?: string | boolean }} opts
   * Cancelled cleanly by session.newGame / load / quit and by saves.load (the skip resolves null and time stays where the new playthrough put it).
   * @returns {Promise<{ seconds: number, clock: string | null, day: number | null } | null>}
   */
  skip(opts) {
    const e = this.engine;
    opts ??= {};   // skip(null) reads as no amount, the coded error below, not a TypeError on .fade
    readParams('engine.time.skip()', keysSchema(['to', 'seconds', 'fade', 'save']), opts);
    const { fade = 0, save = null } = opts;
    amount(e, opts);   // throw on bad arguments now, not after the fade
    // one at a time: the end of a second one unfroze the game during the first one's fade
    if (this._skipping) return Promise.reject(codedError('skip-busy', 'engine.time.skip(): a skip is already under way; await the first one, then skip again'));
    this._skipping = true;
    let out = null, ended = false;
    const generation = e.saves?.generation ?? 0;
    // sliced: behind a black screen the jump may take frames (an engine.jobs job), so go returns its Promise; without a fade it is finished before skip returns
    const go = sliced => {
      if (ended || (e.saves?.generation ?? 0) !== generation) return;   // the playthrough ended, or a quick load replaced the state, during the fade out: nothing to skip in the new one
      const secs = amount(e, opts);
      let val;
      if (e.ops) {
        const r = e.ops.run('time.skip', { seconds: secs, ...(sliced && e.jobs ? { sliced: true } : null) });   // measured at jump time: a queued transition may have moved the clock
        if (!r.ok) throw codedError('skip-amount', `engine.time.skip(): the time.skip op was refused (${r.code}); read it with engine.ops.can('time.skip', { seconds })`);
        val = r.value;
      } else {
        val = sliced && e.jobs ? e.jobs.add(function* skipTime() { return yield* jumpSteps(e, secs); }) : runToEnd(jumpSteps(e, secs));
      }
      const done = v => { out = v; if (save && out && e.saves?.files) e.saves.save(save === true ? e.saves.autoSlot() : save); };
      return typeof val?.then === 'function' ? val.then(done) : done(val);
    };
    const ctx = e.input?.pushOwn?.('skip') ?? null; const fz = this.freeze('skip');   // opaque 'skip' context: gameplay input blocked until the skip ends
    const off = e.events.on('session:end', () => { ended = true; });   // newGame / load / quit cancel the skip cleanly (it resolves null)
    const end = () => { this._skipping = false; ctx?.remove(); fz.remove(); off.remove(); };
    if (!(fade > 0)) { try { go(false); } finally { end(); } return Promise.resolve(out); }
    const run = e.usable('flow') ? e.flow.transition(() => go(true), { fade, autosave: false, music: false })
      : (async () => { try { await e.host.ui.fadeScreen(e, 1, { seconds: fade, owner: 'skip' }); await go(true); } finally { await e.host.ui.fadeScreen(e, 0, { seconds: fade, owner: 'skip' }); } })();
    return run.finally(end).then(() => out);
  },
};
