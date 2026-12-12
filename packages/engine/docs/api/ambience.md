# engine.audio.ambience — ambience(opts?: AmbienceOptions)

Ambience (ambience() module)

- Options `AmbienceOptions`:
  - `rules?: import('./core').AmbienceRule[]` Rules added after the ones in createEngine({ audio: { ambience } })
  - `interval?: number` Seconds between rule checks, default 0.25

## Methods and properties
- `audio.ambience.add(rule: AmbienceRule) → { remove(): void }` — Add one rule; returns a handle whose remove() fades the sound out and drops the rule. Example: `const h = engine.audio.ambience.add({ sound: 'storm-wind', when: { weather: 'storm' }, volume: 0.5 });`
- `audio.ambience.rules(list: AmbienceRule[] | null)` — Replace the whole rule table (null or [] = silence)
- `audio.ambience.nearWater(radius?: number) → number` — How much of the ground within `radius` meters of the listener is water (0-1), sampled at 6 points: for a water rule's volume. Example: `{ sound: 'river', volume: (e, a) => a.nearWater(20) * 0.12 }   // in data: volume: { add: { nearWater: 0.12 } } (12 m)`
