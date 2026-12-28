// Shadow bias and blur in meters: one shadow texel's width, three's bias and radius written from meters (the one conversion every map and cascade uses), and the hold a
// light the engine sizes keeps on them while a game's own direct write stays.
import { rebuildShadow } from './backend.js';

/**
 * One shadow texel's width in meters for an orthographic shadow camera, three's zoom included (it divides the box): the one definition the box snap, the bias and the
 * fog's shadow test share @param {any} shadow a LightShadow @param {'x' | 'y'} [axis] @returns {number}
 */
export function shadowTexel(shadow, axis = 'x') {
  const c = shadow.camera;
  return (axis === 'x' ? c.right - c.left : c.top - c.bottom) / (c.zoom || 1) / shadow.mapSize[axis];
}
/** @internal One shadow texel as three's 0-1 depth bias toward the light (negative), for render/fx/froxel.tsl.js: a depth test of something with no faces to acne (the fog's air) needs only that @param {any} shadow */
export function texelDepthBias(shadow) { const c = shadow.camera; return -shadowTexel(shadow) / (c.far - c.near); }

/**
 * The bias left out, in shadow texels: acne comes from one texel standing for a patch of ground, so the cure grows with the texel (box size / map size).
 * Half a texel: the map holds each texel's depth at its centre, so a receiver lies at most half a texel from the point whose depth it is compared with.
 * A whole texel each (depth and normal) was about 12 cm on the 1024 map of the low level and lifted the shadow off a caster 10 cm above the ground
 * (tests/specs/lighting-defaults.mjs contact shadows); the low level must keep the high level's shadows, only coarser
 */
const BIAS_TEXELS = { depth: 0.5, normal: 0.5 };
/** What this engine last wrote as each shadow's bias pair: a value that differs since is the game's own write, and stays */
const written = new WeakMap();
/**
 * three's two shadow biases from meters, for a light with an orthographic shadow camera (a DirectionalLight). three's bias is in the camera's 0-1 depth, so
 * the same number moves with near / far (a box, cascades); normalBias is already meters along the normal. The one conversion: one map and every cascade use it.
 * @param {any} shadow a LightShadow @param {{ depth?: number, normal?: number }} [spec] meters; left out: BIAS_TEXELS of this map
 * @param {number} [scale] multiplies given meters: a farther cascade's texel is this much wider than the nearest one's
 */
export function writeBias(shadow, spec = {}, scale = 1) {
  const c = shadow.camera, texel = shadowTexel(shadow);
  const depth = spec.depth !== undefined ? spec.depth * scale : texel * BIAS_TEXELS.depth;
  shadow.bias = -depth / (c.far - c.near);
  shadow.normalBias = spec.normal !== undefined ? spec.normal * scale : texel * BIAS_TEXELS.normal;
  written.set(shadow, { bias: shadow.bias, normalBias: shadow.normalBias });
}

/**
 * The default blur: the width of the engine's shadow edge in meters. The sun is 0.53 degrees wide, so a caster 10 m from the surface it shadows leaves a penumbra
 * of 10 x 0.0093 = 9 cm: a physical size, not a texel count, so every map size and box width shows the same softness and only the precision differs
 */
export const DEFAULT_BLUR = 0.09;
/** What this engine last wrote as each shadow's radius: a value that differs since is the game's own write, and stays */
const writtenRadius = new WeakMap();
/**
 * three's shadow radius from meters. The filters offset their taps by radius x one texel (the engine's Vogel disk, render/shadowBlur.tsl.js, as three's PCF; VSM's
 * blur passes in pixels of the map). The edge runs across the whole disk, so the radius is half the blur, in this map's texels. Never under 2 texels: narrower, the
 * edge shows the map's own grid, so a coarse map blurs wider than asked rather than showing its grid.
 * @param {any} shadow a LightShadow @param {number} [meters] the blur: the edge's width
 */
export function writeBlur(shadow, meters = DEFAULT_BLUR) {
  shadow.radius = Math.max(2, meters / 2 / shadowTexel(shadow));
  writtenRadius.set(shadow, shadow.radius);
}

/** Which of a shadow's values the game had written when its hold went: the next hold on it (cascades rebuilt for a level change, a new handle) keeps them too */
const carried = new WeakMap();
/**
 * The bias and blur on a light whose box the engine sizes (the engine sun, a box, cascades' light): written each frame from meters, because the box and map size change
 * under it. A direct write to light.shadow.bias, normalBias or radius afterwards is the game's and stays (until set() again); remove() puts back what the light had before.
 * The blur is drawn by the engine's filter (render/shadowBlur.tsl.js): three's PCF has five taps, too few for a blur several texels wide. A light that already has a
 * filterNode (pcss from threedog/tsl, the game's own) keeps it, and so does one the game writes later.
 * @param {any} light @param {any} filter the engine's shadow filter node (createShadowBlur().filterNode)
 * @param {{ bias?: { depth?: number, normal?: number }, blur?: number }} [first] the handle's options: bias and blur in meters, left out the defaults
 */
export function holdShadow(light, filter, first = {}) {
  const s = light.shadow, was = { bias: s.bias, normalBias: s.normalBias, radius: s.radius };
  // External author lights preserve their exact bias/normalBias/radius (including explicit Three defaults 0/0/1)
  // unless the author explicitly opts into managed shadow bias or passes options via shadows.add().
  const preserveAll = !!first.preserveAuthor;
  // A managed light may already carry a nonzero bias for its previous box.
  const before = written.get(s), radius = writtenRadius.get(s), author = carried.get(s);
  const game = {
    bias: preserveAll || author?.bias || s.bias !== (before?.bias ?? 0),
    normalBias: preserveAll || author?.normalBias || s.normalBias !== (before?.normalBias ?? 0),
    radius: preserveAll || author?.radius || s.radius !== (radius ?? 1),
  };
  let spec = first.bias ?? {}, blur = first.blur ?? DEFAULT_BLUR;
  carried.delete(s);
  // three picks the filter when it builds the light's shadow node, so a new one rebuilds it
  const observe = () => {
    const last = written.get(s) ?? was;
    if (s.bias !== last.bias) game.bias = true;
    if (s.normalBias !== last.normalBias) game.normalBias = true;
    if (s.radius !== (writtenRadius.get(s) ?? was.radius)) game.radius = true;
  };
  const previousFilter = s.filterNode;
  const filters = previousFilter == null;
  if (filters) { s.filterNode = filter; rebuildShadow(light); }
  return {
    /** @param {{ depth?: number, normal?: number } | undefined} b */
    setBias(b) { spec = b ?? {}; game.bias = game.normalBias = false; },
    /** @param {number | undefined} m meters; left out: DEFAULT_BLUR */
    setBlur(m) { blur = m ?? DEFAULT_BLUR; game.radius = false; },
    /** true while the game's own radius is on the light: a cascade set copies it to its maps then */
    get gameRadius() { return game.radius; },
    frame() {
      observe();
      const keep = { bias: s.bias, normalBias: s.normalBias, radius: s.radius };
      writeBias(s, spec);
      writeBlur(s, blur);
      if (game.bias) s.bias = keep.bias;
      if (game.normalBias) s.normalBias = keep.normalBias;
      if (game.radius) s.radius = keep.radius;
      written.set(s, { bias: s.bias, normalBias: s.normalBias });
      writtenRadius.set(s, s.radius);
    },
    remove() {
      observe();
      if (!game.bias) s.bias = was.bias;
      if (!game.normalBias) s.normalBias = was.normalBias;
      if (!game.radius) s.radius = was.radius;
      if (before) written.set(s, before); else written.delete(s);
      if (radius !== undefined) writtenRadius.set(s, radius); else writtenRadius.delete(s);
      if (game.bias || game.normalBias || game.radius) carried.set(s, { ...game });
      if (filters && s.filterNode === filter) { s.filterNode = previousFilter; rebuildShadow(light); }
    },
  };
}
