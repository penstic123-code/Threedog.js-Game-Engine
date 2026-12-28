// @ts-check
// 2D radiance cascades: screen-space global illumination for top-down and side-view games (TSL / WebGPURenderer, fragment passes only, no compute).
// An optional example, not an engine module: copy this folder (rc2d.js + shaders.js) into your game and import it.
//
//   import { createRadianceCascades2D } from './rc2d/rc2d.js';
//   wall.layers.enable(5); lamp.layers.enable(5);          // what light sees: lamps (emissive) and walls (not emissive) on one layer
//   const rc = createRadianceCascades2D(engine, { ambient: 0.15 });
//   engine.gfx.post.add(rc.pass);                              // a TSL post effect in the 'hdr' slot; before the tone curve, the light is linear
//   rc.describe(); rc.texture; rc.resize(); rc.dispose();
//
// Each frame (engine.onRender, before the frame): the meshes on `layer` are drawn from the game camera into a scene target (rgb = their emissive,
// a = solid) -> jump flood -> distance field -> cascades traced and merged from the coarsest down -> gather into `texture` (linear light per
// screen pixel). `pass` is a TSL post effect that adds that light to the frame; the caller puts it in the post chain, or leaves it out and
// samples `texture` in its own materials (screen uv). Colours and strengths are the game's: a lamp shines with its material's emissive * emissiveIntensity.
import * as THREE from 'three';
import { MeshBasicNodeMaterial, QuadMesh, RenderTarget } from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import { seedNode, jfaNode, distNode, cascadeNode, gatherNode } from './shaders.js';

/**
 * The parameters, in one place. quality: RC resolution as a share of the screen (CSS pixels) and the march step cap per ray.
 * interval: cascade 0's ray length in RC pixels (each cascade's is 4x the one below). cascades: 'auto' = enough to cross the screen diagonal.
 * ambient: the light level the frame is already lit with (albedo = color / ambient).
 */
export const RC2D_DEFAULTS = Object.freeze({ layer: 5, quality: 'medium', cascades: 'auto', interval: 4, ambient: 1 });
/** @typedef {{ layer?: number, quality?: 'low' | 'medium' | 'high', cascades?: number | 'auto', interval?: number, ambient?: number }} Rc2dOptions */
export const RC2D_QUALITY = Object.freeze({ low: { scale: 0.25, steps: 16 }, medium: { scale: 0.5, steps: 24 }, high: { scale: 1, steps: 32 } });
const SPACING0 = 2;   // cascade 0 probe spacing (RC pixels); with 4 directions it keeps every cascade target about the scene target's size

/**
 * @param {any} engine a threedog engine (renderer, scene, onRender)
 * @param {Rc2dOptions} [options]
 */
export function createRadianceCascades2D(engine, options = {}) {
  for (const k of Object.keys(options)) if (!(k in RC2D_DEFAULTS)) throw new Error(`rc2d: unknown option '${k}'; options: ${Object.keys(RC2D_DEFAULTS).join(', ')}`);
  const o = /** @type {Required<Rc2dOptions>} */ ({ ...RC2D_DEFAULTS, ...options });
  const q = RC2D_QUALITY[/** @type {keyof typeof RC2D_QUALITY} */ (o.quality)];
  if (!q) throw new Error(`rc2d: quality '${o.quality}' is not one of ${Object.keys(RC2D_QUALITY).join(', ')}`);
  if (!(o.interval > 0)) throw new Error(`rc2d: interval is cascade 0's ray length in RC pixels (> 0), got ${o.interval}`);
  if (o.cascades !== 'auto' && !(Number.isInteger(o.cascades) && o.cascades >= 1 && o.cascades <= 8)) throw new Error(`rc2d: cascades is 'auto' or 1..8, got ${o.cascades}`);
  if (!(Number.isInteger(o.layer) && o.layer >= 1 && o.layer <= 31)) throw new Error(`rc2d: layer is a three.js layer 1..31 (0 is everything), got ${o.layer}`);
  if (!(o.ambient > 0)) throw new Error(`rc2d: ambient is the light level the frame is already lit with (> 0), got ${o.ambient}`);

  const { renderer, scene } = engine;
  const quad = new QuadMesh(null);
  // Placeholder 1x1 textures so every TextureNode starts valid before build() allocates the real targets
  const dummyHalf = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  dummyHalf.needsUpdate = true;
  const dummyFloat = new THREE.DataTexture(new Float32Array(4), 1, 1, THREE.RGBAFormat, THREE.FloatType);
  dummyFloat.needsUpdate = true;

  const tScene = texture(dummyHalf), tSeed = texture(dummyFloat), tDist = texture(dummyHalf), tUpper = texture(dummyHalf), tC0 = texture(dummyHalf), tGI = texture(dummyHalf);
  const uSize = uniform(new THREE.Vector2()), uStep = uniform(1);
  const cu = {
    size: uSize, tile: uniform(new THREE.Vector2()), s: uniform(2), spacing: uniform(SPACING0),
    start: uniform(0), len: uniform(1), hasUpper: uniform(0), upperTile: uniform(new THREE.Vector2()), upperS: uniform(4),
  };
  const uTile0 = uniform(new THREE.Vector2()), uTex0 = uniform(new THREE.Vector2()), uSpacing0 = uniform(SPACING0);

  const quadMat = (/** @type {any} */ fragmentNode) => {
    const m = new MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, toneMapped: false });
    m.fragmentNode = fragmentNode;
    return m;
  };
  const mats = {
    seed: quadMat(seedNode(tScene)),
    jfa: quadMat(jfaNode(tSeed, uSize, uStep)),
    dist: quadMat(distNode(tSeed)),
    cascade: quadMat(cascadeNode(tScene, tDist, tUpper, cu, q.steps)),
    gather: quadMat(gatherNode(tC0, uTile0, uTex0, uSpacing0)),
  };
  // frame * (1 + gi / ambient), in linear colour before tone mapping. tGI.value is updated after each gather: a resize swaps in the new texture
  const pass = {
    name: 'rc2d', slot: 'hdr',
    node(/** @type {any} */ input, /** @type {any} */ { tsl }) {
      const gi = tGI.sample(tsl.screenUV).rgb;
      return tsl.vec4(input.rgb.mul(tsl.float(1).add(gi.div(o.ambient))), input.a);
    },
  };
  /** @type {{ scene: RenderTarget, seed: RenderTarget[], dist: RenderTarget, gi: RenderTarget, cascades: { rt: RenderTarget, tile: THREE.Vector2, s: number, spacing: number, start: number, len: number }[] } | null} */
  let t = null;
  const size = new THREE.Vector2(), css = new THREE.Vector2();
  let disposed = false;

  const target = (/** @type {number} */ w, /** @type {number} */ h, /** @type {object} */ extra = {}) => new RenderTarget(w, h,
    { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, ...extra });
  const freeTargets = () => {
    if (!t) return;
    for (const rt of [t.scene, ...t.seed, t.dist, t.gi, ...t.cascades.map(c => c.rt)]) rt.dispose();
    t = null;
  };
  // Sized from the renderer's CSS size (not the drawing buffer), so adaptive resolution changing the pixel ratio does not rebuild everything
  function build() {
    renderer.getSize(css);
    const w = Math.max(8, Math.ceil(css.x * q.scale)), h = Math.max(8, Math.ceil(css.y * q.scale));
    if (t && size.x === w && size.y === h) return;
    freeTargets();
    size.set(w, h);
    const n = o.cascades === 'auto' ? Math.min(8, Math.max(1, Math.ceil(Math.log(3 * Math.hypot(w, h) / o.interval + 1) / Math.log(4)))) : o.cascades;
    const cascades = [];
    for (let i = 0; i < n; i++) {
      const spacing = SPACING0 * 2 ** i, s = 2 ** (i + 1);   // probes halve per axis, directions x4: each target stays near the scene size
      const tile = new THREE.Vector2(Math.ceil(w / spacing), Math.ceil(h / spacing));
      // linear filtering for cascade 0 only: the gather reads 4 neighbouring probes in one fetch (the merge reads exact texels)
      const filter = i === 0 ? THREE.LinearFilter : THREE.NearestFilter;
      cascades.push({ rt: target(tile.x * s, tile.y * s, { minFilter: filter, magFilter: filter }), tile, s, spacing,
        start: o.interval * (4 ** i - 1) / 3, len: o.interval * 4 ** i });
    }
    t = { scene: target(w, h), seed: [target(w, h, { type: THREE.FloatType }), target(w, h, { type: THREE.FloatType })], dist: target(w, h),
      gi: target(w, h, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }), cascades };
  }

  const draw = (/** @type {MeshBasicNodeMaterial} */ m, /** @type {RenderTarget} */ rt) => { quad.material = m; renderer.setRenderTarget(rt); quad.render(renderer); };

  // The meshes on `layer` drawn with a flat material each: colour = their emissive (0 for walls), alpha 1 = solid. Reuse one proxy per distinct material in a frame, without retaining old sources.
  /** @type {Map<THREE.Material, THREE.MeshBasicMaterial>} */
  const proxies = new Map();
  const pool = /** @type {THREE.MeshBasicMaterial[]} */ ([]);
  const swapped = /** @type {[THREE.Mesh, any][]} */ ([]);
  const proxyOf = (/** @type {any} */ m) => {
    let p = proxies.get(m);
    // a flat stand-in whose colour is the source material's emissive, not art
    if (p) return p;
    p = pool[proxies.size] ??= new THREE.MeshBasicMaterial({ fog: false, toneMapped: false });
    proxies.set(m, p);
    p.color.setRGB(0, 0, 0);
    if (m.emissive) p.color.copy(m.emissive).multiplyScalar(m.emissiveIntensity ?? 1);   // read every frame: flicker and day / night keep working
    p.side = m.side;
    return p;
  };
  const clear = new THREE.Color();
  function drawScene(/** @type {THREE.Camera} */ camera) {
    if (!t) return;
    // what is saved here is put back before the frame renders, so the engine's own per-frame writes (sky background) never see a change
    const mask = camera.layers.mask, bg = scene.background, alpha = renderer.getClearAlpha(), auto = renderer.shadowMap.autoUpdate;
    renderer.getClearColor(clear);
    try {
      scene.traverse((/** @type {any} */ obj) => {
        if (!obj.isMesh || !obj.layers.isEnabled(o.layer)) return;
        swapped.push([obj, obj.material]);
        obj.material = Array.isArray(obj.material) ? obj.material.map(proxyOf) : proxyOf(obj.material);
      });
      camera.layers.set(o.layer); scene.background = null; renderer.shadowMap.autoUpdate = false;
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(t.scene); renderer.clear(); renderer.render(scene, camera);
    } finally {
      renderer.setClearColor(clear, alpha); renderer.shadowMap.autoUpdate = auto; scene.background = bg; camera.layers.mask = mask;
      for (const [obj, m] of swapped) obj.material = m;
      swapped.length = 0;
      proxies.clear();
    }
  }

  let frameMs = 0;
  function update(/** @type {{ camera: THREE.Camera }} */ { camera }) {
    if (disposed) return;
    const t0 = performance.now();   // measure: CPU-side submit time only (describe().ms); GPU time needs the perf tool
    build();
    if (!t) return;
    const previous = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
    try {
      drawScene(camera);
      // jump flood: seed, then steps of half the largest power of two down to 1, ping-ponging the two float targets
      tScene.value = t.scene.texture; draw(mats.seed, t.seed[0]);
      let src = 0;
      uSize.value.copy(size);
      for (let step = 2 ** Math.floor(Math.log2(Math.max(size.x, size.y))); step >= 1; step /= 2) {
        tSeed.value = t.seed[src].texture; uStep.value = step;
        draw(mats.jfa, t.seed[1 - src]); src = 1 - src;
      }
      tSeed.value = t.seed[src].texture; draw(mats.dist, t.dist);
      // cascades from the coarsest (longest rays, fewest probes) to cascade 0, each merging the one above it
      tScene.value = t.scene.texture; tDist.value = t.dist.texture;
      for (let i = t.cascades.length - 1; i >= 0; i--) {
        const c = t.cascades[i], up = t.cascades[i + 1];
        cu.tile.value.copy(c.tile); cu.s.value = c.s; cu.spacing.value = c.spacing; cu.start.value = c.start; cu.len.value = c.len;
        cu.hasUpper.value = up ? 1 : 0;
        if (up) { tUpper.value = up.rt.texture; cu.upperTile.value.copy(up.tile); cu.upperS.value = up.s; }
        else tUpper.value = dummyHalf;   // never the target being written
        draw(mats.cascade, c.rt);
      }
      const c0 = t.cascades[0];
      tC0.value = c0.rt.texture; uTile0.value.copy(c0.tile); uTex0.value.set(c0.rt.width, c0.rt.height);
      draw(mats.gather, t.gi);
      tGI.value = t.gi.texture;
    } finally { renderer.setRenderTarget(previous, face, mip); }
    frameMs = performance.now() - t0;
  }
  const hook = engine.onRender(update);

  return {
    /** The TSL post effect that adds the light to the frame. Yours to pass to engine.gfx.post.add(rc.pass); take it out of the chain before dispose() */
    pass,
    /** The gathered light, linear rgb per screen uv (null before the first frame); a new texture after a resize */
    get texture() { return t ? t.gi.texture : null; },
    /** The render target holding `texture` (HalfFloat RGBA, linear filtering) */
    get target() { return t ? t.gi : null; },
    /** Re-read the render size now (it is also checked every frame); rebuilds the targets when it changed */
    resize() { if (!disposed) build(); },
    /** Remove the hook, free every render target and material */
    dispose() {
      if (disposed) return;
      disposed = true;
      hook.remove();
      freeTargets();
      for (const m of pool) m.dispose();
      pool.length = 0;
      for (const m of Object.values(mats)) m.dispose();
      dummyHalf.dispose(); dummyFloat.dispose();
      quad.dispose();
    },
    describe() {
      return { size: [size.x, size.y], quality: o.quality, layer: o.layer, interval: o.interval, ambient: o.ambient,
        cascades: t ? t.cascades.map(c => ({ probes: [c.tile.x, c.tile.y], directions: c.s * c.s, spacing: c.spacing, interval: [c.start, c.start + c.len] })) : [],
        targets: t ? 5 + t.cascades.length : 0, cpuMs: +frameMs.toFixed(2), disposed };
    },
  };
}
