# Credits: showcase inn

Every third-party file in this example. All of it is CC0 1.0 (public domain dedication): free for any use including commercial, no credit required; the credit lines are kept anyway.
License checked on the source's own page on 2026-12-09: Poly Haven, https://polyhaven.com/license ("All assets ... are CC0"). Downloaded by hand from the asset's page
through Poly Haven's public API (`api.polyhaven.com/files/<id>`, md5 of each file checked against the API), one 1k jpg per map: Diffuse, nor_gl (OpenGL normals), Rough.
Converted to KTX2 (ETC1S, 1024 x 1024 with mips) by `bake-textures.mjs`; `textures/<set>_{diff,nor,rough}.ktx2`. The set list, scan sizes and reflectance references are in `textures.json`.

| Set | Poly Haven asset (source URL) | Author | License | Downloaded | Albedo check |
|---|---|---|---|---|---|
| stone | medieval_blocks_02 (https://polyhaven.com/a/medieval_blocks_02) | Rob Tuytel | CC0 1.0 | 2026-12-09 | Sandstone |
| plaster | white_stucco_02 (https://polyhaven.com/a/white_stucco_02) | Dimitrios Savva | CC0 1.0 | 2026-12-09 | Plaster, light |
| timber | dark_wooden_planks (https://polyhaven.com/a/dark_wooden_planks) | Amal Kumar | CC0 1.0 | 2026-12-09 | none: no published reflectance of dark stained oak |
| oak | oak_wood_planks (https://polyhaven.com/a/oak_wood_planks) | Dimitrios Savva | CC0 1.0 | 2026-12-09 | Oak, light polished |
| slate | grey_roof_tiles_02 (https://polyhaven.com/a/grey_roof_tiles_02) | Rob Tuytel | CC0 1.0 | 2026-12-09 | Granite (no slate entry) |
| cobble | cobblestone_floor_01 (https://polyhaven.com/a/cobblestone_floor_01) | Rob Tuytel | CC0 1.0 | 2026-12-09 | Granite |
| flag | rock_tile_floor (https://polyhaven.com/a/rock_tile_floor) | Charlotte Baglioni | CC0 1.0 | 2026-12-09 | Sandstone |
| earth | brown_mud (https://polyhaven.com/a/brown_mud) | Rob Tuytel | CC0 1.0 | 2026-12-09 | Soil - dark wet |
| wool | velour_velvet (https://polyhaven.com/a/velour_velvet) | colormass (photography), Rico Cilliers (processing) | CC0 1.0 | 2026-12-09 | Paint, dark red (no dyed wool entry) |
| linen | cotton_jersey (https://polyhaven.com/a/cotton_jersey) | colormass (photography), Rico Cilliers (processing) | CC0 1.0 | 2026-12-09 | none: no published reflectance of unbleached linen |
| cloth | poly_wool_herringbone (https://polyhaven.com/a/poly_wool_herringbone) | colormass (photography), Rico Cilliers (processing) | CC0 1.0 | 2026-12-09 | none: no published reflectance of grey wool upholstery |
| bark | bark_brown_01 (https://polyhaven.com/a/bark_brown_01) | Rob Tuytel | CC0 1.0 | 2026-12-09 | none: no published reflectance of bark |

## Reference values (not files, only numbers read)
- Reflectance ranges of stone, plaster, oak, soil, red paint: Engineering ToolBox, "Materials - Light Reflecting Factors" (https://www.engineeringtoolbox.com/light-material-reflecting-factor-d_1842.html, read 2026-12-09). A secondary table of ranges, not a measurement of these exact materials.
- Metals (brass, copper, iron) and glass: physicallybased.info (https://physicallybased.info, API `api.physicallybased.info/materials`, read 2026-12-09). It has no wood, plaster, stone, slate, tin or cloth entry. Tin keeps the F0 from Naty Hoffman, "Physics and Math of Shading" (SIGGRAPH 2013 course).
