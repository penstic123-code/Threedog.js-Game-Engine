// The lightmap fixture, shared by its generator (make.mjs) and the pages that mount it (tests/lightmap/main.js, packages/native/examples/lightmap-fixture-check.mjs).
// Everything is analytic: a 1 x 1 m quad lies flat at (x, 0, z), its uv1 is (x', z') inside the quad + 0.5, and the light at a world point is a linear function of it, so
// a page texel holds the value of that function at the texel centre and bilinear sampling gives it back exactly (up to RGB9E5's 9 mantissa bits). A pixel's expected
// value is then arithmetic, not a second renderer's opinion.
export const PAGE = 32, CHART = 4;   // page side and chart side in texels: s = CHART / PAGE
/** The block edge in metres and the block each page belongs to: the pages are far apart on purpose, so a stream source can stand in one block and not reach the other (a page's block is its streaming address, not where its quads are drawn) */
export const CHUNK = 4, PAGE_CHUNK = [[0, 0], [8, 0]];
export const ALBEDO = 0.5, PAGE_SCALE = [1, 2];   // page 1 holds twice the light of page 0, so a quad read from the wrong page is off by a factor
/** name, world x, world z, page, chart origin in texels */
export const QUADS = [
  { name: 'seamL', x: -0.5, z: 0, page: 0, tx: 2, ty: 2 },     // the two share the edge x = 0 but their charts are far apart in the page: the seam
  { name: 'seamR', x: 0.5, z: 0, page: 0, tx: 22, ty: 8 },
  { name: 'other', x: 2.5, z: 0, page: 1, tx: 2, ty: 2 },
  ...Array.from({ length: 8 }, (_, i) => ({ name: `rep${i}`, x: -3.5 + i, z: 2, page: i % 2, tx: 2 + 6 * (i >> 1), ty: 14 + (i % 2) * 6 })),   // eight copies of one geometry + one material, on two pages: one batch
];
/** The light at a world point, before the page's scale: what the three layers (sun, sky, local) add up to */
export const light = (/** @type {number} */ x, /** @type {number} */ z) => [1 + 0.25 * x, 1 + 0.2 * z, 0.5];
export const LAYERS = { 'sun.k0': 0.5, 'sky.k0': 0.25, 'local.static': 0.25 };
/** The time-of-day variant (quads-day/): two keys at 0.3 and 0.7 whose sun layers differ by 3x, and a light group "hall" baked with one lamp of intensity 2. The keys carry no
 *  sun or sky level (0), so the weather leaves them alone and a page is exactly (1 - w) x key 0 + w x key 1 + the groups x their strength ratio */
export const DAY = {
  keys: [{ id: 'k0', time: 0.3 }, { id: 'k1', time: 0.7 }],
  layers: { 'sun.k0': 0.5, 'sun.k1': 1.5, 'sky.k0': 0.25, 'sky.k1': 0.25, 'local.static': 0.25, 'local.hall': 0.25 },
  lamp: { name: 'lamp', intensity: 2 },
};
/** The hall lamp as the test page builds it and the fixture signs it: under the floor with a short reach, so it lights no quad directly (its light is the baked layer only)
 *  @param {any} THREE three or three/webgpu */
export const dayLamp = THREE => { const l = new THREE.PointLight(0xffffff, DAY.lamp.intensity, 0.5); l.name = DAY.lamp.name; l.userData.bakeGroup = 'hall'; l.position.set(0, -20, 0); return l; };
/** What the day variant's light is, as a multiple of light(): w = the weight of key 1, hall = the hall lamps' strength now over the bake's (one channel's, when the lamp's colour changed) */
export const dayScale = (/** @type {number} */ w, /** @type {number} */ hall) => 0.5 * (1 - w) + 1.5 * w + 0.25 + 0.25 + 0.25 * hall;

/** One unit quad, y up; the source geometry every quad shares. No uv1: the unwrapped layout comes from the uv1 file @param {any} THREE */
export function quadGeometry(THREE) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5]), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 2, 1, 1, 2, 3]), 1));
  return g;
}
/** The unwrapped layout of quadGeometry: the same four vertices plus a fifth that repeats vertex 3 (a seam cut, so the loader's gather has real work), uv1 = position + 0.5 */
export const UNWRAP = {
  vertices: 4, from: Uint32Array.from([0, 1, 2, 3, 3]), index: Uint32Array.from([0, 2, 1, 1, 2, 4]),
  uv1: Float32Array.from([0, 0, 1, 0, 0, 1, 1, 1, 1, 1]),
};
/** The expected linear light of a world point on a quad of this page, as the pixel shows it (albedo / pi * E) */
export const pixel = (/** @type {number} */ x, /** @type {number} */ z, /** @type {number} */ page) => light(x, z).map(v => ALBEDO * v * PAGE_SCALE[page] / Math.PI);
