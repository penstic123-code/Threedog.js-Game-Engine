// @ts-check
// The sky is this page's: a gradient sphere in place of the engine's dome, with fog in the horizon color.
import { THREE } from 'threedog';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { mix, normalize, positionLocal, smoothstep, uniform } from 'three/tsl';
import { DAY, FOG, NIGHT, dayLevel } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const { scene } = engine, fog = new THREE.Fog(0x000000, FOG.near, FOG.far);
  scene.fog = fog;
  const top = new THREE.Color(), horizon = new THREE.Color();
  const skyMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  skyMat.colorNode = mix(uniform(horizon), uniform(top), smoothstep(-0.05, 0.45, normalize(positionLocal).y));
  const dome = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), skyMat);
  dome.renderOrder = -1;
  scene.add(dome);
  if (engine.has('sky')) engine.gfx.sky.dome.visible = false;

  const day = new THREE.Color();
  return {
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const k = dayLevel(s.uDaylight.value);
      top.set(NIGHT.top).lerp(day.set(DAY.top), k);
      horizon.set(NIGHT.horizon).lerp(day.set(DAY.horizon), k);
      fog.color.copy(horizon);
    },
  };
}
