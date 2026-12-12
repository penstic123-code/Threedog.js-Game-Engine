# @threedog/post-effects

Optional post effects for [threedog](https://www.npmjs.com/package/threedog): `bloom`, `ao` (ambient occlusion), `outline`, `dof` (depth of field) on the HDR side, and `lut` (color grade; `paletteLut` makes its LUT from a fixed palette), `grain`, `vignette` fused into one fullscreen LDR pass. Import only what you use; the engine itself ships no effects.

```sh
npm install @threedog/post-effects
```

This describes 3.x: `npm install @threedog/post-effects` (games made in the [repository](https://github.com/penstic123-code/Threedog.js-Game-Engine) already have it).

Each effect is one value for the engine's WebGPURenderer. It goes in the way every post effect does, `engine.gfx.post.add`:

```js
import { bloom, vignette } from '@threedog/post-effects';

engine.gfx.post.add(bloom({ strength: 0.6 }));            // game code
engine.gfx.post.add(vignette());
```

An added effect is on unless it says `enabled: false`. An effect with `levels` (lower values of its own params) gets a precision point `gfx.<name>`: the low preset runs `ao` at half the resolution, so a weak device draws the same picture at lower precision; an effect is never dropped by a preset. `engine.gfx.post.add` returns a handle; on / off and tuning go through it: `glow.enabled = false`, `engine.gfx.post.get('ao').set({ radius: 0.6 })`.

`reflections` and `temporalAA` plug three's own addon nodes into the chain. They come from the same entry; a game that does not import one does not bundle it.

Docs ship with the engine: `node_modules/threedog/docs/recipes/21-picture-code.md` (post-effect chain, order, depth readers) and `docs/AI.md`.

Peer dependencies: `threedog` and `three` (the same copy the game uses). MIT license.

Auto exposure is not here: it is the engine's own (`autoExposure` from `threedog/tsl`), on in every post chain by default (recipe 23, "Exposure and the tone curve").
