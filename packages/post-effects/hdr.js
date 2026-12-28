// Bloom as an engine.gfx.post effect (hdr slot). Ambient occlusion is the engine's own default effect (threedog: render/fx/ao.tsl.js).
import { declared, effect } from './about.js';
/** @import { PostEffect } from 'threedog' */

/**
 * bloom()'s strength scale for three's BloomNode.
 * BloomNode already sums 5 mip levels (weights 1.0 + 0.8 + 0.6 + 0.4 + 0.2 = 3.0), so 1.0 keeps
 * strength directly proportional and energy-balanced with soft-knee excess extraction.
 */
const BLOOM_NODE_STRENGTH = 1;

/**
 * Bloom (glow around bright pixels), hdr slot. It runs after the auto exposure (order 810, exposure is 800), so `threshold` is a fraction of what the screen shows
 * (about 1 is white) and means the same in a bright field and in a dark room; before exposure the same number would cut at an absolute scene luminance, which
 * lights up every sunlit wall by day and no lamp at night. Ordered before the exposure (or with it off) it reads the scene's own light.
 * Uses soft-knee excess extraction (`max(0, luma - threshold)` with smooth knee and gentle firefly compression) so pixels just over threshold
 * roll in smoothly instead of jumping discontinuously and bright emissives stay localized.
 * Defaults (`threshold: 1.05, strength: 0.22, radius: 0.45`) keep sunlit white walls clean while lanterns and specular highlights glow naturally.
 * @example engine.gfx.post.add(bloom({ strength: 0.22, radius: 0.45, threshold: 1.05 }))
 * @param {{ strength?: number, radius?: number, threshold?: number, enabled?: boolean, order?: number }} [o]
 * @returns {PostEffect}
 */
export const bloom = /* @__PURE__ */ effect(function bloom({ strength = 0.22, radius = 0.45, threshold = 1.05, enabled, order = 810 } = {}) {
  return { ...declared(bloom), name: 'bloom', slot: 'hdr', order, enabled, params: { strength, radius, threshold },
    node: (input, { display, p, tsl }) => {
      const bn = display.bloom(input, p.strength.mul(BLOOM_NODE_STRENGTH), p.radius, p.threshold);
      if (tsl?.Fn && tsl?.luminance) {
        bn.highPassFn = tsl.Fn(({ input: col, threshold: th }) => {
          const luma = tsl.luminance(col.rgb);
          const knee = tsl.max(th.mul(0.5), tsl.float(0.15));
          const soft = tsl.clamp(luma.sub(th).add(knee), tsl.float(0), knee.mul(2.0));
          const softContrib = soft.mul(soft).div(knee.mul(4.0).add(1e-5));
          const excess = tsl.max(luma.sub(th), softContrib);
          const weight = excess.div(tsl.max(luma, tsl.float(1e-5)));
          const extracted = col.rgb.mul(weight);
          const eLuma = tsl.luminance(extracted);
          const compressed = extracted.mul(eLuma.div(eLuma.mul(0.15).add(1.0)).div(tsl.max(eLuma, tsl.float(1e-5))));
          return tsl.vec4(compressed, 1.0);
        });
      }
      return input.add(bn);
    } };
}, { cost: 'medium', on: 'engine.gfx.post.add(bloom())', recipe: 'recipes/24-post.md "Post effect chain"', limits: 'glows by brightness alone (no per-object choice); reads the light after the auto exposure (order 810), the unexposed scene light when ordered before it', acts: 'glow' });
