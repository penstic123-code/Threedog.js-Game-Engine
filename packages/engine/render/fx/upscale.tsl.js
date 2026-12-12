// The 'upscale' effect: puts a scene drawn below the drawing buffer (core/scene/pixelRatio.js splits the ratio into buffer x scene scale s) back at the buffer's
// size, in the engine's resolve slot: after fxaa (FSR1 wants an antialiased, tone-mapped input), before the ldr slot (grain, vignette and grading run at the
// display size). The engine holds it while s is 1 (PostFX._held): EASU at 1:1 is not the identity, so a whole-ratio picture never carries it. Whether it runs is the
// player's upscaler row (render.upscaler 'off'): the ratio is not split and the browser stretches a small buffer instead.
// easu: three's FSR1Node, EASU (an edge-directed Lanczos2 from 12 taps) then RCAS. taau: a temporal antialias effect already upscaled at its own stage
// (TAAUNode, packages/post-effects temporalAA), so only RCAS runs here (three's SharpenNode).
// display.fsr1 makes the input a texture first, drawn at s in the render-resolution part of the chain (render/fx/postWebGPU.tsl.js displayFor): three's own wrap would be the
// drawing buffer's size, and EASU would then upsample a picture already stretched.
// Sharpness 0.2 is AMD's recommended RCAS value and three's default, the same on every preset.
// Nodes: three's FSR1Node and SharpenNode (examples/jsm/tsl/display), ports of AMD FidelityFX Super Resolution 1 (MIT, https://gpuopen.com/fidelityfx-superresolution/).
/** @import { PostEffect } from '../PostFX.js' */

/** @returns {PostEffect} */
export function upscaleEffect() {
  return { about: upscaleEffect.about, name: 'upscale', slot: 'resolve', order: 1,
    node: (input, { display, upscaled }) => (upscaled === 'taau' ? display.sharpen(input, 0.2) : display.fsr1(input, 0.2)) };
}

upscaleEffect.about = { cost: 'low', on: "engine.gfx.post.get('upscale') (the engine runs it while the render scale is below 1; the player's upscaler row, render.upscaler, turns it off)", recipe: 'recipes/24-post.md "Post effect chain"', limits: 'restores edges and contrast from the pixels the scene drew; it cannot bring back detail too small for them' };
