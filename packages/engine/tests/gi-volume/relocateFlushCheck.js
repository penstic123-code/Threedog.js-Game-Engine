// A thin wall with a face at distance d from a probe plane of the lattice (render/probeVisibility.js relocation): where do the probes end up? A 0.15 m wall, 5x5x5 brick at 1 m
// spacing (the high tier), probe plane x = 2, wall at x in [2 + d, 2 + d + 0.15], nothing else in 4 m. The probes start on the near side (x < 2 + d) or 1 cm inside the wall (d < 0),
// and must leave on the near side: pushed through to the far side would put a corridor's probes into the next room.
import * as THREE from 'three/webgpu';
import { bakeProbeVisibility, makeVisibilityTargets } from '../../render/probeVisibility.js';
import { decodeW } from '../../render/giCover.js';
import { FREE_N } from '../../render/giClassify.js';
import { relocatedPosition } from '../../render/probeVisibility.js';

/** @param {any} renderer @param {number[]} faceOffsets d in metres @returns {Promise<{ d: number, nearFaceX: number, xs: number[], inactive: number }[]>} the final x of each of the plane's 25 probes */
export async function relocateFlushCheck(renderer, faceOffsets) {
  const N = 5, s = 1, origin = [0, 0.5, 0], out = [];
  for (const d of faceOffsets) {
    const scene = new THREE.Scene(), wall = new THREE.Mesh(new THREE.BoxGeometry(0.15, 40, 40), new THREE.MeshBasicMaterial());
    wall.position.set(2 + d + 0.075, 0, 0); scene.add(wall); scene.updateMatrixWorld(true);
    const offsets = new Float32Array(N * N * N * 4), free = new Float32Array(N * N * N * FREE_N), targets = makeVisibilityTargets({ x: N, y: N, z: N });
    const grid = { counts: [N, N, N], spacing: s, origin, allow: { lo: [-Infinity, -Infinity, -Infinity], hi: [Infinity, Infinity, Infinity] },
      position: (ix, iy, iz, offs, o) => relocatedPosition({ origin, s, offsets: offs }, N, ix, iy, iz, o) };
    await bakeProbeVisibility(renderer, scene, grid, { targets, offsets, free, seeThrough: () => false });
    targets.depth.dispose(); targets.offset.dispose(); scene.remove(wall); wall.geometry.dispose(); wall.material.dispose();
    const xs = [];
    let inactive = 0;
    for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) {
      const k = (2 + iz * N + iy * N * N) * 4;
      xs.push(2 + offsets[k]);
      if (decodeW(offsets[k + 3]).inactive) inactive++;
    }
    out.push({ d, nearFaceX: 2 + d, xs, inactive });
  }
  return out;
}
