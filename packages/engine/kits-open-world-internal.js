// Internal subpath ('threedog/internal/kits-open-world') consumed by '@threedog/kits/open-world'.
// Registers the calendar L3 capability contract, hosts openWorld(), and exports the 12 open-world kit symbols.
import { CAP_CONTRACTS } from './core/engine/moduleSlots.js';
import calendarContract from './modules/calendar/contract.js';
import { world } from './modules/world/index.js';
import { terrain, createTerrain } from './modules/terrain/index.js';
import { vegetation } from './modules/vegetation/index.js';
import { calendar } from './modules/calendar/index.js';
import { sky } from './modules/sky/skyModule.js';
import { weather } from './modules/weather/index.js';
import { water } from './modules/water/Water.js';
import { fog } from './modules/fog/index.js';
import { colliders } from './modules/collision/Collision.js';
import { rigid } from './modules/rigid/RigidBodies.js';
import { followRig, firstPersonRig, fixedRig, topDownRig } from './modules/camera/index.js';
import { characters } from './kits-rpg-internal.js';
import { ambience } from './modules/ambience/Ambience.js';
import { settings } from './modules/settings/index.js';
import { debug } from './modules/debug/DebugPanel.js';
import { DEV, fmt } from './core/base/validate.js';
import { readParams, keysSchema } from './core/base/params.js';
import { codedError } from './core/base/errorHints.js';

function ensureOpenWorldContracts() {
  if (!CAP_CONTRACTS.has(calendarContract.name)) CAP_CONTRACTS.set(calendarContract.name, calendarContract);
}
ensureOpenWorldContracts();

export { calendar, terrain, createTerrain, vegetation, sky, weather, water, fog, ambience, settings, debug };

const CAMERAS = { follow: followRig, firstPerson: firstPersonRig, topDown: topDownRig, fixed: fixedRig };
const OPEN_WORLD_PARTS = { world, terrain, vegetation, calendar, sky, weather, water, colliders, rigid, characters, ambience, settings, debug };
const OPEN_WORLD_SHORT = ['seed', 'viewDistance', 'density', 'flatten', 'time', 'dayLength', 'autoWeather', 'camera'];
const OW_ERR = {
  camera: "openWorld(): camera has no kind '{k}'; available: {list}, or pass a rig factory (e.g. topDownRig({ height: 60 })) or false",
  noCamera: "openWorld(): no camera given; pick one: openWorld({ camera: 'follow' }) (or 'firstPerson' / 'topDown' / 'fixed', a rig factory such as followRig(presets.camera.overShoulder), or false for none)",
  part: 'openWorld(): {k} must be false (leave it out), true or an options object, e.g. openWorld({ {k}: false }); got {got}',
  noOpts: 'openWorld(): {k} takes no options, only true / false; got {got}. {hint}',
};
// vegetation takes options only on its own chunks: on terrain an options object would be dropped silently, so it throws and points to where the setting lives
const VEGETATION_HINT = 'How much vegetation grows is a terrain setting: openWorld({ density: 1.5 }) or terrain({ density }); the species are game content (content vegetation; a style only paints them). On ground without terrain (a level) it takes its own options: openWorld({ terrain: false, vegetation: { area, density } })';

/** The preset's camera: a module that adds one camera handle while it is installed (the handle follows the local player's body by itself) */
function cameraPart(rig) {
  let h = null;
  return { name: 'openWorldCamera', skipKind: 'none', type: 'picture', label: 'Camera', stage: 'control', install(e) { h = e.cameras.add(rig); return h; }, dispose() { h?.remove(); h = null; } };
}

/**
 * Optional open-world preset bundle (non-open-world or custom games can skip it and install only the modules they need via engine.use): covers only "world and environment" plus the basics an open-world game uses:
 *   world, terrain, vegetation, calendar, sky, weather, water, colliders, rigid, camera, characters, ambience, settings, debug (debug only in dev builds).
 * Gameplay modules (interactions, dialogue, inventory, quests, photo mode, timeline, trigger zones, particles, music, markers...) are not included:
 *   engine.use(openWorld({ seed: 7, camera: 'follow' }), interactions({ ...presets.interactions.nearest }), dialogue(), inventory(), quests());   // keys: createEngine({ bindings: { ...presets.bindings.interact, ...presets.bindings.inventory } })
 * Every part takes false (leave it out) or an object (that module's own options), so the preset never has to be abandoned for one setting:
 *   openWorld({ seed: 7, camera: 'follow', calendar: { seasons: ['wet', 'dry'], daysPerSeason: 28 }, characters: { npcs: false }, rigid: false, ambience: false })
 * The bundle turns on the signal uViewDistance (terrain viewFog: true) and writes no fog: the game's own fog reads it to hide the far edge; openWorld({ terrain: { viewFog: false } }) leaves it alone.
 * Shorthands still work and go to their module: seed / viewDistance / density / flatten -> terrain, time / dayLength -> calendar,
 *   weather: 'rain' (starting weather) and autoWeather -> weather. An object for the same module wins over the shorthand.
 * debug: installed only in dev builds by default (players of a release build get no F3 panel); true installs it in release builds too.
 * Camera (required: the bundle picks no camera feel for the game): 'follow' / 'firstPerson' / 'topDown' / 'fixed', a rig factory with options, or false:
 *   engine.use(openWorld({ seed: 7, camera: followRig({ shoulder: 0.7, distance: 3 }) }));
 * It adds one camera handle at priority 0 (engine.cameras.add); more cameras and priorities: recipes/07-camera.md.
 * @param {{ camera: 'follow' | 'firstPerson' | 'topDown' | 'fixed' | false | { make(engine: any): any }, [k: string]: any }} opts
 */
export function openWorld(opts = {}) {
  ensureOpenWorldContracts();
  readParams('openWorld()', keysSchema([...OPEN_WORLD_SHORT, ...Object.keys(OPEN_WORLD_PARTS)]), opts);
  const { seed, viewDistance, density, flatten = [], time, dayLength, autoWeather = false, camera } = opts;
  if (camera === undefined) throw codedError('open-world-camera', OW_ERR.noCamera);   // no default camera feel: the game names one (genericity rule)
  if (typeof camera === 'string' && !CAMERAS[camera]) throw codedError('preset-option', fmt(OW_ERR.camera, { k: camera, list: Object.keys(CAMERAS).join(', ') }));
  const w = opts.weather;
  // characters: a walking game's preset chooses to bring what falls back; the engine alone never does. openWorld({ characters: { fall: false } }) leaves it to the game
  const short = { terrain: { seed, viewDistance, density, flatten, viewFog: true }, calendar: { time, dayLength }, weather: { start: typeof w === 'string' ? w : undefined, auto: autoWeather }, characters: { fall: 'rescue' } };   // no start: weather() picks one from the game's table
  const part = k => {
    const v = opts[k];
    if (v === false || (k === 'debug' && v === undefined && !DEV)) return null;
    if (v !== undefined && v !== true && typeof v !== 'object' && !(k === 'weather' && typeof v === 'string')) {
      throw codedError('preset-option', fmt(OW_ERR.part, { k, got: String(JSON.stringify(v)) }));
    }
    if (k === 'vegetation' && opts.terrain !== false && v && typeof v === 'object' && Object.keys(v).length) throw codedError('preset-option', fmt(OW_ERR.noOpts, { k, got: JSON.stringify(v), hint: VEGETATION_HINT }));
    return OPEN_WORLD_PARTS[k]({ ...short[k], ...(typeof v === 'object' ? v : null) });
  };
  const cam = camera === false ? null : cameraPart(typeof camera === 'string' ? CAMERAS[camera]() : camera);
  return [part('world'), part('terrain'), part('vegetation'), part('calendar'), part('sky'), part('weather'), part('water'), part('colliders'), part('rigid'),
    cam, part('characters'), part('ambience'), part('settings'), part('debug')].filter(Boolean).flat();   // flat: terrain(), vegetation() and weather() are two modules each (data + drawing)
}
