// @ts-check
// The sky is the game's: a gradient sphere and fog in its horizon color, blended by daylight. The engine's dome is hidden. The environment is
// three's RoomEnvironment: soft fill with some direction, no asset; the room's area scales its strength.
import { THREE } from 'threedog';
import { MeshBasicNodeMaterial, PMREMGenerator } from 'three/webgpu';
import { mix, normalize, positionLocal, smoothstep, uniform } from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { FOG, SKY } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const { scene, renderer } = engine;
  scene.fog = new THREE.Fog(SKY.day.horizon, FOG.near, FOG.far);
  const top = new THREE.Color(), horizon = new THREE.Color();
  const skyMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  skyMat.colorNode = mix(uniform(horizon), uniform(top), smoothstep(-0.05, 0.45, normalize(positionLocal).y));
  const dome = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), skyMat);
  dome.renderOrder = -1;
  scene.add(dome);
  if (engine.has('sky')) engine.gfx.sky.dome.visible = false;
  const day = { top: new THREE.Color(SKY.day.top), horizon: new THREE.Color(SKY.day.horizon) }, night = { top: new THREE.Color(SKY.night.top), horizon: new THREE.Color(SKY.night.horizon) };
  let envBuilt = false;
  return {
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      if (!envBuilt) {
        envBuilt = true;
        const pmrem = new PMREMGenerator(renderer);
        scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
        pmrem.dispose();
      }
      const light = s.uDaylight.value;
      top.copy(night.top).lerp(day.top, light);
      horizon.copy(night.horizon).lerp(day.horizon, light);
      /** @type {THREE.Fog} */ (scene.fog).color.copy(horizon);
    },
  };
}
