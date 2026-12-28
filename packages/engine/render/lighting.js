// The `lighting` patch (applyEffects(mat, { lighting })): extra, optional light shaping on three's lit materials (lambert, phong, standard, toon).
// The diffuse response shapes each ordinary direct light and the combined indirect diffuse term.
// The additional wrap, translucency, shadow tint and rim effects use only the first directional light;
// cloud shadows are not "shadow" for shadowTint. All values are uniforms: materials differing only in numbers or colors share one program.
import * as THREE from 'three/webgpu';
import { float, vec3, smoothstep, fwidth } from 'three/tsl';
import { readParams, keysSchema } from '../core/base/params.js';
import { isOptions } from '../core/base/util.js';
import { codedError } from '../core/base/errorHints.js';

const KEYS = ['diffuseResponse', 'wrap', 'shadowTint', 'rim', 'translucency'];

/**
 * Direct receives each light cosine before color and shadows. Indirect receives linear diffuse RGB
 * after material response and occlusion, before rim, fog, exposure and output. A function alone means direct.
 * @typedef {(cosine: import('three/src/nodes/core/Node.js').default<'float'>) => import('three/src/nodes/core/Node.js').default<'float'>} DirectResponse
 * @typedef {(rgb: import('three/src/nodes/core/Node.js').default<'vec3'>) => import('three/src/nodes/core/Node.js').default<'vec3'>} IndirectResponse
 * @typedef {import('three/src/nodes/core/Node.js').default<'vec3'>} RGB
 * @typedef {import('three/src/nodes/core/Node.js').default<'float'>} Scalar
 * @typedef {(input: {direct:RGB, indirect:RGB, albedo:RGB, normal:RGB, direction:RGB, cosine:Scalar, visibility:Scalar, sunRadiance:RGB}) => RGB} SurfaceResponse
 */
/**
 * Shade adds a diffuse fill from one directional light before its shadow, weighted by the missing lit fraction.
 * Defaults to the first directional in Three's lighting loop. A missing explicit light adds nothing.
 * @typedef {{bands?: number, shade: import('../types/common').ColorLike, strength?: number, light?: import('three/webgpu').DirectionalLight, indirect?: never, localLights?: never}} ShadeResponse
 */
/**
 * A shadow-only palette multiplies the author's albedo by the tint in directional shadows.
 * Local lights can be selected only for a banded response.
 * @typedef {{shadow: import('../types/common').ColorLike, light?: import('three/webgpu').DirectionalLight, indirect?: boolean} & ({bands: number, localLights?: boolean} | {bands?: never, localLights?: never})} ShadowResponse
 */
/**
 * @typedef {ShadowResponse | ShadeResponse | {bands: number} | DirectResponse | { direct: DirectResponse, indirect?: IndirectResponse, surface?: SurfaceResponse } | { direct?: DirectResponse, indirect: IndirectResponse, surface?: SurfaceResponse } | { direct?: DirectResponse, indirect?: IndirectResponse, surface: SurfaceResponse }} DiffuseResponse
 * @typedef {{ diffuseResponse?: DiffuseResponse, wrap?: number, shadowTint?: { color: import('../types/common').ColorLike, strength?: number, soft?: number },
 *   rim?: { color: import('../types/common').ColorLike, strength?: number, power?: number, shadowSide?: number },
 *   translucency?: { color?: import('../types/common').ColorLike, strength?: number, power?: number } }} LightingOptions
 */

/** @internal Same shape for validation and program cache keys. */
export function surfaceSample() {
  return { direct: vec3(.1), indirect: vec3(.2), albedo: vec3(.3), normal: vec3(0,1,0), direction: vec3(0,0,1), cosine: float(.5), visibility: float(.8), sunRadiance: vec3(1) };
}

/** @internal Normalize local and project defaults once, before changing any material. */
export function diffuseHooks(spec, label) {
  if (isOptions(spec) && (Object.hasOwn(spec, 'shade') || Object.hasOwn(spec, 'shadow'))) {
    const mask = Object.hasOwn(spec, 'shadow');
    const hasBands = Object.hasOwn(spec, 'bands');
    const { strength = 1, light, indirect = hasBands, localLights = hasBands } = spec;
    const shade = mask ? spec.shadow : spec.shade;
    const keys = mask
      ? (hasBands ? ['bands', 'shadow', 'light', 'indirect', 'localLights'] : ['shadow', 'light', 'indirect'])
      : (hasBands ? ['bands', 'shade', 'strength', 'light'] : ['shade', 'strength', 'light']);
    if (Object.keys(spec).some(k => !keys.includes(k)) ||
        !(shade?.isColor || (typeof shade === 'string' && shade.trim()) || (Number.isInteger(shade) && shade >= 0 && shade <= 0xffffff)) ||
        !Number.isFinite(strength) || strength < 0 || (light !== undefined && !light?.isDirectionalLight) ||
        typeof indirect !== 'boolean' || typeof localLights !== 'boolean') {
      throw codedError('material-option', label + (mask ? ' expects { shadow: color, bands?: 2..8, light?: DirectionalLight, indirect?: boolean, localLights?: boolean }' : ' expects { shade: color, bands?: 2..8, strength?: nonnegative number, light?: DirectionalLight }'));
    }
    const bandHook = hasBands ? diffuseHooks({ bands: spec.bands }, label) : null;
    if (mask) {
      const tint = vec3(...new THREE.Color(shade).toArray());
      if (hasBands) {
        // Combine stepped direct diffuse bands with visibility-modulated shadow tint and explicit indirect/local switches.
        const stepFn = bandHook.diffuseResponse;
        return {
          ...bandHook,
          surfaceResponse: Object.assign(
            ({ direct, indirect: ind, albedo, cosine, visibility, sunRadiance }) => {
              const shadowMod = tint.add(tint.oneMinus().mul(visibility));
              const litDirect = localLights
                ? direct
                : albedo.mul(stepFn(cosine)).mul(sunRadiance ?? vec3(1)).mul(visibility).mul(1 / Math.PI);
              const shadowFill = albedo.mul(tint).mul(visibility.oneMinus());
              const indTerm = indirect ? ind.mul(shadowMod) : vec3(0);
              return litDirect.mul(shadowMod).add(shadowFill).add(indTerm);
            },
            { shadeLightId: light?.id ?? null, shadowOnly: true, bandsShadow: true },
          ),
        };
      }
      return {
        surfaceResponse: Object.assign(
          ({ albedo, indirect: ind, visibility }) => {
            const base = albedo.mul(tint.add(tint.oneMinus().mul(visibility)));
            return indirect ? base.add(ind.mul(tint.add(tint.oneMinus().mul(visibility)))) : base;
          },
          { shadeLightId: light?.id ?? null, shadowOnly: true },
        ),
      };
    }
    const tint = vec3(...new THREE.Color(shade).multiplyScalar(strength / Math.PI).toArray());
    // Use the existing surface slot so a material-owned surface still wins. Unlike a
    // full replacement this only adds diffuse radiance, leaving indirect separate.
    return {
      ...(bandHook ?? {}),
      surfaceResponse: Object.assign(
        ({ albedo, cosine, visibility }) => albedo.mul(tint).mul(cosine.mul(visibility).oneMinus()),
        { shadeLightId: light?.id ?? null },
      ),
    };
  }
  if (isOptions(spec) && Object.hasOwn(spec, 'bands')) {
    if (Object.keys(spec).length !== 1 || !Number.isInteger(spec.bands) || spec.bands < 2 || spec.bands > 8)
      throw codedError('material-option', label + ' expects { bands: 2..8 } with optional shade or shadow palette, or custom response functions');
    // Quantize the front diffuse term only. The light still owns color and shadow.
    const steps = spec.bands - 1;
    return { diffuseResponse: n => {
      const x = n.mul(steps), half = fwidth(x).mul(.5).clamp(.005, .49);
      const base = x.floor(), center = base.add(.5);
      return base.add(smoothstep(center.sub(half), center.add(half), x)).div(steps);
    } };
  }
  const options = typeof spec === 'function' ? { direct: spec } : spec;
  if (!isOptions(options) || (!options.direct && !options.indirect && !options.surface) ||
      Object.keys(options).some(k => k !== 'direct' && k !== 'indirect' && k !== 'surface'))
    throw codedError('material-option', label + ' expects cosine => float node or { direct, indirect, surface }');
  const hooks = {};
  for (const [key, type, sample, hook] of [['direct', 'float', float(0.5), 'diffuseResponse'],
    ['indirect', 'vec3', vec3(0.5), 'indirectResponse'], ['surface', 'vec3', surfaceSample(), 'surfaceResponse']]) {
    const fn = options[key];
    if (fn === undefined) continue;
    const probe = typeof fn === 'function' && fn(sample);
    // Infer expression types (dot, swizzles, arithmetic) before the live registration changes.
    // A context-dependent graph may need the real material builder and is checked again there.
    let inferred = probe?.nodeType;
    if (probe?.isNode && !inferred) {
      try { inferred = probe.getNodeType(new THREE.NodeBuilder(null, null, null)); }
      catch { /* A graph referencing the live renderer needs the real build. */ }
    }
    if (!probe?.isNode || (inferred && inferred !== type))
      throw codedError('material-option', label + '.' + key + ' expects a ' + type + ' node');
    hooks[hook] = fn;
  }
  return hooks;
}

/**
 * The `lighting` patch.
 * @internal use applyEffects(mat, { lighting })
 * @param {LightingOptions} o
 * @param {string} [label]
 * @returns {import('./patches.js').ShaderPatch}
 */
export function lightingPatch(o, label = 'lighting') {
  if (isOptions(o)) readParams(label, keysSchema(KEYS), o);
  const { diffuseResponse, wrap, shadowTint: st, rim, translucency: tr } = o;
  const response = diffuseResponse === undefined ? {} : diffuseHooks(diffuseResponse, label + '.diffuseResponse');
  if (diffuseResponse && wrap === undefined && !st && !rim && !tr)
    return { name: 'lighting', tsl: { lighting: response } };
  if (st && st.color === undefined) throw codedError('material-option', `${label}.shadowTint needs a color: { color: shadowColor, strength: 0.6 }`);
  if (rim && rim.color === undefined) throw codedError('material-option', `${label}.rim needs a color: { color: rimColor, strength: 0.4, power: 3 }`);
  const u = {};
  if (wrap !== undefined) u.uLitWrap = { value: wrap };
  if (st) { u.uLitShadowColor = { value: new THREE.Color(st.color) }; u.uLitShadow = { value: new THREE.Vector2(st.strength ?? 0.5, Math.max(st.soft ?? 0.3, 0.001)) }; }
  if (rim) { u.uLitRimColor = { value: new THREE.Color(rim.color) }; u.uLitRim = { value: new THREE.Vector3(rim.strength ?? 0.4, rim.power ?? 3, rim.shadowSide ?? 0) }; }
  if (tr) { u.uLitTransColor = { value: new THREE.Color(tr.color ?? 0xffffff) }; u.uLitTrans = { value: new THREE.Vector2(tr.strength ?? 0.45, tr.power ?? 3) }; }
  for (const n of ['uLitWrap', 'uLitShadowColor', 'uLitShadow', 'uLitRimColor', 'uLitRim', 'uLitTransColor', 'uLitTrans']) u[n] ??= { value: n === 'uLitWrap' ? 0 : (n === 'uLitShadow' || n === 'uLitTrans') ? new THREE.Vector2() : n === 'uLitRim' ? new THREE.Vector3() : new THREE.Color() };
  const key = `${wrap !== undefined ? 'w' : ''}${st ? 's' : ''}${rim ? 'r' : ''}${tr ? 't' : ''}`;
  return { name: 'lighting', cacheKey: key, uniforms: u, tsl: { lighting: { ...lightingTsl(u, wrap !== undefined, !!st, !!rim, !!tr), ...response } } };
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
      // A view rim is not emitted radiance. Keep it out of static and bouncing probes.
      if (rim && !c.builder.context.threedogProbeCapture) { const r = U('uLitRim'); ind = ind.add(c.fx.rim(T.normalView, T.positionViewDirection, U('uLitRimColor'), r.x, r.y, r.z, nl)); }
      return { indirectDiffuse: ind };
    },
  };
}
