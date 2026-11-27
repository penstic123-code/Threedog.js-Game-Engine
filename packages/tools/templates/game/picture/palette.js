// @ts-check
// __NAME__ palette: the picture's colors and key values, one copy for the whole game; lights.js, sky.js, post.js, materials.js and world.js read them.
// A PLACEHOLDER, not this game's look: a clear temperate day (crisp sky, warm sun, earth bounce, specular water and cascaded shadows) with physically
// grounded values, so the first shot reads clearly out of the box. Replace it with the game's own style before calling the game done (recipes 60 + 62).
// Change one value, take a shot (npx threedog shot --play), compare the numbers it prints, keep or undo (recipe 60). No value here is a target.
import { THREE } from 'threedog';

// Warm daylight (~5800 K): reads warm against cool sky shade without looking stylized orange.
const SUN = 0xfff3de;

export const palette = {
  // Tone curve: AgX preserves hue and highlight roll-off in bright sun; Neutral keeps colors closer to as written; NoToneMapping suits flat color.
  toneMapping: THREE.AgXToneMapping,
  exposure: 1.06,
  background: 0xb8cade,
  // With a sky(): rows [time 0-1, zenith, horizon, sun color, ambient] (recipe 08 §3). Clear Rayleigh zenith meeting a pale atmospheric horizon.
  sky: [
    [0.00, 0x091020, 0x172136, 0x8a9cc8, 0.28],
    [0.20, 0x0d1628, 0x26304a, 0x8a9cc8, 0.30],
    [0.25, 0x48628c, 0xd8a682, 0xffc692, 0.82],
    [0.32, 0x4c7ab6, 0xbed2e6, SUN, 1.10],
    [0.50, 0x3f6fb2, 0xb8cfe6, SUN, 1.20],
    [0.68, 0x4c7ab6, 0xc0d2e4, SUN, 1.10],
    [0.75, 0x465a88, 0xdca27e, 0xffbc88, 0.82],
    [0.80, 0x0d1628, 0x26304a, 0x8a9cc8, 0.30],
    [1.00, 0x091020, 0x172136, 0x8a9cc8, 0.28],
  ],
  // Subtle dome atmosphere when sky() is active: soft sun corona and light drifting clouds.
  dome: { sunGlow: 0.24, sunSize: 1100, cloudCover: 0.18 },
  // Key light + cascaded shadow splits on terrain worlds (single crisp box on compact scenes).
  sun: { color: SUN, noon: 3.1, direction: [0.65, 1, 0.42], shadowRadius: 2.2, shadowMap: { low: 1024, high: 2048 }, cascades: { low: 2, high: 3 }, maxFar: { low: 90, high: 180 } },
  // Subtle sky-to-ground bounce fill so shaded undersides read warm against cool sky-lit tops.
  bounce: { sky: 0xdbe8f8, ground: 0x6e6250, day: 0.28, night: 0.06 },
  environment: { sky: 0.95, room: 0.28 },
  // Aerial perspective: starts gently at 18% of view distance so mid-ground ridges separate from the far horizon.
  fog: { near: 0.18, far: 1 },
  post: { ao: { radius: 0.65, intensity: 1.15 }, bloom: { strength: 0.22, radius: 0.35, threshold: 1.35 } },
  ground: {
    colors: { grass: 0x5f7340, grass2: 0x747b48, leafy: 0x4d5c38, soil: 0x6a5940, dry: 0x96895a, dry2: 0x84784e, moss: 0x505f3a,
      sand: 0xbaa982, sand2: 0xaa9b76, rock: 0x7a756c, rock2: 0x66625a, snow: 0xe6eaee, mud: 0x4b4133 },
    biomeColors: { meadow: ['grass', 'grass2'], forest: ['leafy', 'grass'], highland: ['grass2', 'dry2'], savanna: ['dry', 'dry2'], wetland: ['moss', 'leafy'],
      riverbank: ['soil', 'moss'], beach: ['sand', 'sand2'], rock: ['rock', 'rock2'], cliff: ['rock2', 'rock'], snow: ['snow', 'snow'], tilled: ['soil', 'mud'], wet: ['mud', 'mud'] },
    variation: { blend: { size: 14 }, jitter: { min: 0.88, range: 0.2 }, patches: { size: 60, strength: 0.12 } },
  },
  groundRoughness: 0.84,
  water: 0x356472,
  waterLook: {
    shallow: 0x4f8a8e, deep: 0x16384c, curve: 1.35,
    foam: { color: 0xf0f5f7, start: 0.52, end: 0.86, opacity: 0.85 },
    roughness: 0.12, metalness: 0.06, opacity: 0.88,
  },
  material: { color: 0xb2ada4, roughness: 0.72 },
  character: { color: 0xded6c8, roughness: 0.52 },
};
