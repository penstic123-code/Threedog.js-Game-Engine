// TSL cloud shadow: cloudShadow(worldPos) -> float, the light factor 0-1 under the drifting clouds (render/effects.js uses it for the 'clouds' patch).
// worldPos is a world-space position (usually positionWorld in TSL); returns a 0-1 light factor, 1 = not under a cloud. Multiply it into direct light (lighting slot).
import { Fn, float, vec4, smoothstep, mx_noise_float } from 'three/tsl';
import { engineNodes } from './uniforms.tsl.js';
import { CLOUD } from '../fxNumbers.js';

/** @template {string} T @typedef {import('three/webgpu').Node<T>} N */

/**
 * The cloud shadow's shape with every input an argument (no uniform read inside): the one definition of the factor. cloudShadow below feeds it the
 * engine's uniforms; native ray hit shading (packages/native/src/rtNodes.js) compiles this same function into its HLSL and feeds it the same uniforms,
 * so a surface seen in a ray reflection, or lighting a wall by bounce, is under the same cloud as on screen.
 * worldPos: world position; drift: (uCloudShadowPhase.xy, uCloudShadowScale, uWeatherCloud); dark: uCloudShadow. Returns 1 - cover * dark.
 * @internal
 */
export const cloudFactor = Fn(/** @param {[N<'vec3'>, N<'vec4'>, N<'float'>]} a */ ([worldPos, drift, dark]) => {
  const p = worldPos.xz.mul(drift.z).add(drift.xy);
  const n = mx_noise_float(p, 1, 0.5).mul(CLOUD.weight).add(mx_noise_float(p.mul(CLOUD.octave), 1, 0.5).mul(CLOUD.weight2));
  const c = smoothstep(float(1).sub(drift.w), float(1).sub(drift.w).add(CLOUD.edge), n);
  return float(1).sub(c.mul(dark));
});

/** Light factor 0-1 under the engine's drifting clouds (uWeatherCloud cover, uCloudShadow darkest, uCloudShadowScale, uCloudShadowSpeed) */
export const cloudShadow = Fn(/** @param {[N<'vec3'>]} a @param {any} builder */ ([worldPos], builder) => {
  const u = engineNodes(builder, 'cloudShadow');
  return cloudFactor(worldPos, vec4(u.uCloudShadowPhase, u.uCloudShadowScale, u.uWeatherCloud), u.uCloudShadow);
});
