// @ts-check
// One fixed sun and a hemisphere fill: the street has no time of day, the page judges shapes.
import { THREE } from 'threedog';
import { LIGHT, SHADOW } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { sun: key, ambient } = LIGHT, { extent, far, mapSize, bias, normalBias, radius } = SHADOW;
  const hemi = new THREE.HemisphereLight(ambient.sky, ambient.ground, ambient.intensity);
  const sun = new THREE.DirectionalLight(key.color, key.intensity);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => { const n = engine.gfx.shadows.mapSizeForLevel(); engine.gfx.shadows.setMapSize(sun, n); sun.shadow.radius = Math.max(Math.min(radius, 2), radius * n / mapSize); };
  Object.assign(sun.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, near: 1, far });
  Object.assign(sun.shadow, { bias, normalBias });
  // radius is in shadow texels: scaled with the map so the low level's half-size map blurs the same meters, never under 2 texels (stair steps) unless set lower
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  engine.scene.add(hemi, sun, sun.target);

  const [ox, oy, oz] = key.offset;
  return {
    sun, hemi,
    update() {
      // the shadow box sits on what the camera looks at, so ?view=close keeps the same shadows as the street shot
      sun.target.position.set(engine.view.focus.x, 0, engine.view.focus.z);
      sun.position.set(engine.view.focus.x + ox, oy, engine.view.focus.z + oz);
    },
  };
}
