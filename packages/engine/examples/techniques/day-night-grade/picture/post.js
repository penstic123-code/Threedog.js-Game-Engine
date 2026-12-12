// @ts-check
// The color grade: one TSL post node whose params the keyframes write directly, so nothing sits between the table and the shader.
import { GRADE, sample } from './palette.js';

/** @param {any} engine */
export function createPost(engine) {
  const handle = engine.gfx.post.add({
    name: 'grade', slot: 'ldr',   // 'ldr': after the tone curve, on display colors
    params: { temperature: 0, saturation: 1, contrast: 1 },
    node(/** @type {any} */ input, /** @type {any} */ { tsl, p }) {
      const { vec3, vec4, dot, mix, clamp } = tsl;
      let rgb = input.rgb.add(vec3(p.temperature.mul(0.06), 0, p.temperature.mul(-0.06)));
      rgb = clamp(rgb.sub(0.5).mul(p.contrast).add(0.5), 0, 1);
      rgb = mix(vec3(dot(rgb, vec3(0.2126, 0.7152, 0.0722))), rgb, p.saturation);
      return vec4(rgb, input.a);
    },
  });
  return {
    grade: () => ({ temperature: handle.params.temperature, saturation: handle.params.saturation, contrast: handle.params.contrast }),
    remove: () => handle.remove(),
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const [temperature, saturation, contrast] = sample(GRADE, s.uTimeOfDay.value);
      handle.set({ temperature, saturation, contrast });
    },
  };
}
