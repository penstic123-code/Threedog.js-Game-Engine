// Declarative render profiles for createEngine({ renderProfile }).
// Leaf module: maps built-in profile names and custom profile objects to initial lighting, exposure, AO,
// tone mapping, shadow, antialias, and background settings while leaving art choices with the caller.
import { NoToneMapping, LinearToneMapping, ReinhardToneMapping, CineonToneMapping, ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping, CustomToneMapping } from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';

import { PROFILES, TONE_MAP, TONE_NAMES, LIGHTING_VALUES, EXPOSURE_VALUES, PROFILE_NAMES, CUSTOM_KEYS } from './pictureOptions.js';

// Keep imports static so a curve lookup cannot pull in the entire renderer namespace.
const curves = { NoToneMapping, LinearToneMapping, ReinhardToneMapping, CineonToneMapping, ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping };
const tones = Object.fromEntries(TONE_NAMES.map(name => [curves[TONE_MAP[name]], name]));
export const toneName = value => value === CustomToneMapping ? 'custom' : tones[value] ?? String(value);

// Resolve scene inputs once. Never retain the caller's mutable objects until the asynchronous PMREM bake.
const rgb = v => Number.isInteger(v) && v >= 0 && v <= 0xffffff;
const nonnegative = v => Number.isFinite(v) && v >= 0;
const direction = v => Array.isArray(v) && v.length === 3 && [v[0], v[1], v[2]].every(Number.isFinite)
  && Math.hypot(...v) > 0 && Number.isFinite(Math.hypot(...v));
const inputs = {
  sun: { color: rgb, intensity: nonnegative, direction },
  ambient: { sky: rgb, ground: rgb, intensity: nonnegative },
  fog: { color: rgb, near: nonnegative, far: nonnegative },
};
function sceneInput(name, value) {
  const rules = inputs[name];
  const fail = message => { throw codedError('engine-misuse', 'renderProfile.' + name + ' ' + message); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expects an object');
  const result = {};
  for (const [key, v] of Object.entries(value)) {
    if (!Object.hasOwn(rules, key)) fail('unknown key ' + key + ', use ' + Object.keys(rules).join(', '));
    if (v === undefined) continue;
    const check = rules[key];
    if (!check(v)) fail(key + ' expects ' + (check === rgb ? '0xRRGGBB' : check === direction ? 'a nonzero [x,y,z] toward the sun' : 'a finite nonnegative number'));
    result[key] = check === direction ? [...v] : v;
  }
  if (name === 'fog' && !(result.far > result.near)) fail('requires 0 <= near < far in metres');
  return result;
}

/**
 * Validate a custom renderProfile object and merge missing fields from 'pbr-daylight'.
 * @param {Record<string, any>} spec
 */
function resolveCustom(spec) {
  for (const key of Object.keys(spec)) {
    if (!CUSTOM_KEYS.includes(key)) {
      throw codedError('engine-misuse', `createEngine({ renderProfile }): unknown profile key ${JSON.stringify(key)}; valid keys: ${CUSTOM_KEYS.join(', ')}`);
    }
  }
  const merged = { ...PROFILES['pbr-daylight'], name: 'custom' };
  if (spec.lighting !== undefined) {
    if (!LIGHTING_VALUES.includes(spec.lighting)) {
      throw codedError('engine-misuse', `createEngine({ renderProfile: { lighting } }): lighting must be ${LIGHTING_VALUES.map(v => `'${v}'`).join(' | ')}, got ${JSON.stringify(spec.lighting)}`);
    }
    merged.lighting = spec.lighting;
  }
  if (spec.exposure !== undefined) {
    if (!EXPOSURE_VALUES.includes(spec.exposure)) {
      throw codedError('engine-misuse', `createEngine({ renderProfile: { exposure } }): exposure must be ${EXPOSURE_VALUES.map(v => `'${v}'`).join(' | ')}, got ${JSON.stringify(spec.exposure)}`);
    }
    merged.exposure = spec.exposure;
  }
  if (spec.compensation !== undefined) {
    if (typeof spec.compensation !== 'number' || !Number.isFinite(spec.compensation)) {
      throw codedError('engine-misuse', `createEngine({ renderProfile: { compensation } }): compensation must be a finite number of EV stops, got ${JSON.stringify(spec.compensation)}`);
    }
    merged.compensation = spec.compensation;
  }
  if (spec.toneMapping !== undefined) {
    if (typeof spec.toneMapping !== 'string' || !Object.hasOwn(TONE_MAP, spec.toneMapping)) {
      throw codedError('engine-misuse', `createEngine({ renderProfile: { toneMapping } }): toneMapping must be ${TONE_NAMES.map(v => `'${v}'`).join(' | ')}, got ${JSON.stringify(spec.toneMapping)}`);
    }
    merged.toneMapping = spec.toneMapping;
  }
  for (const flag of ['ao', 'shadows', 'antialias', 'background']) {
    if (spec[flag] !== undefined) {
      if (typeof spec[flag] !== 'boolean') {
        throw codedError('engine-misuse', `createEngine({ renderProfile: { ${flag} } }): ${flag} must be a boolean, got ${JSON.stringify(spec[flag])}`);
      }
      merged[flag] = spec[flag];
    }
  }
  for (const key of Object.keys(inputs)) {
    if (spec[key] !== undefined) merged[key] = sceneInput(key, spec[key]);
  }
  return merged;
}

/**
 * Resolve createEngine({ renderProfile }) against explicit top-level overrides and apply derived defaults to parsedOpts.
 * Explicit top-level options (lights, autoExposure, ao, antialias) always win over the profile's defaults.
 * @param {Record<string, any>} rawOpts original options object passed to createEngine
 * @param {Record<string, any>} parsedOpts normalized options object returned by readParams
 */
export function resolveRenderProfile(rawOpts, parsedOpts) {
  const raw = rawOpts ?? {};
  if (raw.picture === false && raw.renderProfile != null) {
    throw codedError(
      'engine-misuse',
      "createEngine({ picture: false, renderProfile }): picture: false hands full picture ownership to game code and conflicts with renderProfile; choose one (drop renderProfile for picture: false, or drop picture: false to use renderProfile)",
    );
  }
  let profile;
  if (parsedOpts.picture === false) {
    // No authored grade. Keep shadow maps available for project lights.
    profile = { ...PROFILES['unlit-flat'], name: 'game', shadows: true };
  } else {
    const spec = raw.renderProfile;
    if (spec === undefined) {
      profile = PROFILES['pbr-daylight'];
    } else if (typeof spec === 'string') {
      if (!Object.hasOwn(PROFILES, spec)) {
        throw codedError('engine-misuse', `createEngine({ renderProfile }): unknown profile ${JSON.stringify(spec)}; use ${PROFILE_NAMES.map(v => `'${v}'`).join(' | ')} or a custom profile object`);
      }
      profile = PROFILES[spec];
    } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
      profile = resolveCustom(spec);
    } else {
      throw codedError('engine-misuse', `createEngine({ renderProfile }): expected ${PROFILE_NAMES.map(v => `'${v}'`).join(' | ')} or a custom profile object, got ${JSON.stringify(spec)}`);
    }
  }

  // Single override rule across every profile (including picture: false): explicit top-level switches always win over the profile base.
  if (raw.lights === undefined) parsedOpts.lights = profile.lighting !== 'none' && (!raw.scene || !!profile.sun || !!profile.ambient);
  if (!parsedOpts.lights && (profile.sun || profile.ambient)) {
    throw codedError('engine-misuse', 'renderProfile.sun and ambient require engine lighting. Remove lights:false or lighting:"none", or omit sun and ambient.');
  }
  if (raw.autoExposure === undefined) parsedOpts.autoExposure = profile.exposure === 'auto';
  if (raw.ao === undefined) parsedOpts.ao = profile.ao;
  if (raw.antialias === undefined && profile.antialias !== undefined) parsedOpts.antialias = profile.antialias;

  // Resolve host defaults after ownership. Authored scene inputs above are
  // requests to install lights. A named profile alone never makes that request
  // on a borrowed scene. Its display transform still applies to that scene.
  const daylight = (raw.renderProfile === 'pbr-daylight' || raw.host?.useDaylight) && raw.host?.daylight;
  if (daylight) {
    const { sun, ambient, ...output } = daylight;
    profile = { ...profile };
    for (const [key, value] of Object.entries(output)) {
      if (raw.renderProfile?.[key] === undefined) profile[key] = value;
    }
    if (parsedOpts.lights) {
      profile.sun = { ...sceneInput('sun', sun), ...profile.sun };
      profile.ambient = { ...sceneInput('ambient', ambient), ...profile.ambient };
      profile.skyBackground = true;
    }
  }
  const baseWriter = parsedOpts.picture === false ? 'picture: false' : `renderProfile:${profile.name}`;
  const exposureWriter = raw.autoExposure !== undefined ? 'createEngine' : baseWriter;
  const aoWriter = raw.ao !== undefined ? 'createEngine' : baseWriter;
  return {
    ...profile,
    lighting: parsedOpts.lights ? 'default' : 'none',
    // A component request owns only that component. lights:true opts into the complete rig.
    addSun: parsedOpts.lights && (raw.lights === true || !!profile.sun || !profile.ambient),
    addEnvironment: parsedOpts.lights && (raw.lights === true || !!profile.ambient || !profile.sun),
    exposure: parsedOpts.autoExposure ? 'auto' : 'fixed',
    ao: parsedOpts.ao !== false,
    threeToneMapping: curves[TONE_MAP[profile.toneMapping]],
    exposureWriter,
    aoWriter,
  };
}
