# engine.weather — weather(opts?: WeatherOptions)

Weather state (weather() module): the table, current values, set / auto, save, events

- Options `WeatherOptions`:
  - `start?: WeatherName` Starting weather, default 'clear' (or the first of the game's types when it has no 'clear')
  - `auto?: boolean` Automatic weather changes
  - `particles?: number` Rain / snow particle count, default 6000
  - `rain?: WeatherParticles` Rain particles (default streaks: color 0xc8c8c8, opacity 0.55, length 0.7 m, speed 22 m/s, slant 1); a texture or a sprite shape draws drops
  - `snow?: WeatherParticles & { cover?: SnowCover }` Snow particles (default round sprites: color 0xffffff, opacity 0.9, size 20, maxSize 5 px, speed 1.6 m/s, sway 1.5 m), plus the cover it leaves
  - `overcastColor?: ColorLike` Color the sky turns as a weather type raises grey, default 0x8c8c8c
  - `types?: Record<string, Partial<WeatherPreset> & Record<string, numb…` The game's weather table, the whole list (default only a calm 'clear'; seven temperate ones in presets.weather.temperate.types, extend them with { ...presets.weather.temperate.types, dust: {...} }). Left-out fields are calm; extra numeric fields of the game's own blend too and show in weather.current
  - `autoPool?: string[]` Candidates for automatic changes (repeat an entry for higher probability)
  - `autoInterval?: number[]` Interval between automatic changes [shortest, longest] seconds
  - `transition?: number` Transition seconds of automatic changes, default 25
  - `area?: number` Rain / snow coverage (meters)

## Methods and properties
- `weather.set(name: WeatherName, opts?: { seconds?: number })` — Switch weather. seconds: transition seconds, default 15; 0 switches at once (current is the new weather before the next step, so a screenshot or test right after shows all of it). Options in an object like every other engine call: set('rain', 20) throws [module-params] in dev (the old positional form). Example: `engine.weather.set('rain', { seconds: 20 })`
- `weather.label(name?: string) → string` — Display name of a weather (string table weather.<name>, falls back to the name itself); defaults to the current weather
- Properties:
  - `types: Record<string, WeatherPreset>` The weather types this game has: name -> numbers (the standard fields plus any of the game's own, all blended on change)
  - `current: WeatherPreset` Current (mid-transition) weather parameters
  - `name: string` Current weather name
  - `overcastColor: THREE.Color` Color the sky turns as a weather type raises grey: a THREE.Color, overcastColor.set(0x667788) changes it live
  - `auto: boolean` Automatic weather on/off.
