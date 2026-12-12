// @ts-check
// What stands inside: lobby (rug, long table, benches, bar, shelves and bottles, hearth chairs, floor lamp), the guest room, the corridor sconce.
// Lamp bodies are here (brass, glass chimney); the lights and flames are lamps.js, from the table in lamp-table.js.
import { THREE } from 'threedog';
import { RUG, Y, CORRIDOR } from './plan.js';
import { onWall } from './build.js';

const cyl = (/** @type {import('./build.js').Builder} */ b, x, y0, y1, z, r0, r1, /** @type {string} */ mat, region = 'prop', open = false) =>
  b.add(new THREE.CylinderGeometry(r1, r0, y1 - y0, 16, 1, open), mat, region, new THREE.Matrix4().makeTranslation(x, (y0 + y1) / 2, z));

/** A table of top size (lx, lz) at height h, centred on (cx, cz) with floor level y: top 4 cm, four legs, a stretcher */
function table(/** @type {import('./build.js').Builder} */ b, cx, cz, lx, lz, h, y = 0, mat = 'oak') {
  b.box([cx - lx / 2, y + h - 0.04, cz - lz / 2], [cx + lx / 2, y + h, cz + lz / 2], mat, 'table');
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = cx + sx * (lx / 2 - 0.1), z = cz + sz * (lz / 2 - 0.1);
    b.box([x - 0.045, y, z - 0.045], [x + 0.045, y + h - 0.04, z + 0.045], mat, 'table');
  }
  b.box([cx - lx / 2 + 0.1, y + 0.25, cz - 0.02], [cx + lx / 2 - 0.1, y + 0.29, cz + 0.02], mat, 'table');
}
/** A bottle: body and neck, dark green glass */
function bottle(/** @type {import('./build.js').Builder} */ b, x, y, z, s = 1) {
  cyl(b, x, y, y + 0.2 * s, z, 0.04 * s, 0.04 * s, 'bottle', 'bottle');
  cyl(b, x, y + 0.2 * s, y + 0.3 * s, z, 0.015 * s, 0.015 * s, 'bottle', 'bottle');
}
/** An oil lamp: brass base and font, glass chimney */
function oilLamp(/** @type {import('./build.js').Builder} */ b, x, y, z) {
  cyl(b, x, y, y + 0.03, z, 0.07, 0.07, 'brass', 'lamp');
  cyl(b, x, y + 0.03, y + 0.11, z, 0.05, 0.06, 'brass', 'lamp');
  cyl(b, x, y + 0.11, y + 0.3, z, 0.035, 0.05, 'glass', 'lamp', true);
}
/** An armchair facing -z (rotated by rotY): seat, back, two arms, short legs */
function armchair(/** @type {import('./build.js').Builder} */ b, cx, cz, rotY, y = 0) {
  b.with(new THREE.Matrix4().makeTranslation(cx, y, cz).multiply(new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(rotY))), () => {
    b.box([-0.35, 0.15, -0.35], [0.35, 0.45, 0.35], 'cloth', 'armchair');
    b.box([-0.35, 0.45, 0.2], [0.35, 0.95, 0.35], 'cloth', 'armchair');
    for (const s of [-1, 1]) b.box([s * 0.35 - (s > 0 ? 0 : 0.1), 0.45, -0.35], [s * 0.35 + (s > 0 ? 0.1 : 0), 0.65, 0.35], 'cloth', 'armchair');
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.box([sx * 0.3 - 0.03, 0, sz * 0.3 - 0.03], [sx * 0.3 + 0.03, 0.15, sz * 0.3 + 0.03], 'oak', 'armchair');
  });
}

/** @param {import('./build.js').Builder} b */
export function buildFurniture(b) {
  // ---- lobby ----
  b.box([RUG.x0, 0, RUG.z0], [RUG.x1, 0.015, RUG.z1], 'wool', 'rug');
  table(b, 6.0, -3.2, 3.0, 0.85, 0.78);
  for (const z of [-3.95, -2.45]) { b.box([4.7, 0.42, z - 0.15], [7.3, 0.46, z + 0.15], 'oak', 'bench'); for (const x of [4.8, 7.2]) b.box([x - 0.04, 0, z - 0.12], [x + 0.04, 0.42, z + 0.12], 'oak', 'bench'); }
  // bar along the east end, the backbar shelves on the wall behind it
  b.box([10.8, 0, -7.0], [11.7, 1.0, -4.0], 'varnished', 'bar');
  b.box([10.7, 1.0, -7.1], [11.8, 1.05, -3.9], 'varnished', 'bar');
  b.box([10.6, 0.2, -6.9], [10.66, 0.24, -4.1], 'brass', 'bar');    // brass foot rail
  b.box([10.6, 0.9, -6.9], [10.64, 0.94, -4.1], 'brass', 'bar');    // brass rail along the front
  for (const y of [1.2, 1.7]) {
    b.box([12.25, y, -7.0], [12.6, y + 0.04, -4.0], 'oak', 'shelf');
    for (let z = -6.8; z < -4.1; z += 0.35) bottle(b, 12.42, y + 0.04, z, 0.9 + 0.2 * Math.abs(Math.sin(z * 7)));
  }
  for (const z of [-6.85, -4.15]) b.box([12.25, 0, z - 0.04], [12.35, 2.1, z + 0.04], 'oak', 'shelf');
  for (const z of [-6.4, -5.7, -4.6]) cyl(b, 11.25, 1.05, 1.15, z, 0.04, 0.035, 'tin', 'cup');   // pewter cups on the bar
  bottle(b, 11.45, 1.05, -6.6, 1.1); bottle(b, 11.45, 1.05, -6.45, 1.0); bottle(b, 11.0, 1.05, -4.2, 1.1);
  oilLamp(b, 11.25, 1.05, -5.2);
  cyl(b, 1.6, 0, 0.9, 2.2, 0.33, 0.36, 'oak', 'barrel');   // in the entry room, out of the lobby's camera lines
  // hearth: two armchairs on the rug facing the fire, an oil floor lamp
  armchair(b, 4.9, -4.8, 180); armchair(b, 7.3, -4.8, 180);
  cyl(b, 3.5, 0, 0.02, -6.7, 0.18, 0.18, 'iron', 'lamp'); cyl(b, 3.5, 0.02, 1.4, -6.7, 0.015, 0.015, 'iron', 'lamp');
  oilLamp(b, 3.5, 1.4, -6.7);

  // ---- guest room (south room next to the west window; floor at 3.9 m) ----
  const f = Y.floor2;
  b.box([2.4, f + 0.2, 3.0], [4.4, f + 0.4, 4.1], 'oak', 'bed');
  for (const x of [2.45, 4.35]) for (const z of [3.05, 4.05]) b.box([x - 0.04, f, z - 0.04], [x + 0.04, f + 0.2, z + 0.04], 'oak', 'bed');
  b.box([2.45, f + 0.4, 3.05], [4.35, f + 0.58, 4.05], 'linen', 'bed');
  b.box([4.0, f + 0.58, 3.15], [4.3, f + 0.68, 3.95], 'linen', 'bed');
  b.box([1.3, f, 3.1], [2.3, f + 0.5, 3.9], 'oak', 'chest');
  b.box([2.0, f, 7.1], [3.0, f + 0.85, 7.6], 'oak', 'washstand');
  b.add(new THREE.CylinderGeometry(0.24, 0.17, 0.1, 20), 'copper', 'basin', new THREE.Matrix4().makeTranslation(2.5, f + 0.9, 7.35));
  cyl(b, 2.8, f + 0.85, f + 1.05, 7.4, 0.05, 0.07, 'tin', 'jug');
  oilLamp(b, 2.2, f + 0.85, 7.35);

  // ---- corridor: one iron wall sconce on the north wall half-way along ----
  b.with(onWall([8.0, 5.7, CORRIDOR.z0], [0, 0, 1]), () => {   // on the corridor face of the partition (z = 0.1)
    b.box([-0.03, 0, 0], [0.03, 0.18, 0.02], 'iron', 'sconce');
    b.box([-0.02, 0.1, 0.02], [0.02, 0.13, 0.14], 'iron', 'sconce');
    cyl(b, 0, 0.13, 0.17, 0.12, 0.03, 0.04, 'iron', 'sconce');
  });
}
