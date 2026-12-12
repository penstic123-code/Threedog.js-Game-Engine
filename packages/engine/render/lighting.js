// The `lighting` patch (applyEffects(mat, { lighting })): extra, optional light shaping on three's lit materials (lambert, phong, standard, toon).
// three has no "shadow color": a shadow just removes the sun's light. The patch shapes the first directional light (the sun) through the
// lighting slot's TSL hooks. Limits: one directional light is considered (point / spot lights are untouched);
// cloud shadows are not "shadow" for shadowTint. All values are uniforms: materials differing only in numbers or colors share one program.
import * as THREE from 'three/webgpu';
import { readParams, keysSchema } from '../core/base/params.js';
import { isOptions } from '../core/base/util.js';
import { codedError } from '../core/base/errorHints.js';

const KEYS = ['wrap', 'shadowTint', 'rim', 'translucency'];

/**
 * @typedef {{ wrap?: number, shadowTint?: { color: import('../types/common').ColorLike, strength?: number, soft?: number },
 *   rim?: { color: import('../types/common').ColorLike, strength?: number, power?: number, shadowSide?: number },
 *   translucency?: { color?: import('../types/common').ColorLike, strength?: number, power?: number } }} LightingOptions
 */

/**
 * The `lighting` patch.
 * @internal use applyEffects(mat, { lighting })
 * @param {LightingOptions} o
 * @param {string} [label]
 * @returns {import('./patches.js').ShaderPatch}
 */
export function lightingPatch(o, label = 'lighting') {
  if (isOptions(o)) readParams(label, keysSchema(KEYS), o);
  const { wrap, shadowTint: st, rim, translucency: tr } = o;
  if (st && st.color === undefined) throw codedError('material-option', `${label}.shadowTint needs a color: { color: shadowColor, strength: 0.6 }`);
  if (rim && rim.color === undefined) throw codedError('material-option', `${label}.rim needs a color: { color: rimColor, strength: 0.4, power: 3 }`);
  const u = {};
  if (wrap !== undefined) u.uLitWrap = { value: wrap };
  if (st) { u.uLitShadowColor = { value: new THREE.Color(st.color) }; u.uLitShadow = { value: new THREE.Vector2(st.strength ?? 0.5, Math.max(st.soft ?? 0.3, 0.001)) }; }
  if (rim) { u.uLitRimColor = { value: new THREE.Color(rim.color) }; u.uLitRim = { value: new THREE.Vector3(rim.strength ?? 0.4, rim.power ?? 3, rim.shadowSide ?? 0) }; }
  if (tr) { u.uLitTransColor = { value: new THREE.Color(tr.color ?? 0xffffff) }; u.uLitTrans = { value: new THREE.Vector2(tr.strength ?? 0.45, tr.power ?? 3) }; }
  for (const n of ['uLitWrap', 'uLitShadowColor', 'uLitShadow', 'uLitRimColor', 'uLitRim', 'uLitTransColor', 'uLitTrans']) u[n] ??= { value: n === 'uLitWrap' ? 0 : (n === 'uLitShadow' || n === 'uLitTrans') ? new THREE.Vector2() : n === 'uLitRim' ? new THREE.Vector3() : new THREE.Color() };
  const key = `${wrap !== undefined ? 'w' : ''}${st ? 's' : ''}${rim ? 'r' : ''}${tr ? 't' : ''}`;
  return { name: 'lighting', cacheKey: key, uniforms: u, tsl: { lighting: lightingTsl(u, wrap !== undefined, !!st, !!rim, !!tr) } };
}

/**
 * The patch on a NodeMaterial, through the lighting slot's hooks (render/fx/patchNodes.tsl.js):
 * direct() sees each light; the first directional one is the sun (directionalLights[0]), whose n.l and shadow factor are kept and whose
 * wrap and translucency light are added there (its color already carries the shadow, hence shadow 1). after() shapes the summed ambient, after the
 * lights have been added. No directional light: nothing changes.
 * @param {Record<string, { value: any }>} u @param {boolean} wrap @param {boolean} st @param {boolean} rim @param {boolean} tr
 */
function lightingTsl(u, wrap, st, rim, tr) {
  return {
    start: c => { c.state.sun = false; c.state.nl = c.tsl.float(0).toVar('tdNL'); c.state.shadow = c.tsl.float(1).toVar('tdSun'); },
    direct: (L, c) => {
      if (!L.directional || c.state.sun) return;
      const T = c.tsl;
      c.state.sun = true;
      c.state.nl.assign(T.dot(T.normalView, L.direction));
      if (L.shadow) c.state.shadow.assign(L.shadow);
      if (wrap) c.directDiffuse.addAssign(c.fx.wrapDiffuse(c.state.nl, c.fx.patchUniform(u.uLitWrap), L.color, 1, T.diffuseColor.rgb));
      if (tr) {
        const t = c.fx.patchUniform(u.uLitTrans);
        c.directDiffuse.addAssign(c.fx.translucency(T.normalView, T.positionViewDirection, L.direction, L.color, 1, T.diffuseColor.rgb, c.fx.patchUniform(u.uLitTransColor), t.x, t.y));
      }
    },
    after: c => {
      if (!c.state.sun || !(st || rim)) return undefined;
      const T = c.tsl, U = k => c.fx.patchUniform(u[k]), { nl, shadow } = c.state;
      let ind = c.indirectDiffuse;
      if (st) { const s = U('uLitShadow'); ind = c.fx.shadowTint(ind, U('uLitShadowColor'), s.x, s.y, nl, shadow); }
      if (rim) { const r = U('uLitRim'); ind = ind.add(c.fx.rim(T.normalView, T.positionViewDirection, U('uLitRimColor'), r.x, r.y, r.z, nl)); }
      return { indirectDiffuse: ind };
    },
  };
}
