# engine.gfx.fog — fog(opts?: Partial<{ density: number; height: numb…)

Fog: exponential height fog with the sun's glow, the scene's one fogNode (fog() module); toEnd(dir) is the same fog along a direction, for a sky or background


## Methods and properties
- `gfx.fog.set(o: Partial<Record<keyof typeof PARAMS,…)` — Change fog values together: density, height, falloff, albedo, anisotropy, ambient, distance, end (checked like the options of fog()). Example: `engine.gfx.fog.set({ falloff: 0, anisotropy: 0.7 });`
- Properties:
  - `color: THREE.Color` The fog's colour: what a far thing fades to, for parts that match something to the fog (read only; a new Color is made, never replaced)
  - `toEnd: (dir: any) => any` TSL: (scattered radiance, transmittance) along the unit direction `dir` from the camera to `end`; the sky multiplies its colour by the transmittance and adds the radiance
  - `albedo: THREE.Color` The scattering colour the fog tints with (a live THREE.Color: setting it recolours the fog; the picture check turns it black and white)
  - `volumetric: boolean` Whether the picture is drawn with volumetric fog now (light shafts where the sun's shadow map is read); reasons when not: describe().fog.why
