// Checks a style's `uniforms` (wind, sky clouds, water, weather particles): { uTint: new THREE.Color(...), uK: 0.4, uPaper: texture } -> { name: { value } } for TSL `uniform()` nodes.
import * as THREE from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';

const vec = (label, name, a) => !(a.length >= 2 && a.length <= 4 && a.every(Number.isFinite)) ? bad(label, name, `the array ${JSON.stringify(a)}`) : a.length === 2 ? new THREE.Vector2(...a) : a.length === 3 ? new THREE.Vector3(...a) : new THREE.Vector4(...a);
const bad = (label, name, got) => { throw codedError('material-option', `${label}.${name} must be a number, THREE.Color, THREE.Vector2/3/4, [x, y(, z, w)] array (2 to 4 numbers) or THREE.Texture; got ${got}`); };
const ok = v => typeof v === 'number' || v?.isColor || v?.isVector2 || v?.isVector3 || v?.isVector4 || v?.isTexture;

/**
 * Turn a style's `uniforms` object into three.js uniform objects (arrays of 2-4 numbers become vectors), rejecting any other value
 * @internal
 * @param {string} label where the object came from, for errors (e.g. 'sky clouds uniforms')
 * @param {Record<string, any> | undefined} src
 * @returns {Record<string, { value: any }>}
 */
export function uniformValues(label, src) {
  /** @type {Record<string, { value: any }>} */ const uniforms = {};
  for (const [name, raw] of Object.entries(src || {})) {
    const value = Array.isArray(raw) ? vec(label, name, raw) : raw;
    if (!ok(value)) bad(label, name, value === null ? 'null' : typeof value);
    uniforms[name] = { value };
  }
  return uniforms;
}
