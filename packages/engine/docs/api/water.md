# engine.gfx.water — water(opts?: WaterOptions)

Water surface (water() module)

- Options `WaterOptions`:
  - `sea?: boolean` false: do not draw the global water surface (sea)
  - `level?: number` Global water level (meters); if omitted, the terrain's water level is used
  - `flat?: boolean` Flat shading (low poly), default true
  - `size?: number` Edge length of the global water plane (meters), default 900
  - `segments?: number` Mesh subdivision of the global water, default 150
  - `ripples?: boolean` Automatic wading wakes and raindrop rings, default true

## Methods and properties
- `gfx.water.ripple(position: PositionLike, opts?: { strength?, speed?, duration? })` — Spawn an expanding concentric ripple ring at `position` (`[x, y, z]`, `{ x, z }`, `Vector3` or `Object3D`), visible on both the global sea and water bodies. Example: `engine.gfx.water.ripple(engine.players.local.character.position, { strength: 1.2, duration: 2.5 });`
- `gfx.water.setShader(opts?: WaterShaderOptions)` — The water's shader look: depth color, crest foam, wave peak. Keys left out keep what an earlier call gave; null takes one back to the built-in. Refreshes engine.gfx.water.patches and engine.gfx.water.uniforms and patches the engine's own material again (one recompile). A game's material is the game's to patch again. uWave, uWaveScale, uWaveSpeed and uFresnel stay the same objects. Example: `engine.gfx.water.setShader({ depthColor: { shallow: 0x55ddcc, deep: 0x082040 }, foam: true }); engine.gfx.water.setShader({ wave: { waveMax: 0.4 }, foam: { start: 0.5 } });`
- `gfx.water.normalMap(name: string | null, opts?: { scale?, repeat?, speed? }) → THREE.Texture | null` — Normal map by asset name (null = none): a flat-normal placeholder until the asset loads, then it takes the asset's image source (shared, not copied; goes through asset management, so it can be preloaded and released). Goes on the engine's own material; a game's material takes the returned texture (also engine.gfx.water.normalTexture). The tiling and the scroll apply whatever material draws. Keys left out keep their value (defaults scale 0.4, repeat 0.05, speed [0.01, 0.006]). Example: `engine.gfx.water.normalMap('water-n', { scale: 0.6, repeat: 0.1, speed: [0.02, 0.01] });`
- Properties:
  - `normalTexture: THREE.Texture | null` The loaded normal map (null = none): a game material takes it as its own normalMap. Its offset scrolls and its repeat tiles the water UVs (world meters) whatever material draws
  - `patches: import("../../render/patches.js").ShaderPatch[]` The engine's water shader patches (waves, waterSurface when asked for, fresnel), so a game material keeps the behavior: applyEffects(mat, { patches: engine.gfx.water.patches })
  - `uniforms: Record<string, { value: any }>` Shader values, written directly and live: uWave, uWaveScale, uWaveSpeed, uFresnel, uWavePhase; with depthColor / foam uWaterShallow, uWaterDeep, uWaterCurve, uFoamColor, uFoamStart, uFoamEnd, uFoamOpacity
  - `bodies: Map<WaterBody, THREE.Mesh>` Water body → mesh
  - `sea: THREE.Mesh | null` (experimental) Global water mesh (null when absent)
  - `material: THREE.Material` Water material, shared by all water. Reading gives the plain three.js material in use (a neutral MeshLambertMaterial until you set one); setting swaps it on every water mesh and draws it as given: no engine patch is added, so a material that should keep the waves goes through applyEffects(m, { patches: engine.gfx.water.patches })

## Data structures
- **WaterBodyOptions** Parameters of engine.ground.addWater(): position center, level water surface height (meters); give radius for a circle, halfWidth / halfDepth for a rectangle
  - `position?: PositionLike`
  - `level?: number`
  - `query?: (x: number, z: number, y?: number) => number | null` Your own water (the engine draws nothing): level at (x, z) for a body at height y, or null where this body has none
  - `bounds?: { min, max }` Box3-like { min, max } that lets waterAt skip the query outside it
  - `mesh?: Object3D` The mesh you draw for it (kept for reference; add it to the scene yourself)
  - `volume?: { contains, bounds? }` A plain volume with contains({ x, y, z }); with level it is water inside the volume
  - `radius?: number`
  - `halfWidth?: number`
  - `halfDepth?: number`
- **WaterBody** A standalone body of water (stored in engine.ground.waterBodies and given by the water:add event, already converted): circle { x, z, radius, level } or rectangle { x, z, hw, hd, level } (meters)
  - `x: number` Center position (meters)
  - `z: number`
  - `level: number` Water surface height (meters)
  - `radius?: number` Radius of a circular body (meters)
  - `hw?: number` Half width and half depth of a rectangular body (meters)
  - `hd?: number`
