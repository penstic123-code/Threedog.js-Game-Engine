// Test page for baked lightmaps (render/lightmap.js): the analytic quads of tests/fixtures/lightmap/scene.mjs, mounted from tests/fixtures/lightmap/quads/ by the
// engine's own start-up read (createEngine({ lightmap })), seen from straight above with no light but the map. ?map=0: the same scene without the bake (draw-count baseline).
// picture: false so no default sun or sky light is in the scene: what shows is the map alone (the hemisphere / ambient rules are the native owner check's).
// ?late=1: the directory is loaded by hand after start() (the "after the first draw" path). ?day=1: the time-of-day variant (quads-day/: two keys and a light group "hall"),
// with a clock the test sets (the 'timeOfDay' measure, as a calendar registers it) and the hall lamp, put under the floor so it lights no quad directly.
import * as TG from 'three/webgpu';
import { createEngine, THREE } from '../../index.js';
import { QUADS, quadGeometry, ALBEDO, pixel as pixel1, DAY, dayScale, dayLamp } from '../fixtures/lightmap/scene.mjs';
import { placeOf, isPlaced } from '../../render/lightmapPlace.js';
import { checkScene, skySignature, textureSignature, materialsByPage, sceneMeshes } from '../../render/lightmapSign.js';
import * as TSL from 'three/tsl';

const url = new URLSearchParams(location.search), withMap = url.get('map') !== '0', late = url.has('late'), day = url.has('day');
const DIR = day ? '/fixtures/lightmap/quads-day/' : '/fixtures/lightmap/quads/';
/** the day variant's clock and the expected light's scale (set by the test: time 0-1, w = key 1's weight at that time, hall = lamp strength ratio) */
const clock = { time: 0.3, w: 0, hall: 1 };
const pixel = (x, z, page) => pixel1(x, z, page).map((v, c) => day ? v * dayScale(clock.w, Array.isArray(clock.hall) ? clock.hall[c] : clock.hall) : v);
const engine = createEngine({ canvas: document.getElementById('view'), headless: true, ui: { loading: false }, saveKey: 'threedog-lightmap-test', pixelRatio: 1, adaptiveResolution: false, urlState: false,
  picture: false, batching: { minCount: 4 }, lightmap: withMap && !late ? DIR : false });
if (day) {
  engine.audio.measure('timeOfDay', () => clock.time);
  engine.scene.add(dayLamp(TG));
}
const geometry = quadGeometry(TG), material = new TG.MeshLambertMaterial({ color: new TG.Color(ALBEDO, ALBEDO, ALBEDO) });
const meshes = {};
for (const q of QUADS) {
  const m = new THREE.Mesh(geometry, material); m.name = q.name; m.position.set(q.x, 0, q.z); m.userData.static = true; m.userData.batch = true;
  engine.add(m); meshes[q.name] = m;
}
// straight down over x in [-4.5, 4.5], z in [-1, 3.5]: 16 px per metre
const camera = new THREE.OrthographicCamera(-4.5, 4.5, 2.25, -2.25, 0.1, 50);
camera.position.set(0, 5, 1.25); camera.up.set(0, 0, -1); camera.lookAt(0, 0, 1.25); camera.updateMatrixWorld(true);
// the frame as linear floats, no post chain: W x H RGBA, row 0 = top. Every pixel of a quad can be compared with pixel() of the fixture (its expected value)
const W = 144, H = 72, target = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
async function shot() {
  const R = engine.renderer;
  engine.gfx.renderOnce(target, camera);   // the engine's own one-off draw (it resets the draw counters three keys its attribute uploads on, as every engine frame does)
  const px = new Float32Array(await R.readRenderTargetPixelsAsync(target, 0, 0, W, H)).slice();    // a copy: the renderer may hand the same buffer back for the next read
  // the readback's row order is the backend's (WebGL reads bottom row first): put row 0 at the top by which order puts the quads where the camera sees them
  const bg = px[0], covered = (r, i, j) => Math.abs(px[(r * W + i) * 4] - bg) > 1e-3;
  let straight = 0, flipped = 0;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i += 3) { const q = !!under(i, j).q; straight += covered(j, i, j) === q; flipped += covered(H - 1 - j, i, j) === q; }
  if (flipped > straight) { const out = new Float32Array(px.length); for (let j = 0; j < H; j++) out.set(px.subarray((H - 1 - j) * W * 4, (H - j) * W * 4), j * W * 4); return out; }
  return px;
}
/** Per pixel centre: the world point under it and the quad that covers it (null when none, or within 2 cm of a quad's edge where coverage is partial) */
function under(i, j) {
  const p = new THREE.Vector3((i + 0.5) / W * 2 - 1, 1 - (j + 0.5) / H * 2, 0).unproject(camera);
  const q = QUADS.find(q => Math.abs(p.x - q.x) < 0.5 - 0.02 && Math.abs(p.z - q.z) < 0.5 - 0.02);
  return { x: p.x, z: p.z, q: q ?? null };
}
/** Every covered pixel's difference from the fixture's analytic light, in 1/255 units: { mean, p99, max, n } of the largest channel difference, and `signed` the mean of
 *  (read - analytic) over pixels and channels (a bias to one side, such as a format rounding toward zero, shows there and not in the mean of absolutes) */
async function pixels() {
  const px = await shot(), d = [], sample = [];
  let signed = 0;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const u = under(i, j); if (!u.q) continue;
    const e = pixel(u.x, u.z, u.q.page), o = (j * W + i) * 4;
    if (sample.length < 40 && (i + j) % 17 === 0) sample.push([u.q.name, Array.from(px.slice(o, o + 3)).map(v => +v.toFixed(3)), e.map(v => +v.toFixed(3))]);
    d.push(Math.max(...[0, 1, 2].map(c => Math.abs(px[o + c] - e[c]))) * 255);
    for (let c = 0; c < 3; c++) signed += (px[o + c] - e[c]) * 255 / 3;
  }
  d.sort((a, b) => a - b);
  return { mean: d.reduce((a, v) => a + v, 0) / d.length, p99: d[Math.floor(d.length * 0.99)], max: d[d.length - 1], n: d.length, signed: signed / d.length, sample };
}
window.threedogTest = { THREE, engine, meshes, camera, geometry, material, DIR, W, H, shot, under, pixel, pixels, placeOf, isPlaced, checkScene, skySignature, textureSignature, materialsByPage, sceneMeshes, TSL, QUADS, clock };
window.engine = engine;
await engine.start();
if (withMap && late) window.threedogTest.lm = await engine.gfx.lightmap.load(DIR);
window.lightmapReady = true;
