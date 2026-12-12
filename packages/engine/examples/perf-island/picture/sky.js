// @ts-check
// A flat painted backdrop: one color at every height, the same as the fog, so the island floats with no horizon. The engine's dome is hidden.
import { THREE } from '../../../index.js';
import { FOG, OVERCAST, skyColor } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const { scene } = engine;
  const overcast = new THREE.Color(OVERCAST);
  // with the sky module the engine owns scene.background and the dome, and the backdrop entry is how a game gives it one flat color (its color is written each frame below);
  // without the module the scene's own background is this game's to set
  let backdrop;
  if (engine.has('sky')) { engine.gfx.sky.backdrop = 0x000000; backdrop = engine.gfx.sky.backdrop; } else backdrop = scene.background = new THREE.Color();
  scene.fog = new THREE.Fog(backdrop.getHex(), FOG.near, FOG.far);
  return {
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      skyColor(backdrop, 1, s.uTimeOfDay.value).lerp(overcast, engine.weather?.current.grey ?? 0);
      /** @type {THREE.Fog} */ (scene.fog).color.copy(backdrop);
    },
  };
}
