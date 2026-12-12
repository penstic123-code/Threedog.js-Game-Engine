// The water's TSL shader patches (recipes/18): waves, depth color and crest foam, all set through
// engine.gfx.water.setShader({ depthColor, foam }). With no depthColor / foam the surface patch is not added at all, so plain water pays nothing.
import * as THREE from 'three/webgpu';
import { closest } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { WAVE_MAX, DEPTH, FOAM } from '../../render/fxNumbers.js';

const DEPTH_KEYS = ['shallow', 'deep', 'by', 'curve'];
const FOAM_KEYS = ['color', 'start', 'end', 'opacity'];
const BY = ['view', 'wave'];

/**
 * Check and normalize what engine.gfx.water.setShader takes (throws on wrong values with the fix)
 * @internal
 */
export function waterShader(o) {
  if (o.wave != null && typeof o.wave === 'object') readParams('engine.gfx.water.setShader wave', keysSchema(['waveMax']), o.wave);
  const waveMax = typeof o.wave === 'object' ? o.wave?.waveMax : undefined;
  const d = o.depthColor, f = o.foam === true ? {} : o.foam;
  if (d) {
    readParams('engine.gfx.water.setShader depthColor', keysSchema(DEPTH_KEYS), d);
    const by = d.by ?? 'view';
    if (!BY.includes(by)) throw codedError('water-option', `engine.gfx.water.setShader depthColor.by '${by}' must be 'view' (fresnel: shallow looking down, deep at grazing angles) or 'wave' (shallow on crests)` + (closest(by, BY) ? ` (did you mean '${closest(by, BY)}'?)` : ''));
  }
  if (f) readParams('engine.gfx.water.setShader foam', keysSchema(FOAM_KEYS), f);
  return { waveMax: waveMax ?? WAVE_MAX, depth: d || null, foam: f || null };
}

// NodeMaterial side of the patches. material -> { xz, wave?, pos? }: shared varyings between waves, waterSurface and waterRipples.
export const WAVE_NODES = new WeakMap();

/**
 * The 'waves' patch: moves vertices by waterWave; hands world xz (and with a surface, wave height + worldPos) to fragment.
 * tune: the { uWave, uWaveScale, uWaveSpeed } objects, the same ones across shader() rebuilds so a game's handle to them stays live
 * @internal
 */
export function wavesPatch(e, tune, shader, surface) {
  const uniforms = { uWavePhase: e.gfx.uniforms.uWavePhase, uWave: tune.uWave, uWaveScale: tune.uWaveScale, uWaveSpeed: tune.uWaveSpeed };
  return {
    name: 'waves', cacheKey: surface ? 's' : 'p', uniforms, slot: 'position',
    tsl: c => {
      const T = c.tsl, U = k => c.fx.patchUniform(uniforms[k]);
      const wp0 = T.modelWorldMatrix.mul(T.vec4(T.positionGeometry, 1)).xyz;
      const h = c.fx.waterWave(wp0.mul(U('uWaveScale')), U('uWavePhase'));
      const out = c.position.add(T.vec3(0, h.mul(U('uWave')), 0));
      const entry = { xz: T.varying(wp0.xz), wave: null, pos: null };
      if (surface) { entry.wave = T.varying(h); entry.pos = T.varying(T.modelWorldMatrix.mul(T.vec4(out, 1)).xyz); }
      WAVE_NODES.set(c.material, entry);
      return out;
    },
  };
}

/** The 'waterSurface' patch, or null when none is asked for (then the plain shader is untouched) @internal */
export function surfacePatch(e, shader) {
  if (!shader.depth && !shader.foam) return null;
  const d = shader.depth || {}, f = shader.foam || {};
  const uniforms = { uWavePhase: e.gfx.uniforms.uWavePhase,
    // fallbacks are a light / dark neutral gray pair: the blend still shows, but the engine picks no water color (the game sets shallow / deep)
    uWaterShallow: { value: new THREE.Color(d.shallow ?? DEPTH.shallow) }, uWaterDeep: { value: new THREE.Color(d.deep ?? DEPTH.deep) }, uWaterCurve: { value: d.curve ?? DEPTH.curve },
    uFoamColor: { value: new THREE.Color(f.color ?? FOAM.color) }, uFoamStart: { value: f.start ?? FOAM.start }, uFoamEnd: { value: f.end ?? FOAM.end }, uFoamOpacity: { value: f.opacity ?? FOAM.opacity } };
  // slot 'color': lighting has not started, so lit materials shade the new color (and Basic, which has no normal, works too)
  return {
    name: 'waterSurface', cacheKey: `${shader.depth ? shader.depth.by ?? 'view' : ''}|${shader.foam ? 'f' : ''}`, needs: { patches: ['waves'] }, uniforms, slot: 'color',
    tsl: c => {
      const n = WAVE_NODES.get(c.material);
      if (!n?.wave) throw codedError('shader-patch', "waterSurface reads the wave height the 'waves' patch hands over; add waves before it (needs: waves)");
      const T = c.tsl, U = k => c.fx.patchUniform(uniforms[k]), dep = shader.depth;
      const fn = c.fx.waterSurface({ waveMax: shader.waveMax,
        depth: dep && { shallow: U('uWaterShallow'), deep: U('uWaterDeep'), curve: U('uWaterCurve'), by: dep.by },
        foam: shader.foam && { color: U('uFoamColor'), start: U('uFoamStart'), end: U('uFoamEnd'), opacity: U('uFoamOpacity') } });
      return fn(c.color, n.wave, T.abs(T.normalize(T.cameraPosition.sub(n.pos)).y), n.pos, U('uWavePhase'));
    },
  };
}
