// Cross-style TSL primitives: cel banding, 4x4 Bayer ordered dithering, color quantization, and paper grain.
// Pure three/tsl node math with no engine uniforms and no side effects; orthogonal to renderProfile and identical on WebGPU and WebGL2.
import { Fn, vec2, vec3, float, int, floor, mod, abs, min, max, clamp, mix, smoothstep } from 'three/tsl';
import { detailNoise } from './detail.tsl.js';

/** @template {string} T @typedef {import('three/webgpu').Node<T>} N */

/**
 * float toonBand(float value, float steps, float softness): quantizes a 0-1 scalar into `steps` cel bands.
 * softness (0-0.49) softens transitions between steps; steps <= 1 returns 0 safely without division by zero.
 */
export const toonBand = Fn(/** @param {[N<'float'>, N<'float'>, N<'float'>]} a */ ([value, steps, softness]) => {
  const s = max(float(steps), 1);
  const t = clamp(float(value), 0, 1).mul(s);
  const base = floor(t);
  const w = clamp(float(softness), 0, 0.49);
  const edge = smoothstep(float(1).sub(w), float(1).add(1e-5), t.sub(base));
  return min(base.add(edge), max(s.sub(1), 0)).div(max(s.sub(1), 1));
});

/**
 * float orderedDither(vec2 pixelCoord): pure arithmetic 4x4 Bayer ordered dither offset in [-0.46875, +0.46875] with zero mean.
 * Covers all 16 Bayer thresholds [0..15] without a texture lookup or uniform; pass screenCoordinate.xy.
 */
export const orderedDither = Fn(/** @param {[N<'vec2'>]} a */ ([pixelCoord]) => {
  const p = vec2(pixelCoord);
  const x = floor(mod(p.x, 4));
  const y = floor(mod(p.y, 4));
  const x0 = mod(x, 2);
  const y0 = mod(y, 2);
  const x1 = floor(x.mul(0.5));
  const y1 = floor(y.mul(0.5));
  const b0 = abs(x0.sub(y0));
  const b1 = abs(x1.sub(y1));
  const idx = b0.mul(2).add(y0).mul(4).add(b1.mul(2).add(y1));
  return idx.add(0.5).div(16).sub(0.5);
});

/**
 * vec3 quantizeColor(vec3 col, float levels, float dither): quantizes each RGB channel to `levels` discrete steps in 0-1.
 * Pass dither = 0 for clean posterized steps or orderedDither(screenCoordinate.xy) for Bayer dithering.
 */
export const quantizeColor = Fn(/** @param {[N<'vec3'>, N<'float'>, N<'float'>]} a */ ([col, levels, dither]) => {
  const n = max(float(levels).sub(1), 1);
  const shifted = clamp(vec3(col).add(float(dither).div(n)), 0, 1);
  return floor(shifted.mul(n).add(0.5)).div(n);
});

/**
 * vec3 paperGrain(vec3 col, vec2 p, float strength, float scale): modulates a color with procedural paper grain from detailNoise.
 * strength (0-1) blends between the original color (0 = exact passthrough) and paper-modulated color; no uniforms.
 */
export const paperGrain = Fn(/** @param {[N<'vec3'>, N<'vec2'>, N<'float'>, N<'float'>]} a */ ([col, p, strength, scale]) => {
  const base = vec3(col);
  const grain = detailNoise(vec2(p).mul(float(scale)), int(1), float(2)).rgb.mul(2);
  return mix(base, base.mul(grain), clamp(float(strength), 0, 1));
});
