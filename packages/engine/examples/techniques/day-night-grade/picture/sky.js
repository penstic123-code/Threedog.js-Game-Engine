// @ts-check
// The sky is the game's: a gradient sphere from the keyframes, with fog in the horizon color. The engine's dome is hidden.
import { THREE } from 'threedog';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { mix, normalize, positionLocal, smoothstep, uniform } from 'three/tsl';
import { skyColor } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const { scene } = engine;
  scene.fog = new THREE.Fog(0x000000, 180, 600);
  const top = new THREE.Color(), horizon = new THREE.Color();
  const skyMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  skyMat.colorNode = mix(uniform(horizon), uniform(top), smoothstep(-0.05, 0.45, normalize(positionLocal).y));
  const dome = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), skyMat);
  dome.renderOrder = -1;
  scene.add(dome);
  if (engine.has('sky')) engine.gfx.sky.dome.visible = false;
  return {
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const t = s.uTimeOfDay.value;
      skyColor(top, 1, t); skyColor(horizon, 2, t);
      /** @type {THREE.Fog} */ (scene.fog).color.copy(horizon);
    },
  };
}
