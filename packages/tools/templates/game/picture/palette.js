// @ts-check
// __NAME__ palette: the picture's colors and key values, one copy for the whole game; lights.js, sky.js, post.js, materials.js and world.js read them.
// A PLACEHOLDER, not this game's look: a clear temperate day (crisp sky, warm sun, earth bounce, specular water and cascaded shadows) with physically
// grounded values, so the first shot reads clearly out of the box. Replace it with the game's own style before calling the game done (recipes 60 + 62).
// Change one value, take a shot (npx threedog shot --play), compare the numbers it prints, keep or undo (recipe 60). No value here is a target.
import { THREE } from 'threedog';

// Warm golden daylight (~5500 K): crisp sunlit warmth against cool sky shade.
const SUN = 0xfff1d2;

export const palette = {
  // Tone curve: AgX preserves hue and highlight roll-off in bright sun; Neutral keeps colors closer to as written; NoToneMapping suits flat color.
  toneMapping: THREE.AgXToneMapping,
  exposure: 1.06,
  // Subtle shade-vs-sunlight eye adaptation: contracts gently when facing bright sun, dilates smoothly under overhead shade.
  exposureAdapt: { sun: 1.01, shade: 1.15, speed: 3.2 },
  background: 0xc8daea,
  // With a sky(): rows [time 0-1, zenith, horizon, sun color, ambient] (recipe 08 §3). Clear cerulean zenith meeting a warm luminous horizon.
  sky: [
    [0.00, 0x0b152a, 0x1d2d4a, 0x94a8d6, 0.28],
    [0.20, 0x0f1c34, 0x283a5a, 0x94a8d6, 0.30],
    [0.25, 0x48689e, 0xf4b686, 0xffc488, 0.84],
    [0.33, 0x3e7bc2, 0xd6eaf6, SUN, 1.12],
    [0.50, 0x336fb8, 0xcce4f4, 0xfff5dc, 1.24],
    [0.67, 0x3e7bc2, 0xd8e8f4, SUN, 1.12],
    [0.75, 0x465e96, 0xf6a87a, 0xffb67c, 0.84],
    [0.80, 0x0f1c34, 0x283a5a, 0x94a8d6, 0.30],
    [1.00, 0x0b152a, 0x1d2d4a, 0x94a8d6, 0.28],
  ],
  // Radiant sun corona, gentle drifting clouds, and soft ground cloud dapples when sky() is active.
  dome: { sunGlow: 0.42, sunSize: 780, sunBrightness: 8.5, skyCurve: 0.46, cloudCover: 0.26, cloudColor: 0xfffdf8, cloudShade: 0xb4cae2, cloudShadow: 0.26 },
  // Crisp ~76:24 key-to-fill ratio so sunlit faces pop warmly against cool sky-lit shade, with cascaded shadows on terrain worlds.
  sun: { color: SUN, noon: 3.85, direction: [0.62, 0.88, 0.44], shadowRadius: 2.0, shadowMap: { low: 1024, high: 2048 }, cascades: { low: 2, high: 3 }, maxFar: { low: 90, high: 180 } },
  // Sky-to-earth bounce fill kept restrained so direct sunlight defines clear form without pitch-black undersides.
  bounce: { sky: 0xdcebf8, ground: 0x7c6c52, day: 0.24, night: 0.08 },
  environment: { sky: 0.74, room: 0.28 },
  // Soft half-Lambert diffuse wrap, crisp cool sky-blue shadow tint, and backlit sun transmission for foliage or thin surfaces.
  shaping: {
    surface: { wrap: 0.12, shadowTint: { color: 0x4f72ad, strength: 0.36, soft: 0.30 } },
    character: { wrap: 0.16, shadowTint: { color: 0x4f72ad, strength: 0.32, soft: 0.34 }, rim: { color: 0xffeec4, strength: 0.24, power: 3.0, shadowSide: 0.75 } },
    foliage: { wrap: 0.18, shadowTint: { color: 0x486ea8, strength: 0.34, soft: 0.32 }, translucency: { color: 0xdcf294, strength: 0.48, power: 3.0 } },
  },
  // Subtle procedural micro-grain and painterly ground dabs (mip-faded, no UVs needed) so plain surfaces never look sterile.
  detail: {
    surface: /** @type {const} */ ({ noise: 'grain', projection: 'triplanar', scale: 1.2, strength: 0.05, normal: 0.06, roughness: 0.10, octaves: 1 }),
    ground: /** @type {const} */ ({ noise: 'dabs', projection: 'world', scale: 0.45, strength: 0.10, normal: 0.05, roughness: 0.12, octaves: 2 }),
  },
  // Aerial perspective + directional Mie sun-scatter warmth when looking toward the sun.
  fog: { near: 0.22, far: 1, sunScatter: 0.28 },
  post: {
    sunbeams: { intensity: 0.24, mie: 0.18, decay: 0.92, samples: 10 },
    ao: { radius: 0.60, intensity: 1.05, resolutionScale: 0.5 },
    bloom: { strength: 0.28, radius: 0.48, threshold: 1.15 },
    grade: { contrast: 1.05, saturation: 1.06, temperature: 0.04 },
    vignette: { strength: 0.12, start: 0.60 },
  },
  ground: {
    colors: { grass: 0x6d8c49, grass2: 0x829952, leafy: 0x537341, soil: 0x756147, dry: 0xa89862, dry2: 0x948556, moss: 0x587042,
      sand: 0xd4c296, sand2: 0xc2b086, rock: 0x8a8378, rock2: 0x736d64, snow: 0xedf1f5, mud: 0x544839 },
    biomeColors: { meadow: ['grass', 'grass2'], forest: ['leafy', 'grass'], highland: ['grass2', 'dry2'], savanna: ['dry', 'dry2'], wetland: ['moss', 'leafy'],
      riverbank: ['soil', 'moss'], beach: ['sand', 'sand2'], rock: ['rock', 'rock2'], cliff: ['rock2', 'rock'], snow: ['snow', 'snow'], tilled: ['soil', 'mud'], wet: ['mud', 'mud'] },
    steep: [{ maxNormalY: 0.64, colors: ['rock2'] }, { maxNormalY: 0.78, colors: ['rock', 'rock2'] }],
    variation: { blend: { size: 16 }, jitter: { min: 0.90, range: 0.18 }, patches: { size: 56, strength: 0.12 } },
    detail: { noise: 'dabs', projection: 'world', scale: 0.42, strength: 0.12, normal: 0.05, octaves: 2 },
  },
  groundRoughness: 0.84,
  water: 0x3b7686,
  waterLook: {
    shallow: 0x5cc0bc, deep: 0x1a4d68, curve: 1.35, fresnel: 0.6,
    foam: { color: 0xf4f8fa, start: 0.50, end: 0.86, opacity: 0.82 },
    roughness: 0.10, metalness: 0.06, opacity: 0.88,
  },
  material: { color: 0xbcb5aa, roughness: 0.74 },
  character: { color: 0xe6ddd0, roughness: 0.54 },
};
