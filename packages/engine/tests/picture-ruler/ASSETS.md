# Picture ruler: pictures, models, licences

A regression ruler for the way a glTF material and an environment map become pixels in this engine (`threedog test picture-ruler`, spec
`tests/specs/picture-ruler.mjs`, page `main.js` here). **It is a regression ruler, not a correctness ruler**: the pictures in `refs/` are what the
engine drew on the day they were taken (software rendering, SwiftShader), not what a path tracer or the glTF spec says. A red line means "the picture
moved"; whether the new picture is better is a human question, and when it is, retake the references (below). Correctness is measured elsewhere
(`tests/specs/picture-physics.mjs`).

## What is fixed

- Renderer: `createEngine({ picture: false })`, so no placeholder light, default room map or auto exposure; the page writes everything. Tone map AgX, exposure 1,
  640 x 360 at pixel ratio 1, device tier `high` (`?threedog-preset=high`), software rendering (`--software`: the pixels are the same on every machine).
- Light: only the HDRI as `scene.environment` (intensity 1) and a blurred backdrop (`backgroundBlurriness` 0.3).
- Camera: 35 degree field of view, looking at the centre of the model's bounding box from the azimuth / elevation in `SCENES` (`view`), at the smallest distance where
  the box's eight corners fit inside 85% of the half-frame. The pose follows from the model file, not from hand-set numbers.
- Pictures are compared with `packages/tools/lib/flip.mjs` (LDR-FLIP, the same port the native acceptance uses).

## Models (Khronos glTF-Sample-Assets, `Models/<name>/glTF-Binary/<name>.glb`, downloaded 2026-12-09)

Licence read from each model's `README.md` "Legal" section in the repository (https://github.com/KhronosGroup/glTF-Sample-Assets), not assumed.

| Scene | File | Size | Licence | Credit | Covers |
|---|---|---|---|---|---|
| metal-rough | MetalRoughSpheresNoTextures.glb | 291 316 | CC0 1.0 | Krill Gavrilov; CAD model by Draw Harness / Open CASCADE (2019) | metalness x roughness grid |
| transmission | TransmissionTest.glb | 1 473 792 | CC0 1.0 | Adobe (2020) | transmission, volume, ior |
| clearcoat | ClearCoatTest.glb | 258 048 | CC-BY 4.0 | Ed Mackey, (c) 2020 Analytical Graphics, Inc. | clearcoat with roughness and normal maps |
| sheen | SheenChair.glb | 4 125 648 | CC0 1.0 | Eric Chadwick, (c) 2020 Wayfair, LLC | sheen on velvet, uv2 occlusion |
| normal-map | NormalTangentTest.glb | 1 796 996 | CC0 1.0 | Ed Mackey, (c) 2018 Analytical Graphics, Inc. | normal maps, metal blocks |
| alpha-mask | AlphaBlendModeTest.glb | 2 978 812 | CC-BY 4.0 | Ed Mackey, (c) 2018 Analytical Graphics, Inc. | alphaMode OPAQUE / MASK / BLEND |
| emissive | EmissiveStrengthTest.glb | 10 668 | CC-BY 4.0 | Ed Mackey, (c) 2022 AGI | KHR_materials_emissive_strength |
| toy-car | ToyCar.glb | 5 422 412 | CC0 1.0 | Guido Odendahl (car model), Eric Chadwick (extensions and scene) (2020) | clearcoat + transmission + sheen together |

CC-BY 4.0 (https://creativecommons.org/licenses/by/4.0/) asks for credit and a note of changes: the files are unchanged; the credit is the "Credit" column above.

## HDRIs (Poly Haven, CC0 1.0, https://polyhaven.com/license, 1k Radiance `.hdr`, md5 checked against `api.polyhaven.com/files/<id>`, downloaded 2026-12-09)

| File | Size | Asset | Author |
|---|---|---|---|
| kloofendal_48d_partly_cloudy_puresky_1k.hdr | 1 435 119 | https://polyhaven.com/a/kloofendal_48d_partly_cloudy_puresky | Greg Zaal (original), Jarod Guest (sky edits) |
| studio_small_03_1k.hdr | 1 686 299 | https://polyhaven.com/a/studio_small_03 | Greg Zaal |

Total in `public/`: 19.5 MB; `refs/`: 0.73 MB.

## Threshold

Mean FLIP of a scene against its reference must be at most 1e-5, and no pixel may have FLIP above 0.1 (`THRESHOLD` in the spec).

- Noise, measured: three runs of the whole ruler on one machine drew bit-identical pictures; every scene measured 3.236e-7, the FLIP of two identical pictures (the
  metric's own floor, from its `EPS`), with 0 pixels above 0.1.
- The rule "twice the largest noise" gives 6.5e-7. That is below what one pixel off by one level in one channel measures (7.2e-7), so it would go red on a one-pixel rounding
  difference, and the ruler would be a bit-equality test in disguise. 1e-5 is 30 x the floor: one off-by-one pixel passes (7.2e-7), one pixel off by 40 levels fails (2.3e-5),
  a 20 x 20 block off by 20 levels fails (6.6e-4), 1% of the pixels off by one level fails (2.0e-3).
- The control: every scene is drawn again with each material's roughness 0.1 toward the middle; each must exceed the threshold. Measured 2.2e-3 (normal-map) to 2.2e-2 (emissive),
  at least 200 x the threshold.

## Taking the references again

`threedog test picture-ruler --update-snapshots` writes `refs/<scene>.png` from the current engine. Do it only when a picture moved on purpose, and look at the new pictures first.
A run writes what it drew and a FLIP heat map per scene to `packages/engine/.threedog/picture-ruler/`.
