// Node-material version of the sky dome (modules/sky/shader.js) for WebGPURenderer.
// modules/sky imports it.
// One copy of every value: the dome's own uniforms stay the { value } objects frame.js and the game write (sky.uniforms); the nodes read them back
// each render. The engine's own ones (uSunDir, uTime, uWeatherCloud) are engine.gfx.uniforms' nodes themselves (shared into sky.uniforms), the same
// nodes every other TSL shader of that engine reads, so the calendar / weather writing engine.gfx.uniforms moves this dome and a game's own TSL sky together.
// The dome's color: gradient, sun and moon discs, clouds ('plane' / 'cumulus'), stars, fog band, dome layers.
// The two hooks of the sky are tsl functions, same contract as a shader patch's tsl field: (ctx) => node, ctx carrying the value
// so far and the hook's inputs (engine.gfx.sky.clouds(spec), engine.gfx.sky.layer(name, spec)).
import * as TSL from 'three/tsl';
import { MeshBasicNodeMaterial, BackSide } from 'three/webgpu';
import * as FX from './library.tsl.js';
import { uniformNodes } from './uniforms.tsl.js';
import { codedError } from '../../core/base/errorHints.js';
import { SKY as K } from '../fxNumbers.js';

const { Fn, positionGeometry, varying, float, vec2, vec3, vec4, select, mix, pow, max, min, dot, asin, acos, sqrt, length, texture, luminance,
  floor, step, smoothstep, clamp, normalize, If, interleavedGradientNoise, screenCoordinate, hash, mx_noise_float } = TSL;

/** @template {string} T @typedef {import('three/webgpu').Node<T>} N */
/**
 * The dome's uniforms as nodes, by node type (makeSkyUniforms, clouds.js cloudUniforms, dome.js); a hook's own uniforms are the extra keys.
 * Colors are typed vec3 (what they are in the shader): @types/three's 'color' node type lacks the vec3 operators (addAssign ...)
 * @typedef {{ uTop: N<'vec3'>, uHorizon: N<'vec3'>, uSunColor: N<'vec3'>, uMoonColor: N<'vec3'>, uCloudColor: N<'vec3'>,
 *   uCloudShade: N<'vec3'>, uFogColor: N<'vec3'>, uSunDir: N<'vec3'>, uCloudWeights: N<'vec3'>, uSkyCloudPhase: N<'vec2'>, uCloudFade: N<'vec2'>,
 *   uCloudMul: N<'vec2'>, uNight: N<'float'>, uMoonBrightness: N<'float'>,
 *   uMoonSize: N<'float'>, uTime: N<'float'>, uWeatherCloud: N<'float'>, uCloudCover: N<'float'>, uSkyCloudScale: N<'float'>, uStars: N<'float'>,
 *   uStarCloudDim: N<'float'>, uStarScale: N<'float'>, uSkyCurve: N<'float'>, uCloudHorizon: N<'float'>, uCloudOpacity: N<'float'>,
 *   uCloudSoft: N<'float'>, uCloudRelief: N<'float'>, uFogBand: N<'float'>, uSkyMode: N<'float'>, uSkyViewMap: N<'vec3'>, uSunRadiance: N<'vec3'>,
 *   uSunCosEdge: N<'float'>, uSunDisc: N<'float'>, uSkyGain: N<'vec3'>, uCloudLight: N<'float'>, uTintTop: N<'float'>, uTintHorizon: N<'float'>,
 *   uTintNorm: N<'vec3'>, uTintLuma: N<'float'>, uFlash: N<'vec2'>, [k: string]: any }} SkyNodes
 */

/** clouds dim toward SKY.nightDim at night (nightDim + (1 - nightDim) * (1 - night)) */
const nightDim = (/** @type {SkyNodes} */ U) => U.uNight.oneMinus().mul(1 - K.nightDim).add(K.nightDim);

// The built-in cloud kinds (clouds.js PLANE / CUMULUS); same arguments as threedogClouds(d, time, sunDir, night, lit, shade, cov)
/** @type {Record<string, (U: SkyNodes, d: N<'vec3'>, cov: N<'float'>) => N<'vec4'>>} */
const CLOUDS = {
  plane: (U, d, cov) => {
    const cp = d.xz.div(d.y.add(U.uCloudHorizon)).mul(U.uSkyCloudScale).add(U.uSkyCloudPhase);
    const cn = mx_noise_float(cp, 1, 0.5).mul(U.uCloudWeights.x).add(mx_noise_float(cp.mul(U.uCloudMul.x).add(7), 1, 0.5).mul(U.uCloudWeights.y)).add(mx_noise_float(cp.mul(U.uCloudMul.y), 1, 0.5).mul(U.uCloudWeights.z));
    const lo = cov.oneMinus();
    const cloud = smoothstep(lo, lo.add(U.uCloudSoft), cn).mul(smoothstep(U.uCloudFade.x, U.uCloudFade.y, d.y));
    const cc = mix(U.uCloudShade, U.uCloudColor, smoothstep(K.planeTone[0], K.planeTone[1], cn)).mul(nightDim(U)).mul(U.uCloudLight);
    return vec4(cc, cloud.mul(U.uCloudOpacity));
  },
  cumulus: (U, d, cov) => {
    // threedogCumulusDensity: the 4-octave loop unrolled (JS builds the same four steps)
    const density = (/** @type {N<'vec2'>} */ p0) => {
      /** @type {N<'float'>} */ let s = float(0);
      let p = p0, a = 0.5;
      for (let i = 0; i < 4; i++) { s = s.add(mx_noise_float(p, 1, 0.5).mul(a)); p = p.mul(K.lacunarity).add(K.offset); a *= 0.5; }
      return s.div(K.norm);
    };
    const cp = d.xz.div(d.y.add(U.uCloudHorizon)).mul(U.uSkyCloudScale).add(U.uSkyCloudPhase);
    const toSun = normalize(U.uSunDir.xz.add(vec2(0.0001, 0))).mul(K.toSun);
    const n0 = density(cp).toVar(), n1 = density(cp.add(toSun));
    const t = cov.mul(K.cover).oneMinus();
    const body = smoothstep(t, t.add(U.uCloudSoft), n0), core = smoothstep(t, t.add(K.core), n0);
    const sunSide = clamp(n0.sub(n1).mul(U.uCloudRelief).add(0.5), 0, 1);
    const light = mix(sunSide, float(1), core.oneMinus().mul(K.rim)).mul(core.mul(0.5).oneMinus().mul(K.coreDark).add(1 - K.coreDark));
    const cc = mix(U.uCloudShade, U.uCloudColor, light).mul(nightDim(U)).mul(U.uCloudLight);
    return vec4(cc, body.mul(smoothstep(U.uCloudFade.x, U.uCloudFade.y, d.y)).mul(U.uCloudOpacity));
  },
};

/** Run a hook's tsl code; a throw or a non-node result is named after the hook, so the error points at the game's own code */
function runHook(where, fn, ctx) {
  let v;
  try { v = fn(ctx); }
  catch (e) { throw Object.assign(codedError('sky-option', `[sky] ${where} tsl: ${e?.message ?? e}`), { cause: e }); }
  if (!v?.isNode) throw codedError('sky-option', `[sky] ${where} tsl must return a vec4 node (rgb, amount), got ${v === null ? 'null' : typeof v}`);
  return v;
}

/**
 * The hooks a node dome draws, checked: each needs a tsl function, and each is run once on stand-in values now, so a
 * typo throws at the patch / sky() call instead of at the first draw (patchNodes.tsl.js does the same for its build-time slots).
 * @param {any} cloudsHook engine.gfx.sky.clouds(spec) value ({ tsl?, uniforms? }) or null
 * @param {{ tsl?: Function, blend: string, where: string }[]} layers resolved dome layers (domeLayers.js, gpu mode)
 * @param {Record<string, any>} U the dome uniforms as nodes (the real ones: a hook reading ctx.uniforms.uMine is checked too)
 * @returns {Function | null} the clouds tsl code
 */
function checkHooks(cloudsHook, layers, U, radianceHook = null) {
  const h = cloudsHook;
  if (h != null && typeof h.tsl !== 'function') throw noTslFn('engine.gfx.sky.clouds()');
  for (const l of layers) if (typeof l.tsl !== 'function') throw noTslFn(l.where);
  const v3 = vec3(0, 1, 0), f = float(0.5), stand = { dir: v3, time: f, sunDir: v3, night: f, uniforms: U, fx: FX, tsl: TSL };
  if (h) runHook('engine.gfx.sky.clouds()', h.tsl, { ...stand, lit: v3, shade: v3, cover: f, clouds: vec4(0) });
  if (radianceHook) runHook('engine.gfx.sky.override({ radiance })', radianceHook, { ...stand, radiance: v3 });
  for (const l of layers) runHook(l.where, l.tsl, { ...stand, color: v3 });
  return h?.tsl ?? null;
}

/**
 * Sky radiance (scene units, linear rgb, no sun disc) toward the unit direction `d`, read from the sky-view table (modules/sky/atmosphere.js buildSkyView): the same
 * mapping as atmosphere.js skyRadiance, so the CPU and the GPU read one table one way. The row is the elevation over the table's horizon (square-root mapped), the
 * column the azimuth from the sun (square-root mapped); `map` = (horizon dip, range up, range down) of the table, `sunDir` the sun's unit direction.
 * @param {N<'vec3'>} d @param {N<'vec3'>} sunDir @param {any} lut a texture node of the table @param {N<'vec3'>} map @returns {N<'vec3'>}
 */
function skyViewRadiance(d, sunDir, lut, map) {
  const l = asin(clamp(d.y, -1, 1)).add(map.x);
  const up = sqrt(clamp(l.div(map.y), 0, 1)).mul(0.5).add(0.5), down = float(0.5).sub(sqrt(clamp(l.negate().div(map.z), 0, 1)).mul(0.5));
  const v = select(l.greaterThanEqual(0), up, down);
  // azimuth between the horizontal parts of the view direction and the sun; straight up or down has none, any column is right there
  const cosPhi = dot(d.xz, sunDir.xz).div(max(length(d.xz).mul(length(sunDir.xz)), 1e-6));
  const u = sqrt(acos(clamp(cosPhi, -1, 1)).div(Math.PI));
  return lut.sample(vec2(u, v)).rgb;
}

/**
 * The dome's color node over sky.uniforms, with the hooks' tsl code run where they apply.
 * @param {SkyNodes} U nodes of sky.uniforms @param {string} kind built-in cloud kind
 * @param {Function | null} clouds engine.gfx.sky.clouds(spec) tsl @param {{ tsl: Function, blend: string, where: string }[]} layers
 */
function domeColor(U, kind, clouds, layers, lut, radiance) {
  // unit sphere: positionGeometry is already unit length at the vertices, normalized again per pixel
  const vDir = varying(normalize(positionGeometry));
  return Fn(() => {
    const d = normalize(vDir).toVar();
    const y = max(d.y, 0);
    const curve = pow(y, U.uSkyCurve);
    // the sky: the atmosphere's table (override gain and tint on it, the weather's tint toward grey at the same luminance, a lightning flash), or an override's own
    // radiance function, or the keyframes' gradient (uSkyMode 0: those colours already hold tint and flash, frame.js)
    const gradient = select(d.y.lessThan(0), U.uHorizon, mix(U.uHorizon, U.uTop, curve));
    const lutRgb = skyViewRadiance(d, U.uSunDir, lut, U.uSkyViewMap).mul(U.uSkyGain);
    const toned = mix(lutRgb, mix(U.uTintNorm, vec3(luminance(lutRgb)).mul(U.uTintNorm), U.uTintLuma), mix(U.uTintHorizon, U.uTintTop, curve)).add(mix(U.uFlash.y, U.uFlash.x, curve));
    const own = radiance ? runHook('engine.gfx.sky.override({ radiance })', radiance, { dir: d, sunDir: U.uSunDir, uniforms: U, fx: FX, tsl: TSL, radiance: toned }) : toned;
    const col = select(U.uSkyMode.greaterThan(0.5), own, gradient).toVar();
    // the sun disc: its irradiance over its solid angle, capped for the half float (light.js); off while the environment map or a ray's sky is made (uSunDisc 0)
    const sd = dot(d, U.uSunDir), edge = U.uSunCosEdge;
    col.addAssign(U.uSunRadiance.mul(smoothstep(edge.sub(float(1).sub(edge).mul(0.25)), edge, sd)).mul(U.uSunDisc));
    const md = max(dot(d, U.uSunDir.negate()), 0);
    col.addAssign(U.uMoonColor.mul(pow(md, U.uMoonSize)).mul(U.uMoonBrightness).mul(U.uNight));
    const g = floor(d.mul(U.uStarScale));
    const cov = U.uWeatherCloud.mul(U.uCloudCover), clA = float(0).toVar();
    // what every hook gets: the dome's inputs, the dome's uniforms as nodes, the engine's TSL functions and three/tsl
    const base = { dir: d, time: U.uTime, sunDir: U.uSunDir, night: U.uNight, uniforms: U, fx: FX, tsl: TSL };
    If(d.y.greaterThan(0).and(cov.greaterThan(0.01)), () => {
      // engine.gfx.sky.clouds(spec) tsl: ctx.clouds is the built-in kind's result (the value so far), built only when the code reads it
      const cl = (clouds ? runHook('engine.gfx.sky.clouds()', clouds, { ...base, lit: U.uCloudColor.mul(U.uCloudLight), shade: U.uCloudShade.mul(U.uCloudLight), cover: cov,
        get clouds() { return CLOUDS[kind](U, d, cov); } }) : CLOUDS[kind](U, d, cov)).toVar();
      col.assign(mix(col, cl.rgb, cl.a)); clA.assign(cl.a);
    });
    // stars behind the clouds, dimmed by the weather's cover (see shader.js)
    const star = step(U.uStars.oneMinus(), hash(g.x.toInt().add(g.z.toInt().mul(K.starZ)).add(g.y.toInt().mul(K.starZ * K.starZ)))).mul(U.uNight).mul(smoothstep(0, K.starFade, d.y)).mul(clA.oneMinus())
      .mul(clamp(U.uWeatherCloud, 0, 1).mul(U.uStarCloudDim).oneMinus());
    col.addAssign(vec3(star));
    // fog band (fog.js DOME_FOG): always built, switched by uFogBand
    col.assign(mix(col, U.uFogColor, U.uFogBand.mul(smoothstep(-0.02, 0.15, d.y).oneMinus())));
    // dome layers after the fog band, in their resolved order; ctx.color is the sky so far
    for (const l of layers) {
      const L = runHook(l.where, l.tsl, { ...base, color: col }).toVar();
      if (l.blend === 'add') col.addAssign(L.rgb.mul(L.a)); else col.assign(mix(col, L.rgb, L.a));
    }
    // subtle deterministic 8-bit de-banding scaled in linear space (~0.5 LSB after sRGB encoding)
    col.addAssign(interleavedGradientNoise(screenCoordinate).sub(0.5).mul(1 / 255).mul(col.max(0.001).sqrt()));
    return vec4(col, 1);
  })();
}

/**
 * The dome material: MeshBasicNodeMaterial with the domeFragment math as its colorNode, reading sky.uniforms.
 * @param {Record<string, { value: any }>} u sky.uniforms (makeSkyUniforms + prepareDome) @param {any} st the sky() options
 * @param {string} kind cloud kind
 * @param {{ clouds?: any, layers?: any[] }} [hooks] clouds hook value and resolved dome layers (shader.js / dome.js resolve them)
 */
function domeMaterial(u, st, kind, hooks = {}) {
  const m = new MeshBasicNodeMaterial({ side: BackSide, depthWrite: false, depthTest: false, fog: false, dithering: true });
  setHooks(m, u, kind, hooks);
  return m;
}

/**
 * Point a node dome at new hooks (engine.gfx.sky.clouds / layer rebuild): checked first, so a bad hook throws with the dome unchanged; then a new color node
 * (one recompile). The nodes are made again here: a hook may have brought uniforms of its own.
 */
function setHooks(m, u, kind, { clouds = null, layers = [], radiance = null } = {}) {
  /** @type {SkyNodes} */ const U = uniformNodes(u), fn = checkHooks(clouds, layers, U, radiance);
  m.colorNode = domeColor(U, kind, fn, layers, texture(u.uSkyView.value), radiance);
  m.needsUpdate = true;
}

/** A sky hook without a tsl function: named, so the error points at the one to fix. Why throw: a dome missing its layers is a wrong sky, not a neutral one */
const noTslFn = what => codedError('sky-option', `[sky] ${what} needs a tsl function: tsl: (ctx) => vec4 node (recipe 21 'tsl forms'), or draw your own sky object (engine.gfx.sky.replace(object), ` +
  "e.g. three's SkyMesh from three/addons/objects/SkyMesh.js)");

export { domeMaterial, setHooks };
