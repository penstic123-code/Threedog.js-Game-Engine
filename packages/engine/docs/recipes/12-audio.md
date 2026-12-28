# Audio: sound, music, ambience

> **Covers:** playback, buses, ambience rules, music, ducking, settings, reverb, low-pass filters, acoustic zones and lightweight WebAudio DSP. For recorded steps see §5. For procedural voices and `createFootstepSynth` see §11.
> **Use when:** anything the player hears.
> **Shortest:** `createEngine({ audio: { levels: { music: 0.4 } } })`, then sounds by name.
> **Sections:** 1 Config in one place · 2 Buses and sounds by name · 3 Ambience: sounds by place (a rule · 4 Music: rules, cross-fade, stems · 5 Footsteps by surface · 6 Ducking · 7 Settings · 8 Sounds as content data · 9 Reverb, low-pass filter and acoustic zones · 10 Lightweight WebAudio DSP (high-pass, EQ, compressor) · 11 Procedural SFX, physical footsteps and adaptive music (@threedog/synth)

The engine ships no sound files and plays nothing the game did not name; built-in synths (`footstep`, `shutter`,
`wind`, `rain`, `water`, `birds`, `crickets`) stay silent until `audio.sounds` asks for them. To inspect WAV/OGG assets or batch-transcode `art/audio/` into `public/audio/` offline, run `threedog assets audio check` or `threedog assets audio convert`. Signatures: `api/audio.md`,
`api/ambience.md`, `api/music.md`. Playback requires a usable host AudioContext. Native uses node-web-audio-api (or a supplied context); headless runs use a silent sink, so successful scheduling is not evidence of audible output.

## 1. Config in one place
**The asset manifest says what a sound is** (a file or a synth function, registered by name like a model); **`audio.sounds` says how it plays** (variants, volume, bus, cooldown...).
```js
const engine = createEngine({ canvas, audio: {
  levels: { music: 0.4, voice: 1 },  // volume per bus; an extra key (voice) adds a bus
  sounds: {
    door: {},  // the asset of the same name, default rules
    hit: ['hit1', 'hit2'],  // variants: random, never the same one twice in a row
    shot: { src: 'shot', jitter: { pitch: 0.08, volume: 0.1 }, cooldown: 0.05, voices: 4, distance: { ref: 3, max: 80 } },
    footstep: {},  // a built-in synth asset, named so it plays
    'step.sand': { src: 'footstep', params: { surface: 'sand' } },  // a synth source with parameters
    wind: {}, birds: {}, ding: { volume: 0.6 },
  },
  ambience: [ /* rule table, section 3 */ ],
  music: { tracks: { /* section 4 */ }, rules: [] },
  footsteps: { beach: 'step.sand', default: 'footstep' },  // section 5
} });
engine.assets.manifest({ name: 'sfx', sounds: {
  door: '/sfx/door.ogg', hit1: '/sfx/hit1.ogg', hit2: '/sfx/hit2.ogg', shot: '/sfx/shot.ogg',
  ding: (a, p, out) => { a.playTone({ freq: 880 * p.pitch, dur: 0.2, out }); return 0.2; },  // a synth: connect to out, return seconds (or { stop(t) })
} });
```
Code may hold functions (a `volume: e => ...`); the same config as data goes in a content pack (section 8).

## 2. Buses and sounds by name
Buses are real Web Audio `GainNode`s: `master`, `music`, `sfx`, `ambience`, `ui`, plus the game's own (`levels: { voice: 1 }` or
`engine.audio.addBus('voice')`). `engine.audio.setVolume('music', 0.3)` sets one; `audio.addNode('sfx', ctx => node)` puts your own node on a bus (below). Nodes can only be made once audio
unlocks on the player's first click or key: `addNode` waits for it, so call it any time. A name that is no bus warns once and gives `master`.

```js fragment
engine.audio.playSfx('door');  // plays on its bus (default sfx)
const h = engine.audio.playSfx('shot', { at: enemy.root });  // 3D: a PannerNode that follows the Object3D every frame
const hum = engine.audio.playSfx('engine-hum', { loop: true, at: [4, 0, 2] });
hum?.fade({ to: 0.2, seconds: 1.5 }); hum?.stop({ fade: 1 });  // the handle (null while silent, see below): fade({ to, seconds }), stop({ fade }), remove(), setPosition(at)
engine.audio.playSfx('click', { bus: 'ui' });
```
`sfx` returns `null` when the sound is silent: neither a rule nor an asset of that name, a built-in synth no rule names, audio still locked (before
the first click), or inside its `cooldown`. A manifest sound with no rule plays by its name with default rules. Over its
`voices` limit the oldest voice stops. A positional sound (`at`) is heard from the live cameras' listeners, not from the picture: the follow rig hears from the player's head (zooming out does
not make footsteps quieter), the top-down rig from 2 m above its ground focus, the fixed rig from the tracked body; other rigs from their camera (recipe 07 §10 `listener`). With
several players the nearest listener counts. Volume falls linearly from `distance.ref` to `distance.max` (silent beyond; `rolloff` 0-1); a moving sound glides to its new place over the frame (a ramp, no per-frame jump), and a voice beyond max of every listener is cut off from the mixer. At most `engine.audio.voiceCap` voices sound at once (64 at the top preset, 48 medium, 32 low; the preset row `audioVoices`): past it the farthest voice goes, a looping file becomes *virtual* (no node plays but its place in the file goes on, it comes back where it would be when there is room or it is back in range), anything else stops. `audio.info` reads `active`, `virtual` and `cap`. Files by path without an entry: `await engine.audio.play(url, { bus, loop, fadeIn })`.

Built-in synth parameters (`params`): `wind` / `water` take `freq` (filter Hz), `birds` `range: [low, high]` Hz, `crickets` `freq` (chirp Hz, default
4300); every synth also gets `pitch`, the sfx pitch multiplier (~1). A sound whose file fails to load keeps its ambience rule silent (one warning)
until the rules load again, instead of refetching.

A synth with default params is `{ build: synthFn, params }` in the manifest.

### 2a. Your node on a bus
`audio.addNode(bus, ctx => node)` puts your node after the bus's volume and duck, before master and the reverb send (`'master'`: before the speakers).
```js fragment
engine.audio.addNode('sfx', ctx => Object.assign(ctx.createBiquadFilter(), { type: 'lowpass' }));  // underwater: only effects go dull
```

## 3. Ambience: sounds by place (a rule table)
Drips in a cave, a river near water, birds by day: one rule each, no per-frame code, naming a sound, when and how loud. A rule with `every` is a one-shot at random gaps; without, a loop that fades in and out (and stops
when silent, so idle rules cost nothing).
```js
ambience: [
  { sound: 'wind', volume: e => 0.05 + (e.weather?.current.wind ?? 0) * 0.08 },  // volume can follow the moment
  { sound: 'river', volume: (e, a) => a.nearWater(12) * 0.12 },  // a = engine.audio.ambience (position, nearWater)
  { sound: 'cave-drip', when: { zone: 'cave' }, volume: 0.6, fade: 2 },
  { sound: 'birds', when: { time: 'day', weather: ['clear', 'cloudy'] }, every: [2, 7] },
  { sound: 'war-drums', when: { state: 'combat' }, volume: 0.5 },
]
```
Condition keys (all must hold): `state` (`engine.audio.state = 'combat'`, set by the game), `time` (`'day'`, `'night'` or `['18:00', '06:00']`, needs
`sky()`), `weather` (a name or a list, needs `weather()`), `zone` (a trigger-zone tag the player is in, needs `triggers()`). Measures compare a
number: `{ daylight: { gt: 0.15 }, rain: { lt: 0.2 } }` (keys `gt gte lt lte`; section 8 lists them). Anything else: a function `when: e => ...`, or
add a key: `engine.audio.condition('inside', v => engine.vars.get('indoors') === v)`. Add or swap rules at run time with `engine.audio.ambience.add(rule)`
(returns a handle) and `engine.audio.ambience.rules(list)`.

## 4. Music: rules, cross-fade, stems
```js
engine.use(music({ tracks: {
  explore: '/music/explore.ogg',
  combat: { url: '/music/combat.ogg', stems: [{ url: '/music/combat-drums.ogg', at: [0.3, 0.7] }] },
}, rules: [
  { track: 'combat', when: { state: 'combat' }, priority: 10 },
  { track: 'explore' },  // no when: the fallback
] }));
engine.audio.music.intensity = 0.8;  // stems fade in as it rises through their at range
```
The same `when` keys as ambience. Tracks cross-fade (`fade`, default 2 s); a new rule result must hold `hold` seconds before switching.
`const h = engine.audio.music.override('boss')` picks by hand (it returns a handle); `override(false)` is silence by hand; `h.remove()` hands control back to the rules. While rules are on, `music.play()` / `stop()` and a flow state's `music` work as `override` (the rules stay paused, `play` / `stop` say so once with `[music-rules-override]`; leaving the flow state hands the rules back). `engine.audio.music.playStinger('win')` plays a short piece over the music.
Decoded music is large (about 21 MB a stereo minute): `assets.release(name)` and `assets.trim()` (a level change calls it) free it, the longest-unused long sounds go by themselves over a memory budget, playing sounds play on, a freed sound loads again when played; effects under 10 s stay cached, and `preload: true` keeps a track.

### 4a. Music made by code
`{ generate({ ctx, output, start, end }) }` instead of `url` / `stems` (code only) runs per play: connect to `output`, start at `start`; `end()` finishes it
(a stinger must call it, or the music stays dipped); a returned `{ stop(at) }` hears the fade-out.
```js fragment
engine.audio.music.define('drone', { generate({ ctx, output, start }) {
  const o = ctx.createOscillator(); o.connect(output); o.start(start);   // layer by engine.audio.music.intensity
  return { stop: at => o.stop(at) };
} });
```

## 5. Footsteps by surface
The player's footstep rhythm follows its speed (one step per foot landing). Each step plays the sound named by `footsteps[groundType]`, else
`footsteps.default`, else `footstep`. The ground type is the terrain's `groundType` or, in a Blender level, the material name (or `groundType` custom
property); `water` while swimming.

## 6. Ducking
```js
const d = engine.audio.duck({ music: 0.3, ambience: 0.5 }, { fade: 0.3 });  // lower these buses
engine.events.once('dialogue:end', () => d.remove());  // restore
```
Ducks stack (levels multiply) and never touch the player's volume setting. `music({ duckDialogue: 0.35 })` ducks the music bus during dialogue for
you; it is off by default.

## 7. Settings
The default settings menu has a volume slider per bus, the game's own buses included, saved with the other settings. The slider is a factor on the volume the game set (`setVolume`, the bus's `levels` value): game 0.6 and slider 0.3 sound as 0.18, and unloading settings or `settings.reset('vol.music')` leaves the game's value alone. Each bus is the shared value `audio.volume.<bus>` (`describe().shared` shows both entries; `audio.levels` reads the result). A game bus's label is the text
key `settings.vol.<bus>` (`engine.i18n.set({ en: { 'settings.vol.voice': 'Voices' } })`).

## 8. Sounds as content data
A content pack carries the game's audio the way it carries items: data only, sounds by name.
```js
// content/audio.js (export it from content/index.js like any content file)
export default {
  sounds: { wind: {}, door: 'door', hit: ['hit1', 'hit2'], shot: { src: 'shot', cooldown: 0.05 } },  // asset pack sound names (files or synths)
  ambience: [
    { sound: 'wind', volume: { base: 0.05, add: { wind: 0.08, altitude: 0.00375 }, max: 0.5 } },  // base + measure x factor, clamped
    { sound: 'rain', volume: { add: { rain: 0.22 } } },
    { sound: 'birds', when: { daylight: { gt: 0.15 }, rain: { lt: 0.2 } }, every: [1.5, 6.5] },
  ],
  music: { tracks: { day: 'music-day' }, rules: [{ track: 'day', when: { time: 'day' } }] },
  footsteps: { beach: 'step.sand', default: 'footstep' },
};
```
```js fragment
engine.assets.manifest({ name: 'sfx', base: '/sounds/', sounds: { door: 'door.ogg', hit1: 'hit1.ogg', hit2: 'hit2.ogg', shot: 'shot.ogg', 'music-day': 'day.ogg' } });
engine.content.load([base, forest]);  // each pack's audio merges in
```
- **Names, never paths or code.** A sounds string is a sound name from an asset pack, a file or a synth (`engine.audio.load` and music resolve it
  through `engine.assets`, so a missing file falls back to silence as an `engine.loading` task). A file path warns in dev; a function anywhere in the
  table drops that rule with a dev warning. `npm run check` reports both as errors.
- **Measures** are the numbers data compares and adds up. Built in: `daylight` (sky, 0 at night), `rain` / `snow` / `wind` (weather), `nearWater`
  (share of water within 12 m, 0-1) and `altitude` (ground height under the listener, 0 below sea level) from ambience. Add your own:
  `engine.audio.measure('danger', e => (e.vars.get('alarm') ?? 0) / 10)`; read one with `engine.audio.value('danger')`. A name is a condition key or a
  measure, not both.
- **Merging.** `sounds`, `footsteps` and `music.tracks` are ids: two packs in one load with the same name is an error naming both; a name also in
  `createEngine({ audio })` or `music({ tracks })` is an error (`[audio-name-clash]`). `ambience` and `music.rules` concatenate after the game's own.
  Loading a named pack again replaces its rules (hot reload).
- `levels` (bus volumes) stay in `createEngine({ audio })`: they are settings, not content.

## 9. Reverb, low-pass filter and acoustic zones
One reverb send/return on the buses, off until asked (`decay` s to -60 dB, `size` 0-1, `wet` 0-1; `null` turns off; `size`/`decay` rebuild the impulse, `wet`/`sends` fade):
```js
engine.audio.reverb({ sends: { sfx: 0.5, ambience: 0.8 }, decay: 3, size: 0.8, wet: 0.4 });
engine.audio.reverb({ wet: 0.1, fade: 1 });
```
**Low-pass filter (`audio.addFilter`)** muffles buses (`80..20000` Hz across `sfx`/`ambience`/`music`, or `{ bus: Hz }`; lowest active cutoff per bus wins; `remove()` restores `20000` Hz):
```js fragment
const underwater = engine.audio.addFilter(600, { fade: 0.4 });
underwater.set({ sfx: 450, music: 900 }, 0.3);
underwater.remove();
```
**Acoustic zones** set `reverb` and/or `filter` in data-only ambience rules (no `sound`/`volume`/`every`/`bus`); `engine.audio.info` exposes `reverb` (`place`) and `filters`:
```js fragment
{ when: { zone: 'cave' }, reverb: 0.7, filter: 1200, fade: 1.5 },
{ when: { zone: 'underwater' }, filter: { sfx: 500, ambience: 400 }, fade: 0.5 },
```

## 10. Lightweight WebAudio DSP (high-pass, EQ, compressor)
Insert native Web Audio DSP nodes declaratively onto `'master'` or any bus (including custom `addBus` buses) via `engine.audio.addDsp(bus, spec)`. Zero nodes are allocated until audio unlocks; `set(patch, { fade })` smooths `AudioParam` updates, `bypass(on)` cleanly detaches/re-attaches the node without losing parameters, and `remove()` is idempotent. Supported `kind` values: `'lowpass'`, `'highpass'`, `'bandpass'`, `'lowshelf'`, `'highshelf'`, `'peaking'`, `'compressor'`, `'gain'`.
```js fragment
const hp = engine.audio.addDsp('sfx', { kind: 'highpass', frequency: 400 });
const comp = engine.audio.addDsp('master', { kind: 'compressor', threshold: -18, ratio: 6 });
hp.set({ frequency: 900 }, { fade: 0.1 });
hp.bypass(true);   // detach from bus chain while keeping params
hp.bypass(false);  // restore in original insert order
hp.remove(); comp.remove();
```

## 11. Procedural SFX, physical footsteps and adaptive music (@threedog/synth)
This optional extension is separate from file playback and bus management. Verify its dependencies and audio output on the target host; this example is not a cross-platform validation result.
`@threedog/synth` (in-repo workspace; standalone: `npm i @threedog/synth`) synthesizes file-free PCM SFX via `zzfx` (`synthSfx`, `registerSfx`, `registerDefaultSfx`), physical surface footsteps by `groundType` (`createFootstepSynth`), and wind/rain ambience (`createWeatherAmbience`). For headless/Node pure-PCM synthesis without an `AudioContext`, call `synthSfxSamples` or `synthFootstepSamples`. Optional subpath `@threedog/synth/music` provides Tone.js adaptive music (`createAdaptiveMusic`) sharing `engine.audio`'s single `AudioContext` and DSP bus chain.
```js fragment
import { synthSfx, registerSfx, createFootstepSynth, createWeatherAmbience } from '@threedog/synth';
import { createAdaptiveMusic } from '@threedog/synth/music';

const jumpBuf = synthSfx('jump', { engine });
const coin = registerSfx(engine, 'coin', 'coin', { bus: 'sfx' });
coin.play();
const steps = createFootstepSynth(engine, { bus: 'sfx' });
steps.play('stone');
const storm = createWeatherAmbience(engine, { wind: 0.4, rain: 0.6 });
storm.start();
const bgm = createAdaptiveMusic(engine, { mood: 'explore', bpm: 108, bus: 'music' });
bgm.start();
bgm.setMood('combat');
```
