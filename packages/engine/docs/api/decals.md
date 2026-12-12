# engine.gfx.decals — decals(opts?: DecalsOptions)

Surface decals (decals() module)

- Options `DecalsOptions`:
  - `max?: number` Global live decal cap (default 128, 64 on low tier)
  - `effects?: Record<string, DecalKindOptions>` Named decal kinds defined at install
  - `default?: DecalKindOptions` Base options every decal inherits

## Methods and properties
- `gfx.decals.define(name: string, opts?: DecalKindOptions) → { name: string; remove(): void }` — Define a named decal kind
- `gfx.decals.add(at: PositionLike | { point, normal?, face?, object? }, opts?: DecalAddOptions) → DecalHandle` — Project a decal at a position or raycast hit
- `gfx.decals.clear(kind?: string)` — Remove live decals of `kind`, or every live decal when `kind` is omitted
- Properties:
  - `material: Material` Default base material cloned for decals without a material of their own
