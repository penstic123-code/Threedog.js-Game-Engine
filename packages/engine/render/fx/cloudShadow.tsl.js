// TSL cloud shadow: cloudShadow(worldPos) -> float, the light factor 0-1 under the drifting clouds (render/effects.js uses it for the 'clouds' patch).
// worldPos is a world-space position (usually positionWorld in TSL); returns a 0-1 light factor, 1 = not under a cloud. Multiply it into direct light (lighting slot).
import { Fn, float, smoothstep, mx_noise_float } from 'three/tsl';
import { engineNodes } from './uniforms.tsl.js';
import { CLOUD } from '../fxNumbers.js';

/** Light factor 0-1 under the engine's drifting clouds (uWeatherCloud cover, uCloudShadow darkest, uCloudShadowScale, uCloudShadowSpeed) */
export const cloudShadow = Fn(([worldPos], builder) => {
  const u = engineNodes(builder, 'cloudShadow');
  const p = worldPos.xz.mul(u.uCloudShadowScale).add(u.uCloudShadowPhase);
  const n = mx_noise_float(p, 1, 0.5).mul(CLOUD.weight).add(mx_noise_float(p.mul(CLOUD.octave), 1, 0.5).mul(CLOUD.weight2));
  const c = smoothstep(float(1).sub(u.uWeatherCloud), float(1).sub(u.uWeatherCloud).add(CLOUD.edge), n);
  return float(1).sub(c.mul(u.uCloudShadow));
});
