// @ts-check
// Perf island: a small floating island built only from the engine's public entry points.
// A meadow with a river, round trees, a wheat field and a flock of sheep on an island with a ragged rim, over a pale backdrop with no horizon.
// Parameters (params.js): time day | dusk | night, weather clear | snow, view overview | flock | field | river | rim.
// main.js holds wiring only: modules, the island's terrain functions, view switching and the snow-to-winter link. Objects are content (rule R33),
// the whole picture is plain three.js in picture/.
import { params, query, VIEW_NAMES } from './params.js';   // query: ?time=dusk style words turned into what the engine's URL state reads
import { createEngine, fixedRig } from '../../index.js';
import { content } from '@threedog/kits/rpg';
import { openWorld } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { createPicture } from './picture/index.js';
import { GROUND } from './picture/palette.js';
import { mat } from './picture/materials.js';
import packs from './assets.js';
import data from './content/index.js';
import { VIEWS } from './views.js';

// ---------- 1. The island: outline, height and ground types are world rules, so they live here, not in picture/ ----------
// Every function runs in terrain workers: pure, only its parameters and Math (recipe 17 §2).
const island = {
  ...GROUND,
  material: mat.ground, effects: /** @type {const} */ (false),   // drawn as given: picture/materials.js brings its own snow, and this island has no cloud shadow
  resolution: 48,   // 64 m chunk / 48 = 1.33 m cells: the rim is cut along cells, so finer cells give a finer brushed edge (recipe 17 §7)
  // the river's centre line z = amp * sin(x * freq) + shift: one set of numbers both functions read (n.params), so the dip and the river
  // ground type cannot drift apart
  params: { river: { amp: 6, freq: 0.09, shift: 2, dip: 3.2, wet: 2.4 } },
  height: (x, z, n) => {
    const r = n.params.river, d = Math.abs(z - (r.amp * Math.sin(x * r.freq) + r.shift));   // distance to the river's centre line
    return 3 + 1.2 * n.fbm(x * 0.03, z * 0.03) - (d < r.dip ? (1 - d / r.dip) * 0.6 : 0);   // a gentle meadow, a shallow dip for the river
  },
  groundType: (x, z, h, slope, n) => {
    const r = n.params.river;
    if (Math.abs(z - (r.amp * Math.sin(x * r.freq) + r.shift)) < r.wet) return 'river';
    const fx = (x - 14) / 9.5, fz = (z + 13) / 6.5;                              // the wheat field: an ellipse north-east of the river
    return fx * fx + fz * fz < 1 ? 'wheat' : 'grass';
  },
  shape: {
    mask: (x, z) => 30 - Math.hypot(x, z * 1.15),                             // > 0 is ground: a 60 x 52 m oval
    // a ragged outline and a chipped rim. round stays 0: with round > 0 the bent-down top leaves see-through gaps above the wall (acceptance notes)
    edge: { noise: 3, size: 9, jitter: 0.5, round: 0 },
    // own wall material: it takes no snow, so in snow the earth walls stay brown under a white top
    side: { depth: 2.5, material: mat.cliff },
    bottom: { depth: (x, z, n, m) => 1.5 + m * 0.35 + 2 * n.fbm(x * 0.08, z * 0.08), ground: 'rock' },   // hangs lower inland
  },
};

// ---------- 2. Engine: no placeholder lights, open-world preset with a fixed sky; a two-season calendar so snow can turn the island white ----------
const WINTER_DAY = 1001;   // seasons last 1000 days each, so the season never blends towards the next one (it does over the last 20%)
const engine = createEngine({ bindings: { ...presets.bindings.debug }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, lights: false, saveKey: 'threedog-perf-island',
  ui: { loading: { title: 'perf island' } } });
engine.use(openWorld({ camera: fixedRig(), terrain: island, water: false, rigid: false, ambience: false,
  calendar: { ...presets.calendar.fixedTime, time: 0.5, seasons: ['summer', 'winter'], daysPerSeason: 1000 },
  weather: { ...presets.weather.temperate, start: 'clear' }, autoWeather: false }), content());
const picture = createPicture(engine);
engine.assets.manifest(packs);
engine.content.load(data);

// ---------- 3. Snow means winter: picture/materials.js whitens foliage and ground when the season is winter ----------
// The weather module sends no change event and a weather has no ground cover of its own, so the calendar day follows the weather each frame.
engine.onFrame(() => {
  const day = engine.weather?.name === 'snow' ? WINTER_DAY : 1;
  if (engine.calendar.day !== day) engine.calendar.day = day;
});

// ---------- 4. Views: an op, so the URL, the dev bridge and tests switch the same way ----------
const state = { view: params.view };
engine.ops.define('island.view', {
  desc: 'Move the camera to a named view: overview, flock, field, river, rim', args: { name: 'string' },
  can: (e, { name }) => VIEW_NAMES.includes(name) ? true : 'unknownView',
  run: (e, { name }) => {
    const cam = /** @type {any} */ (engine.cameras.live().rig);
    for (const [n, v] of Object.entries(VIEWS)) cam.add(n, { position: v.pos, lookAt: v.look });
    state.view = name; cam.cut(name);
    return name;
  },
  reasons: { unknownView: 'View names: overview, flock, field, river, rim' },
});
engine.describe.add('perf-island', () => ({ view: state.view, season: engine.calendar.season, weather: engine.weather?.name }));
engine.events.on('engine:ready', () => engine.ops.run('island.view', { name: params.view }));
if (params.badView) console.warn(`perf-island: unknown view '${params.badView}', showing overview. Views: ${VIEW_NAMES.join(', ')}`);

engine.host.setParams(query);   // before start: the URL state reads the query then
engine.start();
Object.assign(globalThis, { engine, picture });   // handy for debugging in the browser console
