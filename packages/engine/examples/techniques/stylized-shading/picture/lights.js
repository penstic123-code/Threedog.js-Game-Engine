// @ts-check
// One sun, one ambient and a room to reflect, all fixed: the scene never changes, so the page has no signals to read.
import { THREE } from 'threedog';
import { PMREMGenerator } from 'three/webgpu';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { COLORS, LIGHT } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { scene, renderer } = engine;
  const hemi = new THREE.HemisphereLight(0xffffff, COLORS.shade, LIGHT.ambient);
  const sun = new THREE.DirectionalLight(0xffffff, LIGHT.sunIntensity);
  sun.position.set(LIGHT.sun[0], LIGHT.sun[1], LIGHT.sun[2]);
  sun.castShadow = true;   // index 0 of three's lit directional lights, which is the one shading.js bands
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 1, far: 250 });
  sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.03; sun.shadow.radius = 3;
  scene.add(hemi, sun, sun.target);
  scene.environmentIntensity = LIGHT.room;
  const h = engine.onRender(() => {
    h.remove();
    const pmrem = new PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
  });
  return { sun, hemi };
}
