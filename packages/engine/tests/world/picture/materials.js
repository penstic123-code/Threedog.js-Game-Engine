// @ts-check
// Materials by name. They live at module level, not inside createPicture, because the model builders (models.js, art/) are asset generators that `npm run check`
// imports with no engine. Lambert throughout: this low-poly world is lit by color and shape, nothing here needs a specular model.
import { THREE, applyEffects } from '../../../index.js';
import { COLORS, DETAIL, DOOR_LAMP, SHAPING, WATER } from './palette.js';

const lambert = (/** @type {THREE.MeshLambertMaterialParameters} */ p) => new THREE.MeshLambertMaterial(p);
const facets = (/** @type {number} */ color) => lambert({ color, flatShading: true });

export const mat = {
  building: lambert({ vertexColors: true }),
  crate: lambert({ vertexColors: true }),
  ball: facets(COLORS.ball), barrel: facets(COLORS.barrel),
  doorLamp: lambert({ color: COLORS.lampBody, emissive: COLORS.lampGlow, emissiveIntensity: 0 }),
  cloth: facets(COLORS.cloth), skin: facets(COLORS.skin), trousers: facets(COLORS.trousers), hair: facets(COLORS.hair),
};

const pickups = new Map();
/** The ground pickup in one item's color, one material per color: faceted with a faint glow, so a small thing still catches the eye in the grass @param {number} color */
export function pickupMaterial(color) {
  if (!pickups.has(color)) pickups.set(color, applyEffects(lambert({ color, flatShading: true, emissive: COLORS.pickupGlow }), { lighting: SHAPING.surface }));
  return pickups.get(color);
}

/** @param {any} engine */
export function createMaterials(engine) {
  // Soft light shaping, surface micro-grain, and drifting cloud shadows across cabin, props, and people
  for (const m of [mat.building, mat.crate]) applyEffects(m, { lighting: SHAPING.surface, detail: DETAIL.building, engine });
  for (const m of [mat.ball, mat.barrel, mat.doorLamp]) applyEffects(m, { lighting: SHAPING.surface, engine });
  for (const m of [mat.cloth, mat.skin, mat.trousers, mat.hair]) applyEffects(m, { lighting: SHAPING.character, engine });
  engine.gfx.terrain.recolor({ detail: DETAIL.ground });
  engine.gfx.water.uniforms.uFresnel.value = WATER.fresnel;
  engine.gfx.water.setShader({ depthColor: { shallow: WATER.shallow, deep: WATER.deep, curve: WATER.curve }, foam: WATER.foam });
  engine.gfx.water.material = applyEffects(new THREE.MeshStandardMaterial({
    color: WATER.color, roughness: WATER.roughness, metalness: WATER.metalness, transparent: true, opacity: WATER.opacity,
  }), { clouds: false, patches: engine.gfx.water.patches, engine });
  return {
    /** The clock in main.js switches the lamp @param {boolean} on */
    doorLamp(on) { mat.doorLamp.emissiveIntensity = on ? DOOR_LAMP : 0; },
  };
}
