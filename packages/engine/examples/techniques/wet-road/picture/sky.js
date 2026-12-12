// @ts-check
// The sky is the game's: a gradient sphere, fog in its horizon color, and the same sphere baked once into scene.environment so wet gloss has something
// to reflect by day. The engine's dome is hidden.
import { THREE } from 'threedog';
import { MeshBasicNodeMaterial, PMREMGenerator } from 'three/webgpu';
import { mix, normalize, positionLocal, smoothstep, uniform } from 'three/tsl';
import { ENV, FOG, SKY } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const { scene, renderer } = engine;
  const fog = scene.fog = new THREE.Fog(SKY.dayHorizon, FOG.near, FOG.far);
  const day = { top: new THREE.Color(SKY.dayTop), horizon: new THREE.Color(SKY.dayHorizon) };
  const night = { top: new THREE.Color(SKY.nightTop), horizon: new THREE.Color(SKY.nightHorizon) };
  const top = day.top.clone(), horizon = day.horizon.clone();
  const skyMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  skyMat.colorNode = mix(uniform(horizon), uniform(top), smoothstep(-0.05, 0.45, normalize(positionLocal).y));
  const dome = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), skyMat);
  dome.renderOrder = -1;
  scene.add(dome);
  if (engine.has('sky')) engine.gfx.sky.dome.visible = false;

  // baked once, in day colors: at night ENV.night dims it, one number per frame where a re-bake would cost six renders and a blur
  let envBuilt = false;
  return {
    /** @param {any} s engine.gfx.uniforms @param {number} level the lamps' level, 0 day .. 1 night */
    update(s, level) {
      if (!envBuilt) {
        envBuilt = true;
        top.copy(day.top); horizon.copy(day.horizon);
        const pmrem = new PMREMGenerator(renderer), room = new THREE.Scene();
        room.add(new THREE.Mesh(dome.geometry, skyMat));
        scene.environment = pmrem.fromScene(room, 0, 1, 1000).texture;   // far past the sphere: the default far of 100 clips it away
        pmrem.dispose();
      }
      top.copy(day.top).lerp(night.top, level);
      horizon.copy(day.horizon).lerp(night.horizon, level);
      fog.color.copy(horizon);
      fog.near = FOG.near * s.uWeatherFog.value; fog.far = FOG.far * s.uWeatherFog.value;
      scene.environmentIntensity = ENV.day + (ENV.night - ENV.day) * level;
    },
  };
}
