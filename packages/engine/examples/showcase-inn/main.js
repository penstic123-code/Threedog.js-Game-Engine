// @ts-check
// Showcase inn (page /showcase-inn.html): an original two-storey stone-and-timber inn with a street, a courtyard and four far layers, lit by the engine's sky and by its 14 lamps and fires.
// A showcase for light and picture depth, and a ruler for the presets (docs/plans/2026-12-08-showcase-inn-design.md): solid walls with real holes, CC0 KTX2 scans for stone,
// plaster, timber, floors and cloth plus parametric metals and glass, lamps and fires in lumens and kelvin with smoke and dust. The picture's light is the sun and sky of `calendar` + `sky` + `fog` and the lamps; no hand-written ambient light,
// URL: ?cam=<view> &time=<afternoon|golden|blue|night|loop|HH:MM> &preset=<low|medium|high>   (params.js, views.js)
import { params, query } from './params.js';   // query: ?time=golden turned into a clock the engine's URL state reads
import { createEngine, fixedRig, lightPool, particles, parseClock, THREE } from 'threedog';
import { calendar, sky, fog, settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { createMaterials } from './materials.js';
import { Builder } from './build.js';
import { buildInn } from './inn.js';
import { buildFurniture } from './furniture.js';
import { buildOutside } from './outside.js';
import { buildLampBodies, lightLamps } from './lamps.js';
import { addSmokeAndDust } from './smoke.js';
import { VIEWS, TIMES, LOOP } from './views.js';
import { lightPaths } from './light-paths.js';

const engine = createEngine({ canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, ui: { loading: false }, saveKey: 'threedog-showcase-inn' });
// fog: a Koschmieder visibility of about 2 km is an extinction of 3.912 / 2000 = 0.00196 per metre; it thins with height over a scale of 250 m (falloff 1/250)
// ?time=loop: a day that lasts LOOP.seconds of real time per (to - from) of the clock, so from -> to takes LOOP.seconds; at `to` the clock goes back to `from`
const loopSpan = parseClock(LOOP.to, 24) - parseClock(LOOP.from, 24);
engine.use(calendar(params.loop ? { time: params.clock, dayLength: LOOP.seconds / loopSpan } : { ...presets.calendar.fixedTime, time: params.clock }), sky(), fog({ density: 0.00196, falloff: 0.004 }), settings(),
  // 14 lamps, one real light each: 12 plain and 2 that cast shadows (the hearth and the corridor sconce, the one a leak would show in) (the low preset turns the shadows off; lamps.js, lamp-table.js)
  lightPool({ point: 12, shadows: 2 }), particles());
if (params.loop) {
  engine.calendar.add({ at: LOOP.to, run: () => { engine.calendar.timeOfDay = parseClock(LOOP.from, 24); } });
}
engine.cameras.add(fixedRig({ shots: Object.fromEntries(Object.entries(VIEWS).map(([n, v]) => [n, { position: v.position, lookAt: v.lookAt, fov: v.fov }])), start: params.cam }));

// ---- the scene: shapes merged to one mesh per (region, material), every mesh carries userData.region ----
const root = new THREE.Group(); root.name = 'showcase-inn'; engine.scene.add(root);
const b = new Builder(createMaterials(engine), root);
buildInn(b); buildFurniture(b); buildOutside(b); buildLampBodies(b);
const built = b.finish();
const lamps = lightLamps(engine, root);
addSmokeAndDust(engine, root);

/** Switch to a view by name (the op below, the URL and tests use the same door) */
engine.ops.define('showcaseInn.view', {
  desc: `Cut to a named view: ${Object.keys(VIEWS).join(', ')}`, args: { name: 'string' },
  can: (e, { name }) => (VIEWS[name] ? true : 'unknownView'),
  run: (e, { name }) => { state.cam = name; /** @type {any} */ (engine.cameras.live().rig).cut(name); return name; },
  reasons: { unknownView: `View names: ${Object.keys(VIEWS).join(', ')}` },
});
const state = { cam: params.cam };
engine.describe.add('showcaseInn', () => ({
  view: state.cam, time: params.timeName, loop: params.loop ? LOOP : null, clock: engine.calendar.clock ?? params.clock,
  sunElevationDeg: +THREE.MathUtils.radToDeg(engine.gfx.sky.sun.elevation).toFixed(1), meshes: built.meshes, triangles: built.triangles,
  // the requested preset and the path each indirect-light item takes at it, read from the engine (light-paths.js)
  requestedPreset: params.preset, paths: lightPaths(engine),
  // what lights the scene, as the engine has it: every light with its intensity (scene units) and whether it casts a shadow, and the sun's shadow box
  lights: lightsNow(),
  // each lamp as declared (lumens, kelvin, colour) and how bright it is now against its full value
  lamps: lamps.describe(),
}));
function lightsNow() {
  /** @type {any[]} */ const out = [];
  engine.scene.traverse(o => { const l = /** @type {any} */ (o); if (l.isLight) out.push({ type: l.type, intensity: +l.intensity.toFixed(3), shadow: l.castShadow, ...(l.shadow?.camera?.isOrthographicCamera && l.castShadow ? { box: [l.shadow.camera.left, l.shadow.camera.right, l.shadow.camera.top, l.shadow.camera.bottom, l.shadow.camera.near, l.shadow.camera.far].map(v => +v.toFixed(1)), at: l.position.toArray().map(v => +v.toFixed(1)), to: l.target.position.toArray().map(v => +v.toFixed(1)) } : {}) }); });
  return out;
}
if (params.badCam) console.warn(`showcase-inn: unknown ?cam=${params.badCam}; views: ${Object.keys(VIEWS).join(', ')}`);
if (params.badTime) console.warn(`showcase-inn: unknown ?time=${params.badTime}; use ${Object.keys(TIMES).join(', ')} or HH:MM`);

// the far layers go out to 2.5 km and the ridge behind them to 6 km, past the default far plane (1500 m) and with no terrain to set a view range: the game's own
// entry on the shared far value says how far this scene reaches (the fog's end follows camera.far)
engine.mod('view.far.base', { owner: 'showcase-inn', set: 7000 });
engine.host.setParams(query);   // before start: the URL state reads the query then
// A building interior is lit by the sky through its openings: automatic GI lays the probe bricks under the roofs (off by default in the engine, render/gi.js; the load gate passes for this scene).
engine.gfx.gi.set({ auto: true });
if (params.preset) engine.settings.applyPreset(params.preset);   // before start: the first frames are drawn at this preset (sky map size, AO resolution, sun map)
await engine.start();
// the engine read the clock from the URL (params.js wrote 17:00); put the word back so a reload loops again
if (params.loop) { const q = engine.host.params(); q.set('time', 'loop'); engine.host.setParams(q); }
Object.assign(globalThis, { engine, showcaseInn: { root, built, THREE } });
