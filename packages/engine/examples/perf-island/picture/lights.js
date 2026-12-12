// @ts-check
// Sun or moon and ambient, both from the day table in palette.js.
import { THREE } from '../../../index.js';
import { AMBIENT_GROUND, SHADOW, skyColor, skyNumber } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { scene } = engine;
  const hemi = new THREE.HemisphereLight(0xffffff, AMBIENT_GROUND, 1);
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  Object.assign(sun.shadow.camera, { near: 1, far: 420 });
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  scene.add(hemi, sun, sun.target);   // the target stays at the origin: the island is the whole world
  // the box size, bias and blur go through the engine: they are meters, so they stay right when the box or the level's map size changes
  engine.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: SHADOW.extent, blur: SHADOW.blur });

  const dir = new THREE.Vector3();
  return {
    sun, hemi,
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const t = s.uTimeOfDay.value, d = s.uSunDir.value;
      // below the horizon the same light is the moon, across the sky from where the sun went; it fades through 0 at the swap so shadows never jump
      dir.set(d.y < 0 ? -d.x : d.x, Math.abs(d.y), d.z).normalize();
      sun.position.copy(dir).multiplyScalar(SHADOW.distance);
      sun.intensity = skyNumber(3, t) * s.uWeatherLight.value * Math.min(1, Math.abs(d.y) / 0.08);
      skyColor(sun.color, 2, t);
      skyColor(hemi.color, 1, t);
      hemi.intensity = skyNumber(4, t);
    },
  };
}
