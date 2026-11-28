// @ts-check
// __NAME__ materials by name: other code asks for picture.materials.<name> and never builds its own, so a surface changes in this one place.
__TSL_IMPORT__
__MATERIAL_IMPORT__
import { applyEffects } from 'threedog';
import { palette } from './palette.js';

/** @param {any} [engine] */
export function createMaterials(engine) {
  const S = palette.shaping, D = palette.detail;
  return {
    default: applyEffects(new __STANDARD_MATERIAL__(palette.material), { lighting: S.surface, detail: D.surface, engine }),
    character: applyEffects(new __STANDARD_MATERIAL__(palette.character), { lighting: S.character, detail: D.surface, engine }),
    ground: applyEffects(new __STANDARD_MATERIAL__({ color: palette.ground.colors.grass, roughness: palette.groundRoughness }), { lighting: S.surface, detail: D.ground, engine }),
    foliage: applyEffects(new __STANDARD_MATERIAL__({ color: palette.ground.colors.leafy, roughness: 0.68 }), { lighting: S.foliage, detail: D.surface, engine }),
  };
}
