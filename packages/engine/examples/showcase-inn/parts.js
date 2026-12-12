// @ts-check
// Small repeated parts: window sashes, door leaves, railings. Built in local coordinates (x along the wall, y up, z out of the wall's outside face),
// placed with `b.with(onWall(...), ...)`. Everything is real thickness (frames 5-7 cm, panes 6 mm, leaves 4.5 cm).
import { THREE } from 'threedog';

const rad = THREE.MathUtils.degToRad;
const rotY = (/** @type {number} */ deg) => new THREE.Matrix4().makeRotationY(rad(deg));
const move = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z) => new THREE.Matrix4().makeTranslation(x, y, z);

/**
 * A framed pane with glazing bars between x0 and x1 (local), height h, at depth z: stiles, rails, one vertical and `rows - 1` horizontal bars, a glass pane.
 * @param {import('./build.js').Builder} b
 */
export function sashFrame(b, x0, x1, h, z, rows = 3, region = 'window') {
  const w = x1 - x0, f = 0.05, d = 0.05;
  b.box([x0, 0, z - d / 2], [x0 + f, h, z + d / 2], 'timber', region);
  b.box([x1 - f, 0, z - d / 2], [x1, h, z + d / 2], 'timber', region);
  b.box([x0 + f, 0, z - d / 2], [x1 - f, f, z + d / 2], 'timber', region);
  b.box([x0 + f, h - f, z - d / 2], [x1 - f, h, z + d / 2], 'timber', region);
  b.box([(x0 + x1) / 2 - 0.0125, f, z - 0.0125], [(x0 + x1) / 2 + 0.0125, h - f, z + 0.0125], 'timber', region);
  for (let i = 1; i < rows; i++) { const y = h * i / rows; b.box([x0 + f, y - 0.0125, z - 0.0125], [x1 - f, y + 0.0125, z + 0.0125], 'timber', region); }
  b.box([x0 + f, f, z - 0.003], [x1 - f, h - f, z + 0.003], 'glass', region);
  return w;
}

/**
 * A window in a wall opening of width w and height h (local origin: centre of the opening's bottom edge on the wall's mid-plane): a stone/timber sill,
 * and either a fixed frame (open = 0) or two casement leaves hinged at the jambs and swung `open` degrees inward (the sun then passes through the opening, not the glass).
 * @param {import('./build.js').Builder} b
 */
export function window(b, w, h, thick, { open = 0, rows = 3, region = 'window' } = {}) {
  const zf = thick / 2 - 0.2;   // the frame sits 20 cm back from the outside face
  b.box([-w / 2 - 0.08, -0.05, thick / 2 - 0.02], [w / 2 + 0.08, 0.02, thick / 2 + 0.1], 'stone', region);   // projecting sill
  if (!open) { sashFrame(b, -w / 2, w / 2, h, zf, rows, region); return; }
  const lw = w / 2 - 0.01;
  b.with(move(-w / 2, 0, zf).multiply(rotY(open)), () => sashFrame(b, 0, lw, h, 0, rows, region));
  b.with(move(w / 2, 0, zf).multiply(rotY(-open)), () => sashFrame(b, -lw, 0, h, 0, rows, region));
}

/**
 * A door leaf of width w, height h hinged at x = -w/2 and swung `open` degrees inward (toward -z), with two iron straps. Local origin: centre of the opening's bottom edge.
 * @param {import('./build.js').Builder} b
 */
export function doorLeaf(b, w, h, zf, open = 0, region = 'door') {
  b.with(move(-w / 2, 0.02, zf).multiply(rotY(open)), () => {
    b.box([0, 0, -0.0225], [w - 0.02, h - 0.04, 0.0225], 'door', region);
    for (const y of [0.35, h - 0.5]) b.box([0, y, 0.0225], [w - 0.02, y + 0.09, 0.03], 'iron', region);
    b.box([w - 0.14, 1.0, 0.0225], [w - 0.1, 1.04, 0.05], 'iron', region);   // latch
  });
}

/**
 * A railing from a to c: posts every ~1.2 m, a handrail, a bottom rail and square balusters every 12 cm. a, c are the floor points (the rail follows a slope between them).
 * @param {import('./build.js').Builder} b @param {number[]} a @param {number[]} c
 */
export function railing(b, a, c, height = 1.0) {
  const len = Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]), n = Math.max(1, Math.round(len / 1.2));
  const at = (/** @type {number} */ t) => a.map((v, i) => v + (c[i] - v) * t);
  const dir = new THREE.Vector3(c[0] - a[0], c[1] - a[1], c[2] - a[2]).normalize();
  // a bar along the line, `off` above it: a box rotated from +x onto the line direction
  const bar = (/** @type {number} */ off, /** @type {number} */ th, /** @type {number} */ wd, /** @type {string} */ mat) => {
    const mid = at(0.5), q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
    b.add(new THREE.BoxGeometry(len, th, wd), mat, 'railing', new THREE.Matrix4().compose(new THREE.Vector3(mid[0], mid[1] + off, mid[2]), q, new THREE.Vector3(1, 1, 1)));
  };
  bar(height, 0.05, 0.07, 'timber'); bar(0.12, 0.04, 0.05, 'timber');
  for (let i = 0; i <= n; i++) { const p = at(i / n); b.box([p[0] - 0.045, p[1], p[2] - 0.045], [p[0] + 0.045, p[1] + height, p[2] + 0.045], 'timber', 'railing'); }
  const m = Math.floor(len / 0.12);
  for (let i = 1; i < m; i++) { const p = at(i / m); b.box([p[0] - 0.012, p[1] + 0.12, p[2] - 0.012], [p[0] + 0.012, p[1] + height, p[2] + 0.012], 'timber', 'railing'); }
}
