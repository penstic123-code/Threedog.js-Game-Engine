// Uniform nodes for { value } objects (sky.uniforms, a patch's or a module's own numbers) and the lookup of the compiling engine's uniforms.
// engine.gfx.uniforms are already TSL uniform nodes (render/engineUniforms.js); only a game's or module's own { value } object needs a node made here.
import { uniform, renderGroup } from 'three/tsl';
import { codedError } from '../../core/base/errorHints.js';
import { boundUniforms } from '../engineUniforms.js';

/**
 * A uniform node that reads `read()` again on every render and uploads it in the shared render group. The one way the engine's TSL files turn a
 * { value } object (sky.uniforms, a patch's or a module's own) into a node.
 * Why the render group and not three's default object group: three 0.187 (NodeMaterialObserver.needsRefresh) refreshes a draw's object-group
 * buffer only while its material has a node property of its own (colorNode ...) or the object changed. A plain MeshBasicNodeMaterial /
 * MeshStandardNodeMaterial with a 'color' / 'normal' / 'output' / 'lighting' patch (code inside three's setup methods, no property), or a
 * scene.fogNode read by such materials, gets only its shared groups refreshed after the first draw: an object-group value then freezes at its
 * first-frame value while the { value } object moves (tests/specs/uniform-refresh.mjs measured it: cloud cover, a patch's own number, the foliage tint).
 * The render group is uploaded once per render for every draw, which is also the right granularity: these values are one per engine / patch,
 * never per object. Vector / Color values are read back too, so a game that replaces the object (u.value = new Color()) is followed.
 * @param {() => any} read  current value (number, Vector2/3/4, Color)
 * @param {any} [initial]  value that fixes the uniform's type (default: read() now)
 * @returns {any} the uniform node; its node type (float, vec2/3/4, color) follows the value at run time, so it is not typed statically
 */
function readBack(read, initial = read()) {
  return uniform(initial).setGroup(renderGroup).onRenderUpdate(read);
}

/** readBack over a { value } object: o.value every render @param {{ value: any }} o @returns {any} */
export const valueNode = o => readBack(() => o.value);

/**
 * Turn a table of uniforms into nodes, skipping textures and unsupported values: a node (an engine uniform such as engine.gfx.uniforms.uSunDir,
 * shared into sky.uniforms) is used as it is, a { value } object becomes a read-back node.
 * @param {Record<string, any>} u live handles
 * @param {Record<string, any>} [initial] staged values for type inference before committing a hook change
 * @returns {any}
 */
export function uniformNodes(u, initial) {
  const n = {};
  for (const [k, o] of Object.entries(u)) {
    if (o?.isNode) { n[k] = o; continue; }
    const v = initial?.[k]?.value ?? o.value;
    if (typeof v !== 'number' && !v?.isVector2 && !v?.isVector3 && !v?.isVector4 && !v?.isColor) continue;
    n[k] = readBack(() => o.value, v);
  }
  return n;
}

/**
 * The uniform nodes of the engine that owns the renderer building this shader (what wind / cloudShadow / season read).
 * Why look up by renderer at build time: the Fn signatures take no engine, so the engine
 * is found from the renderer compiling the node.
 * @internal
 * @param {any} builder
 * @param {string} fn   name for the error message
 * @returns {any} engine.gfx.uniforms of that engine (node types follow the values, so not typed statically)
 */
export function engineNodes(builder, fn) {
  const U = boundUniforms(builder?.renderer);
  if (!U) throw codedError('tsl-misuse', `threedog/tsl ${fn}(): the renderer compiling this material belongs to no engine, so there is no uTime / uWind / uWeatherCloud to read`);
  return U;
}
