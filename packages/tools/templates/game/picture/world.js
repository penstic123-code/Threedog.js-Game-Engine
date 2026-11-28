// @ts-check
// __NAME__ world colors: terrain palette, smooth specular water with depth color and crest foam, and placeholder character material.
import { applyEffects } from 'threedog';
import { palette } from './palette.js';

/** @param {any} engine @param {any} ctx @param {Record<string, any>} materials createMaterials()'s */
export function createWorldColors(engine, ctx, materials) {
  if (engine.characters) ctx.borrow(engine.characters, { material: materials.character });
  if (engine.water) {
    const W = palette.waterLook, prevMat = engine.water.material, U = engine.water.uniforms;
    if (U?.uFresnel) ctx.borrow(U.uFresnel, { value: W.fresnel });
    engine.water.shader({ depthColor: { shallow: W.shallow, deep: W.deep, curve: W.curve }, foam: W.foam });
    const MatClass = /** @type {any} */ (materials.default.constructor);
    const waterMat = applyEffects(new MatClass({
      color: palette.water, roughness: W.roughness, metalness: W.metalness, transparent: true, opacity: W.opacity,
    }), { clouds: false, patches: engine.water.patches });
    engine.water.material = waterMat;
    ctx.track({
      remove() {
        engine.water.shader({ depthColor: null, foam: null });
        engine.water.material = prevMat;
        waterMat.dispose();
      },
    });
  }
  if (engine.terrain) {
    const { colors, biomeColors, steep, variation } = engine.terrain.generator.config;
    engine.terrain.recolor(palette.ground);
    ctx.track({ remove() { engine.terrain.recolor({ colors, biomeColors, steep: steep ?? null, variation: variation ?? null, detail: null }); } });
  }
}
