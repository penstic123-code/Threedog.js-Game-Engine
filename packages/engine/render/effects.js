// Built-in shader effects. Used by render/materials.js (applyEffects): the engine uniforms they read,
// the named TSL patches world / clouds / wind / season, and placeholder textures.
import * as THREE from 'three/webgpu';
import { engineUniform } from './engineUniforms.js';
import { WIND } from './fxNumbers.js';

// ---------- engine uniforms ----------
// Each engine has its own uniforms (engine.gfx.uniforms: three's uniform() nodes, render/engineUniforms.js). Built-in effects name engine uniforms, which patches.js swaps
// for the compiling renderer's engine (bindUniforms), so two engines on one page never share time, wind or cloud cover.
const UNIFORM_DEFAULTS = {
  uTime: 0,                                  // ambient seconds shown this frame (engine.time.now('ambient') + the step blend), written only by core/time/time.js
  // Phases (the effects' own clocks, advanced below by advancePhases): wind sway, cloud drift and waves read these instead of uTime * speed, so a changed speed
  // never jumps the picture and the numbers stay small (float32 at uTime = 3600 s would be coarser than a frame's step)
  uWindPhase: () => new THREE.Vector2(),     // x: main sway angle, y: second sway angle (rad, wrapped at 2 pi)
  uCloudShadowPhase: () => new THREE.Vector2(),   // cloud shadow drift offset (noise units)
  uSkyCloudPhase: () => new THREE.Vector2(), // dome cloud drift offset (noise units)
  uWavePhase: 0,                             // water wave time * uWaveSpeed (s, wrapped at WAVE_PERIOD)
  uWindDir: () => new THREE.Vector2(1, 0.3), // world XZ, magnitude ignored
  uWindGust: 0,                            // extra travelling impulse relative to the base strength
  uWind: 1,                                  // wind multiplier (driven by weather)
  uWeatherCloud: 0.25,                              // cloud cover 0-1 (driven by weather)
  uWeatherLight: 1, uWeatherFog: 1,         // weather's multipliers: a game's own light and fog distance multiply by them; the fog() module reads uWeatherFog itself
  uViewDistance: 600,                        // how far the world is meant to be seen, meters: stream radius, a game's fog far (terrain viewFog writes it)
  uRain: 0, uSnow: 0,                        // rain / snow amount 0-1 (weather state): signals for a game's wet road or snowy roof shader
  uCloudShadow: 0,                           // darkest cloud shadow (0 = no cloud shadows; the game writes it)
  uCloudShadowScale: 0.006,                        // cloud size (smaller = bigger clouds)
  uCloudShadowSpeed: () => new THREE.Vector2(0.012, 0.006),   // cloud drift direction and speed
  uWindFreq: 1,                              // sway frequency multiplier
  uWindAmp: 1,                               // sway amplitude multiplier; every wind patch's amplitude is scaled by it
  uFoliageTint: () => new THREE.Color(1, 1, 1),         // season: foliage tint (driven by the sky module's calendar)
  uGroundTint: () => new THREE.Color(1, 1, 1),          // season: ground tint
  uFoliageMix: 0, uGroundMix: 0,             // season mode 'mix': how far the surface moves to the tint (0 = multiply, the default)
  // snow / ash cover amount alone (x foliage, y ground, 0-1; modules/sky/tint.js): the tints above already hold it blended in, but a game's
  // own tint (engine.gfx.terms.overrideSeason) needs the amount by itself to draw its own snow
  uGroundCover: () => new THREE.Vector2(0, 0),
  // the sky contract's shared outputs (modules/sky/frame.js writes them every frame): a game's own sky dome, water or shader reads these, so a
  // replaced sky still follows the time of day. Read the node in TSL, or share its Vector3: mySky.sunPosition.value = engine.gfx.uniforms.uSunDir.value
  uSunDir: () => new THREE.Vector3(0, 1, 0),   // unit vector toward the sun
  uSunColor: () => new THREE.Color(1, 1, 1),   // the sun's colour now (luminance 1, so the light's intensity is its illuminance): the model's, or an override's; what a game's own sun takes
  uDaylight: 1,                              // 0 at night .. 1 at noon (the 'daylight' measure: calendar, else the drawn sun; render/daylight.js)
  uNight: 0,                                 // 0 by day .. 1 at night: the curve lightPool `dusk` sources fade on (render/daylight.js)
  uTimeOfDay: 0.5,                           // 0-1 time of day (0 midnight, 0.5 noon): the 'timeOfDay' measure, calendar else sky's fixed time; render/daylight.js
  // the sky colors as drawn this frame (sky.set, keyframes, weather tint, lightning; a backdrop's color for the horizon): the one
  // read for a game shader that should meet the sky (sea, distant cards). Fog in its default 'horizon' color is this same color (fog.js)
  uSkyTop: () => new THREE.Color(0, 0, 0),
  uSkyHorizon: () => new THREE.Color(0.8, 0.8, 0.8),
};
/**
 * A fresh set of engine uniforms (TSL uniform nodes) at their neutral defaults (each engine owns one: engine.gfx.uniforms; the game writes .value
 * and reads the nodes in its own TSL directly)
 * @internal
 * @returns {import('../types/core').EngineUniforms}
 */
export function createUniforms() {
  const u = /** @type {any} */ ({});
  for (const [k, v] of Object.entries(UNIFORM_DEFAULTS)) u[k] = engineUniform(k, typeof v === 'function' ? v() : v);
  return u;
}
/**
 * Give signals back to their neutral defaults: a module that wrote shared signals every frame calls this when it is removed, or the last value
 * (a blizzard's uSnow, a winter ground tint) would stay for every reader. The one way to take a written signal back; the defaults are the table above
 * @internal @param {any} e @param {string[]} names uniform names
 */
export function resetSignals(e, names) {
  for (const n of names) { const d = UNIFORM_DEFAULTS[n], v = typeof d === 'function' ? d() : d, u = e.gfx.uniforms[n]; if (v?.isColor || v?.isVector2 || v?.isVector3) u.value.copy(v); else u.value = v; }
}

// ---------- phases ----------
// Each phase is advanced on the CPU by (uTime's change this frame) x its rate and wrapped, once per frame, here and only here. uTime is the interpolated ambient
// clock, so a phase is as smooth as it and follows pause / still the same way. A rate that changes (wind gust, uWaveSpeed) only bends the line from now on.
const TWO_PI = Math.PI * 2;
/** Cloud drift offsets wrap here: a noise lattice has no period, so the wrap is one pop, but only after ~1024 / speed seconds (a day or more at the defaults) */
export const DRIFT_WRAP = 1024;
/** (v + d) wrapped into [0, period) @param {number} v @param {number} d @param {number} period */
export const wrapAdd = (v, d, period) => { const x = (v + d) % period; return x < 0 ? x + period : x; };

/**
 * One engine's phase table. uWindPhase, uCloudShadowPhase are built in; the sky dome and the water register theirs (trackPhase) because their speeds are theirs.
 * @internal @param {any} U engine.gfx.uniforms
 */
export function createPhases(U) {
  const w = { x: 0, y: 0 };
  /** @type {{ node: any, rate: () => any, period: number }[]} */
  const list = [
    { node: U.uWindPhase, period: TWO_PI, rate: () => { const f = U.uWindFreq.value; w.x = f * (U.uWind.value * WIND.gust + WIND.speed); w.y = f * WIND.speed2; return w; } },
    { node: U.uCloudShadowPhase, period: DRIFT_WRAP, rate: () => U.uCloudShadowSpeed.value },
  ];
  return { last: 0, dt: 0, list };
}
/**
 * Also advance uSkyCloudPhase / uWavePhase: a module that owns a speed hands it over. remove() when the module goes (a stale rate must not keep running).
 * @internal @param {any} e @param {string} name 'uSkyCloudPhase' | 'uWavePhase' @param {() => any} rate number or { x, y } per second @param {number} period
 */
export function trackPhase(e, name, rate, period) {
  const entry = { node: e.gfx.uniforms[name], rate, period }, list = e._phases.list;
  list.push(entry);
  return { remove() { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); } };
}
/** Move every phase by the ambient time shown since the last call (0 after a clock reset). Once per frame, before the frame hooks (loop.js) @internal @param {any} e */
export function advancePhases(e) {
  const P = e._phases, t = e.gfx.uniforms.uTime.value;
  P.dt = Math.max(0, t - P.last); P.last = t;
  if (!P.dt) return;
  for (const { node, rate, period } of P.list) {
    const r = rate(), v = node.value;
    if (typeof v === 'number') node.value = wrapAdd(v, P.dt * r, period);
    else { v.x = wrapAdd(v.x, P.dt * r.x, period); v.y = wrapAdd(v.y, P.dt * r.y, period); }
  }
}
const TEMPLATE = createUniforms();   // what built-in patches name; resolved to the compiling engine's uniforms

const pick = (...keys) => Object.fromEntries(keys.map(k => [k, TEMPLATE[k]]));
// What the built-in cloud shadow and season terms read; render/terms.js keeps them on a game's replacement too
export const CLOUD_UNIFORMS = ['uTime', 'uCloudShadowPhase', 'uWeatherCloud', 'uCloudShadow', 'uCloudShadowScale', 'uCloudShadowSpeed'];
export const SEASON_UNIFORMS = ['uFoliageTint', 'uGroundTint', 'uFoliageMix', 'uGroundMix'];

// One tsl function per built-in spec: the WebGPU program key holds each function's identity (render/patches.js nodeKey), so a fresh closure per
// call would give every material with the same effects its own program
const TSL_ONCE = new Map();
const tslOnce = (key, make) => { let t = TSL_ONCE.get(key); if (!t) TSL_ONCE.set(key, t = make()); return t; };
// The engine's built-in effects as named TSL patches
/** @internal @type {Record<string, (...args: any[]) => import('./patches.js').ShaderPatch>} */
export const EFFECTS = {
  clouds: () => ({ name: 'clouds', uniforms: pick(...CLOUD_UNIFORMS),
    tsl: tslOnce('clouds', () => ({ lighting: { light: (L, c) => {
      if (!L.light?.isDirectionalLight && !L.light?.isSunLight) return undefined;
      const T = c.tsl;
      if (!c.state.cloud) {
        const k = c.state.cloud = T.float(1).toVar('tdCloud');
        T.If(c.fx.uniform('uCloudShadow').greaterThan(0), () => { k.assign(c.fx.cloudShadow(T.positionWorld)); });
      }
      return L.color.mul(c.state.cloud);
    } } })) }),
  // wind(amplitude) or wind(amplitude, { tsl, uniforms }): a game's own sway function replaces the default one
  wind: (amplitude, custom) => ({ name: 'wind', cacheKey: custom ? `${amplitude}|custom` : amplitude, shadow: true,
    uniforms: { ...pick('uTime', 'uWindPhase', 'uWind', 'uWindDir', 'uWindGust', 'uWindFreq', 'uWindAmp'), ...custom?.uniforms }, slot: 'position',
    ...(custom?.tsl && { tsl: custom.tsl }),
    ...(!custom && { tsl: tslOnce(`wind ${(+amplitude).toFixed(4)}`, () => c => c.position.add(c.fx.wind(c.tsl.positionGeometry, c.fx.objectOrigin(),
      c.tsl.float(+(+amplitude).toFixed(4)).mul(c.fx.uniform('uWindAmp'))))) }) }),
  season: kind => {
    const id = kind === 'ground' ? 1 : 0;
    return { name: 'season', cacheKey: kind, uniforms: pick(...SEASON_UNIFORMS), slot: 'color',
      tsl: tslOnce(`season ${id}`, () => c => c.tsl.vec4(c.fx.season(c.color.rgb, id), c.color.a)) };
  },
};

// Until the image loads, a 1x1 linear mid-gray placeholder (x2 in the shader = 1) leaves the ground unchanged instead of darkening it.
/**
 * Neutral 1x1 linear stand-in DataTexture for a texture that is still loading: 'detail' (0.5 gray, which the detail shader doubles to 1),
 * 'normal' (a flat normal), or 'white'. Callers swap the material/uniform value or replace `source` once the real texture loads.
 * @internal
 * @param {'detail' | 'normal' | 'white'} kind
 * @returns {any}
 */
export function placeholderTexture(kind) {
  const px = new Uint8Array(kind === 'normal' ? [128, 128, 255, 255] : kind === 'white' ? [255, 255, 255, 255] : [128, 128, 128, 255]);
  const t = new THREE.DataTexture(px, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.needsUpdate = true;
  return t;
}
