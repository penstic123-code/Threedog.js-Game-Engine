// @ts-check
// A gray gradient sphere in place of the engine's dome. No fog: the floor ends at 30 m, too near for fog to show.
import { THREE } from 'threedog';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { mix, normalize, positionLocal, smoothstep, uniform } from 'three/tsl';
import { SKY } from './palette.js';

/** @param {any} engine */
export function createSky(engine) {
  const top = new THREE.Color(), horizon = new THREE.Color();
  const skyMat = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  skyMat.colorNode = mix(uniform(horizon), uniform(top), smoothstep(0, 0.6, normalize(positionLocal).y));
  const dome = new THREE.Mesh(new THREE.SphereGeometry(SKY.radius, 32, 16), skyMat);
  dome.renderOrder = -1;
  engine.scene.add(dome);
  engine.gfx.sky.dome.visible = false;
  const day = new THREE.Color(), night = new THREE.Color();
  return {
    /** @param {any} s engine.gfx.uniforms */
    update(s) {
      const light = s.uDaylight.value;
      top.copy(night.set(SKY.nightTop)).lerp(day.set(SKY.dayTop), light);
      horizon.copy(night.set(SKY.nightHorizon)).lerp(day.set(SKY.dayHorizon), light);
      dome.position.copy(engine.camera.position);   // the camera walks with the creature; the sky must not come closer
    },
  };
}
