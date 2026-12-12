// @ts-check
// The one switch of this start: which of the two oblique looks the game has. Change the default below to 'brawler' (a brawling street, 20 degrees) or 'rpg' (a town, 45 degrees).
// `?style=brawler` in the page address tries the other one without editing (the shots and scenarios use it); a save made in one look is not for the other.
// The pitch is the camera's alone (how steeply it looks down). The map rows, though, must be as deep as the pitch squashes them, or square tile art would come out
// flat: main.js gives the ground rows `1 / sin(pitch)` of depth from this same constant, and an upright thing (a house, a tree, the hero) is drawn `1 / cos(pitch)`
// taller by the engine, so one art pixel stays one screen pixel in every direction.
import { pageParams } from 'threedog';
const DEFAULT = /** @type {'rpg' | 'brawler'} */ ('rpg');   // the one line to change
const asked = pageParams().get('style');
export const STYLE = asked === 'rpg' || asked === 'brawler' ? asked : DEFAULT;

const deg = Math.PI / 180;

/**
 * @typedef {object} Preset
 * @property {number} pitch      camera angle below the horizon, radians
 * @property {string} level      the map in public/levels/
 * @property {4 | 2} facing      sprite directions: 4 = down, up, left, right; 2 = left, right
 * @property {boolean} jump      whether Space jumps
 * @property {number} zInput     how much faster the hero walks along the depth than across: 1 = the same speed in the world, 1 / sin(pitch) = the same speed on the screen
 * @property {boolean} followDepth  the camera follows the hero's depth too; false: only sideways (a brawler's screen does not bob when you walk toward the back)
 */
/** @type {Record<'rpg' | 'brawler', Preset>} */
const PRESETS = {
  // a town seen from 45 degrees: every direction the same speed on the screen, no jump, the camera follows in both axes
  rpg: { pitch: 45 * deg, level: 'town.tmj', facing: 4, jump: false, zInput: 1 / Math.sin(45 * deg), followDepth: true },
  // a street seen from 20 degrees: the depth is a thin band, walking into it is slower on the screen, you can jump, the camera follows sideways only
  brawler: { pitch: 20 * deg, level: 'street.tmj', facing: 2, jump: true, zInput: 1, followDepth: false },
};

export const PRESET = PRESETS[STYLE];
