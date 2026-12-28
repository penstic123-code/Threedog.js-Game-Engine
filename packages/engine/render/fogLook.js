// What fog a scene is drawn with, for the parts that match something to it (the sky dome's fog band, the water's grazing colour, the horizon check).
// WebGL fog is scene.fog (a three Fog / FogExp2) and WebGLRenderer never draws a fogNode. WebGPU fog as the engine documents it (recipes 22) is
// scene.fogNode = fog(color, factor), a TSL node, and WebGPURenderer draws it in place of scene.fog when both are set (three NodeManager.getFogNode).
// One reading that follows the renderer, so a part never answers "no fog" for a scene that has one, nor "fog" for a fogNode WebGL ignores.
import { warnOnce } from '../core/base/validate.js';
import { coded } from '../core/base/errorHints.js';
import { fogNodeColorInput } from './threeCompat.js';

/**
 * The fog the renderer draws: scene.fogNode when set, else scene.fog. A fogNode that carries its colour as .fogColor (a THREE.Color kept current) comes back with it; any other as
 * { color, isNode: true } read from fog(color, factor) when color is a THREE.Color or a color() / uniform(Color) node (the first argument of the
 * call, kept in rawInputs), falling back to scene.fog.color when set alongside a computed fogNode (so directional sun scatter keeps a known horizon
 * color). With neither, parts get color null and the game is told once. A node's range is not read (fog() takes any factor node).
 * @param {any} scene
 * @returns {{ color: any, near?: number, far?: number, density?: number, isFog?: boolean, isFogExp2?: boolean, isNode?: boolean } | null}
 */
export function fogLook(scene) {
  const n = scene.fogNode;
  if (!n) return scene.fog || null;
  if (n.fogColor?.isColor) return { color: n.fogColor, isNode: true };   // a fog node that carries its own colour as .fogColor (the fog module's does) says it itself
  const c = fogNodeColorInput(n), v = c?.isColor ? c : c?.value ?? scene.fog?.color;
  if (v?.isColor) return { color: v, isNode: true };
  warnOnce(coded('fog-fallback', 'scene.fogNode: its color is not a THREE.Color, color(..) or uniform(Color) (as in fog(color(0xaabbcc), factor)), so the sky dome\'s fog band, the water\'s grazing colour and the horizon check cannot match your fog and leave it out'), 'fog-node-unread');
  return { color: null, isNode: true };
}

// A range-only Fog follows the sky writer in the same frame as its uniforms.
// A new fog is independent. Changing the linked color hands ownership to the author.
const followers = new WeakMap();
export function followHorizon(fog) {
  followers.set(fog, { color: fog.color, last: fog.color.clone() });
}
export function publishHorizon(scene, color) {
  const fog = scene.fog, state = followers.get(fog);
  if (!state || scene.fogNode) return;
  if (fog.color !== state.color || !fog.color.equals(state.last)) {
    followers.delete(fog);
    return;
  }
  fog.color.copy(color);
  state.last.copy(color);
}
