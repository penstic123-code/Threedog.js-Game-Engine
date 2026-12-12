// 可见性"只重画挪过的探针"与"每次全画"逐位相同（render/probeVisibility.js bakeProbeVisibility 的 full 测试口），三后端同一段代码。
// 场景：一堵 0.5 m 厚、很大的墙穿过一个 5x5x5 brick 的中间一层探针（x = 2），墙两侧 4 m 以内没有别的面（远过 maxDist，朝外的方向是天空）。
// 中间那层探针第 1 遍在墙里看到一圈近处背面，挪出墙后朝开阔一侧的立方体纹素没有片元可写：部分重画若不清这些行的颜色，就留着墙里那一遍的背面，
// 背面比例被抬高，这些探针继续挪、最后一遍分类成停用，距离矩与自由距离也与全画不同
import * as THREE from 'three/webgpu';
import { bakeProbeVisibility, makeVisibilityTargets, relocatedPosition } from '../../render/probeVisibility.js';
import { decodeW } from '../../render/giCover.js';
import { FREE_N } from '../../render/giClassify.js';
import { probeIndex } from '../../render/probeGridRead.tsl.js';

/** @param {any} renderer */
export async function visSubsetCheck(renderer) {
  const N = 5, s = 1, origin = [0, 0.5, 0], scene = new THREE.Scene();
  const wall = new THREE.Mesh(new THREE.BoxGeometry(0.5, 40, 40), new THREE.MeshBasicMaterial());
  wall.position.set(2, 0, 0); scene.add(wall); scene.updateMatrixWorld(true);
  const run = async full => {
    const offsets = new Float32Array(N * N * N * 4), free = new Float32Array(N * N * N * FREE_N), targets = makeVisibilityTargets({ x: N, y: N, z: N });
    const grid = { counts: [N, N, N], spacing: s, origin, allow: { lo: [-Infinity, -Infinity, -Infinity], hi: [Infinity, Infinity, Infinity] },
      position: (ix, iy, iz, offs, out) => relocatedPosition({ origin, s, offsets: offs }, N, ix, iy, iz, out) };
    const r = await bakeProbeVisibility(renderer, scene, grid, { targets, offsets, free, seeThrough: () => false, full });
    targets.depth.dispose(); targets.offset.dispose();
    let inWall = 0, inactive = 0;
    for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) { inWall++; if (decodeW(offsets[probeIndex(2, iy, iz) * 4 + 3]).inactive) inactive++; }
    return { offsets, free, maxDist: r.maxDist, inWall, inactive };
  };
  const part = await run(false), whole = await run(true);
  let off = 0, fr = 0;
  for (let i = 0; i < part.offsets.length; i++) off = Math.max(off, Math.abs(part.offsets[i] - whole.offsets[i]));
  for (let i = 0; i < part.free.length; i++) fr = Math.max(fr, Math.abs(part.free[i] - whole.free[i]));
  scene.remove(wall); wall.geometry.dispose(); wall.material.dispose();
  return { offsetDiff: off, freeDiff: fr, inWall: whole.inWall, inactiveSubset: part.inactive, inactiveFull: whole.inactive };
}
