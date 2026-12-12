// @ts-check
// Sun or moon, ambient, exposure and the game's lamps, all from the keyframes. level() is the lamps' one number; the materials read it too.
import { THREE } from 'threedog';
import { COLORS, EXPOSURE, LAMPS, sample, skyColor, skyNumber } from './palette.js';

/** @param {any} engine */
export function createLights(engine) {
  const { scene, renderer } = engine;
  const hemi = new THREE.HemisphereLight(0xffffff, 0x4a4a4a, 1);
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.castShadow = true;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  Object.assign(sun.shadow.camera, { near: 1, far: 120 });
  scene.add(hemi, sun, sun.target);
  // the box size and the bias go through the engine: its bias is meters (half a shadow texel), so it stays right when the box or the level's map size changes
  engine.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: 24 });

  const lamps = /** @type {THREE.PointLight[]} */ ([]);
  /** @param {number} x @param {number} y @param {number} z */
  function addLamp(x, y, z) {
    const l = new THREE.PointLight(COLORS.lamp, 0, 9, 1.6);   // distance limits its cost to the street
    l.castShadow = true;   // the player and the cube throw lamp shadows at night; two lamps are two cube maps
    l.position.set(x, y, z); scene.add(l); lamps.push(l);
  }

  let level = 0;
  const smooth = (/** @type {number} */ x) => x * x * (3 - 2 * x);
  const dir = new THREE.Vector3();
  return {
    sun, hemi, addLamp, level: () => level,
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const t = s.uTimeOfDay.value, d = s.uSunDir.value;
      // below the horizon the same light is the moon, across the sky from where the sun went; it fades through 0 at the swap so shadows never jump
      dir.set(d.y < 0 ? -d.x : d.x, Math.abs(d.y), d.z).normalize();
      sun.position.copy(dir).multiplyScalar(60).add(sun.target.position);
      sun.intensity = skyNumber(4, t) * Math.min(1, Math.abs(d.y) / 0.08);
      skyColor(sun.color, 3, t);
      skyColor(hemi.color, 5, t);
      hemi.intensity = skyNumber(6, t);
      renderer.toneMappingExposure = sample(EXPOSURE, t)[0];
      level = 1 - smooth(Math.min(1, Math.max(0, (s.uDaylight.value - LAMPS.onBelow) / (LAMPS.offAbove - LAMPS.onBelow))));
      // intensity only, never visible = false: a light count change recompiles every lit material (a stall at dusk)
      for (const l of lamps) l.intensity = LAMPS.light * level;
    },
  };
}
