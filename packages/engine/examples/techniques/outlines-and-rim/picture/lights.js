// @ts-check
// One sun and one ambient, fixed: the scene never changes, so the page has no signals to read. The ambient's ground color is light on purpose: with no
// room map, it is what keeps the walls near the ground's value.
import { THREE } from 'threedog';
import { COLORS, LIGHT } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const hemi = new THREE.HemisphereLight(0xffffff, COLORS.shade, LIGHT.ambient);
  const sun = new THREE.DirectionalLight(0xffffff, LIGHT.sunIntensity);
  sun.position.set(LIGHT.sun[0], LIGHT.sun[1], LIGHT.sun[2]);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => { const n = engine.gfx.shadows.mapSizeForLevel(); engine.gfx.shadows.setMapSize(sun, n); sun.shadow.radius = Math.max(Math.min(3, 2), 3 * n / 2048); };
  Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 1, far: 250 });
  sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.03;   // the box covers the row of columns with a little margin
  // radius is in shadow texels: scaled with the map so the low level's half-size map blurs the same meters, never under 2 texels (stair steps) unless set lower
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  engine.scene.add(hemi, sun, sun.target);
  return { sun, hemi };
}
