// Once at startup in development, never freeze game-owned transforms by inference.
// Three walks hidden subtrees and groups too. Don't count bones or rigged meshes.
export function transformHint(scene) {
  if (!scene?.matrixWorldAutoUpdate) return null;
  let count = 0;
  scene.traverse(o => {
    if ((o.isGroup || o.isMesh) && !o.isSkinnedMesh && !o.isInstancedMesh && !o.isBatchedMesh &&
        o.matrixAutoUpdate && o.userData?.static !== false && !o.animations?.length) count++;
  });
  // A size hint, not a judgment that a particular mesh is safe to freeze.
  if (count < 1000) return null;
  return `[threedog] ${count} meshes/groups have matrixAutoUpdate on. Hidden branches also update. ` +
    'Profile updateMatrixWorld. For immutable scenery use level/stream placement, or call updateMatrix() then set matrixAutoUpdate = false on fixed objects and fixed parents only. Keep animated transforms live.';
}
