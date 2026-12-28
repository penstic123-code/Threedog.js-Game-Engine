// Calendar: the game's time of day, day number, seasons and clock-time timers (engine.calendar). Gameplay time, not a picture: NPC schedules,
// shop hours, content `clock` conditions, audio rules { time } / { daylight } and engine.time.skip({ to }) read it, with or without a sky.
// Why its own module and not part of sky: an indoor game, a management sim with a custom backdrop or a game with its own sky dome has days and
// opening hours but no engine sky; when the calendar lived in sky, NPC schedules stalled without one. The sky only reads it to draw (sun, moon,
// colors, season tint); sky() without a calendar draws one fixed time of day (sky({ time })).
//
// engine.use(calendar({ time: '07:00', dayLength: 360 }));   // or calendar(presets.calendar.cycle)
// calendar() alone keeps a fixed time of day (dayLength Infinity): a day-night cycle is gameplay (a shooter or a dungeon has none).
// engine.calendar.timeOfDay = 0.75;  engine.mod('time.rate', { owner: 'game', set: 10 });  engine.calendar.clock  // "18:00"
// engine.calendar.day (1-based); event day:start. Seasons are the game's choice and off by default:
// calendar({ seasons: ['spring', 'summer', 'autumn', 'winter'], daysPerSeason: 28 }), or each with its own length: [{ name: 'wet', days: 10 },
// { name: 'dry', days: 20 }]; then season, seasonProgress (0-1), dayOfSeason and the season:change event.
// A game's own calendar (a turn counter, a lunar calendar) replaces this module by meeting modules/calendar/contract.js.
// Time of day and day are views of the engine's 'calendar' time channel (engine.time.now('calendar')), not a second counter:
// the calendar keeps an origin (the day and time of day at channel second t0) and reads the rest from the channel. Why: one time source
// (core/time/time.js); a calendar that added its own dt drifted from clock timers, and skip had to advance both. Writing timeOfDay or day moves the
// origin. day:start / season:change and the clock timers fire right after the channel moves (engine.time.onMove), on a step and on a skip alike.
import { parseSeasons, seasonIndexOf, dayOfSeasonOf, seasonProgressOf } from './seasons.js';
import { formatClock, parseClock, sunHeightAt } from '../../core/time/dayTime.js';
import { Schedule } from './schedule.js';
import { codedError } from '../../core/base/errorHints.js';
import { fmt } from '../../core/base/validate.js';
/** @import { CalendarOptions, CalendarAtOptions, CalendarBetweenOptions } from '../../types/world' */
/** @import { Handle } from '../../types/common' */
const STRINGS = {
  badDayLength: 'calendar({ dayLength }): calendar seconds per day must be a number > 0 (Infinity = the time of day never moves); got {got}',
  badLatitude: 'calendar({ latitude }): degrees from -90 to 90 (0 = the equator); got {got}',
  badAxisTilt: 'calendar({ axisTilt }): degrees from 0 to 90 (0 = the sun never changes with the year; the Earth has 23.4); got {got}',
  badDay: 'calendar day numbers are whole numbers from 1 (day 1 is the first day); got {got}',
  badTimeOfDay: 'calendar.timeOfDay takes a fraction of the day as a number (0.75 = 18:00 on a 24-hour day); got {got}. ' +
    "For clock text write calendar.timeOfDay = parseClock('18:00', calendar.hoursPerDay) (parseClock is exported by threedog)",
  noSeason: "calendar.onSeason('{name}'): the calendar has no such season (seasons: {list}). " +
    "Seasons are off by default: calendar({ seasons: ['spring', 'summer', 'autumn', 'winter'] })",
};
/** engine.calendar */
export class Calendar {
  /**
   * @internal
   * @param {any} engine
   * @param {CalendarOptions} [opts]
   */
  constructor(engine, opts = {}) {
    const { time = 0.33, dayLength = Infinity, day = 1, daysPerSeason = 7, seasons = [], hoursPerDay = 24, latitude = 0, axisTilt = 0 } = opts;
    /** @internal */ this.engine = engine;
    /** @internal whether the caller explicitly passed calendar({ time }) */ this._explicitTime = opts?.time !== undefined;
    if (!(dayLength > 0)) throw codedError('calendar-option', fmt(STRINGS.badDayLength, { got: String(dayLength) }));
    if (!(Number.isInteger(day) && day >= 1)) throw codedError('calendar-option', fmt(STRINGS.badDay, { got: String(day) }));
    if (!(latitude >= -90 && latitude <= 90)) throw codedError('calendar-option', fmt(STRINGS.badLatitude, { got: String(latitude) }));
    if (!(axisTilt >= 0 && axisTilt <= 90)) throw codedError('calendar-option', fmt(STRINGS.badAxisTilt, { got: String(axisTilt) }));
    // the origin: day _day0 at time of day _tod0 when the calendar channel read _t0 (kept apart, so a time just set reads back exactly)
    /** @internal */ this._day0 = day;
    /** @internal */ this._tod0 = parseClock(time, hoursPerDay) % 1;
    /** @internal */ this._t0 = engine.time.now('calendar');
    /** @internal */ this._dayLength = dayLength;
    /** @internal the day the last move saw (day:start fires when a move changes it) */ this._lastDay = day;
    /** Degrees north of the equator (negative: south), where the sun's day length and height come from; with axisTilt and seasons it makes short winter days @type {number} @experimental */
    this.latitude = latitude;
    /** Degrees the sun's declination swings over the year, 0 = no seasons in the sun (default) @type {number} @experimental */
    this.axisTilt = axisTilt;
    /** Hours per day (clock notation 'HH:MM', schedules, add({ at | between })) @type {number} @experimental */
    this.hoursPerDay = hoursPerDay;
    /** Season names, [] when the game has no seasons (the default) @type {string[]} @experimental */
    this.seasons = [];
    // kept as names plus the day each season ends (cumulative), so seasons of different lengths cost one short loop in the getters
    /** @internal */ this._ends = [];
    const parsed = parseSeasons(seasons, daysPerSeason);
    this.seasons.push(...parsed.names); this._ends.push(...parsed.ends);
    /** @internal */ this._season = this.season;
    /** @internal */ this._sched = new Schedule(this);
  }

  /**
   * Seed the calendar's starting time from another module (e.g. `sky({ time })`) only when the caller
   * did not pass an explicit `calendar({ time })`. Returns true when seeded or already matching, false on conflict.
   * @internal
   * @param {number} tod fraction of day in [0, 1)
   * @returns {boolean}
   */
  seedDefaultTime(tod) {
    const norm = tod - Math.floor(tod);
    if (!this._explicitTime) {
      this.timeOfDay = norm;
      this._sched.rebase();
      return true;
    }
    return Math.abs(norm - this.timeOfDay) <= 1e-4;
  }

  /** @internal days since the origin, fractional (0 while dayLength is Infinity) */
  _x() { return this._tod0 + (this.engine.time.now('calendar') - this._t0) / this._dayLength; }
  /** @internal move the origin to `day` at `tod` now */
  _origin(day, tod) { this._day0 = day; this._tod0 = tod; this._t0 = this.engine.time.now('calendar'); }
  /**
   * Time of day: 0-1 (0 midnight, 0.25 6am, 0.5 noon, 0.75 6pm); one day = dayLength calendar seconds (the unit of engine.time.now('calendar')). Writing it later
   * in the day counts as time passing (at timers crossed fire); writing it earlier only resets the timers' baseline @type {number}
   */
  get timeOfDay() { const x = this._x(); return x - Math.floor(x); }
  set timeOfDay(v) {
    // a NaN here (e.g. the clock string '18:00') would silently poison day, seasons, clock and every timer: refuse it at the door
    if (typeof v !== 'number' || !Number.isFinite(v)) throw codedError('calendar-option', fmt(STRINGS.badTimeOfDay, { got: JSON.stringify(v) ?? String(v) }));
    this._origin(this.day, v - Math.floor(v));
  }   // not ((v % 1) + 1) % 1: that turns 0.3 into 0.30000000000000004
  /** Day number (1-based); writing it fires no day:start and resets clock-time timers' baseline @type {number} */
  get day() { return this._day0 + Math.floor(this._x()); }
  set day(v) {
    if (!(Number.isInteger(v) && v >= 1)) throw codedError('calendar-option', fmt(STRINGS.badDay, { got: String(v) }));
    this._origin(v, this.timeOfDay); this._lastDay = v; this._season = this.season; this._sched.rebase();
  }
  /**
   * Calendar seconds per day (1 hour = dayLength / hoursPerDay calendar seconds; at time.rate 1 calendar seconds equal real seconds); Infinity = the time of
   * day never moves. Changing it keeps the current time of day @type {number}
   */
  get dayLength() { return this._dayLength; }
  set dayLength(v) {
    if (!(v > 0)) throw codedError('calendar-option', fmt(STRINGS.badDayLength, { got: String(v) }));
    this._origin(this.day, this.timeOfDay); this._dayLength = v;
  }
  /** Clock text, e.g. "18:00" */
  get clock() { return formatClock(this.timeOfDay, this.hoursPerDay); }
  /** Fraction of the year elapsed, 0-1 (0 at the start of the first season; 0 without seasons, where there is no year to place the sun in) @experimental @internal */
  get yearFraction() { const n = this._ends.length, len = this._ends[n - 1]; return n ? ((this.day - 1 + this.timeOfDay) % len) / len : 0; }
  /** Height of the sun now: -1 midnight, 0 horizon, 1 noon (latitude, axisTilt and the season move it; by default a sine over the day, up 06:00-18:00). The one value the sky's sun and daylight read @experimental */
  get sunHeight() { return sunHeightAt(this.timeOfDay, this.latitude, this.axisTilt, this.yearFraction); }
  /** Daylight 0-1 (0 while the sun is down, 1 at the zenith). Audio rules { daylight }, ambience and the sky's default sun read it */
  get daylight() { return Math.max(0, this.sunHeight); }
  /** Whether the sun is up (by default 06:00-18:00 of the day's hours) */
  get isDay() { return this.daylight > 0; }
  /** Current season index, -1 without seasons @experimental @internal */
  get seasonIndex() { return seasonIndexOf(this); }
  /** Current season name, e.g. 'spring'; null without seasons @type {string | null} */
  get season() { return this.seasons[this.seasonIndex] ?? null; }
  /** Day within the season (1-based); 0 without seasons @experimental @internal */
  get dayOfSeason() { return dayOfSeasonOf(this); }
  /** Fraction of the season elapsed, 0-1 (includes time of day); 0 without seasons @experimental @internal */
  get seasonProgress() { return seasonProgressOf(this); }
  /** Total game time in days (fractional), for growth, cooldowns and the like @experimental */
  get totalDays() { return this._day0 - 1 + this._x(); }

  /**
   * After the calendar channel moved (engine.time.onMove; the module registers it): a new day emits day:start (and season:change when the season
   * turned), then the clock-time timers that were crossed fire
   * @returns {void}
   * @internal
   */
  moved() {
    const d = this.day;
    if (d !== this._lastDay) {
      const forward = d > this._lastDay;
      this._lastDay = d;
      if (forward) this.engine.events.emit('day:start', d);
      if (this.season !== this._season) { this._season = this.season; if (forward) this.engine.events.emit('season:change', this.season); }
    }
    this._sched.tick();
  }

  // ---------- Clock-time / season timers (read the calendar's time of day; for "after N seconds" use engine.time.after) ----------
  /**
   * Add one clock-time rule. `{ at, run }` calls run(day) every day at a clock time: at: '18:00' or at: 0.75, also at: 0 for the start of each day.
   * It fires only when time moves forward across the clock time: natural flow, engine.time.skip and setting timeOfDay later all count;
   * crossing several triggers at once is replayed per catchUp; rewinding time and loading a save do not fire, they only reset the baseline.
   * `{ between: [from, to], on, off }` holds a state during a time range (lights, shop door): on() while clock time is in [from, to), otherwise off()
   * (from > to wraps midnight). It aligns once immediately on adding, new game, load, applying a scenario and time rewind; afterwards it calls on/off at a boundary
   * @example engine.calendar.add({ at: '18:00', run: day => lamp(true), days: [1, 3, 5] });
   * engine.calendar.add({ between: ['09:00', '17:00'], on: () => shop.open(), off: () => shop.close() });
   * @param {{ at: string | number, run: (day: number) => void } & CalendarAtOptions | { between: [string | number, string | number] } & CalendarBetweenOptions} spec
   * @returns {Handle}
   */
  add(spec) {
    const { at, between, run, ...rest } = spec ?? {};
    if ((at === undefined) === (between === undefined)) throw codedError('module-params', "calendar.add(): give one of { at: clock, run: fn } or { between: [from, to], on, off }, not both and not neither");
    if (at !== undefined) {
      if (typeof run !== 'function') throw codedError('module-params', `calendar.add({ at }): run must be a function (day) => void; got ${typeof run}`);
      return this._sched.at(at, run, rest);
    }
    if (!Array.isArray(between) || between.length !== 2) throw codedError('module-params', `calendar.add({ between }): between is [from, to] clock times; got ${JSON.stringify(between)}`);
    return this._sched.between(between[0], between[1], rest);
  }
  /**
   * Call fn(seasonName) on entering season name
   * @param {string} name
   * @param {(season: string) => void} fn
   * @returns {Handle}
   */
  onSeason(name, fn) {
    // a season the calendar does not have would never fire: say so now instead of waiting forever
    if (!this.seasons.includes(name))
      throw codedError('calendar-option', fmt(STRINGS.noSeason, { name: String(name), list: this.seasons.length ? this.seasons.join(', ') : 'none' }));
    return this._sched.onSeason(name, fn);
  }
  /**
   * Calendar seconds until the next clock mark (midnight, at times, between edges); engine.time.skip ends a segment there; Infinity when the time of day never moves
   * @returns {number}
   * @experimental
   */
  untilMark() { return Number.isFinite(this.dayLength) ? this._sched.untilNext() * this.dayLength : Infinity; }
  /** Number of registered clock-time / season timers, for engine.dev.counts() @internal */
  get scheduled() { return this._sched.size; }
}
