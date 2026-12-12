// The 'fxaa' antialias method: FXAA (three's FXAANode) in the engine's resolve slot, on tone-mapped colour before the upscale and the ldr slot. MSAA multiplies
// the scene pass's targets, which a weak GPU cannot afford; FXAA reads the picture once. Before the upscale because FSR1 wants an antialiased input, before
// ldr so the game's grain is not smoothed away. PostFX switches it by the method (shared point post.antialias, PostFX._syncAA); it belongs to the settings
// antialias row, not a row of its own. display.fxaa makes the input a texture at the scene's size, not the
// drawing buffer's (render/fx/postWebGPU.tsl.js displayFor).
/** @import { PostEffect } from '../PostFX.js' */

/** @returns {PostEffect} */
export function fxaaEffect() {
  return { about: fxaaEffect.about, name: 'fxaa', slot: 'resolve', order: 0, enabled: false, node: (input, { display }) => display.fxaa(input) };
}

fxaaEffect.about = { cost: 'low', on: "engine.gfx.post.get('fxaa') (the engine switches it: on under tier 'low' while antialias is on)", recipe: 'recipes/24-post.md "Post effect chain"', limits: 'blurs fine text and one-pixel lines a little; no sub-pixel detail MSAA would keep' };
