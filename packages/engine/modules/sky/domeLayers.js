// Extra sky layers drawn on the dome after the clouds and stars (rainbow, aurora, a painted band): engine.gfx.sky.layer(name, spec).
//   spec: { tsl, uniforms?, order?, blend? }
//   tsl      (ctx) => vec4 node (rgb, amount), ctx = { dir, time, sunDir, night, color (the sky so far, vec3),
//            uniforms (the dome's uniforms as nodes, the layer's own included), fx (the engine's TSL functions), tsl (three/tsl) }.
//   uniforms as in engine.gfx.sky.clouds({ uniforms }): { uK: 0.4, uTint: new THREE.Color(...), uMap: texture } -> engine.gfx.sky.uniforms.uK.value
//   order    draw order among layers (smaller first, default 0, ties keep list order)
//   blend    'mix' (default: col = mix(col, rgb, amount)) | 'add' (col += rgb * amount: glows such as an aurora)
import { readParams, keysSchema } from '../../core/base/params.js';
import { isOptions } from '../../core/base/util.js';
import { uniformValues } from '../../render/uniformValues.js';
import { codedError } from '../../core/base/errorHints.js';

const KEYS = ['tsl', 'uniforms', 'order', 'blend', 'name'];   // name: the layer's name for engine.gfx.sky.layer(name, ...)

/**
 * Check the layer list (engine.gfx.sky.layer's entries) and return { uniforms, layers } ({ tsl, blend, where } in draw order) for the node dome.
 * @param {any[]} list @param {{ names?: string[], uniforms?: Record<string, any> }} [o]
 */
export function resolveDomeLayers(list, { names, uniforms = {} } = {}) {
  const layers = [];
  list.map((l, i) => ({ l, i })).sort((a, b) => (a.l?.order ?? 0) - (b.l?.order ?? 0) || a.i - b.i).forEach(({ l, i }) => {
    const where = names?.[i] != null ? `engine.gfx.sky.layer('${names[i]}')` : `dome layer ${i}`;
    if (isOptions(l)) readParams(where, keysSchema(KEYS), l);
    if (l?.tsl != null && typeof l.tsl !== 'function') throw codedError('sky-option', `${where}.tsl must be (ctx) => vec4 node; see modules/sky/domeLayers.js`);
    const blend = l.blend ?? 'mix';
    if (blend !== 'mix' && blend !== 'add') throw codedError('sky-option', `${where}.blend must be 'mix' or 'add'; got '${blend}'`);
    for (const [key, u] of Object.entries(uniformValues(`${where}.uniforms`, l.uniforms))) {
      if (key in uniforms) throw codedError('sky-option', `${where}: uniform '${key}' is already defined. Read the existing uniform or use a different name.`);
      uniforms[key] = u;
    }
    layers.push({ tsl: l.tsl, blend, where });
  });
  return { uniforms, layers };
}
