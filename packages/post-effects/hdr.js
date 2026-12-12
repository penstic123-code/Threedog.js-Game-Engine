// Bloom as an engine.gfx.post effect (hdr slot). Ambient occlusion is the engine's own default effect (threedog: render/fx/ao.tsl.js).
import { declared, effect } from './about.js';
/** @import { PostEffect } from 'threedog' */

/**
 * bloom()'s strength scale for three's BloomNode (preserves the 0.35 default look).
 */
const BLOOM_NODE_STRENGTH = 3;

/**
 * Bloom (glow around bright pixels), hdr slot. It runs after the auto exposure (order 810, exposure is 800), so `threshold` is a fraction of what the screen shows
 * (about 1 is white) and means the same in a bright field and in a dark room; before exposure the same number would cut at an absolute scene luminance, which
 * lights up every sunlit wall by day and no lamp at night. Ordered before the exposure (or with it off) it reads the scene's own light.
 * @example engine.gfx.post.add(bloom({ strength: 0.35, radius: 0.5, threshold: 0.85 }))
 * @param {{ strength?: number, radius?: number, threshold?: number, enabled?: boolean, order?: number }} [o]
 * @returns {PostEffect}
 */
export const bloom = /* @__PURE__ */ effect(function bloom({ strength = 0.35, radius = 0.5, threshold = 0.85, enabled, order = 810 } = {}) {
  return { ...declared(bloom), name: 'bloom', slot: 'hdr', order, enabled, params: { strength, radius, threshold },
    node: (input, { display, p }) => input.add(display.bloom(input, p.strength.mul(BLOOM_NODE_STRENGTH), p.radius, p.threshold)) };
}, { cost: 'medium', on: 'engine.gfx.post.add(bloom())', recipe: 'recipes/24-post.md "Post effect chain"', limits: 'glows by brightness alone (no per-object choice); reads the light after the auto exposure (order 810), the unexposed scene light when ordered before it', acts: 'glow' });
