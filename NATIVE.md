[Threedog.js](README.md)　/　English · [中文](NATIVE.zh-CN.md)　/　[Build and run](#render-your-first-frame) · [Technical guide](packages/native/README.md)

# Threedog Native

Write scenes in JavaScript with three.js and run them on Windows with Node.js and Direct3D 12. Open an interactive window or render a fixed camera from the command line to compare materials and lighting.

![Floor-to-ceiling glass and a timber deck beside a villa pool](docs/brand/native/villa.jpg)

**Poolside villa** · Look for reflections across the glass facade and ripples over the pool tiles. The [Lucent viewer](packages/native/examples/lucent-view/main.js) rendered the external villa model from the `pool_exterior` camera.

## Afternoon classroom

![Sunlight falls across wooden desks and books facing a chalkboard with geometry diagrams](docs/brand/native/classroom.jpg)

From the back row, follow the bands of light across the desks and the warm bounce on the ceiling. The [classroom scene](packages/native/scene/classroom.js) uses only three.js geometry and needs no external models.

| Ray tracing off · DLSS | Ray tracing on · DLSS Ray Reconstruction |
| --- | --- |
| ![Rasterized classroom](docs/brand/native/classroom-raster.jpg) | ![Ray-traced classroom](docs/brand/native/classroom.jpg) |

Both images use the same camera, sun and High preset. An RTX 5060 Laptop GPU rendered 48 frames at an output resolution of 1600 × 900. Each path meters exposure independently and uses a different reconstruction mode. Compare the desk shadows near the windows and the color of the ceiling.

## Sunlit bedroom

![Window shadows across a bed beside a writing desk and a standing mirror](docs/brand/native/bedroom.jpg)

The [bedroom scene](packages/native/scene/bedroom.js) loads a furnished interior with GLTFLoader. Follow the change in light from the desk by the window to the bed and the shaded wall. To reproduce this view, point `THREEDOG_BEDROOM` at `nc_bedroom_day.glb`. The bedroom and villa models are external assets.

## Miniature landscape · 雾湾王冠

![A rider at the castle gate with wheat fields, guards and campfires at dusk](docs/brand/native/miniature.jpg)

In this development build of 雾湾王冠, long shadows show the height of trees and towers from above. Campfires mark the crossroads. The game lives outside the engine repository.

## Render your first frame

On Windows, install the Visual Studio Desktop development with C++ workload, Windows SDK, CMake and Node.js 22. Run these commands in PowerShell. The first build downloads dependencies covered by the [third-party notices](packages/native/THIRD_PARTY_NOTICES.md).

```powershell
git clone https://github.com/penstic123-code/Threedog.js-Game-Engine.git
cd Threedog.js-Game-Engine
git submodule update --init packages/native/thirdparty/nvrhi
cd packages/native
npm run build
node bin/shot.mjs classroom out/classroom.png --quality high --frames 48
node bin/shot.mjs classroom out/raster.png --quality high --frames 48 --no-rt-quality
```

Find both images in `packages/native/out`. Available quality settings depend on the GPU and driver. Interactive windows use DirectComposition for WebView2 overlays by default. See the [Native guide in Chinese](packages/native/README.md) for build options, DLSS Frame Generation and UI composition.
