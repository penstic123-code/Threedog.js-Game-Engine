// Sky cloud layer for the dome shader: built-in kinds ('plane' default, 'cumulus') or your own TSL function (engine.gfx.sky.clouds(spec)),
// plus the uniforms they read. Split out of shader.js so a picture can be replaced without touching the dome.
//
// Custom clouds (render/fx/sky.tsl.js): engine.gfx.sky.clouds({ tsl, uniforms? }):
//   tsl: (ctx) => vec4 node (rgb, alpha), ctx = { dir, time, sunDir, night, lit, shade, cover, clouds (the built-in kind's vec4),
//   uniforms (the dome's uniforms as nodes, the patch's own included), fx (the engine's TSL functions), tsl (three/tsl) }.
import * as THREE from 'three/webgpu';
import { closest } from '../../core/base/validate.js';
import { uniformValues } from '../../render/uniformValues.js';
import { codedError } from '../../core/base/errorHints.js';

const KINDS = ['plane', 'cumulus', 'volumetric'];

// Defaults per kind. 'plane' values are the original picture: nothing changes unless sky({ clouds }) sets them.
const DEFAULTS = {
  plane: { horizon: 0.08, fade: [0, 0.18], opacity: 0.9, soft: 0.3, scales: [2.7, 6.1], weights: [0.6, 0.3, 0.1], relief: 5 },
  cumulus: { horizon: 0.5, fade: [0, 0.12], opacity: 0.95, soft: 0.35, scales: [2.7, 6.1], weights: [0.6, 0.3, 0.1], relief: 5 },
  volumetric: {
    horizon: 0.04, fade: [0.015, 0.14], opacity: 0.9, soft: 0.3, scales: [2.7, 6.1], weights: [0.6, 0.3, 0.1], relief: 5,
    altitude: 340, thickness: 210, scale: 0.002, density: 0.85, absorption: 0.012, silverLining: 0.75, shadow: 0.58,
  },
};

/**
 * Checks sky({ clouds }) and returns { kind, uniforms: {name: {value}} }.
 * Your own cloud function is engine.gfx.sky.clouds(spec) only, never an option.
 * @param {any} c the clouds start values @param {{ tsl?: Function, uniforms?: object } | null} [hook] engine.gfx.sky.clouds(spec)
 */
export function resolveClouds(c, hook) {
  const kind = c?.kind ?? 'plane';
  if (!KINDS.includes(kind)) throw codedError('sky-option', `sky clouds.kind '${kind}' is not a cloud kind; use ${KINDS.map(k => `'${k}'`).join(' | ')}` + (closest(kind, KINDS) ? ` (did you mean '${closest(kind, KINDS)}'?)` : ''));
  if (c?.uniforms != null) throw codedError('sky-option', `sky clouds.uniforms is not an option; your own cloud function goes through engine.gfx.sky.clouds({ tsl, uniforms }) (signature in modules/sky/clouds.js)`);
  if (hook?.tsl != null && typeof hook.tsl !== 'function') throw codedError('sky-option', "engine.gfx.sky.clouds(): tsl must be (ctx) => vec4 node; see modules/sky/clouds.js");
  return { kind, uniforms: uniformValues('engine.gfx.sky.clouds().uniforms', hook?.uniforms) };
}

/** The built-in cloud uniforms (defaults of the chosen kind; sky({ clouds }) values override) */
export function cloudUniforms(c, kind) {
  const d = DEFAULTS[kind], n = c?.noise || {};
  const alt = c?.altitude ?? DEFAULTS.volumetric.altitude;
  const thick = c?.thickness ?? DEFAULTS.volumetric.thickness;
  return {
    uCloudHorizon: { value: c?.horizon ?? d.horizon }, uCloudFade: { value: new THREE.Vector2(...(c?.fade ?? d.fade)) },
    uCloudOpacity: { value: c?.opacity ?? d.opacity }, uCloudSoft: { value: c?.softness ?? d.soft },
    uCloudMul: { value: new THREE.Vector2(...(n.scales ?? d.scales)) }, uCloudWeights: { value: new THREE.Vector3(...(n.weights ?? d.weights)) },
    uCloudRelief: { value: c?.relief ?? d.relief },
    uVolCloudBase: { value: alt }, uVolCloudTop: { value: alt + thick },
    uVolCloudScale: { value: c?.scale ?? DEFAULTS.volumetric.scale },
    uVolCloudDensity: { value: c?.density ?? DEFAULTS.volumetric.density },
    uVolCloudAbsorption: { value: c?.absorption ?? DEFAULTS.volumetric.absorption },
    uVolCloudSilverLining: { value: c?.silverLining ?? DEFAULTS.volumetric.silverLining },
  };
}
