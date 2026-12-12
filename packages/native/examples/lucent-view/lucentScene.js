// Lucent *.scene.json -> this engine's lights, sky and cameras (the models' own geometry and materials come from the glb).
// Units: the file's lux / cd are physical, so a light's three intensity is units.lux / units.cd of it (engine/render/units.js, one scene unit = 1000 lux / cd): nothing here is a scale of its own.
// Light environment: the engine's physical sky (modules/sky) lights the scene. The file gives the sun's direction and its illuminance, and those two go in as an override of the model's
// sun (engine.gfx.sky.override); the sky's radiance, the sun's colour (through the atmosphere), the environment map and what a ray sees on a miss are the sky module's, and so is the
// exposure (Quality's default auto exposure; a fixed EV100 is a --ev100 of the viewer, not a value of the scene file).
// Conventions (checked on the cameras: the same pose as villa_cams.json): rotation is a glTF quaternion, a camera looks down -Z, a directional light travels along -Z.
// Not read, on purpose: the graph's trees / grass / bushes (the owner does not want them placed).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { lux, cd } from '../../../engine/render/units.js';

/** Reads the lights and cameras out of a Lucent scene file. */
export function readLucentScene(file) {
  const json = JSON.parse(readFileSync(file, 'utf8')), found = { sun: null, points: [], spots: [], sky: null, cameras: {} };
  for (const node of Object.values(json.graph)) {
    for (const c of node.children ?? []) {
      if (c.type === 'DirectionalLight') found.sun = { quat: c.rotation, color: c.color, lux: c.illuminanceLux, angularSize: c.angularSize };
      else if (c.type === 'PointLight') found.points.push({ name: c.name, pos: c.translation, color: c.color, cd: c.intensityCd, radius: c.radius });
      else if (c.type === 'SpotLight') found.spots.push({ name: c.name, pos: c.translation, quat: c.rotation, color: c.color, cd: c.intensityCd, radius: c.radius, outer: c.outerAngle, inner: c.innerAngle });
      else if (c.type === 'EnvironmentLight') found.sky = { intensity: c.intensity };
      else if (c.type === 'PerspectiveCameraEx') found.cameras[c.name] = { pos: c.translation, quat: c.rotation, fov: c.verticalFov * 180 / Math.PI };
    }
  }
  return found;
}

const ROOT = process.env.THREEDOG_LUCENT || 'Z:/Lucent/scenes';
const NAMED = {
  'villa-day': 'villa/villa_mid_day.glb', 'villa-dusk': 'villa/villa_mid_dusk.glb',
  'apartment-day': 'imported/nc_apartment_day/nc_apartment_day.glb', 'apartment-night': 'imported/nc_apartment_night/nc_apartment_night.glb',
  'apartment-day-high': 'imported/nc_apartment_day_high/nc_apartment_day_high.glb', 'apartment-night-high': 'imported/nc_apartment_night_high/nc_apartment_night_high.glb',
};
/** A --model value to a .glb path: a name from the table above (under THREEDOG_LUCENT, default Z:/Lucent/scenes) or a path as it is. The one place the names live (the viewer and the lighting gate both ask here). */
export function lucentModelPath(model) { return resolve(NAMED[model] ? `${ROOT}/${NAMED[model]}` : model); }

/** Adds the sun, the point lights and the sky to `scene` (the sky module installs into `engine`); returns the sun, the engine's own sun light the sky writes. */
export async function lightLucentScene(THREE, engine, scene, info, { center, radius }) {
  const q = new THREE.Quaternion(...info.sun.quat), travel = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
  // The sky first: while the engine's sun light is not in the scene yet the module does not put a shadow box on it (Quality owns the shadows on native).
  // The file's sun goes in as an override of the model's direction and illuminance; the sun's colour and the sky are the atmosphere's at that elevation.
  const { sky } = await import('../../../engine/modules/sky/skyModule.js');
  engine.use(sky({ time: 0.5 }));
  const intensity = info.sky?.intensity;
  engine.gfx.sky.override({ name: 'lucent', sun: { dir: travel.clone().negate(), illuminance: lux(info.sun.lux) }, ...(intensity != null && intensity !== 1 && { sky: { gain: intensity } }) });
  await engine.dev.step(1 / 60);   // the sky builds its first colors on a drawn frame; the environment map is built right away only after one
  engine.gfx.sky.addEnvironment({ into: scene });   // the raster tiers' image-based light; the rays read the sky module's dome themselves (src/sky.js)
  const sun = engine.gfx.lights.sun;
  sun.position.copy(center).addScaledVector(travel, -radius * 2); sun.target.position.copy(center);
  sun.castShadow = true;
  const sc = sun.shadow.camera; sc.left = sc.bottom = -radius; sc.right = sc.top = radius; sc.near = 0.1; sc.far = radius * 4; sc.updateProjectionMatrix();
  scene.userData.sunAngularSize = info.sun.angularSize;
  scene.add(sun, sun.target);
  for (const p of info.points) {
    const l = new THREE.PointLight(new THREE.Color().setRGB(...p.color), cd(p.cd), 0, 2);
    l.position.set(...p.pos); l.name = p.name; l.castShadow = true; scene.add(l);   // Lucent lights all shadow; a three light without castShadow lights through walls (the orb lit the next room cyan)
  }
  // Spot lights: Lucent (PackingUtils.cpp, LightShaping.hlsli) takes the intensity as candela like a point light, outerAngle as the cone HALF angle (degrees), and falls off as
  // smoothstep(cos outer, cos outer + (1 - inner / outer), cos theta); that edge never reaches full at the axis (0.8 at inner 25 / outer 50), three's smoothstep(cos outer, cos inner)
  // with penumbra 1 (inner = axis) is the closest form. The light shines down its own -Z (glTF).
  for (const sp of info.spots) {
    const l = new THREE.SpotLight(new THREE.Color().setRGB(...sp.color), cd(sp.cd), 0, THREE.MathUtils.degToRad(sp.outer), 1, 2);
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(...sp.quat));
    l.position.set(...sp.pos); l.target.position.copy(l.position).add(dir); l.name = sp.name; l.castShadow = true; scene.add(l, l.target);
  }
  return sun;
}

/** A camera pose from a scene file entry. */
export function lucentCamera(THREE, cam) {
  return { pos: new THREE.Vector3(...cam.pos), target: new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(...cam.quat)).multiplyScalar(4).add(new THREE.Vector3(...cam.pos)), fov: cam.fov };
}
