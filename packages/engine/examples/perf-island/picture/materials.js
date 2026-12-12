// @ts-check
// Materials by name. All matte Lambert with two shader additions: soft light (the wrap and the cool shade) on every one, snow on what winter whitens.
// Built when this file loads, with no engine: models.js and content/ name them directly. The patches go through applyEffects, not onBeforeCompile,
// because the terrain clones its material per chunk and only patches survive a clone.
import { THREE, applyEffects } from '../../../index.js';
import { COLORS, SNOW, SOFT } from './palette.js';

const shade = new THREE.Color(SOFT.shade);
// a hue, not a color: the shade side keeps its brightness and only moves toward blue
shade.multiplyScalar(1 / Math.max(0.2126 * shade.r + 0.7152 * shade.g + 0.0722 * shade.b, 0.001));
const softLighting = { wrap: SOFT.wrap, shadowTint: { color: shade, strength: SOFT.strength } };

const uSnow = { value: 0 }, uSnowColor = { value: new THREE.Color(SNOW.color) };
const snow = {
  name: 'snow', cacheKey: 1, uniforms: { uSnow, uSnowColor },
  slot: /** @type {const} */ ('color'),
  tsl: (/** @type {any} */ c) => c.tsl.vec4(c.tsl.mix(c.color.rgb, c.fx.patchUniform(uSnowColor), c.fx.patchUniform(uSnow)), c.color.a),
};

const lambert = (/** @type {THREE.MeshLambertMaterialParameters} */ p, ...more) =>
  applyEffects(new THREE.MeshLambertMaterial(p), { clouds: false, lighting: softLighting, patches: more });

export const mat = {
  ground: lambert({ vertexColors: true }, snow),
  cliff: lambert({ vertexColors: true }),   // its own material: in snow the earth walls stay brown under a white top
  leaf: lambert({ vertexColors: true }, snow),
  bark: lambert({ color: COLORS.bark }),
  wool: lambert({ vertexColors: true }),
  face: lambert({ color: COLORS.face }),
  wheat: lambert({ vertexColors: true, side: THREE.DoubleSide }, snow),   // the stalks are thin: both sides
};

/** @param {any} engine */
export function createMaterials(engine) {
  return {
    update() { uSnow.value = engine.calendar.season === 'winter' ? SNOW.amount : 0; },
  };
}
