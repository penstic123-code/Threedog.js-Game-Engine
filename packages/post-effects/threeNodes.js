// post effects that plug three's own addon nodes (ssr, taau) into engine.gfx.post.
//   import { reflections, temporalAA } from '@threedog/post-effects';
//   engine.gfx.post.add(reflections()); engine.gfx.post.add(temporalAA());
// Re-exported by the main entry. Each effect is built with /* @__PURE__ */ effect(...), so a game that does not use one does not bundle its addon node.
// Everything here is plain three.js plugged into engine.gfx.post: reflections hands three's node back through setup(), so its settings stay the game's.
// Default order in the hdr slot, low first, one scale with the main entry: reflections 3 (it reflects the scene's lit color,
// and dof, ao and bloom then treat a reflection as part of the scene: a reflected lamp blooms), dof 5, outline 10, ao 20, bloom 30,
// the engine's own autoExposure sits at 800 (after all that adds light: where toneMappingExposure acts), temporalAA 900 (last: it clears the dots of everything before it).
// Levels as in index.js: reflections declares a low level (fewer steps, a smaller target), so presets, the settings menu and auto quality lower it
// instead of leaving it out; temporalAA is the 'taa' antialias method (about.acts 'antialias': the settings antialias row offers it while it is added).
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { declared, effect } from './about.js';
import { codedError } from 'threedog/error-hints';
/** @import { PostEffect } from 'threedog' */

/** Default reach and depth tolerance of the reflections as shares of the camera's far plane: 5 m and 0.1 m at far 1000 */
const MAX_DISTANCE_OF_FAR = 0.005, THICKNESS_OF_FAR = 0.0001;

/**
 * Screen-space reflections (three's SSRNode, mirror mode: one ray per pixel, blurred by roughness), added to the scene color in the hdr slot. Its low level halves the steps and the target.
 * A surface reflects in proportion to its metalness, and one at metalness 0 is skipped (three's early-out): a wet or polished stone floor wants a small metalness.
 * Why reflectNonMetals is not offered: in this mode three weights the ray by metalness, so the flag only spends the rays on surfaces that then add black.
 * It reflects only what is on screen: things behind the camera or off the edge fade out, and the environment map stays the reflection there.
 * Known limit, double counting: where a ray hits, three's lighting has already added the environment's specular to that pixel, and the reflection comes on top of it.
 * three keeps that term inside each material's lighting, never in a buffer, so a post effect cannot take it out; doing it in the lighting would recompile every lit material
 * of the game when the effect is added. Tune by eye: in a closed place lower the reflective materials' envMapIntensity, under open sky lower intensity.
 * @param {{ intensity?: number, maxDistance?: number, thickness?: number, quality?: number, resolutionScale?: number, blurQuality?: number, binaryRefine?: boolean,
 *   setup?: (ssr: any) => void, order?: number, enabled?: boolean, name?: string }} [o]
 *   intensity: how strong; maxDistance: world units, how far a reflected thing may stand from the surface (it fades toward there); thickness: how deep a thing on screen counts
 *   as solid behind its front (maxDistance and thickness not given: 0.5% and 0.01% of the camera's far, so they follow it); quality: 0 to 1, steps per ray (up to 64); resolutionScale: size of the reflection target against the screen. These change in place.
 *   resolutionScale defaults to 0.5: a screen-filling mirror cost +12.5 ms at 1080p at 1 and +2.9 ms at 0.5 on an integrated GPU (docs/testing/perf.md 6b), and the roughness blur hides
 *   the half size; a sharp mirror sets 1. Cost follows the pixel count (pixel ratio too) and grows with maxDistance.
 *   Built into the shader, so set() of them rebuilds the chain: blurQuality (kernel of the roughness blur), binaryRefine (sharper contact where a thing meets the mirror).
 *   setup(ssr): gets three's SSRNode each time the chain builds it.
 * @returns {PostEffect}
 */
export const reflections = /* @__PURE__ */ effect(function reflections({ intensity = 1, maxDistance, thickness, quality = 0.5, resolutionScale = 0.5, blurQuality = 2, binaryRefine = false,
  setup, order = 3, enabled, name = 'reflections' } = {}) {
  /** @type {any} */ let node = null;
  return { ...declared(reflections), name, slot: 'hdr', order, enabled, needsBuffers: ['normal', 'metalRough'],
    params: { intensity, maxDistance, thickness, quality, resolutionScale, blurQuality, binaryRefine },
    // the low level (gfx.reflections): both change in place (no recompile), and the roughness blur hides most of a quarter-size target
    levels: { low: { quality: 0.25, resolutionScale: 0.25 } },
    node(input, { tsl, p, params, scenePass, buffer, camera, display }) {
      const mr = buffer('metalRough');   // not scenePass.getTextureNode: with temporalAA on it shares velocity's target
      // the build-time two are read as plain values here, so set() of them rebuilds the chain; the rest are the engine's uniforms, written in place
      node = display.own(ssr(display.texture(input), scenePass.getTextureNode('depth'), scenePass.getTextureNode('normal'),
        { metalnessNode: mr.x, roughnessNode: mr.y, binaryRefine: params.binaryRefine, camera }));
      display.own({ dispose() { node = null; } });
      // not given: a share of the camera's far plane (the scene's size), read each frame, so a camera with another far gets matching reach and depth tolerance
      const ofFar = share => tsl.uniform(0).onRenderUpdate(() => camera.far * share);
      Object.assign(node, { intensity: p.intensity, maxDistance: p.maxDistance ?? ofFar(MAX_DISTANCE_OF_FAR), thickness: p.thickness ?? ofFar(THICKNESS_OF_FAR), quality: p.quality, blurQuality: params.blurQuality });
      // three reads resolutionScale as a number at each frame's resize: it reads and writes the live uniform, so set() needs no rebuild and setup's s.resolutionScale = x holds
      Object.defineProperty(node, 'resolutionScale', { get: () => p.resolutionScale.value, set(v) { p.resolutionScale.value = v; } });
      setup?.(node);
      // the result is premultiplied (already weighted by metalness, distance and angle): it adds
      return tsl.vec4(input.rgb.add(node.getTextureNode().rgb), input.a);
    },
    facts: () => (node ? { surfaces: 'metalness above 0, in proportion', target: node._resolution.value.toArray() } : null) };
}, { cost: 'high', on: "engine.gfx.post.add(reflections())", recipe: 'recipes/23-lighting.md "Reflections"', limits: 'screen space: what is off screen is not reflected; it adds on top of the environment map' });

/**
 * Temporal antialiasing (three's TAAUNode): averages jittered frames, so it also clears the dots of every stochastic effect before it.
 * It is the one algorithm at every render scale: the scene drawn at the buffer size (scale 1) is TAAU at 1:1, and below it the same node also upscales to the buffer.
 * Runs last in the hdr slot. It replaces MSAA while it is on. Moving things can trail; judge it in motion.
 * @param {{ order?: number, enabled?: boolean, name?: string }} [o]
 * @returns {PostEffect}
 */
export const temporalAA = /* @__PURE__ */ effect(function temporalAA({ order = 900, enabled, name = 'temporalAA' } = {}) {
  return { ...declared(temporalAA), name, slot: 'hdr', order, enabled, needsBuffers: ['velocity'],
    // display.texture: taau() would wrap a non-texture input (any effect before it) in a render target of its own that its dispose() leaves behind, two textures per chain rebuild
    // TAAUNode jitters by input pixels and keeps its history at the output size; at scale 1 that is the same size as the input, below 1 it is also the upscaler (ctx.upscaled 'taau')
    node: (input, { scenePass, camera, display }) => {
      const beauty = display.texture(input), depth = scenePass.getTextureNode('depth'), vel = scenePass.getTextureNode('velocity');
      // TAAU reads its input size from textureSize(beauty): only a render target or the scene pass's own texture has the render resolution
      if (!beauty.isRTTNode && !beauty.isPassTextureNode) throw codedError('post-effect', `post effect '${name}': TAAU needs its input as a render target or the scene pass's texture, got ${beauty.type ?? typeof beauty}`);
      return display.taau(beauty, depth, vel, camera);
    } };
}, { cost: 'medium', on: "engine.gfx.post.add(temporalAA())", recipe: 'recipes/23-lighting.md "Temporal antialiasing"', limits: 'smears fast motion a little; replaces MSAA while on; its input must be a render target or the scene pass texture (what the chain hands it; a plain texture node of your own in front of it is refused by name)', acts: 'antialias' });
