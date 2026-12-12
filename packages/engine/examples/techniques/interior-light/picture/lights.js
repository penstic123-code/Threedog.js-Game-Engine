// @ts-check
// The room's lights: sun or moon aimed by hand with its shadow box fitted to the room, the hemisphere, the window as an area light, the bounce
// stand-in and the lamps. The sun stays fixed all day: this page is about the room, not the clock; only the hemisphere's colors read the signals.
import { THREE } from 'threedog';
import { windowLight } from '../interiorLight.js';
import { BOUNCE_LIGHT, HEMI, LAMPS, LAMP_SHADOW, MOON, SHADOW, SUN, WINDOW_LIGHT } from './palette.js';

/**
 * @param {any} engine
 * @param {{ night: boolean, fill: string, windowOpening: { position: number[], lookAt: number[], width: number, height: number } | null }} o
 */
export function createLights(engine, { night, fill, windowOpening }) {
  const { scene, renderer } = engine, key = night ? MOON : SUN;
  const hemi = new THREE.HemisphereLight(), sun = new THREE.DirectionalLight(key.color, key.intensity);
  const az = THREE.MathUtils.degToRad(key.azimuth), el = THREE.MathUtils.degToRad(key.elevation);
  sun.position.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).multiplyScalar(SHADOW.distance);
  sun.castShadow = true;
  renderer.shadowMap.type = SHADOW.type;
  // sized from the 'gfx.shadows' level, resized when it changes (a preset or auto quality changes it while running); these lights live with the engine, so the follower is not removed: in a module, ctx.track(engine.gfx.quality.watchRunning(...))
  const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
  const { extent: e, distance } = SHADOW;
  Object.assign(sun.shadow.camera, { near: 1, far: distance * 2 });
  fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
  scene.add(hemi, sun, sun.target);
  // the box size, bias and blur go through the engine: they are meters, so they stay right when the box or the level's map size changes
  engine.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: e, blur: SHADOW.blur });

  if (windowOpening && !night) windowLight(engine, { ...windowOpening, ...WINDOW_LIGHT });
  if (fill === 'light' && !night) {
    const { color, intensity, distance: reach, decay, at } = BOUNCE_LIGHT, bounce = new THREE.PointLight(color, intensity, reach, decay);
    bounce.position.set(at[0], at[1], at[2]);
    scene.add(bounce);
  }

  /** The light of one lamp; the bulb hides inside the shade main.js puts around it @param {keyof typeof LAMPS} kind @param {number[]} at */
  function addLamp(kind, at) {
    const l = LAMPS[kind], p = new THREE.PointLight(l.color, l.intensity, 0, 2);
    p.position.set(at[0], at[1], at[2]);
    p.castShadow = l.shadow;
    if (l.shadow) { p.shadow.mapSize.setScalar(LAMP_SHADOW.mapSize); p.shadow.bias = LAMP_SHADOW.bias; p.shadow.radius = LAMP_SHADOW.radius; }
    scene.add(p);
  }

  const day = { sky: new THREE.Color(HEMI.day.sky), ground: new THREE.Color(HEMI.day.ground) }, dark = { sky: new THREE.Color(HEMI.night.sky), ground: new THREE.Color(HEMI.night.ground) };
  return {
    sun, hemi, addLamp,
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const light = s.uDaylight.value;
      hemi.color.copy(dark.sky).lerp(day.sky, light);
      hemi.groundColor.copy(dark.ground).lerp(day.ground, light);
    },
  };
}
