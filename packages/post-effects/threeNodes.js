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
import { reprojectedBeauty } from 'three/addons/tsl/display/ReprojectedBeautyNode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { motionBlur as threeMotionBlur } from 'three/addons/tsl/display/MotionBlur.js';
import { declared, effect } from './about.js';
import { codedError } from 'threedog/error-hints';
/** @import { PostEffect } from 'threedog' */

/** Default reach and depth tolerance of the reflections as shares of the camera's far plane: 5 m and 0.1 m at far 1000 */
const MAX_DISTANCE_OF_FAR = 0.005, THICKNESS_OF_FAR = 0.0001;

/**
 * Screen-space reflections for opaque metallic surfaces. Three reprojects the previous beauty
 * using current depth and motion, then mixes hits into the material's indirect specular light.
 * Missing history and off-screen hits retain the material's own environment response.
 * The guides require a separate geometry pass. No beauty-pass MRT is required.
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
  // During a rebuild both graphs live until commit. Dispose either one without clearing the survivor.
  const live = new Set();
  return { ...declared(reflections), name, slot: 'hdr', order, enabled,
    params: { intensity, maxDistance, thickness, quality, resolutionScale, blurQuality, binaryRefine },
    // the low level (gfx.reflections): both change in place (no recompile), and the roughness blur hides most of a quarter-size target
    levels: { low: { quality: 0.25, resolutionScale: 0.25 } },
    node(input, { tsl, p, params, scenePass, scene, camera, display }) {
      // Guides must precede lighting. Reading the beauty pass's own MRT here would form a cycle.
      const guides = display.pass(scene, camera, { samples: 0 });
      guides.transparent = false;
      guides.setMRT(tsl.mrt({
        output: tsl.vec4(tsl.normalView, tsl.metalness),
        velocity: tsl.vec4(tsl.velocity, tsl.velocityViewZ, tsl.roughness)
      }));
      const normal = guides.getTextureNode(), motion = guides.getTextureNode('velocity');
      // PassNode disposes the active target. Its ping-pong partner is detached at teardown.
      const previous = guides.getPreviousTextureNode('depth');
      // Both remain DepthTextures. Mark them as individually owned so disposal also
      // reaches the one detached by the last history swap.
      guides.getTexture('depth').isRenderTargetTexture = previous.value.isRenderTargetTexture = false;
      display.own({ dispose: () => previous.value.dispose() });
      const history = reprojectedBeauty(scenePass, guides);
      const node = display.own(ssr(history, guides.getTextureNode('depth'), normal,
        { metalnessNode: normal.w, roughnessNode: motion.sample(tsl.screenUV).w, binaryRefine: params.binaryRefine, camera }));
      live.add(node);
      display.own({ dispose() { live.delete(node); } });
      // not given: a share of the camera's far plane (the scene's size), read each frame, so a camera with another far gets matching reach and depth tolerance
      const ofFar = share => tsl.uniform(0).onRenderUpdate(() => camera.far * share);
      Object.assign(node, { intensity: p.intensity, maxDistance: p.maxDistance ?? ofFar(MAX_DISTANCE_OF_FAR), thickness: p.thickness ?? ofFar(THICKNESS_OF_FAR), quality: p.quality, blurQuality: params.blurQuality });
      // three reads resolutionScale as a number at each frame's resize: it reads and writes the live uniform, so set() needs no rebuild and setup's s.resolutionScale = x holds
      Object.defineProperty(node, 'resolutionScale', { get: () => p.resolutionScale.value, set(v) { p.resolutionScale.value = v; } });
      setup?.(node);
      // This node is evaluated on the mesh. Its UVs and the roughness lookup
      // must both be screen coordinates, including on meshes without an uv attribute.
      const hit = node.getTextureNode().sample(tsl.screenUV);
      // Three scales the hit RGB, but keeps its alpha. At zero strength the
      // environment must be fully visible again, even under a black reflection.
      display.indirectSpecular(tsl.vec4(hit.rgb, hit.a.mul(tsl.clamp(p.intensity, 0, 1))), guides);
      return input;
    },
    facts: () => {
      const node = [...live].at(-1);
      return node ? { surfaces: 'opaque, metalness above 0; material BRDF', target: node._resolution.value.toArray() } : null;
    } };
}, { cost: 'high', on: "engine.gfx.post.add(reflections())", recipe: 'recipes/23-lighting.md "Reflections"', limits: 'screen space: what is off screen is not reflected; missing history falls back to environment, extra guide pass' });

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
    node: (input, { scenePass, buffer, camera, display }) => {
      const beauty = display.texture(input), depth = scenePass.getTextureNode('depth'), vel = buffer('velocity') ?? scenePass.getTextureNode('velocity');
      // TAAU reads its input size from textureSize(beauty): only a render target or the scene pass's own texture has the render resolution
      if (!beauty.isRTTNode && !beauty.isPassTextureNode) throw codedError('post-effect', `post effect '${name}': TAAU needs its input as a render target or the scene pass's texture, got ${beauty.type ?? typeof beauty}`);
      return display.taau(beauty, depth, vel, camera);
    } };
}, { cost: 'medium', on: "engine.gfx.post.add(temporalAA())", recipe: 'recipes/23-lighting.md "Temporal antialiasing"', limits: 'smears fast motion a little; replaces MSAA while on; its input must be a render target or the scene pass texture (what the chain hands it; a plain texture node of your own in front of it is refused by name)', acts: 'antialias' });

/**
 * Optional screen-space velocity motion blur (three's MotionBlur node, hdr slot). Disabled by default so adding it allocates no velocity buffer and incurs no cost until enabled.
 * Converts NDC velocity to UV space, scales by live intensity, and clamps magnitude safely to maxBlur.
 * @param {{ intensity?: number, samples?: number, maxBlur?: number, enabled?: boolean, order?: number, name?: string }} [o]
 *   intensity: blur length multiplier (live uniform); samples: tap count along the velocity vector (rebuilds chain on change); maxBlur: maximum UV blur magnitude (live uniform).
 * @returns {PostEffect}
 */
export const motionBlur = /* @__PURE__ */ effect(function motionBlur({ intensity = 0.5, samples = 8, maxBlur = 0.04, enabled = false, order = 850, name = 'motionBlur' } = {}) {
  return { ...declared(motionBlur), name, slot: 'hdr', order, enabled, needsBuffers: ['velocity'],
    params: { intensity, samples, maxBlur },
    node(input, { tsl, p, params, buffer, display }) {
      if (!Number.isInteger(params.samples) || params.samples < 1) throw new RangeError('motionBlur: samples must be a positive integer');
      // Match TAAUNode's NDC-to-UV velocity convention; guard against zero length so division never yields NaN.
      const rawVel = buffer('velocity').xy.mul(tsl.vec2(0.5, -0.5)).mul(p.intensity);
      const len = rawVel.length();
      const safeLen = len.max(1e-6);
      const clampedVel = rawVel.mul(tsl.min(len, p.maxBlur).div(safeLen));
      const mb = threeMotionBlur(display.texture(input), clampedVel, tsl.int(params.samples));
      return tsl.vec4(mb.rgb, input.a);
    } };
}, { cost: 'medium', on: "engine.gfx.post.add(motionBlur({ enabled: true }))", recipe: 'recipes/24-post.md "Post effect chain"', limits: 'screen-space velocity blur only; disabled by default so it adds no velocity buffer or cost until enabled' });
