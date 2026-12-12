// @ts-check
// Outside the inn: ground, street, two low houses opposite, trough and lantern pole, the east courtyard (pergola, well, tree, washing), and four far layers.
// The far layers are the same plaster facade at 30, 150, 800 and 2500 m from the far_layers camera, each the same angular size, side by side: a light fall-off
// reading (aerial perspective) compares like with like. Hills stand behind the two farthest.
import { THREE } from 'threedog';
import { Y, STREET, COURT, ROOF } from './plan.js';
import { hole, onWall } from './build.js';
import { window, doorLeaf } from './parts.js';
import { FAR } from './views.js';

const cyl = (/** @type {import('./build.js').Builder} */ b, x, y0, y1, z, r0, r1, /** @type {string} */ mat, region = 'prop', seg = 12) =>
  b.add(new THREE.CylinderGeometry(r1, r0, y1 - y0, seg), mat, region, new THREE.Matrix4().makeTranslation(x, (y0 + y1) / 2, z));

/**
 * A low house with the ridge along z: stone walls to the eave, gables north and south, a slate roof, a door and windows on both long sides.
 * @param {import('./build.js').Builder} b
 */
function house(b, { x0, x1, z0, z1, eave }) {
  const t = 0.45, half = (x1 - x0) / 2, xm = (x0 + x1) / 2, ridge = eave + ROOF.pitch * half;
  const top = /** @type {[number, number][]} */ ([[x0, eave], [xm, ridge], [x1, eave]]);
  const doorZ = (z0 + z1) / 2, wins = [z0 + 2.2, z1 - 2.2];
  b.box([x0 + t, Y.foot, z0 + t], [x1 - t, 0, z1 - t], 'oak', 'house_floor');
  b.wall('x', x1 - t, x1, z0 + t, z1 - t, Y.foot, eave, [hole(doorZ, 1.0, 0.02, 2.2), ...wins.map(z => hole(z, 0.9, 1.0, 2.2))], 'plaster', 'house_wall');
  b.wall('x', x0, x0 + t, z0 + t, z1 - t, Y.foot, eave, wins.map(z => hole(z, 0.9, 1.0, 2.2)), 'plaster', 'house_wall');
  b.wall('z', z0, z0 + t, x0, x1, Y.foot, eave, [], 'plaster', 'house_wall', top);
  b.wall('z', z1 - t, z1, x0, x1, Y.foot, eave, [hole(xm, 0.9, 1.6, 2.7)], 'plaster', 'house_wall', top);
  b.with(onWall([x1 - t / 2, 0.02, doorZ], [1, 0, 0]), () => doorLeaf(b, 1.0, 2.2, 0.1));
  for (const z of wins) { b.with(onWall([x1 - t / 2, 1.0, z], [1, 0, 0]), () => window(b, 0.9, 1.2, t)); b.with(onWall([x0 + t / 2, 1.0, z], [-1, 0, 0]), () => window(b, 0.9, 1.2, t)); }
  const R = half + 0.5, d = ROOF.thick * Math.hypot(1, ROOF.pitch), uy = eave - ROOF.pitch * 0.5;
  b.prism({ axis: 'z', a0: z0 - 0.4, a1: z1 + 0.4, mat: 'slate', region: 'house_roof', poly: [[xm - R, uy], [xm, ridge], [xm + R, uy], [xm + R, uy + d], [xm, ridge + d], [xm - R, uy + d]] });
}

/** @param {import('./build.js').Builder} b */
export function buildOutside(b) {
  // ground (big enough to reach the far layers), the cobbled street with a kerb, the paved strip along the facade
  b.box([-9000, -3, -9000], [9000, Y.ground, 9000], 'earth', 'ground');
  b.box([STREET.x0, -0.6, STREET.z0], [STREET.x1, -0.2, STREET.z1], 'cobble', 'street');
  b.box([STREET.x1, -0.6, -40], [0, -0.15, 40], 'flag', 'pavement');
  b.box([STREET.x1 - 0.2, -0.2, STREET.z0], [STREET.x1, -0.1, STREET.z1], 'stone', 'kerb');
  // two low houses opposite, a gap between them (the far_layers camera looks through it)
  house(b, { x0: -27, x1: -18.5, z0: -15, z1: -5, eave: 3.2 });
  house(b, { x0: -26, x1: -18.5, z0: 16, z1: 26, eave: 3.0 });   // well south of the sun's cone through the lobby windows (an 8-degree sun is blocked by any roof within 40 m)
  // stone trough (open box with still water) under the lobby windows, a lantern pole (the lantern itself: lamps.js)
  b.box([-1.8, -0.6, -1.9], [-0.9, 0.1, 0.1], 'stone', 'trough');   // base
  b.box([-1.8, 0.1, -1.9], [-1.7, 0.5, 0.1], 'stone', 'trough'); b.box([-1.0, 0.1, -1.9], [-0.9, 0.5, 0.1], 'stone', 'trough');
  b.box([-1.7, 0.1, -1.9], [-1.0, 0.5, -1.8], 'stone', 'trough'); b.box([-1.7, 0.1, 0.0], [-1.0, 0.5, 0.1], 'stone', 'trough');
  b.box([-1.7, 0.38, -1.8], [-1.0, 0.39, 0.0], 'water', 'trough_water');   // still water 12 cm below the rim
  cyl(b, -3.4, -0.2, 3.4, -6, 0.07, 0.09, 'oak', 'pole');
  b.box([-3.4, 3.1, -6.04], [-2.7, 3.16, -5.96], 'oak', 'pole');

  // ---- courtyard ----
  b.box([COURT.x0, -0.6, COURT.z0], [COURT.x1, -0.1, COURT.z1], 'flag', 'court_floor');
  b.box([COURT.x0, -0.1, COURT.z0], [COURT.x1, 1.8, COURT.z0 + 0.35], 'stone', 'court_wall');
  b.box([COURT.x0, -0.1, COURT.z1 - 0.35], [COURT.x1, 0.9, COURT.z1], 'stone', 'court_wall');   // low on the south side: the evening sun comes over it
  b.box([COURT.x1 - 0.35, -0.1, COURT.z0 + 0.35], [COURT.x1, 1.8, COURT.z1 - 0.35], 'stone', 'court_wall');
  // pergola: 12 posts, cross beams and slats; the low sun throws a lattice of light under it
  const px = [24, 26, 28, 30], pz = [3.5, 5.5, 7.5];   // in the south half: the sun from the south-west clears the inn's south end there
  for (const x of px) for (const z of pz) b.box([x - 0.07, -0.1, z - 0.07], [x + 0.07, 2.7, z + 0.07], 'oak', 'pergola');
  for (const x of px) b.box([x - 0.06, 2.7, pz[0] - 0.3], [x + 0.06, 2.85, pz[2] + 0.3], 'oak', 'pergola');
  for (let x = 23.9; x < 30.1; x += 0.4) b.box([x, 2.85, pz[0] - 0.3], [x + 0.05, 2.9, pz[2] + 0.3], 'oak', 'pergola');
  // well with a roofed frame
  b.add(new THREE.LatheGeometry([[0.55, -0.1], [0.85, -0.1], [0.85, 0.9], [0.55, 0.9]].map(([r, y]) => new THREE.Vector2(r, y)), 20), 'stone', 'well', new THREE.Matrix4().makeTranslation(31, 0, -4));
  for (const dz of [-0.95, 0.95]) b.box([30.94, 0.9, -4 + dz - 0.05], [31.04, 2.4, -4 + dz + 0.05], 'oak', 'well');
  b.box([30.9, 2.4, -5.1], [31.1, 2.5, -2.9], 'oak', 'well');
  cyl(b, 31, 1.4, 1.6, -4, 0.12, 0.14, 'tin', 'bucket');
  // a tree: trunk and a canopy of overlapping blobs
  cyl(b, 23.5, -0.1, 3.8, 0.5, 0.22, 0.32, 'bark', 'tree', 10);
  for (const [dx, dy, dz, r] of [[0, 5.3, 0, 2.2], [1.3, 4.6, 0.8, 1.6], [-1.2, 4.7, -0.9, 1.7], [0.4, 6.6, -0.4, 1.4], [-0.6, 4.4, 1.4, 1.3]])
    b.add(new THREE.IcosahedronGeometry(r, 1), 'leaf', 'tree', new THREE.Matrix4().makeTranslation(23.5 + dx, dy, 0.5 + dz));
  // washing: a line between two posts, three cloths hung on it
  for (const z of [-7, -3]) cyl(b, 22.5, -0.1, 2.3, z, 0.04, 0.05, 'oak', 'washing', 8);
  b.box([22.49, 2.15, -7], [22.51, 2.17, -3], 'iron', 'washing');
  for (const [z, w, h] of [[-6.6, 0.7, 1.0], [-5.5, 0.9, 0.8], [-4.3, 0.6, 1.1]]) b.box([22.47, 2.15 - h, z], [22.53, 2.15, z + w], 'linen', 'washing');

  // ---- four far layers, each the same plaster facade at the same angular size (13 deg wide) ----
  FAR.layers.forEach(({ name, d, deg }) => {
    const w = 2 * d * Math.tan(THREE.MathUtils.degToRad(6.5)), h = 0.18 * d, depth = 0.6 * w;
    const xc = FAR.pos[0] - d, zc = FAR.pos[2] + d * Math.tan(THREE.MathUtils.degToRad(deg));
    b.box([xc - depth, Y.ground, zc - w / 2], [xc, h, zc + w / 2], 'plaster', name);
    b.prism({ axis: 'z', a0: zc - w / 2 - 0.02 * d, a1: zc + w / 2 + 0.02 * d, mat: 'slate', region: `${name}_roof`, poly: [[xc - depth - 0.03 * d, h - 0.03 * d], [xc - depth / 2, h + 0.3 * w * 0.5], [xc + 0.03 * d, h - 0.03 * d]] });
  });
  // hills behind the two farthest layers: wide cones (one mound at 800 m, a ridge line at 2.5 km)
  for (const { x, r, hgt, z } of [{ x: FAR.pos[0] - 1900, r: 900, hgt: 250, z: 0 }, { x: FAR.pos[0] - 5200, r: 2200, hgt: 900, z: 0 }])
    b.add(new THREE.ConeGeometry(r, hgt, 24), 'hill', 'hills', new THREE.Matrix4().makeTranslation(x, Y.ground + hgt / 2, z));
}
