# engine.gfx.lightPool — lightPool(opts?: LightPoolOptions)

Light pool: many light sources, a fixed number of real lights (lightPool() module)

- Options `LightPoolOptions`:
  - `point?: number` Real PointLights, default 8
  - `spot?: number` Real SpotLights, default 0 (sources added with type: 'spot' use them)
  - `shadows?: number` Extra point lights that cast shadows (on top of `point`), default 0; only sources added with castShadow: true get them
  - `every?: number` Seconds between choosing which sources get the lights, default 0.1 (fading and following run every frame)
  - `fade?: number` Seconds a light takes to fade in or out when it moves to another source, default 0.3
  - `focus?: PositionLike | null` Measure distance from this object / position instead of the camera (e.g. the player in a top-down game)

## Methods and properties
- `gfx.lightPool.add(position: PositionLike, opts?: LightSourceOptions) → LightSource` — Register a light source at a position (an Object3D: it follows that object every frame). Example: `const torch = engine.gfx.lightPool.add(torchMesh, { color: 0xffa040, intensity: 4, distance: 8, glow: haloSprite }); torch.set({ intensity: 0 });   // put out: its light goes to another torch`

## Data structures
- **LightSourceOptions** Options of lightPool.add(position, opts): one light source (a torch, lamp, campfire, muzzle flash...)
  - `name?: string` Name shown in describe().lightPool
  - `type?: 'point' | 'spot'` 'point' (default) or 'spot' (needs lightPool({ spot: n }))
  - `color?: ColorLike` Light color, default white
  - `intensity?: number` three.js intensity, default 1; 0 = off (gives its light away). With decay 2 a surface d m away gets intensity / d^2: pick it for the distance to what it lights (one that pools on a street 4 m below blows a wall 1 m away to white). Example values are no targets: threedog shot / snap name a light that glares.
  - `distance?: number` three.js light distance (range, meters), default 10; also the scale of the distance score
  - `decay?: number` three.js decay, default 2
  - `priority?: number` Weight in the choice, default 1: 3 = picked over a 1 three times as bright at the same distance (a quest lamp, a muzzle flash)
  - `castShadow?: boolean` May take one of the shadow-casting lights (lightPool({ shadows })), default false; fixed when added
  - `angle?: number` Spot cone half-angle (radians), default PI / 4
  - `penumbra?: number` Spot penumbra 0-1, default 0.3
  - `target?: PositionLike | null` Spot aim: a position or an Object3D it follows; default straight down
  - `flicker?: ((time: number, index: number) => number) | null` Brightness factor each frame (time = presentation seconds, index = the source's number): (t, i) => 0.85 + 0.15 * Math.sin(t * 13 + i)
  - `glow?: Material | Object3D | null` Stand-in shown while the source has no real light: a halo Sprite / Mesh (its material's opacity) or an emissive material (emissiveIntensity) scaled from its value at add() down to 0 as the real light fades in. Give each source its own material
  - `dusk?: boolean | number` Follow the time of day on the curve of engine.gfx.uniforms.uNight: true = its default dusk, a number = the daylight (0..1; 0 = on only while daylight is 0) below which the source fades in. Off by day (its light goes to lit sources, its stand-in dims too). Default false: lit at any hour. Needs calendar() or sky()
- **LightSourcePatch** What lightPool.add().set(patch) can change (type and castShadow are fixed when added)
  - `position?: PositionLike` New position, or an Object3D to follow
  - `name?: string`
  - `color?: ColorLike`
  - `intensity?: number`
  - `distance?: number`
  - `decay?: number`
  - `priority?: number`
  - `angle?: number`
  - `penumbra?: number`
  - `target?: PositionLike | null`
  - `flicker?: ((time: number, index: number) => number) | null`
  - `glow?: Material | Object3D | null`
  - `dusk?: boolean | number`
- **LightSource** Handle returned by lightPool.add()
  - `light: Object3D | null` The real light lighting this source now, null while it has none
  - `intensity: number` The source's intensity now after dusk and flicker, whether or not it holds a real light
  - `weight: number` How much of its light it has now, 0-1
  - `set(patch: LightSourcePatch) → LightSource` — Change the source; returns the same handle
  - `remove()` — Unregister: its light fades out and moves on, the stand-in is put back (safe to call twice)
