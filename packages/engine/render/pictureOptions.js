// Data only. Shared by the renderers and the offline CLI before any GPU or three.js import.
export const TONE_MAP = /** @type {const} */ {
  none: 'NoToneMapping',
  linear: 'LinearToneMapping',
  reinhard: 'ReinhardToneMapping',
  cineon: 'CineonToneMapping',
  aces: 'ACESFilmicToneMapping',
  agx: 'AgXToneMapping',
  neutral: 'NeutralToneMapping',
};

export const TONE_NAMES = Object.keys(TONE_MAP);
export const LIGHTING_VALUES = ['default', 'none'];
export const EXPOSURE_VALUES = ['auto', 'fixed'];

export const PROFILES = {
  'pbr-daylight': {
    name: 'pbr-daylight',
    lighting: 'default',
    exposure: 'auto',
    compensation: 0,
    ao: true,
    toneMapping: 'agx',
    shadows: true,
    antialias: undefined,
    background: true,
  },
  'unlit-flat': {
    name: 'unlit-flat',
    lighting: 'none',
    exposure: 'fixed',
    compensation: 0,
    ao: false,
    toneMapping: 'none',
    shadows: false,
    antialias: undefined,
    background: false,
  },
  'stylized-toon': {
    name: 'stylized-toon',
    lighting: 'default',
    exposure: 'fixed',
    compensation: 0,
    ao: false,
    toneMapping: 'neutral',
    shadows: true,
    antialias: undefined,
    background: true,
  },
};

export const PROFILE_NAMES = Object.keys(PROFILES);
export const CUSTOM_KEYS = ['lighting', 'sun', 'ambient', 'fog', 'exposure', 'compensation', 'ao', 'toneMapping', 'shadows', 'antialias', 'background'];

// The default table. Every preset draws the same picture with less precision (smaller maps, fewer samples, fewer updates); nothing is left
// out. 'high' names shadows because shadows alone has an 'ultra' level above it; everything else it leaves at the top.
export const PRESETS = {
  low: { shadows: 'low', lightShadows: 'low', ao: 'low', gi: 'low', fog: 'low', lightShafts: 'low', reflections: 'low', reflectionProbes: 'low', lightmap: 'low', environment: 'low', bloom: 'low', dof: 'low',
    water: 'low', weather: 'low', particles: 'low', decals: 'low', terrain: 'low', clouds: 'low', renderScale: 0.75, viewDistance: 0.6, density: 0.5, assetMemory: 0.5, audioVoices: 0.5 },
  medium: { shadows: 'medium', ao: 'medium', gi: 'medium', fog: 'medium', reflectionProbes: 'medium', environment: 'medium', water: 'medium', weather: 'medium', terrain: 'medium', clouds: 'medium',
    renderScale: 1, viewDistance: 0.8, density: 0.75, assetMemory: 0.75, audioVoices: 0.75 },
  high: { shadows: 'high', renderScale: 1, viewDistance: 1, density: 1, assetMemory: 1, audioVoices: 1 },
  ultra: { renderScale: 1, viewDistance: 1, density: 1, assetMemory: 1, audioVoices: 1 },
};
