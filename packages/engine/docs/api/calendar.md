# engine.calendar — calendar(opts?: CalendarOptions)

Time of day, day, seasons and clock-time timers (calendar() module); NPC schedules, content clock conditions and audio time rules read it

- Options `CalendarOptions`:
  - `time?: string | number` Time of day at start: 'HH:MM' or fraction of a day 0–1 (0.5 noon), default 0.33 (afterwards read / write engine.calendar.timeOfDay)
  - `dayLength?: number` Calendar seconds per day, default Infinity: the time of day never moves until the game sets a length (presets.calendar.cycle has 360) (one hour = dayLength / hoursPerDay calendar seconds; with time.rate 1 calendar seconds are real seconds)
  - `hoursPerDay?: number` Hours per day of the displayed clock and of clock notation ('18:30'), default 24
  - `latitude?: number` Degrees north of the equator (-90 to 90), default 0: the sun rises at 06:00 and sets at 18:00 all year. Further from the equator, with axisTilt and seasons, days are long in summer and short in winter
  - `axisTilt?: number` Degrees the sun's declination swings over the year (0 to 90), default 0 = no seasons in the sun; the Earth has 23.4. The first season starts at the equinox, summer is a quarter year later
  - `day?: number` Which day to start from, default 1
  - `daysPerSeason?: number` Days of each season given by name only, default 7
  - `seasons?: (string | { name: string, days: number })[]` Seasons, default none ([]): names (each daysPerSeason days) or { name, days } for seasons of their own length, e.g. ['spring', 'summer', 'autumn', 'winter'], [{ name: 'wet', days: 10 }, { name: 'dry', days: 20 }], or ['q1', 'q2', 'q3', 'q4'] for a business year

## Methods and properties
- `calendar.add(spec: ({ at, run } & CalendarAtOptions) | ({ between } & CalendarBetweenOptions) | …) → Handle` — Add one clock-time rule. `{ at, run }` calls run(day) every day at a clock time: at: '18:00' or at: 0.75, also at: 0 for the start of each day. It fires only when time moves forward across the clock time: natural flow, engine.time.skip and setting timeOfDay later all count; crossing several triggers at once is replayed per catchUp; rewinding time and loading a save do not fire, they only reset the baseline. `{ between: [from, to], on, off }` holds a state during a time range (lights, shop door): on() while clock time is in [from, to), otherwise off() (from > to wraps midnight). It aligns once immediately on adding, new game, load, applying a scenario and time rewind; afterwards it calls on/off at a boundary. Example: `engine.calendar.add({ at: '18:00', run: day => lamp(true), days: [1, 3, 5] }); engine.calendar.add({ between: ['09:00', '17:00'], on: () => shop.open(), off: () => shop.close() });`
- `calendar.onSeason(name: string, fn: (season: string) => void) → Handle` — Call fn(seasonName) on entering season name
- `calendar.untilMark() → number` — (experimental) Calendar seconds until the next clock mark (midnight, at times, between edges); engine.time.skip ends a segment there; Infinity when the time of day never moves
- Properties:
  - `latitude: number` (experimental) Degrees north of the equator (negative: south), where the sun's day length and height come from; with axisTilt and seasons it makes short winter days
  - `axisTilt: number` (experimental) Degrees the sun's declination swings over the year, 0 = no seasons in the sun (default)
  - `hoursPerDay: number` (experimental) Hours per day (clock notation 'HH:MM', schedules, add({ at / between }))
  - `seasons: string[]` (experimental) Season names, [] when the game has no seasons (the default)
  - `timeOfDay: number` Time of day: 0-1 (0 midnight, 0.25 6am, 0.5 noon, 0.75 6pm); one day = dayLength calendar seconds (the unit of engine.time.now('calendar')). Writing it later in the day counts as time passing (at timers crossed fire); writing it earlier only resets the timers' baseline
  - `day: number` Day number (1-based); writing it fires no day:start and resets clock-time timers' baseline
  - `dayLength: number` Calendar seconds per day (1 hour = dayLength / hoursPerDay calendar seconds; at time.rate 1 calendar seconds equal real seconds); Infinity = the time of day never moves. Changing it keeps the current time of day
  - `clock: string` Clock text, e.g. "18:00"
  - `sunHeight: number` (experimental) Height of the sun now: -1 midnight, 0 horizon, 1 noon (latitude, axisTilt and the season move it; by default a sine over the day, up 06:00-18:00). The one value the sky's sun and daylight read
  - `daylight: number` Daylight 0-1 (0 while the sun is down, 1 at the zenith). Audio rules { daylight }, ambience and the sky's default sun read it
  - `isDay: boolean` Whether the sun is up (by default 06:00-18:00 of the day's hours)
  - `season: string | null` Current season name, e.g. 'spring'; null without seasons
  - `totalDays: number` (experimental) Total game time in days (fractional), for growth, cooldowns and the like

## Data structures
- **CalendarAtOptions** Parameters of calendar.add({ at })
  - `days?: number[] | ((day: number) => boolean)` Only fire on these days: a list of days, or (day) => whether to fire
  - `catchUp?: 'all' | 'once' | 'skip'` When one advance crosses several trigger points: 'all' fire them all / 'once' fire once (default) / 'skip' do not make up
- **CalendarBetweenOptions** Callback of calendar.add({ between }): on is called when entering the period, off when leaving it
  - `on?: () => void` Entering the period (or found inside it when aligned)
  - `off?: () => void` Leaving the period (or found outside it when aligned)
<!-- Generated by apidoc.mjs: calendar.md -->
