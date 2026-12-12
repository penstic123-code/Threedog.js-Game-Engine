# engine.gfx.weather — weather(opts?: WeatherOptions)

(experimental) Weather drawing (installed by weather(); sky is optional): rain / snow particle systems, lightning flash, the weather's effect on sun, fog and sky


## Methods and properties
- `gfx.weather.defineField(field: string, spec: WeatherParticles) → { name, system, remove }` — Draw a field of the weather table with particles: your own (ash, petals, sparks) or rain / snow in place of the built-in ones. The amount each frame is weather.current[field], so they fade with the weather. spec takes the keys of weather({ rain }). The handle's remove() gives rain / snow back to weather({ rain, snow }) and removes any other field; its system is the drawn particle system (material, uniforms). A system of your own (an InstancedMesh, say) is not given here: add its Object3D yourself and read weather.current[field]. Defining a field again replaces it. A field no type has throws with the table's fields. Example: `engine.gfx.weather.defineField('ash', { shape: 'soft', color: 0x555555, size: 14, speed: 0.8, sway: 3 });`
- Properties:
  - `particles: number` Particles each system's buffer holds: weather({ particles }), else the top level's count (WEATHER_COUNT.high). A lower level draws a share of it (_share)
  - `systems: Map<string, WeatherParticleSystem>` The particle systems drawn now, by field: rain and snow when the table has them, plus what defineField() added. Example: `engine.gfx.weather.systems.get('rain').spec.speed = 30;`
