// Physical sky radiance helpers for unlit / custom TSL materials (clouds, pollen, glowing windows, particles).
// Hillaire 2020 sky() outputs physical scene radiance (e.g. uSkyHorizon ~ 8.4, sun.intensity ~ 97, auto-exposure ~ 0.076),
// so plain [0, 1] unlit colors look dark gray under auto-exposure. These helpers couple a [0, 1] tint directly to the live
// sky uniforms so custom non-PBR elements stay properly exposed at every hour of the day.
import { Color } from 'three/webgpu';
import { dot, float, max, vec3 } from 'three/tsl';

const LUMA = [0.2126, 0.7152, 0.0722];
const MODE_MULT = { sky: 1.0, sunlit: 1.6, emissive: 2.5 };
const MODE_FLOOR = { sky: 0.25, sunlit: 1.0, emissive: 2.0 };
const _tmpColor = new Color();

function resolveUniforms(source) {
  if (!source) return null;
  if (source.uSkyHorizon) return source;
  if (source.gfx?.uniforms?.uSkyHorizon) return source.gfx.uniforms;
  if (source.engine?.gfx?.uniforms?.uSkyHorizon) return source.engine.gfx.uniforms;
  if (source.uniforms?.uSkyHorizon) return source.uniforms;
  return null;
}

/**
 * Current CPU-side radiance scale factor matching the active physical sky().
 * Useful when setting `material.color.setRGB(...)` or `material.emissiveIntensity` on the CPU.
 * Falls back gracefully to `1.0` when `sky()` is not installed.
 *
 * @param {any} engineOrUniforms engine, engine.gfx.sky, or engine.gfx.uniforms
 * @param {'sunlit' | 'sky' | 'emissive'} [mode='sunlit']
 * @param {number} [boost=1]
 * @returns {number}
 */
export function skyRadianceScale(engineOrUniforms, mode = 'sunlit', boost = 1) {
  const u = resolveUniforms(engineOrUniforms);
  const mult = MODE_MULT[mode] ?? MODE_MULT.sunlit;
  const floor = MODE_FLOOR[mode] ?? MODE_FLOOR.sunlit;
  const h = u?.uSkyHorizon?.value;
  if (!h) return floor * boost;
  const luma = (h.r ?? h.x ?? 0) * LUMA[0] + (h.g ?? h.y ?? 0) * LUMA[1] + (h.b ?? h.z ?? 0) * LUMA[2];
  return Math.max(luma * mult, floor) * boost;
}

/**
 * Live GPU TSL `vec3` color scaled to the active physical sky() radiance.
 * Tracks time-of-day automatically via `uSkyHorizon` with zero per-frame JS overhead, so clouds,
 * pollen motes, stylized unlit props, and emissive windows never turn dark gray under auto-exposure.
 *
 * @param {any} engineOrUniforms engine, engine.gfx.sky, or engine.gfx.uniforms
 * @param {any} [tint=0xffffff] THREE.Color, hex number, CSS string, `[r, g, b]` array, or TSL `vec3` node
 * @param {{ mode?: 'sunlit' | 'sky' | 'emissive', boost?: number, tintBySky?: number }} [opts]
 * @returns {any} TSL `vec3` radiance node
 */
export function skyRadianceColor(engineOrUniforms, tint = 0xffffff, { mode = 'sunlit', boost = 1, tintBySky = 0 } = {}) {
  const u = resolveUniforms(engineOrUniforms);
  const mult = MODE_MULT[mode] ?? MODE_MULT.sunlit;
  const floor = MODE_FLOOR[mode] ?? MODE_FLOOR.sunlit;
  let baseNode;
  if (tint && typeof tint === 'object' && tint.isNode) {
    baseNode = vec3(tint);
  } else if (Array.isArray(tint)) {
    baseNode = vec3(tint[0] ?? 1, tint[1] ?? 1, tint[2] ?? 1);
  } else {
    _tmpColor.set(tint ?? 0xffffff);
    baseNode = vec3(_tmpColor.r, _tmpColor.g, _tmpColor.b);
  }
  const horizonNode = u?.uSkyHorizon;
  if (!horizonNode) return baseNode.mul(float(floor * boost));
  const hVec = vec3(horizonNode);
  const hLuma = dot(hVec, vec3(LUMA[0], LUMA[1], LUMA[2]));
  const scale = max(hLuma.mul(float(mult)), float(floor)).mul(float(boost));
  if (tintBySky > 0) {
    const skyNorm = hVec.div(max(hLuma, float(1e-4)));
    const tinted = baseNode.mul(vec3(1).mul(1 - tintBySky).add(skyNorm.mul(tintBySky)));
    return tinted.mul(scale);
  }
  return baseNode.mul(scale);
}
