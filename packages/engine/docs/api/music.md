# engine.audio.music — music(opts?: MusicOptions)

Background music (music() module)

- Options `MusicOptions`:
  - `tracks?: Record<string, MusicTrack>` Tracks: name -> path or { url, volume, loop, stems }
  - `rules?: MusicRule[]` Auto track rules (same as engine.audio.music.rules(list))
  - `fade?: number` Default crossfade seconds, default 2
  - `duckDialogue?: number | false` Duck the music bus during dialogue to this (0-1, e.g. 0.35); default false = no duck (the game opts in)
  - `duckFade?: number` (experimental) Fade seconds for the ducking
  - `hold?: number` Rule debounce seconds, default 2
  - `interval?: number` Rule check interval (seconds), default 1

## Methods and properties
- `audio.music.define(name: string, track: MusicTrack) → { name: string; remove(): void }` — Define a track: a url, { url, volume, loop, stems }, or { generate } (your own Web Audio nodes). The same name again replaces it. Example: `engine.audio.music.define('town', '/music/town.ogg')`
- `audio.music.play(name: string | null, opts?: { fade?: number; force?: boolean })` — Play a track (cross-fade over fade seconds). Does nothing if it is already playing; force replays it. While track rules are on this is an override(name) (the rules pause, with a [music-rules-override] note): the rules own the track otherwise
- `audio.music.stop(opts?: { fade?: number })` — Fade out and stop (fade over fade seconds; default the music({ fade }) option). An options object like play's: stop(3) throws in dev. While track rules are on it is an override too: silence until an override's handle is removed
- `audio.music.playStinger(name: string, opts?: { duck?: number; volume?: number })` — Layer a one-shot piece (victory, discovered place...); the background dips to `duck` while it plays
- `audio.music.rules(list: MusicRule[] | null, opts?: { hold?, fade?, interval? })` — Set the auto track rules (null turns them off). opts: hold how many seconds a new result must be stable before switching, fade switch fade seconds, interval check interval
- `audio.music.override(name: string | false, opts?: { fade?: number; force?: boolean }) → { remove(): void }` — Pick a track by hand, pausing the rules; override(false) is silence by hand. The handle's remove() hands control back to the rules (a later override replaces this one, and the older handle then does nothing)
- Properties:
  - `tracks: Map<string, Exclude<MusicTrack, string>>` Registered tracks
  - `intensity: number` 0-1: how loud each stem of the playing track is (see the stems `at` range); fades in about half a second
  - `state: { current, playing, pending, override, intensity, gain, … }` State (for debugging and tests): gain is the playing track's fade level, stems each stem's level

## Data structures
- **MusicRule** Auto-selection rule: when the condition holds play track (null = silence), higher priority wins; no `when` = always (a fallback)
  - `track: string | null`
  - `when?: MusicCondition`
  - `priority?: number`
