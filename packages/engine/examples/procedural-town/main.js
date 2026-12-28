// @ts-check
// Procedural town: a square kilometre of streets, lots, houses, shops and towers on rolling ground, all made by engine.gen from the seed.
// The generators are picture/gen/townLayout.js (in this folder) -> district.js -> buildings.js (pure modules, run in the gen worker); the three part models (window, door, chimney)
// are models.js. main.js holds wiring only: the ground, the modules, the camera views.
// Parameter: ?view=street | overview | edge
import { createEngine, pageParams, fixedRig, gen, hlod } from '../../index.js';
import { openWorld } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import gens from 'virtual:threedog-gen';
import packs from './models.js';

const STREET_REACH = 260;   // the terrain's view distance everywhere but the overview
// reach: terrain view distance and shadow reach (m), left out = the ground's default and the engine's 120 m. The overview draws hlod proxies out to the town's edge (about 700 m
// from its middle) from 390 m up, so the ground and the shadows reach that far too; the street view stays at the default cost.
const VIEWS = /** @type {Record<string, { pos: number[], look: number[], reach?: number }>} */ ({
  street: { pos: [-64, 16, 120], look: [-30, 4, 30] },       // above a street, looking down it between the houses
  overview: { pos: [0, 210, 330], look: [0, 0, 0], reach: 700 },   // the middle of the town from the south, high
  edge: { pos: [-380, 24, -380], look: [-470, 4, -470] },   // the north-west corner, where the grid stops
});
const view = pageParams().get('view') ?? 'street';

const engine = createEngine({ bindings: { ...presets.bindings.debug }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, saveKey: 'threedog-procedural-town',
  ui: { loading: { title: 'procedural town' } } });
engine.use(openWorld({ camera: fixedRig(), water: false, rigid: false, ambience: false, autoWeather: false,
  // gently rolling ground, 0 to 8 m; runs in the terrain workers and in the gen worker (same source text), so only Math and its arguments
  terrain: { height: (x, z) => 4 + Math.sin(x * 0.011) * 2.2 + Math.cos(z * 0.014) * 2 + Math.sin((x + z) * 0.03) * 0.8, viewDistance: STREET_REACH } }),
gen({ seed: 11 }), hlod());   // hlod draws the far stand-ins gen makes (cellProxy.js)
engine.assets.manifest(packs);
engine.gen.add(gens);

let overviewShadows = /** @type {{ remove(): void } | null} */ (null);

/** The camera and the stream source (what the town loads around) go to a named view: an op, so the URL, the dev bridge and tests switch the same way */
engine.ops.define('town.view', {
  desc: 'Move the camera to a named view: street, overview, edge', args: { name: 'string' },
  can: (e, { name }) => name in VIEWS ? true : 'unknownView',
  run: (e, { name }) => {
    const v = VIEWS[name], cam = /** @type {any} */ (engine.cameras.live().rig);
    cam.add(name, { position: v.pos, lookAt: v.look });
    cam.cut(name);
    engine.view.focus.set(v.look[0], 0, v.look[2]);
    engine.terrain.viewDistance = v.reach ?? STREET_REACH;
    overviewShadows?.remove();
    overviewShadows = v.reach ? engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, maxFar: v.reach }) : null;
    return name;
  },
  reasons: { unknownView: 'View names: street, overview, edge' },
});
engine.events.on('engine:ready', () => engine.ops.run('town.view', { name: view in VIEWS ? view : 'street' }));
engine.describe.add('procedural-town', () => ({ view }));

engine.start();
Object.assign(globalThis, { engine });
