import { lux } from '../../../engine/render/units.js';

export const SUN_LUX = 90000;
export const sunTravel = THREE => new THREE.Vector3(1, -0.65, 0.32).normalize();

export async function daylight(THREE, engine, scene, { center, radius }) {
  const travel = sunTravel(THREE);
  const { sky } = await import('../../../engine/modules/sky/skyModule.js');
  engine.use(sky({ time: 0.5, mode: 'physical' }));
  engine.gfx.sky.override({ name: 'daylight', sun: { dir: travel.clone().negate(), illuminance: lux(SUN_LUX) } });
  await engine.dev.step(1 / 60);   // the sky builds its first colors on a drawn frame; the environment map is built right away only after one
  engine.gfx.sky.addEnvironment({ into: scene });   // the raster tiers' image-based light; the rays read the sky module's dome themselves (src/sky.js)
  const sun = engine.gfx.lights.sun;
  sun.position.copy(center).addScaledVector(travel, -radius * 2); sun.target.position.copy(center);
  sun.castShadow = true;
  const sc = sun.shadow.camera; sc.left = sc.bottom = -radius; sc.right = sc.top = radius; sc.near = 0.1; sc.far = radius * 4; sc.updateProjectionMatrix();
  scene.userData.sunAngularSize = 0.53;
  scene.add(sun, sun.target);
  return sun;
}
