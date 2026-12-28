// The lightmap page pool on the GPU and the pass that fills it (helper of render/lightmap.js; design 2026-12-09-lightmap-baker-design.md 5.3, 5.4).
// A page's light is Σ coefficient x layer: two time keys x (sun, sky) blended and scaled by the weather, plus one layer per light group scaled by its lights' strength
// and tinted by their colour now over the bake's (the coefficient is an RGB triple, one uniform, so a colour is no new program).
// The sum is drawn by three itself: a full-screen quad per source layer into a band-sized RGBA16F scratch, the first layer replacing, the others added (additive
// blending), so any number of layers is one material pair and no program is built per page or per key. A resolve pass then writes the band once into its layer of the
// pool (an array render target, setRenderTarget(target, layer), every backend), each value rounded in the shader to the nearest one the pool format holds.
// Why the scratch and the rounding: D3D converts float32 to RG11B10 toward zero (half an ulp low on average, -0.8 % on R and G, -1.6 % on B), and blending straight into
// the pool truncated once per layer. A value that is already representable is stored as it is whatever the device's rounding, so the pool is the nearest value
// everywhere, and RG11B10 (half the bytes of RGBA16F) can serve every level. On an RGBA16F pool the same rounding (10-bit mantissa) leaves the scratch's values as they are.
// Why a spare layer: a page is drawn a band of rows per frame (a 2048 page with five layers is too much for one frame), and a half-drawn page must never be seen.
// The pool has slots + 1 layers; the page is drawn into the spare one, and only when the last band is in does the page take that layer and its old layer becomes the spare.
// The source layers are GPU textures only while their page is being drawn: they are freed when it is done (the CPU keeps the compressed files, render/lightmap.js).
import * as THREE from 'three/webgpu';
import { texture, uniform, uv, vec2, vec4, int, uint, round, floatBitsToUint, uintBitsToFloat } from 'three/tsl';
import { markPool, unmarkPool } from './lightmapPlace.js';
import { borrowRenderer } from './backend.js';

/** Texel x layer writes per frame (a fetch, a multiply and a blended write each): measured 0.09-0.25 ms of GPU time for 2^20 on a laptop RTX 5060 (lightmap-day-check), so
 *  half that keeps a band under the 0.2 ms of design 5.4; a 2048 page of five layers then takes ~40 frames */
const COMPOSITE_BUDGET = 1 << 19;

/** The pool's texel format: `compact` asks for RG11B10 (4 B, unsigned, 6/6/5-bit mantissas) where the device can render to it, else RGBA16F (8 B, 10-bit mantissas).
 *  `mantissa` is the bits per channel the resolve rounds to. Same algorithm, two precisions @param {any} renderer @param {boolean} compact */
export function poolFormat(renderer, compact) {
  const rg11 = compact && !!renderer?.hasFeature?.('rg11b10ufloat-renderable') && renderer?.backend?.isWebGLBackend !== true;
  return rg11 ? { type: THREE.UnsignedInt101111Type, format: THREE.RGBFormat, bytes: 4, name: 'rg11b10', mantissa: [6, 6, 5] }
    : { type: THREE.HalfFloatType, format: THREE.RGBAFormat, bytes: 8, name: 'rgba16f', mantissa: [10, 10, 10] };
}

/** The largest finite value of an unsigned float with `m` mantissa bits and a 5-bit exponent (bias 15): (2 - 2^-m) x 2^15 @param {number} m */
export const floatTop = m => 65536 - 2 ** (15 - m);
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/**
 * The value nearest v (>= 0, else 0) that a small unsigned float holds: `m` mantissa bits, a 5-bit exponent of bias 15 (RG11B10's channels, the 10-bit-mantissa half
 * float); above the largest it is the largest. The step of v's binade is exact: the exponent is read from the float32 bits, not from log2. This is the JS twin of
 * `representableNode` (the shader the resolve runs), kept for the tests: the same integer steps
 * @param {number} v @param {number} m
 */
export function representable(v, m) {
  f32[0] = Math.min(Math.max(v, 0), floatTop(m));
  const e = Math.max((u32[0] >>> 23) - 127, -14), k = e - m;   // below the smallest normal (2^-14) the step stays that of the subnormals, 2^(-14 - m)
  f32[0] = Math.round(f32[0] * 2 ** -k) * 2 ** k;   // halves go up here and to even on the GPU: both are representable, so either is a value the pool stores as it is
  return f32[0];
}
/** The shader of `representable`: x a float node, m the mantissa bits (an int node), top floatTop(m) @param {any} x @param {any} m @param {any} top */
function representableNode(x, m, top) {
  const v = x.max(0).min(top);
  const k = floatBitsToUint(v).shiftRight(uint(23)).toInt().sub(int(127)).max(int(-14)).sub(m);   // v >= 0: the sign bit is 0, the shift leaves the biased exponent
  // 2^k and 2^-k from their bits (exact, unlike exp2): k + 127 and 127 - k stay inside 1..254 for |k| <= 24
  const step = uintBitsToFloat(uint(k.add(int(127))).shiftLeft(uint(23))), inv = uintBitsToFloat(uint(int(127).sub(k)).shiftLeft(uint(23)));
  return round(v.mul(inv)).mul(step);
}

export class LightmapPool {
  /** @param {any} renderer @param {number} size texel side of a pool layer @param {number} slots pages held at once @param {boolean} compact RG11B10 where it can */
  constructor(renderer, size, slots, compact) {
    const f = poolFormat(renderer, compact);
    this.renderer = renderer; this.size = size; this.slots = slots; this.format = f.name; this.bytesPerTexel = f.bytes;
    /** what the resolve rounds to, per channel: mantissa bits and the largest value (set by the format) */ this._m = uniform(new THREE.Vector3()); this._top = uniform(new THREE.Vector3());
    this._setFormat(f);
    this.target = new THREE.RenderTarget(size, size, { depth: slots + 1, type: f.type, format: f.format, depthBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    /** What a lightmapped material reads: the array texture of the target (marked, so the lightmap-uv patch reads it with the page ST) */
    this.texture = markPool(this.target.texture);
    this.texture.channel = 1;
    /** layers no page holds; `spare` is the one the next page is drawn into */ this.free = Array.from({ length: slots }, (_, i) => slots - 1 - i); this.spare = slots;
    /** layers holding a finished page (what the flicker check asks) @type {Set<number>} */ this.filled = new Set();
    this._black = new THREE.DataTexture(new Uint8Array(4), 1, 1); this._black.needsUpdate = true;
    this._src = texture(this._black);
    /** the layer's coefficient per channel: strength x tint (a grey triple for the time and weather layers) */ this._k = uniform(new THREE.Vector3(1, 1, 1));
    // the band: page rows [row, row + n) of `size`, as (row / size, n / size). A pass's uv is its target's (y from the top in every backend, like the scissor), so the
    // scratch's uv.y maps into the band of the source page, and the pool's band reads the scratch back at the inverse
    this._band = uniform(new THREE.Vector2(0, 1));
    const color = vec4(this._src.sample(vec2(uv().x, uv().y.mul(this._band.y).add(this._band.x))).rgb.mul(this._k), 1);
    this._first = new THREE.NodeMaterial(); this._first.colorNode = color; this._first.blending = THREE.NoBlending;
    // one + one on colour and alpha: RG11B10 has no alpha channel, and three's AdditiveBlending reads source alpha, which such a target refuses
    this._add = new THREE.NodeMaterial(); this._add.colorNode = color; this._add.blending = THREE.CustomBlending;
    Object.assign(this._add, { blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor });
    this._scratchTex = texture(this._black);
    const sum = this._scratchTex.sample(vec2(uv().x, uv().y.sub(this._band.x).div(this._band.y))).rgb;
    this._resolve = new THREE.NodeMaterial(); this._resolve.blending = THREE.NoBlending;
    this._resolve.colorNode = vec4(representableNode(sum.r, this._m.x.toInt(), this._top.x), representableNode(sum.g, this._m.y.toInt(), this._top.y), representableNode(sum.b, this._m.z.toInt(), this._top.z), 1);
    for (const m of [this._first, this._add, this._resolve]) { m.depthTest = m.depthWrite = false; m.toneMapped = false; m.fog = false; }
    this._quad = new THREE.QuadMesh(this._first);
    /** GPU bytes of the source layers and the scratch alive now (a page being drawn) */ this.sourceBytes = 0;
    /** texel x layer writes per frame (COMPOSITE_BUDGET; a test lowers it to see a page drawn over several frames) */ this.budget = COMPOSITE_BUDGET;
  }
  /** A new precision on the SAME texture object (a quality level change): materials keep reading what they read, so nothing is rebuilt; every layer is empty again
   * @param {number} size @param {number} slots @param {boolean} compact */
  reshape(size, slots, compact) {
    const f = poolFormat(this.renderer, compact), t = this.target.texture;
    this.size = size; this.slots = slots; this.format = f.name; this.bytesPerTexel = f.bytes; this._setFormat(f);
    t.type = f.type; t.format = f.format;
    this.target.setSize(size, size, slots + 1);
    this.target.dispose();   // the GPU texture is made again at the new size and format on the next draw into it
    this.free = Array.from({ length: slots }, (_, i) => slots - 1 - i); this.spare = slots; this.filled.clear();
  }
  /** @param {{ mantissa: number[] }} f */
  _setFormat(f) { this._m.value.fromArray(f.mantissa); this._top.value.fromArray(f.mantissa.map(floatTop)); }
  /** GPU bytes of the pool itself (all layers, spare included) */
  get poolBytes() { return this.size * this.size * this.bytesPerTexel * (this.slots + 1); }

  /**
   * Start drawing one page: `layers` = [{ data: Uint32Array RGB9E5 words, side, k: [r, g, b] }] (side may be twice the pool's on a level that reads mip 1 of a file without one: it is
   * then sampled down by the linear filter). Returns a job whose step() draws the next band and answers true when the page is in the spare layer.
   * @param {{ data: Uint32Array, side: number, k: number[] }[]} layers
   */
  begin(layers) {
    const src = layers.filter(l => Math.max(...l.k) > 0).map(l => {
      const t = new THREE.DataTexture(l.data, l.side, l.side, THREE.RGBFormat, THREE.UnsignedInt5999Type);
      t.minFilter = t.magFilter = THREE.LinearFilter; t.generateMipmaps = false; t.unpackAlignment = 1; t.needsUpdate = true;
      return { t, k: l.k, bytes: l.side * l.side * 4 };
    });
    const rows = Math.max(1, Math.min(this.size, Math.floor(this.budget / (this.size * Math.max(1, src.length))))), layer = this.spare;
    // the band's sum, made for this page and freed with its source layers: rows x the page width, at most the budget's texels (4 MB at 2^19)
    const scratch = new THREE.RenderTarget(this.size, rows, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    // Construction is CPU-only until the first draw. Account for a job only once it exists in full.
    const bytes = src.reduce((total, s) => total + s.bytes, this.size * rows * 8);
    this.sourceBytes += bytes;
    let row = 0, freed = false;
    const free = () => {
      if (freed) return;
      freed = true;
      // Disposing GPU storage does not release the texture nodes' CPU references.
      if (this._scratchTex.value === scratch.texture) this._scratchTex.value = this._black;
      for (const s of src) {
        if (this._src.value === s.t) this._src.value = this._black;
        s.t.dispose();
      }
      src.length = 0; scratch.dispose(); this.sourceBytes -= bytes;
    };
    return {
      layer, rows,
      /** Draw the next band of rows; true when the whole page is in */
      step: () => {
        const r = this.renderer;
        // borrowed: the renderer's target and autoClear go back as they were, also when a draw throws
        borrowRenderer(r, () => {
          r.autoClear = false;   // a render that clears would wipe the layer's other rows (a clear ignores the scissor) and every source layer drawn before this one
          this._band.value.set(row / this.size, rows / this.size);
          // the sum of the band's rows, in RGBA16F (the scratch is the band: the whole target, no scissor). A render target draws with its own viewport and scissor
          // (three reads those, not the renderer's, which are the canvas's)
          r.setRenderTarget(scratch);
          if (!src.length) { this._k.value.set(0, 0, 0); this._src.value = this._black; this._quad.material = this._first; this._quad.render(r); }   // nothing lights this page now (night, groups off): black, not stale
          src.forEach((s, i) => { this._src.value = s.t; this._k.value.fromArray(s.k); this._quad.material = i ? this._add : this._first; this._quad.render(r); });
          // written once into the pool's layer, rounded to what the format holds; the scissor keeps the layer's other rows
          const t = this.target;
          t.viewport.set(0, 0, this.size, this.size); t.scissor.set(0, row, this.size, Math.min(rows, this.size - row)); t.scissorTest = true;
          r.setRenderTarget(t, layer);
          this._scratchTex.value = scratch.texture; this._quad.material = this._resolve; this._quad.render(r);
        });
        row += rows;
        if (row < this.size) return false;
        free();
        return true;
      },
      /** Drop a job before its end (the page left): the spare layer is simply drawn over by the next one */
      cancel: free,
    };
  }
  /** A finished job's layer becomes the page's; its old layer (or a free one, for a page that had none) becomes the spare. Returns the page's new layer @param {number} oldLayer -1 for a new page */
  swap(oldLayer) {
    const layer = this.spare;
    this.filled.add(layer);
    if (oldLayer >= 0) { this.filled.delete(oldLayer); this.spare = oldLayer; } else this.spare = /** @type {number} */ (this.free.pop());
    return layer;
  }
  /** A page leaves: its layer goes back to the free list @param {number} layer */
  release(layer) { if (layer < 0) return; this.filled.delete(layer); this.free.push(layer); }
  dispose() { unmarkPool(this.texture); this.target.dispose(); this._first.dispose(); this._add.dispose(); this._resolve.dispose(); this._black.dispose(); }
}
