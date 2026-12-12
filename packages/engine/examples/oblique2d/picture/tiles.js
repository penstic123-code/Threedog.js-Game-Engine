// @ts-check
// How the tiles look on screen: an unlit material, the atlas is shown exactly as drawn (picture/tileArt.mjs). The engine gives the loaded atlas to a material that has no map.
// `alphaTest`, not `transparent`: cut-outs then order themselves through the depth buffer, so a tree crown hides what is behind it without any sorting.
import { THREE } from 'threedog';

/** Give every tile set of a loaded map the game's material @param {import('threedog').Grid} map */
export function paintTiles(map) {
  for (const set of map.tilesets) set.material = new THREE.MeshBasicMaterial({ alphaTest: 0.5, toneMapped: false });
}
