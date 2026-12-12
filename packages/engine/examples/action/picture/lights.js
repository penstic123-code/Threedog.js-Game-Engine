// @ts-check
// Sun or moon and the ambient, from the signals. The ambient's sky half follows the engine's dome, the one sky this room has.
import { THREE } from '../../../index.js';
import { FILL, GROUND_BOUNCE, SHADOW, sampleDay } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { scene } = engine;
  const hemi = new THREE.HemisphereLight(0xffffff, GROUND_BOUNCE, 1);
  const fill = new THREE.AmbientLight(0xffffff, 0);
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  Object.assign(sun.shadow.camera, { near: 1, far: SHADOW.far });
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  scene.add(hemi, fill, sun, sun.target);
  // the box size, bias and blur go through the engine: they are meters, so they stay right when the box or the level's map size changes
  engine.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: SHADOW.extent, blur: SHADOW.blur });

  const dir = new THREE.Vector3();
  return {
    sun, hemi,
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const d = s.uSunDir.value, { intensity, ambient } = sampleDay(sun.color, s.uTimeOfDay.value);
      // below the horizon the same light is the moon, across the sky from where the sun went; it fades through 0 at the swap so shadows never jump
      dir.set(d.y < 0 ? -d.x : d.x, Math.abs(d.y), d.z).normalize();
      sun.position.copy(dir).multiplyScalar(SHADOW.distance);
      sun.intensity = intensity * Math.min(1, Math.abs(d.y) / 0.08);
      hemi.color.copy(s.uSkyTop.value).lerp(s.uSkyHorizon.value, 0.5);
      hemi.intensity = ambient;
      const { r, g, b } = hemi.color;
      fill.intensity = ambient * FILL * (0.2126 * r + 0.7152 * g + 0.0722 * b);
    },
  };
}
