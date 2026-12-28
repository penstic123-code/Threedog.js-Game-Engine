// @threedog/post-effects: optional post effects. The engine ships none (it owns no look); a style or a game adds the ones it wants, the one
// way every post effect gets in (engine.gfx.post.add). Each effect is a TSL node plus its params:
//   import { vignette, grain } from '@threedog/post-effects';
//   engine.gfx.post.add(vignette());                       // game code
// Styles bring bloom / outline as their own files; they all import from here, never from each other.
// reflections and temporalAA (three's own addon nodes) are re-exported from threeNodes.js; unused ones are tree-shaken.
// hdr slot (linear, before tone mapping): bloom, outline, dof (ambient occlusion is the engine's own default effect). ldr slot (display sRGB, after it): lut, paletteLut through lut, grain, vignette.
// lut / grain / vignette are plain node() effects: three compiles neighbouring ones into one fullscreen pass.
// Added = on: an effect given to engine.gfx.post.add is on unless it says enabled: false (added off for the game to switch on later with
// handle.enabled = true); the engine's rule for every effect, so adding one never silently does nothing. Quality rule, the same as at levels in the engine's render/PostFX.js:
// an effect declares its own precision levels (levels: { low: { ... } }, lower values of its params) and the engine defines its point 'gfx.<name>', which presets,
// the settings menu and auto quality move; no effect is left out on a weaker device, it runs at a lower level. Every effect also gets its own on / off row.
import * as THREE from 'three/webgpu';
import { codedError } from 'threedog/error-hints';
import { declared, effect } from './about.js';
export { dof } from './dof.js';
export { bloom } from './hdr.js';
export { outline, OUTLINE_OFF_LAYER } from './outline.js';
export { reflections, temporalAA, motionBlur } from './threeNodes.js';
/** @import { PostEffect } from 'threedog' */
// luminance weights: Rec. 709 for lut's saturation, Rec. 601 for grain's fade on bright pixels (the engine's own are in render/fxNumbers.js, which is not public)
const LUMA = [0.2126, 0.7152, 0.0722], LUMA_601 = [0.299, 0.587, 0.114];

/**
 * Color grading (ldr slot): contrast, saturation, warm/cool shift and an optional 3D LUT, in one node.
 * It reads the picture after tone mapping and the output encoding (display sRGB, 0..1), so a LUT is one made on a finished display image, and
 * nothing here tone-maps again; for a grade on linear light before the tone curve, write an hdr effect of your own.
 * @example
 * import { createLut3DTexture } from '@threedog/shaders/lut';
 * const texture3D = createLut3DTexture(await fetch('/luts/warm.cube').then(r => r.text()));
 * engine.gfx.post.add(lut({ lut: texture3D, amount: 0.8, saturation: 1.1, temperature: 0.2 }))
 * @param {{ lut?: import('three').Data3DTexture | null, amount?: number, contrast?: number, saturation?: number, temperature?: number, enabled?: boolean, order?: number }} [o]
 *   lut: a 3D LUT texture (null = only the numbers below); amount: how much of the LUT result to use (0..1); contrast, saturation: 1 = unchanged;
 *   temperature: -1 cool .. 1 warm
 * @returns {PostEffect}
 */
export const lut = /* @__PURE__ */ effect(function lut({ lut: table = null, amount = 1, contrast = 1, saturation = 1, temperature = 0, enabled, order = 10 } = {}) {   // the texture is bound as table: named lut it would hide this function, which declared(lut) reads
  return { ...declared(lut), name: 'lut', slot: 'ldr', order, enabled, params: { lut: table, amount, contrast, saturation, temperature },
    // the LUT texture is not a live param (changing it rebuilds the chain), so its branch is chosen here
    node: (color, { tsl: T, p, params }) => {
      let c = color.rgb.add(T.vec3(p.temperature.mul(0.06), 0, p.temperature.mul(-0.06)));
      c = T.clamp(c.sub(0.5).mul(p.contrast).add(0.5), 0, 1);
      c = T.mix(T.vec3(T.dot(c, T.vec3(...LUMA))), c, p.saturation);
      if (params.lut) {
        const { image: { width: n }, userData } = params.lut;
        const lo = userData?.lutDomainMin, hi = userData?.lutDomainMax;
        let uvw = c;
        if (lo || hi) {
          const min = lo ?? [0, 0, 0], max = hi ?? [1, 1, 1];
          const span = max.map((v, i) => Math.max(v - min[i], 1e-6));
          uvw = c.sub(T.vec3(...min)).div(T.vec3(...span));
        }
        const coords = T.clamp(uvw, 0, 1).mul((n - 1) / n).add(0.5 / n);
        c = T.mix(c, T.texture3D(params.lut, coords).rgb, p.amount);
      }
      return T.vec4(c, color.a);
    } };
}, { cost: 'low', on: 'engine.gfx.post.add(lut({ lut: texture3D }))', recipe: 'recipes/24-post.md "Post effect chain"', limits: 'grades the finished display image (after tone mapping), not linear light' });

/**
 * A 3D LUT that snaps every color to the nearest of `colors` (nearest in display sRGB), for lut({ lut }): the picture then holds only those colors.
 * Nearest filtering on purpose: a linear lookup would blend neighbors into colors outside the palette. Whatever runs after lut (grain, vignette) moves off it again.
 * @example engine.gfx.post.add(lut({ lut: paletteLut([0x101014, 0x8a8a90, 0xf4f1e8]), saturation: 0 }))
 * @param {import('three').ColorRepresentation[]} colors at least 2
 * @param {number} [size] integer cells per side (2..256); a higher size places the borders between colors more finely
 * @returns {import('three').Data3DTexture}
 */
export function paletteLut(colors, size = 32) {
  if (!Array.isArray(colors) || colors.length < 2) throw codedError('post-effect', 'paletteLut(colors): colors must be an array of at least 2 colors, e.g. [0x101014, 0xf4f1e8]');
  if (!Number.isInteger(size) || size < 2 || size > 256) throw codedError('post-effect', 'paletteLut: size must be an integer from 2 to 256');
  const pal = colors.map(c => new THREE.Color(c).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace));
  const data = new Uint8Array(size ** 3 * 4);
  for (let i = 0, b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++, i += 4) {
    const x = r / (size - 1), y = g / (size - 1), z = b / (size - 1);
    let best = pal[0], bestD = Infinity;
    for (const c of pal) { const d = (c.r - x) ** 2 + (c.g - y) ** 2 + (c.b - z) ** 2; if (d < bestD) { bestD = d; best = c; } }
    data.set([best.r * 255 + 0.5, best.g * 255 + 0.5, best.b * 255 + 0.5, 255], i);
  }
  const t = new THREE.Data3DTexture(data, size, size, size);
  t.format = THREE.RGBAFormat; t.minFilter = t.magFilter = THREE.NearestFilter; t.unpackAlignment = 1; t.needsUpdate = true;
  return t;
}

/**
 * Film grain (ldr slot): per-pixel noise, a little weaker in highlights.
 * @example engine.gfx.post.add(grain({ amount: 0.06 }))
 * @param {{ amount?: number, size?: number, animated?: boolean, enabled?: boolean, order?: number }} [o]
 *   amount: noise strength; size: grain size in device pixels; animated: new noise every frame (24 per second)
 * @returns {PostEffect}
 */
export const grain = /* @__PURE__ */ effect(function grain({ amount = 0.06, size = 1, animated = true, enabled, order = 30 } = {}) {
  return { ...declared(grain), name: 'grain', slot: 'ldr', order, enabled, params: { amount, size, animated },
    node: (color, { tsl: T, p, time }) => {
      const q = T.floor(T.screenUV.mul(T.screenSize).div(T.max(p.size, 1))), frame = T.floor(time.mul(24)).mul(17).mul(p.animated);
      // three's hash() takes one integer seed: the pixel cell and the animation frame folded into it (8192 columns per row)
      const n = T.hash(q.x.toInt().add(q.y.toInt().mul(8192)).add(frame.toInt())).sub(0.5);
      return T.vec4(color.rgb.add(n.mul(p.amount).mul(T.float(1).sub(T.dot(color.rgb, T.vec3(...LUMA_601)).mul(0.5)))), color.a);
    } };
}, { cost: 'low', on: 'engine.gfx.post.add(grain())', recipe: 'recipes/24-post.md "Post effect chain"', limits: 'noise on the screen, not on surfaces: it does not move with the world' });

/**
 * Vignette (ldr slot): darker screen corners.
 * @example engine.gfx.post.add(vignette({ strength: 0.4 }))
 * @param {{ strength?: number, start?: number, enabled?: boolean, order?: number }} [o]
 *   strength: darkness at the corners (0..1); start: distance from the center where darkening begins (0 center .. 1 corner)
 * @returns {PostEffect}
 */
export const vignette = /* @__PURE__ */ effect(function vignette({ strength = 0.35, start = 0.45, enabled, order = 20 } = {}) {
  return { ...declared(vignette), name: 'vignette', slot: 'ldr', order, enabled, params: { strength, start },
    node: (color, { tsl: T, p }) => T.vec4(color.rgb.mul(T.float(1).sub(p.strength.mul(T.smoothstep(p.start.min(1 - 1e-6), 1, T.screenUV.sub(0.5).length().mul(1.4142))))), color.a) };
}, { cost: 'low', on: 'engine.gfx.post.add(vignette())', recipe: 'recipes/24-post.md "Post effect chain"', limits: 'darkens toward the corners of the screen only, no lens shape' });

