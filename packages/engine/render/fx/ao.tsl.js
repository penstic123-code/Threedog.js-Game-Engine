// The engine's ambient occlusion: added to every engine's post chain by default (the PostFX constructor), at every tier. Why in the engine: the default
// indirect light is three's standard path (sky environment, sun shadows, GTAO; recipes/23 "Indirect light by default"), and the core cannot import a package
// that depends on it. The setup itself is render/aoCore.js, shared with 3dog.native.
/** @import { PostEffect } from '../PostFX.js' */

/**
 * Ambient occlusion (soft contact shadows in corners), hdr slot. radius: how far a surface looks for occluders, in world units; intensity: 0 = none, 1 = full.
 * radius defaults to 1 m (scene units are metres): three's GTAONode default 0.25 is unitless, and at 0.25 m a floor point 2 cm from a wall kept 0.78 of
 * its indirect light (measured, 800x600) where the cosine-weighted share of sky a 90 degree crease leaves is 0.5; at 1 m GTAO gives 0.50 there and
 * fades to none about 0.6 m out, so room-scale corners darken. GTAO's samples are spread over the projected radius, so its cost does not grow with it.
 * It darkens only the indirect light (sky, environment, probes): the scene is drawn with three's AO context, so direct sun and lamps keep their full strength
 * in a crease, as occlusion physically works. The effect's own node is the picture unchanged; the occlusion happens inside the scene render. Order 20 keeps it
 * first in the hdr slot. On by default: createEngine({ ao: false }) starts without it, engine.gfx.post.get('ao').enabled = false (or .remove()) turns it off.
 * @example engine.gfx.post.get('ao').set({ radius: 0.5 })
 * @param {{ radius?: number, intensity?: number, resolutionScale?: number, enabled?: boolean, order?: number }} [o]
 * @returns {PostEffect}
 */
export function ao({ radius = 1, intensity = 1, resolutionScale = 1, enabled, order = 20 } = {}) {
  return { about: ao.about, name: 'ao', slot: 'hdr', order, enabled, params: { radius, intensity, resolutionScale },
    // its precision levels (gfx.ao): fewer pixels, low a quarter of them. The sample count stays (16 on every level): 8 of GTAO's 16 gave a fifth of
    // the darkening, a different picture, not a coarser one
    levels: { low: { resolutionScale: 0.5 }, medium: { resolutionScale: 0.75 }, high: null },
    node: (input, { display, p }) => {
      const a = display.indirectAO(p.intensity), n = a.gtao;
      n.radius = p.radius;
      // GTAO's size: the effect's precision (gfx.ao, a live uniform) times the render scale s (aoCore's setScale, following post.sceneScale). s stays out of
      // p.resolutionScale: that value is the player's and the preset's, s is the render resolution's
      Object.defineProperty(n, 'resolutionScale', { get: () => p.resolutionScale.value * a.scale, set(v) { p.resolutionScale.value = v; } });
      return input;
    } };
}

ao.about = { cost: 'high', on: "engine.gfx.post.get('ao') (on by default; ao() from 'threedog')", recipe: 'recipes/24-post.md "Post effect chain"', limits: 'screen space: nothing off screen or hidden behind darkens, thin edges get a halo; darkens indirect light only, so a corner in full sun stays bright', acts: 'ao' };
