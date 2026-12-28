// Modeling gaps three lacks. Merging, sweeping, sampling, decals, hulls, simplifying and noise are already in three / three/addons
// (THREE.md "Code-built models" lists them), so this file adds nothing of that kind.
// Every function takes and returns plain three.js objects and has no engine state, so it runs inside an assets.manifest generator (and is then
// cached / baked with the model) or anywhere else.
import { codedError } from '../core/base/errorHints.js';
import { LoftGeometry } from 'three/addons/geometries/LoftGeometry.js';
import * as THREE from 'three/webgpu';
import { surfaceNormals } from './surfaceNormals.js';
import { MeshBVH } from 'three-mesh-bvh';
import { mulberry32 } from '../core/base/mulberry32.js';
/** @import { BufferGeometry } from '../types/common' */

/**
 * Cast a seeded hemisphere of rays per vertex. Nearby occluders darken vertex RGB, preserving alpha.
 * Use vertexColors on the material. Subdivide large faces first. Cost scales with vertices × samples.
 * @example
 * const parts = mergeColored([[new THREE.BoxGeometry(2, 0.2, 2), 0x8a6a4a], [new THREE.BoxGeometry(0.4, 1, 0.4).translate(0, 0.6, 0), 0x6a6a6a]]);
 * bakeVertexAO(parts, { samples: 48, strength: 0.8 });   // darker where the post meets the base
 * const mesh = new THREE.Mesh(parts, new THREE.MeshStandardMaterial({ vertexColors: true }));
 * @template {'color'|'occlusion'} [T='color']
 * @param {BufferGeometry} geometry triangles in model space
 * @param {{ output?: T, samples?: number, radius?: number, strength?: number, bias?: number, occluders?: BufferGeometry[], seed?: number }} [opts]
 *   output: 'color' (default) multiplies RGB in place, preserving alpha. 'occlusion' returns raw per-vertex hit fractions
 *   (0 open, 1 blocked) without writing the geometry. Apply your own palette or lighting response to these values.
 *   samples: rays per vertex (default 32). radius: model units (default half the bounding radius).
 *   strength: 0..1, for color output only. bias: normal offset (default 1/1000 of the bounding radius).
 *   occluders: extra geometry in the same space. seed: ray pattern (default 1).
 * @returns {T extends 'occlusion' ? Float32Array : BufferGeometry}
 */
export function bakeVertexAO(geometry, { output = 'color', samples = 32, radius, strength = 1, bias, occluders = [], seed = 1 } = {}) {
  const fail = why => { throw codedError('material-option', 'bakeVertexAO: ' + why, TypeError); };
  if (output !== 'color' && output !== 'occlusion') fail("choose output 'color' or 'occlusion'");
  if (!Number.isInteger(samples) || samples < 1 || !Number.isFinite(seed)) fail('use a positive integer sample count and finite seed');
  if ((radius !== undefined && !(Number.isFinite(radius) && radius > 0)) ||
      (bias !== undefined && !(Number.isFinite(bias) && bias >= 0))) fail('use a positive radius and nonnegative bias');
  if (!Array.isArray(occluders) || [geometry, ...occluders].some(g => !g?.attributes?.position?.count ||
      g.attributes.position.itemSize !== 3 || (g.index?.count ?? g.attributes.position.count) % 3))
    fail('provide triangle geometries in the same space');
  const n = geometry.attributes.position.count;
  let col = geometry.attributes.color;
  if (output === 'color') {
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) fail('use strength from 0 to 1');
    if (col && (col.count !== n || ![3, 4].includes(col.itemSize))) fail('expected RGB or RGBA for each position');
  }
  const blocked = occlusion(geometry, samples, radius, bias, occluders, seed);
  if (output === 'occlusion') return blocked;
  if (!col) { col = new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3); geometry.setAttribute('color', col); }
  for (let i = 0; i < n; i++) {
    const k = 1 - strength * blocked[i];
    col.setXYZ(i, col.getX(i) * k, col.getY(i) * k, col.getZ(i) * k);
  }
  col.needsUpdate = true;
  return geometry;
}

function occlusion(geometry, samples, radius, bias, occluders, seed) {
  const pos = geometry.attributes.position, nor = surfaceNormals(geometry), n = pos.count;
  const blocked = new Float32Array(n);
  let bounds = geometry.boundingSphere;
  if (!bounds && (bias === undefined || radius === undefined)) {
    const view = new THREE.BufferGeometry().setAttribute('position', pos);
    view.computeBoundingSphere();
    bounds = view.boundingSphere;
  }
  const R = bounds?.radius || 1, far = radius ?? R * 0.5, eps = bias ?? R * 1e-3;
  // The BVH is built on a separate position-only copy: MeshBVH reorders (or creates) the index of the geometry it is given, and the caller's
  // geometry must come back with only its colors changed
  const bvh = new MeshBVH(soup([geometry, ...occluders]));
  const rnd = { state: seed | 0 }, ray = new THREE.Ray(), N = new THREE.Vector3(), T = new THREE.Vector3(), B = new THREE.Vector3();
  // One shared cosine-weighted pattern for every vertex (Malley's method): cheaper than fresh random numbers per ray, and the same seed gives
  // the same result everywhere; cosine weighting makes grazing rays count less, like real ambient light
  const dirs = Array.from({ length: samples }, () => {
    const r = Math.sqrt(mulberry32(rnd)), a = 2 * Math.PI * mulberry32(rnd);
    return [r * Math.cos(a), r * Math.sin(a), Math.sqrt(Math.max(0, 1 - r * r))];
  });
  for (let i = 0; i < n; i++) {
    N.fromBufferAttribute(nor, i).normalize();
    // orthonormal basis around the normal (pick the helper axis least parallel to it)
    T.set(Math.abs(N.x) < 0.9 ? 1 : 0, Math.abs(N.x) < 0.9 ? 0 : 1, 0).cross(N).normalize(); B.crossVectors(N, T);
    ray.origin.fromBufferAttribute(pos, i).addScaledVector(N, eps);
    let hits = 0;
    for (const [x, y, z] of dirs) {
      ray.direction.set(0, 0, 0).addScaledVector(T, x).addScaledVector(B, y).addScaledVector(N, z);
      // DoubleSide: a ray leaving through a back face (inside a cup, under an overhang seen from below) still counts as blocked
      if (bvh.raycastFirst(ray, THREE.DoubleSide, 0, far)) hits++;
    }
    blocked[i] = hits / samples;
  }
  return blocked;
}

/** Positions of several geometries as one non-indexed triangle list (only what the BVH needs) */
function soup(list) {
  // Copy just XYZ, never expand UVs, colors or other authored attributes for ray tests.
  const out = new Float32Array(list.reduce((s, g) => s + (g.index?.count ?? g.attributes.position.count) * 3, 0));
  let o = 0;
  for (const { index, attributes: { position: p } } of list) {
    const count = index?.count ?? p.count;
    for (let j = 0; j < count; j++, o += 3) {
      const i = index ? index.getX(j) : j;
      out[o] = p.getX(i); out[o + 1] = p.getY(i); out[o + 2] = p.getZ(i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  return g;
}

// Why a loop and an attribute write must be near: a variable named ao alone is often the post pass (engine.gfx.post.add(ao())), not vertex occlusion.
export const handRolled = [{ kind: 'vertexao', docRef: 'recipes/17-terrain-plants.md §"Parts you can use alone"', seen: 'ambient occlusion computed per vertex by hand', use: 'bakeVertexAO(geometry, { samples, radius, strength, occluders }) from threedog: hemisphere rays per vertex into the color attribute', quiet: /\bbakeVertexAO\b/, code: /\b(?:const|let|var)\s+(?:ao|AO|\w+AO|\w+Ao|\w*[oO]cclusion\w*)\s*=/, near: [{ re: /\bfor\s*\(|\.forEach\s*\(/, lines: 10 }, { re: /\.setAttribute\s*\(|\.setXYZ\s*\(|\bcolors?\s*\[|\.array\s*\[/, lines: 10 }] }];

/**
 * Join simple rings along an increasing axis (default Z). Pair coordinates are XY for Z,
 * XZ for Y, YZ for X. Match winding, count and first landmark. No repeated end or holes.
 * Provide pairs or Vector2s, or sample points(angle in radians, index) once per segment.
 * Example: loft(rows.map(([y,x,z,w,d]) => ({y, points:a => [x+w*Math.cos(a), z+d*Math.sin(a)]})), {axis:'y'})
 * Ellipses take full width and height in pair order, centered on the other two coordinates.
 * Three LoftGeometry supplies arc-length UVs (U along the axis, V around the ring), seams and planar caps.
 * For arbitrary Vector3 sections use LoftGeometry directly.
 * Use flatShading for faceted sides.
 * @param {ReadonlyArray<({x:number,y?:number,z?:number}|{x?:number,y:number,z?:number}|{x?:number,y?:number,z:number}) & ({points:ReadonlyArray<ReadonlyArray<number>|THREE.Vector2>|((angle:number,index:number)=>ReadonlyArray<number>|THREE.Vector2)} | {width:number,height:number})>} sections
 * @param {{axis?: 'x'|'y'|'z', caps?: boolean, segments?: number}} [options]
 * @returns {THREE.BufferGeometry}
 */
export function loft(sections, { axis = 'z', caps = true, segments = 24 } = {}) {
  const fail = why => { throw codedError('material-option', 'loft: ' + why); };
  if (!Array.isArray(sections) || sections.length < 2 || !Number.isSafeInteger(segments) || segments < 3)
    fail('provide at least two sections and integer segments >= 3');
  if (!['x','y','z'].includes(axis) || typeof caps !== 'boolean') fail('use axis x, y or z and boolean caps');
  const [uKey,vKey] = 'xyz'.replace(axis, '');
  const n = Array.isArray(sections[0]?.points) ? sections[0].points.length : segments;
  if (n < 3) fail('provide at least three points per ring');
  let clockwise;
  const rings = Array.from(sections, (section, row) => {
    const t = section?.[axis];
    if (!Number.isFinite(t) || (row && t <= sections[row - 1][axis]))
      fail('use increasing finite ' + axis + ' at section ' + row);
    let points = section.points;
    if (!('points' in section)) {
      const {width, height, [uKey]: u = 0, [vKey]: v = 0} = section;
      if (![width, height, u, v].every(Number.isFinite) || !(width > 0 && height > 0))
        fail('use positive width and height and a finite center');
      points = a => [u + .5 * width * Math.cos(a), v + .5 * height * Math.sin(a)];
    }
    const sample = typeof points === 'function';
    if ((!sample && !Array.isArray(points)) || (sample ? segments : points.length) !== n)
      fail('match point counts and segments at section ' + row);
    const ring = Array.from({length:n}, (_, i) => {
      const p = sample ? points(2 * Math.PI * i / n, i) : points[i];
      const pair = p?.isVector2 ? [p.x, p.y] : p;
      if (pair?.length !== 2 || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]))
        fail('use finite coordinate pairs at section ' + row);
      return new THREE.Vector2(pair[0], pair[1]);
    });
    if (ring.some((p, i) => p.equals(ring[(i + 1) % n]))) fail('omit repeated points at section ' + row);
    const area = THREE.ShapeUtils.area(ring);
    if (!Number.isFinite(area) || !area || (row && (area < 0) !== clockwise))
      fail('use nonzero area and consistent winding at section ' + row);
    clockwise = area < 0;
    // Keep the first landmark. XZ points towards -Y, so its positive winding is reversed.
    if (clockwise !== (axis === 'y')) ring.splice(1, n - 1, ...ring.slice(1).reverse());
    return ring.map(p => {
      const v = new THREE.Vector3();
      v[axis] = t; v[uKey] = p.x; v[vKey] = p.y;
      return v;
    });
  });
  const geometry = new LoftGeometry(rings, { capStart: caps, capEnd: caps });
  if (caps && geometry.index.count !== 6 * (n * (sections.length - 1) + n - 2))
    fail('use simple, non-intersecting end rings');
  return geometry;
}
