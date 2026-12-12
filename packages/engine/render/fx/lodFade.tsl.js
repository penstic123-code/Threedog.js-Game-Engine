// Per-object LOD crossfade by distance: which of two levels a pixel keeps. Vegetation (a plant's mesh and its low-poly mesh or far card, modules/vegetation/draw.js)
// and world stand-ins (a full model and its mid-distance stand-in, or the stand-in and nothing at the picture radius, modules/world/standIns.js) share it.
// Why per instance and per pixel: the level a plant is drawn at follows its own distance to the camera, not the chunk it stands in, so a row of trees
// never changes together and the switch line is not a chunk edge. Across a band of world units around the switch distance the two levels are drawn
// with complementary screen-space dither (the same interleavedGradientNoise the impostor card uses between view slices): a pixel keeps exactly one of
// them, so there is no blending, no sorting and no transparent pass.
// The reference point is the main camera (CAMERA, the owner's one Vector3 of the camera the CPU chooses levels by, written each frame), or the render camera
// of the pass when it is one of the views (split screen); a probe or reflection pass keeps the level the main camera chose. The dither itself is render/fx/ditherFade.tsl.js (shared with other fades).
// Per-object parameters ride on object.userData.lod = Vector3(switch distance, band, level): level 0 = the mesh (near level), 1 = the low-poly mesh or card
// (far level). One material and one program serve every species and both levels (three's own per-object uniform, like modelNormalMatrix).
import * as THREE from 'three/webgpu';
import { uniform, If, Discard, Fn } from 'three/tsl';
import { ditherKeep } from './ditherFade.tsl.js';

/** What an object without userData.lod gets: a switch so far away that every plant stays at its near level */
const OFF = new THREE.Vector3(1e9, 1, 0);
const PARAMS = uniform(new THREE.Vector3()).onObjectUpdate(({ object }, self) => self.value.copy(object.userData.lod ?? OFF));
// userData.lodCamera: the module's one Vector3 of the main camera's world position, shared by every mesh of the module (so two engines on a page do not mix).
// userData.lodViews (optional): the render cameras (split screen); a pass drawn for one of them measures from that camera, so each player's view dithers by
// its own distance. Any other pass (probe, reflection, shadow) keeps lodCamera.
const CAMERA = uniform(new THREE.Vector3()).onObjectUpdate(({ object, camera }, self) => {
  const own = object.userData.lodViews;
  if (own && camera && own.includes(camera)) self.value.setFromMatrixPosition(camera.matrixWorld);
  else if (object.userData.lodCamera) self.value.copy(object.userData.lodCamera);
});

/** Whether this pixel keeps the level its object draws (see ditherKeep); origin: world position node of the plant */
export function keep(origin) {
  return ditherKeep(origin, CAMERA, PARAMS.x, PARAMS.y, PARAMS.z);
}

/**
 * The shader patch of every material that draws a level of a species: discards the pixels the other level keeps.
 * Color slot, main pass only (the shadow passes draw the whole mesh: a dither keyed to screen pixels means nothing in a shadow map).
 */
export function lodPatch() {
  return { name: 'lodFade', cacheKey: 'v2', slot: 'color',
    // Fn: the discard is a statement of the shader being built; made eagerly, as patch code is, it would belong to no shader and be lost
    tsl: c => Fn(() => { If(keep(c.fx.objectOrigin()).not(), () => { Discard(); }); return c.color; })() };
}
