// The one way engine code makes a material of its own: plain three.js, neutral gray. A module's picture is this material until the game sets or swaps it
// (engine.gfx.water.material and the like), so the engine holds no style table and no module asks anyone for a picture.
// Why a helper and not new MeshLambertMaterial at each site: engine-made materials are marked (patches.js), and vertex-colored ones stay white so the
// colors in the geometry show unchanged.
import * as THREE from 'three/webgpu';
import { markEngineMade } from './patches.js';

/** The gray of everything the engine draws until the game gives it a picture */
const NEUTRAL = 0x8c8c8c;

/**
 * A plain MeshLambertMaterial for engine code: neutral gray unless params say otherwise. params are three.js material properties.
 * @internal
 * @param {string} what who made it, for inspect.scene ('water', 'pickup', ...)
 * @param {THREE.MeshLambertMaterialParameters} [params]
 * @returns {THREE.MeshLambertMaterial}
 */
export function neutralMaterial(what, params = {}) {
  return neutralSurface(what, new THREE.MeshLambertMaterial({ color: params.vertexColors ? 0xffffff : NEUTRAL, ...params }));
}

/** Dielectric response for surfaces which must reflect their actual surroundings.
 * @param {string} what @param {THREE.MeshPhysicalMaterialParameters} params @internal */
export function dielectricMaterial(what, params) {
  return neutralSurface(what, new THREE.MeshPhysicalMaterial(params));
}

/** @template {THREE.Material} M @param {string} what @param {M} m @returns {M} */
function neutralSurface(what, m) {
  m.userData.purpose = what;
  markEngineMade(m);
  return m;
}
