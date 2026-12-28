// Engine uniforms: each engine's shader signals (time, wind, cloud cover...) as three's own TSL uniform nodes, and how a built-in patch that names
// one finds the node of the engine that owns the compiling renderer.
// Why plain uniform() nodes: a uniform node already carries .value, so the game writes engine.gfx.uniforms.uWind.value = 2 and puts the same object
// into its TSL (colorNode = engine.gfx.uniforms.uSkyTop); there is no second { value } copy to keep in step.
// Why the render group (not three's default object group): three (NodeMaterialObserver.needsRefresh) refreshes a draw's object-group buffer only
// while its material has a node property of its own or the object changed. A plain node material with a 'color' / 'output' / 'lighting' patch
// (code inside three's setup methods, no property) or scene.fogNode then keeps its first-frame value (tests/specs/uniform-refresh.mjs measured it).
// The render group is checked once per render for every draw and uploads what changed; these values are one per engine, never per object.
import { uniform, renderGroup } from 'three/tsl';

// An engine uniform carries its name under this key: a built-in patch is written once against a template set and, at compile time, takes the
// same-named node of the engine that owns the renderer (bindUniforms); a renderer without an engine keeps the node it was given.
const ENGINE_UNIFORM = Symbol.for('threedog.engineUniform');
const BOUND = new WeakMap();   // renderer -> its engine's uniforms
/**
 * The engine uniform `name` as a TSL uniform node in the render group (its type follows the value: float, vec2/3, color)
 * @internal
 * @param {string} name
 * @param {any} value
 * @returns {any}
 */
export function engineUniform(name, value) {
  const n = /** @type {any} */ (uniform(value).setGroup(renderGroup));
  n[ENGINE_UNIFORM] = name;
  return n;
}
/**
 * Programs this renderer compiles from now on read these engine uniforms (called once per engine)
 * @internal
 * @param {any} renderer
 * @param {Record<string, any>} uniforms
 * @param {AbortSignal} [signal]
 * @returns {void}
 */
export function bindUniforms(renderer, uniforms, signal) {
  BOUND.set(renderer, uniforms);
  signal?.addEventListener('abort', () => { if (BOUND.get(renderer) === uniforms) BOUND.delete(renderer); }, { once: true });
}
/**
 * The engine uniforms bound to this renderer, or undefined (threedog/tsl reads them at node-build time)
 * @internal
 * @param {any} renderer
 * @returns {Record<string, any> | undefined}
 */
export const boundUniforms = renderer => BOUND.get(renderer);
/** The engine uniform name a node stands for ('uTime' ...), or null for a patch's own uniform @internal @param {any} u @returns {string | null} */
export const engineUniformName = u => u?.[ENGINE_UNIFORM] ?? null;
export const sameUniform = (a, b) => a === b || (!!a[ENGINE_UNIFORM] && a[ENGINE_UNIFORM] === b[ENGINE_UNIFORM]);
