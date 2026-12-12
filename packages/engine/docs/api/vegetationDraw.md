# engine.gfx.vegetation — vegetation(opts?: VegetationModuleOptions)

(experimental) Draws the plants (vegetation()'s drawing module, slot 'vegetation-draw'; undefined when a game replaced it)


## Methods and properties
- `gfx.vegetation.setSway(spec: { tsl?, uniforms? } | null)` — Replace the sway shape of every species whose wind is a number, planted ones too; a species with its own wind object keeps it. null gives the built-in sway back. tsl: (ctx) => the moved object-space position
- `gfx.vegetation.setColor(spec: { tsl?, uniforms? } | null)` — Code in the 'color' slot of every species' material, planted ones too (diffuseColor is yours); tsl: (ctx) => vec4 from ctx.color; null takes it off
- `gfx.vegetation.setShadowRing(name: string, ring: number)` — Change at runtime how far a vegetation kind casts shadows: within `ring` chunk rings of the player (0 = only the chunk you stand in, 1 = the default, larger = further and dearer). Takes effect at once; the define() option shadowRing is only the starting value. An unknown name warns with the known ones. Example: `engine.gfx.vegetation.setShadowRing('tree', 0);   // graphics setting "shadows: low": trees shadow only the nearest chunk`
- `gfx.vegetation.kind(name: string) → { geometry, lodGeometry, material, fadeUniforms, shared } | null | …` — How one species is drawn: its geometry, low-poly geometry, patched material(s), near-fade uniforms; shared = it draws engine.gfx.vegetation.material; null for an unknown name
- Properties:
  - `material: Material | null` The shared default material: species with no material or model of their own draw it, as given, planted ones too; null gives the neutral default back. Until set, reading gives the neutral source of each species' own copy (only .color written there reaches them all). Throws when a game Per species: define(name, { material })
  - `patches: any[]` The engine's plant patches (season tint, sway with one amplitude, vegetation.setColor() code) for applyEffects(myMaterial, { patches })
  - `meshes: Map<TerrainChunk, { group: Object3D; ims: Record<string, In…` chunk record -> { group, ims: { species name: InstancedMesh } }
