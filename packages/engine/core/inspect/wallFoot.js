// Wall-foot / wall-middle brightness on the SAME wall: the one measure behind inspect gi's "wall foot brighter than the wall" line; plain arrays, no renderer.
// For each wall-foot sample p (a pixel on a wall less than 0.2 m above the floor, normal n) the points 0.5, 1.0 and 1.5 m straight above it are projected back into the
// frame; the pixel found there counts as "the same wall above p" only when it lies on p's plane (|(Pq - p) . n| < 2 cm), faces the same way (Nq . n > 0.99) and is where the
// point was asked for (within 15 cm in height: a pixel a long way off along the wall is another stretch of it). Anything else (a piece of furniture in front, a doorway, the
// edge of the view, another wall) voids that pair. Why pairs: two height bands taken over the whole frame average different walls, orientations and furniture, and a ratio of
// those means says nothing about one wall.
// What the number can and cannot say: a wall foot brighter than the wall above is where light leaks under a wall, but also where correct bounced light from a lit floor lands,
// so it is a pointer to look at, not a verdict; whether it is wrong is for a path-traced reference to say (native gi-room-check). No Raycaster, material or instance ids.
import * as THREE from 'three/webgpu';
import { lum } from './ceilingBlotch.js';

const HEIGHTS = [0.5, 1.0, 1.5], PLANE_TOL = 0.02, FACING = 0.99, HEIGHT_TOL = 0.15, MIN_PAIRS = 8;

/** The projection of a world point to frame pixel coordinates (x right, y down from the top row), null off screen or behind the camera
 *  @param {THREE.Camera} cam its matrices up to date @param {number} W @param {number} H @returns {(p: THREE.Vector3) => [number, number] | null} */
export function pixelProjector(cam, W, H) {
  const v = new THREE.Vector3();
  return p => {
    v.copy(p).project(cam);
    if (!(Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && v.z >= -1 && v.z <= 1)) return null;
    return [Math.min(W - 1, Math.floor((v.x + 1) / 2 * W)), Math.min(H - 1, Math.floor((1 - v.y) / 2 * H))];
  };
}

/**
 * @param {ArrayLike<number>} N @param {ArrayLike<number>} P W x H RGBA float frames (world normal, world position; N alpha < 0.5 = nothing drawn)
 * @param {number[]} feet float offsets (pixel index * 4) of the wall-foot samples @param {(p: THREE.Vector3) => [number, number] | null} toPixel @param {number} W
 * @returns {[number, number][]} pairs of [foot offset, same-wall offset above it]
 */
export function wallFootPairs(N, P, feet, toPixel, W) {
  const pairs = [], p = new THREE.Vector3(), q = new THREE.Vector3(), n = new THREE.Vector3();
  for (const i of feet) {
    p.set(P[i], P[i + 1], P[i + 2]); n.set(N[i], N[i + 1], N[i + 2]);
    for (const d of HEIGHTS) {
      q.copy(p); q.y += d;
      const px = toPixel(q);
      if (!px) continue;
      const k = (px[1] * W + px[0]) * 4;
      if (N[k + 3] < 0.5) continue;
      const off = (P[k] - p.x) * n.x + (P[k + 1] - p.y) * n.y + (P[k + 2] - p.z) * n.z, facing = N[k] * n.x + N[k + 1] * n.y + N[k + 2] * n.z;
      if (Math.abs(off) < PLANE_TOL && facing > FACING && Math.abs(P[k + 1] - q.y) < HEIGHT_TOL) pairs.push([i, k]);
    }
  }
  return pairs;
}

/** The foot / above brightness ratio of each pair in one frame: its median, 90th percentile and number of pairs; null with fewer than MIN_PAIRS pairs (too few to say)
 *  @param {ArrayLike<number>} img RGBA float frame, linear radiance @param {[number, number][]} pairs @returns {{ median: number, p90: number, pairs: number } | null} */
export function wallFootRatio(img, pairs) {
  const r = [];
  for (const [i, k] of pairs) { const a = lum(img, i), b = lum(img, k); if (b > 1e-6 && Number.isFinite(a / b)) r.push(a / b); }
  if (r.length < MIN_PAIRS) return null;
  r.sort((a, b) => a - b);
  return { median: r[Math.floor(r.length / 2)], p90: r[Math.min(r.length - 1, Math.floor(0.9 * r.length))], pairs: r.length };
}
