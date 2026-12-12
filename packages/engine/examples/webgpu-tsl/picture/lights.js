// @ts-check
// Sun and ambient from the signals. The engine's placeholder lights are off (createEngine({ lights: false })).
import * as THREE from 'three';
import { LIGHT, SHADOW_BOX, dayLevel } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { scene } = engine, { sun: S, ambient: A } = LIGHT;
  const hemi = new THREE.HemisphereLight(A.sky, A.ground, A.day);
  const sun = new THREE.DirectionalLight(S.color, S.intensity);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  Object.assign(sun.shadow.camera, { left: -SHADOW_BOX, right: SHADOW_BOX, top: SHADOW_BOX, bottom: -SHADOW_BOX, near: 1, far: 120 });
  scene.add(hemi, sun, sun.target);
  return {
    sun, hemi,
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const day = dayLevel(s.uDaylight.value);
      sun.position.copy(s.uSunDir.value).multiplyScalar(60).add(sun.target.position);
      sun.intensity = S.intensity * day;
      hemi.intensity = A.night + (A.day - A.night) * day;
    },
  };
}
