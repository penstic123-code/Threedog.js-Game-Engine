// @ts-check
// Shape builder: collects boxes, extruded prisms and any geometry, then merges them into one mesh per (region, material) so a whole inn is a few dozen draw calls.
// Why prisms: a wall is a polygon (rectangle, or rectangle + gable) with rectangular holes, extruded to its real thickness: a window is a hole in the solid, not a gap between pieces.
import { THREE } from 'threedog';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** @typedef {[number, number, number]} V3 */
/** @typedef {{ u0: number, u1: number, v0: number, v1: number }} Hole  a rectangular hole in a prism's cross-section (s, y) */

/**
 * Replace a geometry's UVs (already in world space) by a box projection in metres: each triangle takes the two world axes that lie in its plane (dominant axis of its normal).
 * Why: a scan has a real size, so a wall, a floor and a beam must show it at the same scale whatever box they came from; the shapes' own 0..1 UVs would stretch it.
 * A texture repeat then covers `tile` metres via `texture.repeat = 1 / tile` (materials.js).
 * Wood grain runs along u, so u follows the shape's longest axis (the longest side of its bounding box): planks run along a floor's long side, a post's grain runs up it,
 * a beam's along it. A triangle that faces along that axis (an end cap) has no long side in its plane and keeps the default axes. One rule for every shape, no per-object cases.
 * @param {THREE.BufferGeometry} g non-indexed, positions in world space
 */
export function worldUV(g) {
  const p = g.attributes.position, uv = new Float32Array(p.count * 2), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  g.computeBoundingBox();
  const size = g.boundingBox.getSize(new THREE.Vector3()), long = size.x >= size.y && size.x >= size.z ? 0 : size.y >= size.z ? 1 : 2;   // 0 x, 1 y, 2 z
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i); b.fromBufferAttribute(p, i + 1); c.fromBufferAttribute(p, i + 2);
    n.crossVectors(b.sub(a), c.sub(a)).set(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z));
    const ax = n.x >= n.y && n.x >= n.z ? 0 : n.y >= n.z ? 1 : 2;   // the axis the triangle faces
    // the two world axes in the triangle's plane: (u, v) by default; turned a quarter turn (u, v) -> (v, -u) when the long axis is the default v (a turn, not a mirror: normal maps keep their handedness)
    const au = /** @type {number} */ (ax === 0 ? 2 : 0), av = /** @type {number} */ (ax === 1 ? 2 : 1), turn = long === av;
    for (let k = 0; k < 3; k++) {
      const x = p.getX(i + k), y = p.getY(i + k), z = p.getZ(i + k), cu = au === 0 ? x : au === 1 ? y : z, cv = av === 0 ? x : av === 1 ? y : z;
      uv[(i + k) * 2] = turn ? cv : cu; uv[(i + k) * 2 + 1] = turn ? -cu : cv;
    }
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

/**
 * Meshes (named region.material) that receive shadows but never cast one. Every caster is drawn again in each of the four sun cascades and the six faces of each
 * shadowed lamp, so a mesh that shades nothing visible still costs up to 16 draw calls: floors, rugs and street slabs lie on the ground (nothing is under them),
 * the two farthest layers and the hills stand beyond the 120 m the cascades cover, and the candles, cups, basin, jug, bucket and embers are a few centimetres
 * across (their shadow is a patch under one millimetre of a 2048 px cascade texel at this range).
 */
const NO_CAST = /^(floor|floor_entry|floor_hall|rug|ground|street|pavement|kerb|house_floor|court_floor|facade_d800|facade_d800_roof|facade_d2500|facade_d2500_roof|hills|candle|cup|basin|jug|bucket|fireplace\.ember)[.]/;

export class Builder {
  /** @param {Record<string, THREE.Material>} mats material by name @param {THREE.Object3D} parent */
  constructor(mats, parent) {
    this.mats = mats; this.parent = parent;
    /** @type {Map<string, { region: string, mat: string, geoms: THREE.BufferGeometry[] }>} */ this.groups = new Map();
    /** @type {THREE.Matrix4[]} */ this.stack = [];
    this.triangles = 0;
  }
  /** Run `fn` with every shape inside placed by `m` (nestable) */
  with(/** @type {THREE.Matrix4} */ m, /** @type {() => void} */ fn) { this.stack.push(m); fn(); this.stack.pop(); }
  /** The matrix of the stack as it stands */
  get current() { const m = new THREE.Matrix4(); for (const s of this.stack) m.multiply(s); return m; }

  /** Add any geometry (indexed or not) under a material name and a region name (the lighting readouts' label of a surface) */
  add(/** @type {THREE.BufferGeometry} */ g, /** @type {string} */ mat, region = '', local = null) {
    if (!this.mats[mat]) throw new Error(`showcase-inn: unknown material '${mat}'`);
    const flat = g.index ? g.toNonIndexed() : g.clone();
    for (const k of Object.keys(flat.attributes)) if (!['position', 'normal', 'uv'].includes(k)) flat.deleteAttribute(k);
    flat.clearGroups();
    const m = this.current; if (local) m.multiply(local);
    flat.applyMatrix4(m);
    if (this.mats[mat].userData.worldUV) worldUV(flat);
    const key = `${region}|${mat}`;
    let grp = this.groups.get(key); if (!grp) this.groups.set(key, grp = { region, mat, geoms: [] });
    grp.geoms.push(flat); this.triangles += flat.attributes.position.count / 3;
    g.dispose();
  }
  /** An axis-aligned box from min to max corners */
  box(/** @type {V3} */ a, /** @type {V3} */ b, /** @type {string} */ mat, region = '') {
    const g = new THREE.BoxGeometry(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    this.add(g, mat, region, new THREE.Matrix4().makeTranslation((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2));
  }
  /** A box of `size` centred on `c`, turned `rotY` degrees about the vertical axis through its centre */
  boxAt(/** @type {V3} */ c, /** @type {V3} */ size, rotY, /** @type {string} */ mat, region = '') {
    const m = new THREE.Matrix4().makeTranslation(...c).multiply(new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(rotY)));
    this.add(new THREE.BoxGeometry(...size), mat, region, m);
  }
  /** A vertical cylinder (axis y), centre of its base at (x, y0, z) */
  post(x, y0, y1, z, r, /** @type {string} */ mat, region = '', seg = 12) {
    this.add(new THREE.CylinderGeometry(r, r, y1 - y0, seg), mat, region, new THREE.Matrix4().makeTranslation(x, (y0 + y1) / 2, z));
  }
  /**
   * A polygon in the plane (s, y) with rectangular holes, extruded along `axis` from a0 to a1.
   * axis 'x': s is z (a wall that runs along z, e.g. the west wall, thickness along x); axis 'z': s is x (a wall that runs along x).
   * @param {{ axis: 'x' | 'z', a0: number, a1: number, poly: [number, number][], holes?: Hole[], mat: string, region?: string }} o
   */
  prism({ axis, a0, a1, poly, holes = [], mat, region = '' }) {
    const shape = new THREE.Shape(poly.map(([s, y]) => new THREE.Vector2(s, y)));
    for (const h of holes) shape.holes.push(new THREE.Path([[h.u0, h.v0], [h.u1, h.v0], [h.u1, h.v1], [h.u0, h.v1]].map(([s, y]) => new THREE.Vector2(s, y))));
    const g = new THREE.ExtrudeGeometry(shape, { depth: a1 - a0, bevelEnabled: false });
    // local (s, y, w) -> world. axis x: (z, y, -x) so the right-handed basis keeps the faces out; axis z: (x, y, z)
    const m = axis === 'x' ? new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-1, 0, 0)).setPosition(a1, 0, 0)
      : new THREE.Matrix4().makeTranslation(0, 0, a0);
    this.add(g, mat, region, m);
  }
  /** A flat-topped wall: rectangle s0..s1 x y0..y1 with holes; `top` is an optional gable polyline [[s, y]...] from s0 to s1 replacing the flat top */
  wall(axis, a0, a1, s0, s1, y0, y1, holes, mat, region = '', top = null) {
    const poly = /** @type {[number, number][]} */ ([[s0, y0], [s1, y0], ...(top ? [...top].reverse() : [[s1, y1], [s0, y1]])]);
    this.prism({ axis, a0, a1, poly, holes, mat, region });
  }

  /** Merge each (region, material) group into one mesh under `parent`; returns { meshes, triangles } */
  finish() {
    let meshes = 0;
    for (const { region, mat, geoms } of this.groups.values()) {
      const merged = mergeGeometries(geoms, false);
      if (!merged) throw new Error(`showcase-inn: could not merge ${region}|${mat}`);
      for (const g of geoms) g.dispose();
      const mesh = new THREE.Mesh(merged, this.mats[mat]);
      mesh.name = region ? `${region}.${mat}` : mat;
      mesh.userData.region = region || undefined;
      mesh.castShadow = mat !== 'glass' && mat !== 'water' && !NO_CAST.test(mesh.name); mesh.receiveShadow = true;
      this.parent.add(mesh); meshes++;
    }
    this.groups.clear();
    return { meshes, triangles: this.triangles };
  }
}

/** A hole in a wall, from a window / door spec: centre u, width w, bottom v0, top v1 */
export const hole = (u, w, v0, v1) => ({ u0: u - w / 2, u1: u + w / 2, v0, v1 });

/**
 * The frame that places a local window / door built at the origin (x along the wall, y up, z out of the wall's outside face) on a wall:
 * `outward` is the outside normal, `at` the world point at the centre of the opening's bottom edge on the wall's mid-plane.
 */
export function onWall(/** @type {V3} */ at, /** @type {V3} */ outward) {
  const ez = new THREE.Vector3(...outward), ey = new THREE.Vector3(0, 1, 0), ex = new THREE.Vector3().crossVectors(ey, ez);
  return new THREE.Matrix4().makeBasis(ex, ey, ez).setPosition(...at);
}
