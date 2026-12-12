// @ts-check
// Stylized shading: two routes that reshape how light lands on a surface, all as patches on three's own lit materials, so every route still
// takes the game's sun, its shadow map, hemisphere / point lights and fog (nothing here replaces the light loop or edits ShaderChunk).
// Copy this file into a game (for example src/picture/shading.js); it imports only three and threedog. Numbers live in uniforms, so materials
// that differ only in values share one shader program.
import * as THREE from 'three';
import { applyEffects } from 'threedog';

const RECIPROCAL_PI = 1 / Math.PI;

/**
 * Route 1, painterly soft light: wrapped diffuse (light reaches past the terminator, forms read soft), a warm saturated band where light
 * turns into shade (painters exaggerate that edge), and colored shadows (shade and cast shadow lean to a cool hue instead of going gray).
 * @param {{ color: THREE.ColorRepresentation, wrap?: number, terminator?: THREE.ColorRepresentation, terminatorStrength?: number,
 *   shadow?: THREE.ColorRepresentation, shadowStrength?: number }} o
 */
export function painterlyMaterial({ color, wrap = 0.5, terminator = 0xff7a45, terminatorStrength = 0.35, shadow = 0x5a6fb0, shadowStrength = 0.6 }) {
  const m = new THREE.MeshLambertMaterial({ color });
  const uPWrap = { value: wrap }, uPTerm = { value: new THREE.Color(terminator) }, uPTermK = { value: terminatorStrength };
  const uPShadow = { value: new THREE.Color(shadow) }, uPShadowK = { value: shadowStrength };
  return applyEffects(m, { patches: [{
    name: 'painterly', cacheKey: 'v1',
    uniforms: { uPWrap, uPTerm, uPTermK, uPShadow, uPShadowK },
    tsl: {
      lighting: {
        start: (/** @type {any} */ c) => { c.state.sun = false; c.state.nl = c.tsl.float(0).toVar('pNl'); c.state.shadow = c.tsl.float(1).toVar('pSh'); },
        direct: (/** @type {any} */ L, /** @type {any} */ c) => {
          if (!L.directional || c.state.sun) return;
          c.state.sun = true;
          const { float, dot, smoothstep, normalView, diffuseColor } = c.tsl;
          const nl = dot(normalView, L.direction);
          c.state.nl.assign(nl);
          if (L.shadow) c.state.shadow.assign(L.shadow);
          const w = c.fx.patchUniform(uPWrap);
          c.directDiffuse.addAssign(c.fx.wrapDiffuse(nl, w, L.color, 1, diffuseColor.rgb));
          // a band centered a little on the lit side of the terminator; multiplied by the albedo so a dark surface gets a dark warm edge
          const band = smoothstep(w.negate(), 0.1, nl).mul(float(1).sub(smoothstep(0.1, 0.5, nl)));
          c.directDiffuse.addAssign(band.mul(c.fx.patchUniform(uPTermK)).mul(c.fx.patchUniform(uPTerm)).mul(L.color).mul(diffuseColor.rgb).mul(RECIPROCAL_PI));
        },
        after: (/** @type {any} */ c) => {
          if (!c.state.sun) return undefined;
          // soft 0.5: the shade color creeps in over a wide part of the turn, like a glazed shadow
          return { indirectDiffuse: c.fx.shadowTint(c.indirectDiffuse, c.fx.patchUniform(uPShadow), c.fx.patchUniform(uPShadowK), 0.5, c.state.nl, c.state.shadow) };
        },
      },
    },
  }] });
}

/**
 * Route 2, stylized PBR: MeshStandardMaterial with designed ranges instead of defaults. Rough by default (0.55-0.95: matte, the highlight
 * spreads and stays dim), albedo kept inside 0.2-0.8 (nothing is pure white or coal black, so light has room either way), and a floor on
 * the ambient light so shade never goes black (`lift` = share of the albedo always visible).
 * @param {{ color: THREE.ColorRepresentation, roughness?: number, metalness?: number, lift?: number }} o
 */
export function stylizedPbrMaterial({ color, roughness = 0.8, metalness = 0, lift = 0.12 }) {
  const c = new THREE.Color(color), l = c.getHSL({ h: 0, s: 0, l: 0 }).l;
  if (l < 0.08 || l > 0.92) console.warn(`stylizedPbrMaterial: lightness ${l.toFixed(2)} is outside the designed range 0.08-0.92; light has no room left`);
  const m = new THREE.MeshStandardMaterial({ color: c, roughness, metalness });
  const uLift = { value: lift };
  return applyEffects(m, { patches: [{
    name: 'pbrLift', cacheKey: 'v1', uniforms: { uLift },
    slot: /** @type {const} */ ('lighting'),
    tsl: (/** @type {any} */ ctx) => ({ indirectDiffuse: ctx.tsl.max(ctx.indirectDiffuse, ctx.fx.patchUniform(uLift).mul(ctx.tsl.diffuseColor.rgb)) }),
  }] });
}
