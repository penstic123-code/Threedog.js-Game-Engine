// @ts-check
// The open world's palette: every color and key value of the picture, one copy; the other files here read it.
import { THREE } from '../../../index.js';

export const TONE_MAPPING = THREE.AgXToneMapping;
export const EXPOSURE = 1.08;

/** The day: [time 0-1, zenith, horizon (= fog), sun color (the moon at night), sun intensity, ambient intensity] */
export const SKY = [
  [0.00, 0x0c162c, 0x1f2f4e, 0x94a8d6, 0.55, 0.22],   // night: tranquil indigo moonlight; ambient keeps the land readable
  [0.20, 0x101d36, 0x283a5c, 0x94a8d6, 0.55, 0.24],
  [0.25, 0x4f72a8, 0xf2b68c, 0xffbe86, 2.05, 0.44],   // sunrise: warm peach horizon under a clear cerulean zenith
  [0.32, 0x4480c6, 0xd4eaf6, 0xfff3dc, 2.80, 0.56],   // morning: crisp clear sky once the sun clears the horizon
  [0.50, 0x3b7ec8, 0xcce4f4, 0xfff6e5, 3.05, 0.62],
  [0.68, 0x4480c6, 0xd6e8f4, 0xfff1d6, 2.80, 0.56],
  [0.75, 0x4c669e, 0xf4a87e, 0xffaa6e, 2.05, 0.44],
  [0.80, 0x101d36, 0x283a5c, 0x94a8d6, 0.55, 0.24],
  [1.00, 0x0c162c, 0x1f2f4e, 0x94a8d6, 0.55, 0.22],
];
/** What a sky turns into as the weather closes in; `grey` of the weather is how far. Dimmed by the hour, or a rainy night would be a lit grey */
export const OVERCAST = 0x8e949c;
/** Hemisphere light's lower half: warm meadow earth bouncing back so undersides never go black */
export const GROUND_BOUNCE = 0x626b44;
/** Neutral fill beside the hemisphere light, as a share of its brightness. The hemisphere alone leaves a wall in shade the plain average of sky and meadow,
 *  dark and blue; a colorless part keeps shaded faces gray and readable. It rides the same ambient, so nights and rain still darken */
export const FILL = 0.85;
export const ENV_INTENSITY = 0.78;
/** How much of the sun the weather takes the ambient loses too: clouds block the sun but scatter its light, so a rainy noon stays a grey day and not a dusk */
export const WEATHER_AMBIENT = 0.25;
/** Fog starts at this share of the view distance: the near field stays clear, the far edge hides the end of the streamed world */
export const FOG_NEAR = 0.24;
/** Cascaded shadows around the view + fallback box distance */
export const SHADOW = {
  extent: 70, far: 420, distance: 160, snap: 0.5, bias: -0.0001, normalBias: 0.025,
  cascades: { low: 2, high: 3 }, maxFar: { low: 90, high: 175 },
};
export const POST = {
  ao: { radius: 0.62, intensity: 1.0, resolutionScale: 0.5 },
  bloom: { strength: 0.24, radius: 0.42, threshold: 1.18 },
  grade: { contrast: 1.03, saturation: 1.05, temperature: 0.03 },
  vignette: { strength: 0.13, start: 0.58 },
};
export const BLOOM = POST.bloom;

/** Soft half-Lambert wrap and cool sky-tinted shadows for low-poly facets and characters */
export const SHAPING = {
  surface: { wrap: 0.16, shadowTint: { color: 0x6880a8, strength: 0.28, soft: 0.36 } },
  character: { wrap: 0.22, shadowTint: { color: 0x6880a8, strength: 0.25, soft: 0.38 }, rim: { color: 0xfff4df, strength: 0.18, power: 3.0, shadowSide: 0.7 } },
};
export const DETAIL = {
  building: /** @type {const} */ ({ noise: 'grain', projection: 'triplanar', scale: 1.4, strength: 0.06, normal: 0.05, octaves: 2 }),
  ground: /** @type {const} */ ({ noise: 'dabs', projection: 'world', scale: 0.42, strength: 0.11, normal: 0.04, octaves: 2 }),
};
export const WATER = {
  color: 0x3b788a, shallow: 0x62c4be, deep: 0x1b526e, curve: 1.35, fresnel: 0.62,
  roughness: 0.10, metalness: 0.06, opacity: 0.88,
  foam: { color: 0xf4f8fa, start: 0.50, end: 0.86, opacity: 0.82 },
};

/** The dome's clouds and the soft shadow they drop on the land */
export const CLOUDS = { color: 0xfbf8f2, shade: 0xbacbe0, coverage: 0.9, scale: 0.34, speed: [0.004, 0.002], groundShadow: 0.32 };

/** Ground colors, baked into the chunks by the terrain workers; the type names come from terrainPreset() of @threedog/terrain-noise */
export const TERRAIN = {
  shading: /** @type {'flat'} */ ('flat'),
  colors: { sand: 0xdcc898, meadowA: 0x8ab858, meadowB: 0x78a64c, forestA: 0x5f9444, forestB: 0x50843c, savannaA: 0xc2b468, savannaB: 0xada058,
    wetland: 0x689454, riverbank: 0x86a864, highGrass: 0x5c8e46, rock: 0x8d867a, rockDark: 0x746e64, snow: 0xf0f2f4 },
  biomeColors: { beach: ['sand'], snow: ['snow'], rock: ['rock', 'rockDark'], riverbank: ['riverbank', 'meadowA'], wetland: ['wetland', 'meadowB'],
    savanna: ['savannaA', 'savannaB'], forest: ['forestA', 'forestB'], highland: ['highGrass', 'meadowB'], meadow: ['meadowA', 'meadowB'] },
  steep: [{ maxNormalY: 0.62, colors: ['rockDark'] }, { maxNormalY: 0.78, colors: ['rock', 'rockDark'] }],
  variation: { blend: { size: 14 }, jitter: { min: 0.92, range: 0.15 }, patches: { size: 52, strength: 0.10 } },
};

/** Colors of the things built in code, by material name (materials.js) */
export const COLORS = { water: WATER.color, lampBody: 0x6b5a40, lampGlow: 0xffc678, ball: 0xe8c25a, barrel: 0x8a5a36, cloth: 0xd9774a, skin: 0xf1c9a5, trousers: 0x3f4a5c, hair: 0x4a3426,
  pickupGlow: 0x403418 };
/** How bright the doorway lamp burns when it is on: above threshold so the bloom catches it warmly */
export const DOOR_LAMP = 2.2;

export const PARTICLES = {
  dust: { max: 200, lifetime: [0.5, 1.1], speed: [0.6, 1.8], direction: [0, 1, 0], spread: 1.2, gravity: -1.5, drag: 2, size: [0.25, 0.6], color: [0xd8c8a0, 0xc8b890], opacity: [0.6, 0] },
  smoke: { max: 120, rate: 6, lifetime: [3, 5], speed: [0.4, 0.8], direction: [0.2, 1, 0], spread: 0.25, gravity: 0.15, drag: 0.4, size: [0.6, 2.2], color: [0xc8c4bc, 0xe8e6e2], opacity: [0.55, 0] },
  leaves: { max: 150, lifetime: [3, 6], speed: [0.3, 1], direction: [1, -0.4, 0.3], spread: 1, gravity: -0.6, drag: 1.2, size: [0.18, 0.18], color: [0xd99a4a, 0xb86a30], opacity: [1, 0], spin: 3 },
};

/** The engine's UI parts read these CSS variables: warm dark panels that sit well over a bright landscape */
export const UI = { bg: 'rgba(24,22,18,.9)', fg: '#f3eee2', muted: '#a8a294', accent: '#f0b450', line: 'rgba(255,255,255,.15)', radius: '12px' };

const rows = SKY.map(([t, top, horizon, sun, sunIntensity, ambient]) => ({ t, top: new THREE.Color(top), horizon: new THREE.Color(horizon), sun: new THREE.Color(sun), sunIntensity, ambient }));
/** The sky of this moment, as a live object the sky and the lights both read @returns {{ top: THREE.Color, horizon: THREE.Color, sun: THREE.Color, sunIntensity: number, ambient: number }} */
export const skyNow = () => ({ top: new THREE.Color(), horizon: new THREE.Color(), sun: new THREE.Color(), sunIntensity: 0, ambient: 0 });
/** Write the day at t into a skyNow() object. Colors blend as colors, never as hex numbers
 *  @param {ReturnType<typeof skyNow>} out @param {number} t uTimeOfDay */
export function sampleSky(out, t) {
  let i = 0;
  while (i < rows.length - 2 && t > rows[i + 1].t) i++;
  const a = rows[i], b = rows[i + 1], k = (t - a.t) / (b.t - a.t);
  out.top.copy(a.top).lerp(b.top, k); out.horizon.copy(a.horizon).lerp(b.horizon, k); out.sun.copy(a.sun).lerp(b.sun, k);
  out.sunIntensity = a.sunIntensity + (b.sunIntensity - a.sunIntensity) * k;
  out.ambient = a.ambient + (b.ambient - a.ambient) * k;
  return out;
}
/** The brightest ambient of the day: the scale a grey sky dims by */
export const AMBIENT_PEAK = Math.max(...rows.map(r => r.ambient));
