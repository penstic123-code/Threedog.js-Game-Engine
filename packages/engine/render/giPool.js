// sparse GI brick pool (storage of the bounce layer L1 on the path without ray tracing): all probes are bricks of the same size (5 probes per axis, 4 cells, neighboring bricks share the probes on their common face, as Unity APV does),
// held in one pool. Why one pool: the lit materials' texture binding count is constant (the 4 of GIPoolLight), independent of the brick / volume count, so 10 volumes cannot exceed the sampler limit and fail to compile.
//   SH: the 7-sub-volume layout of three's LightProbeGrid; slot (sx, sy, sz) takes 5 columns in x, 5 rows in y, 5 layers in z per sub-volume, with no padding between sub-volumes (readers use textureLoad).
//       Two sets: the display pool (read by the picture; per brick a CPU staging texture + 7 copyTextureToTexture copies in, the fade-in goes only this way) and the bake pool (read by capture, written only by GPU copies).
//   Distance moments: 2D RG16F, one block of (25 x DEPTH_TILE) x (5 x DEPTH_TILE) per slot, linear filtering, copied in by the GPU; offsets: 2D RGBA32F, 25 x 5 per slot (xyz meters + w with three states: deactivated / covered / open air, giCover.js),
//   written by the CPU (the probe move readback plus layering, copied in through a staging texture). Depends only on geometry, one set. After the slots the offset pool continues with the layering maps (per texel R = height from above, G = height from below, B = sky-visibility ratio, A = open-air openness),
//   one Sc x Sc ring block (addressed by giCover.js CoverRing / coverNode). The block array of offset slots is laid out by the offset pool width (floor(W / 25) blocks per row), and each of it and the distance-moment block array uses its own column count:
//   a distance-moment block is 400 texels wide, at most 5 columns at 2048, and the offsets need 30–40 columns before the layering blocks fit. The layering maps take no extra binding: lit materials bind just 4 textures (index, SH, distance moments, offsets), of the 16 sampled textures per shader stage that WebGL2 and WebGPU allow GI takes only these 4 (design §10-7).
//   Index: ring of world cells around the camera (cell edge = level-0 brick edge), RGBA16F Nearest, a display one and a bake one (a cold brick is BAKE_DARK in the bake index).
// Capacity and layout are allocated once per tier and fixed (no growing, no packing tighter); when limited by the device texture size it is written to limitedBy (reported by describe).
import * as THREE from 'three/webgpu';
import { DEPTH_TILE, BRICK_N, probeIndex, shIndex } from './probeGridRead.tsl.js';
import { SLOT_SPLIT } from './giPoolNode.tsl.js';
import { maxTextureSize, max3DTextureSize, copyRegion, stagedRow } from './backend.js';
import { CoverRing, TEXELS_PER_SPACING } from './giCover.js';
import { NOTHING, SKY_REACH } from './heightField.js';

const N = BRICK_N, NP = N * N * N, SH = 27, SUB = 7;   // 125 probes per brick; SH has 27 numbers per probe, packed into 7 RGBA sub-volumes
/** how many bricks one staging texture holds (at most this many fading-in bricks are uploaded per frame, the rest take turns) */
export const STAGE = 8;
const half = THREE.DataUtils.toHalfFloat;
const F16 = /** @type {any} */ (globalThis).Float16Array;

/**
 * pool layout: the SH pool's slot array (sx, sy, sz), the distance-moment pool's block array (cols, rows), the offset pool (width W = max(Sc, 25·cols), slot block array ocols x orows, then Sc rows of layering blocks), all computed from the device limits.
 * When SH and distance moments do not fit, the capacity is reduced; when the offset pool does not fit there is no degrade (the WebGL2 minimum of 2048 fits both tiers, only a fake device gets here): fits = false, the caller reports the error, GI falls back to L0.
 * limitedBy lists what limited each item ('; ' separated), reported as is by describe and inspect gi.
 * @param {number} want capacity the tier asks for @param {number} max2D @param {number} max3D @param {number} cover layering map texels per side Sc
 * @returns {{ sx: number, sy: number, sz: number, cols: number, rows: number, ocols: number, orows: number, offset: { w: number, h: number }, capacity: number, fits: boolean, limitedBy: string | null }}
 */
export function poolLayout(want, max2D, max3D, cover) {
  const tileW = N * N * DEPTH_TILE, tileH = N * DEPTH_TILE;   // texels of one distance-moment block
  const sz = Math.max(1, Math.min(8, Math.floor(max3D / (SUB * N))));
  const side = Math.min(Math.floor(max3D / N), Math.ceil(Math.sqrt(want / sz)));
  const cap3 = side * side * sz;
  const cols = Math.max(1, Math.min(Math.floor(max2D / tileW), Math.ceil(Math.sqrt(want * tileH / tileW))));
  const rows = Math.max(1, Math.min(Math.floor(max2D / tileH), Math.ceil(want / cols)));
  const capacity = Math.min(want, cap3, cols * rows);
  const W = Math.max(cover, N * N * cols), ocols = Math.floor(W / (N * N)), orows = Math.ceil(capacity / ocols), H = orows * N + cover, fits = W <= max2D && H <= max2D;
  const limits = [];
  if (capacity < want) limits.push(`capacity ${capacity} < ${want}: ${cap3 < cols * rows ? `3D texture size ${max3D}` : `2D texture size ${max2D}`}`);
  if (!fits) limits.push(`offset pool ${W} x ${H} > MAX_TEXTURE_SIZE ${max2D}: GI off`);
  return { sx: side, sy: side, sz, cols, rows, ocols, orows, offset: { w: W, h: H }, capacity, fits, limitedBy: limits.length ? limits.join('; ') : null };
}

/** slot number -> start texel in the SH pool (x, y, z in sub-volume 0), block (bx, by) of the distance-moment pool, block (ox, oy) of the offset pool. The shader (giPoolNode.tsl.js) uses the same formula */
export function slotPlace(lay, slot) {
  return { x: (slot % lay.sx) * N, y: (Math.floor(slot / lay.sx) % lay.sy) * N, z: Math.floor(slot / (lay.sx * lay.sy)) * N, bx: slot % lay.cols, by: Math.floor(slot / lay.cols),
    ox: slot % lay.ocols, oy: Math.floor(slot / lay.ocols) };
}

/** bounce value of a brick in the bake index that has not finished one pass (cold, including those baking their first pass in this batch, giBricks.js bakeIndexBounce): the reader gives 0 indirect light and 0 fallback in this cell (giPoolNode.tsl.js) and does not read its pool.
 *  It cannot be left out of the index: a cell left out falls back to L0 without a roof (the whole sky), probes of this batch see another brick's wall lit by L0, and the first pass comes out several times too bright;
 *  and it cannot be written as bounce 0 either: the reader would multiply only the light by 0 and still write the fallback (1 - c) x L0 (times the sky-visibility ratio when covered), so a face that cannot see same-layer probes emits L0 in the first pass; a brick whose visibility was never sampled does not own its offsets and distance moments yet, and c is garbage.
 *  It is treated as "initial value 0, full confidence", and the passes still converge from below */
export const BAKE_DARK = -1;

/** texel index of world cell c in the ring index (negative cells also land in 0..size-1) */
const wrap = (c, n) => ((c % n) + n) % n;

export class GIPool {
  /**
   * @param {any} renderer @param {{ capacity: number, spacing: number, window: number[], cover: { size: number, draw?: any, relayer?: any, error?: any } }} o spacing = level-0 probe spacing (meters),
   *   window = cells per axis of the index window, cover = layering map texels per side and the io of CoverRing (draw, relayer, error; upload is writeCover here)
   */
  constructor(renderer, o) {
    this.renderer = renderer;
    this.spacing = o.spacing;
    this.layout = poolLayout(o.capacity, maxTextureSize(renderer), max3DTextureSize(renderer), o.cover.size);
    const L = this.layout, rt3 = () => new THREE.RenderTarget3D(L.sx * N, L.sy * N, SUB * L.sz * N,
      { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false });
    // The two SH sets and the distance moments are brick storage, living and dying with the pool, size fixed. Why not on demand (an empty pool shrinking to 1 texel): changing the size means changing the GPU texture, and three refreshes the bindings of a draw only when NodeMaterialObserver
    // sees a change, which watches material properties, geometry, output target and shadow map size, not the pool light's textures; a draw that did not change (the capture draw built by the startup compile, a picture without an AO context)
    // keeps a bind group pointing at a destroyed texture (WebGPU: Destroyed texture used in a submit; native: the handle is invalid). three's LightProbeGrid also never replaces the light's textures during its lifetime
    this.sh = { show: rt3(), bake: rt3() };
    const rt2 = (w, h, o2) => new THREE.RenderTarget(w, h, { depthBuffer: false, generateMipmaps: false, ...o2 });
    this.depth = rt2(L.cols * N * N * DEPTH_TILE, L.rows * N * DEPTH_TILE, { format: THREE.RGFormat, type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    const S = o.cover.size, texel = o.spacing / TEXELS_PER_SPACING;
    /** layering maps: the CPU copy with the window and queue (giCover.js CoverRing); the GPU block is S x S from row base of the offset pool. Texel centers align with the probe grid: left edge of world texel 0 = probe grid origin − half a texel.
     *  Rows of the buried counts = the vertical probe rows of the index window (N − 1 rows per cell, plus one on top) */
    this.cover = new CoverRing({ size: S, texel, lat0: this.shift - texel / 2, rows: o.window[1] * (N - 1) + 1 }, { ...o.cover, upload: r => this.writeCover(r) });
    this.coverBase = L.orows * N;
    this.offset = rt2(L.offset.w, L.offset.h, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    // staging of layering strips: one horizontal and one vertical, short side = a strip crossing one cell (16 texels) + the extension of the sky-visibility ratio (SKY_REACH meters). An upload crossing one cell is the size of one staging texture (low tier 43 x 768 x 16 B ≈ 0.5 MB);
    // larger rectangles (the whole window) are uploaded in tiles. Why two: a staging texture uploads whole each time, and a vertical strip through the horizontal one would waste several times the upload
    const band = (N - 1) * TEXELS_PER_SPACING + Math.ceil(SKY_REACH / texel), stage = (w, h) => new THREE.DataTexture(new Float32Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.FloatType);
    this.coverStage = { wide: stage(S, band), tall: stage(band, S) };
    const [wx, wy, wz] = o.window;
    this.window = { origin: new THREE.Vector3(), size: new THREE.Vector3(wx, wy, wz) };
    const idx = () => {
      const t = new THREE.Data3DTexture(new Uint16Array(wx * wy * wz * 4), wx, wy, wz);
      Object.assign(t, { format: THREE.RGBAFormat, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
      t.needsUpdate = true;
      return t;
    };
    this.index = { show: idx(), bake: idx() };
    this.offsetStage = new THREE.DataTexture(new Float32Array(N * N * N * 4), N * N, N, THREE.RGBAFormat, THREE.FloatType);
    this.staging = new THREE.Data3DTexture(new Uint16Array(STAGE * N * N * SUB * N * 4), STAGE * N, N, SUB * N);
    Object.assign(this.staging, { format: THREE.RGBAFormat, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
    /** @type {number[]} */ this.free = [];
    for (let i = L.capacity - 1; i >= 0; i--) this.free.push(i);
  }
  /** level-0 brick edge (meters) */
  get brickSize() { return this.spacing * (N - 1); }
  /**
   * origin of the probe grid (and of the index cells and bricks of every level): offset by half a level-0 spacing on each axis, so probes sit at (i + 1/2)·s, not i·s.
   * Why: the game's geometry mostly lands on whole meters (floor y = 0, wall face z = -3), and if the probe grid were on whole meters too, whole rows of probes would sit exactly on faces: the near clip plane of the cube capture clips away the wall right at the face,
   * the probe sees through the wall, the direction to move is undetermined, and which side of the face the SH capture (probeCapture.js SHIFT moves 1.3 mm) lands on depends on that tiny offset alone, so probes inside the wall on one side are all dark and those on the other side see the outdoors.
   * With a half-cell offset a face on a whole meter sits exactly between two probe rows, probes no longer sit on faces and visibility is stable; the cost is that on each side of a face one probe row is half a spacing from it, and the layer next to the face is on the other side of the face, so trilinear needs
   * face snapping (giSnap.js) to snap them to this side of the face and to have the reader compute weights from the snapped coordinates so nothing extrapolates. Level-1 probes (i·2 + 1/2)·s are still a subset of level-0 probes, so shared faces still coincide.
   */
  get shift() { return this.spacing / 2; }
  /** video memory (MB): two SH sets, distance moments, the offset pool (with layering blocks), two indexes, three staging kinds (SH, offsets, the two layering strips), two height maps (R32F + depth). The four CPU arrays of the layering maps are listed separately in cpuMB */
  get memoryMB() {
    const s = this.window.size, S = this.cover.size, st = this.coverStage;
    const sh = this.sh.show, bytes = 2 * sh.width * sh.height * sh.depth * 8 + this.depth.width * this.depth.height * 4 + this.offset.width * this.offset.height * 16 + 2 * s.x * s.y * s.z * 8
      + this.staging.image.data.byteLength + this.offsetStage.image.data.byteLength + st.wide.image.data.byteLength + st.tall.image.data.byteLength + 2 * S * S * 8;
    return Math.round(bytes / 1048576 * 10) / 10;
  }
  /** CPU memory (MB): the top / bottom / sky / open Float32Arrays of the layering maps and the buried counts. pool.cpuMB of describe adds the SH array of each brick (gi.js brickCpuBytes) */
  get cpuMB() { return Math.round((4 * this.cover.size ** 2 * 4 + (this.cover.solid?.byteLength ?? 0)) / 1048576 * 10) / 10; }
  /** @returns {number} slot number, -1 when full */
  take() {
    if (!this.free.length) return -1;
    return /** @type {number} */ (this.free.pop());
  }
  /** @param {number} slot */ give(slot) { if (slot >= 0) this.free.push(slot); }
  /** all slots free (no resident brick) */ get empty() { return this.free.length === this.layout.capacity; }

  /**
   * both indexes are written from scratch for the current window (uploaded whole when the window crosses a cell or the brick set changes, ≤ 1 MB).
   * @param {Iterable<[number, number, number, { slot: number, lvl: number }, number | null, number | null]>} cells per cell [x, y, z (world cell), brick, display bounce (null = not in the display index),
   *   bake bounce (null = not in the bake index; BAKE_DARK = not baked yet, see its comment)]
   */
  writeIndex(cells) {
    const s = this.window.size, o = this.window.origin, show = this.index.show.image.data, bake = this.index.bake.image.data;
    show.fill(0); bake.fill(0);
    const put = (data, at, b, bounce) => { data[at] = half(b.slot % SLOT_SPLIT); data[at + 1] = half(Math.floor(b.slot / SLOT_SPLIT)); data[at + 2] = half(bounce); data[at + 3] = half(1 + b.lvl); };
    for (const [x, y, z, b, sb, bb] of cells) {
      if (x < o.x || y < o.y || z < o.z || x >= o.x + s.x || y >= o.y + s.y || z >= o.z + s.z) continue;
      const at = ((wrap(z, s.z) * s.y + wrap(y, s.y)) * s.x + wrap(x, s.x)) * 4;
      if (sb !== null) put(show, at, b, sb);
      if (bb !== null) put(bake, at, b, bb);
    }
    this.index.show.needsUpdate = true; this.index.bake.needsUpdate = true;
    // uploaded right after writing, without waiting for the binding at draw time to find that version changed: the two indexes are read only by the pool light's nodes and are in no material property. three's NodeMaterialObserver
    // watches only material properties, geometry, matrices, output target and a few light parameters (SpotLight.map etc.); when those did not change it does not refresh the bindings of a render object, and nobody ever consumes needsUpdate
    // (the browser backend too; after the capture's render object has drawn once, the bake index stays at its first version forever and the 2nd bounce pass reads an all-cold index, examples/gi-bounce-check.mjs).
    // For the same reason, swapping .value in useBake works only between render objects that each use their own: capture uses its own ArrayCamera, and its render objects are not the main picture's.
    // The minimal repro and the hint for "when three starts to watch it" are in packages/native/examples/data-texture-update-check.mjs
    this.renderer.initTexture(this.index.show); this.renderer.initTexture(this.index.bake);
  }

  /**
   * copies one brick's distance moments into its slot of the distance-moment pool (probeVisibility.js draws into the 5x5x5 grid's own render target, same block order)
   * @param {{ depth: THREE.RenderTarget }} targets @param {number} slot
   */
  copyDepth(targets, slot) {
    const p = slotPlace(this.layout, slot), dw = N * N * DEPTH_TILE, dh = N * DEPTH_TILE;
    copyRegion(this.renderer, targets.depth.texture, this.depth.texture, new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(dw, dh)), new THREE.Vector2(p.bx * dw, p.by * dh));
  }

  /**
   * one brick's offsets (CPU, per probe x, y, z, w, three bake order ix + iz·5 + iy·25) into its slot of the offset pool: block order (ix + iy·5, iz), same as the offset target of probeVisibility.js.
   * Why write from the CPU: the layering of w (giCover.js) is computed on the CPU from the height map readback, and the xyz of the probe move was read back to the CPU anyway (bit-identical).
   * @param {Float32Array} offsets @param {number} slot
   */
  writeOffsets(offsets, slot) {
    const data = /** @type {Float32Array} */ (this.offsetStage.image.data), p = slotPlace(this.layout, slot);
    for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) {
      const from = probeIndex(ix, iy, iz) * 4, at = (stagedRow(this.renderer, iz, N) * N * N + ix + iy * N) * 4;
      for (let c = 0; c < 4; c++) data[at + c] = offsets[from + c];
    }
    this.offsetStage.needsUpdate = true;
    copyRegion(this.renderer, this.offsetStage, this.offset.texture, new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(N * N, N)), new THREE.Vector2(p.ox * N * N, p.oy * N));
  }

  /**
   * copies the capture atlas (5x5x5, probeCapture.js makeCaptureTarget().atlas, three's atlas layout) into its slot of the bake pool: one 3D sub-region copy per each of the 7 sub-volumes, skipping the padding layers at both ends of each sub-volume of three's atlas.
   * GPU commands run in order, so the next batch's capture always reads it. @param {THREE.RenderTarget3D} rt @param {number} slot
   */
  copyBake(rt, slot) {
    const p = slotPlace(this.layout, slot), zSub = N * this.layout.sz;
    for (let t = 0; t < SUB; t++) {
      const z0 = t * (N + 2) + 1;
      copyRegion(this.renderer, rt.texture, this.sh.bake.texture, new THREE.Box3(new THREE.Vector3(0, 0, z0), new THREE.Vector3(N, N, z0 + N)), new THREE.Vector3(p.x, p.y, t * zSub + p.z));
    }
  }

  /**
   * SH of several bricks (CPU, 125 x 27 numbers per brick, capture order) into the pool: written into cell k of the staging texture, uploaded once, then 7 sub-region copies each.
   * Normally into the display pool (fade-in); to = 'bake' is used only to write the refined mean back to the bake pool (giBake.js finishRefine), otherwise the bake pool is written only by GPU copies (copyBake).
   * @param {{ slot: number, sh: Float32Array }[]} list at most STAGE @param {'show' | 'bake'} [to]
   */
  upload(list, to = 'show') {
    if (!list.length) return;
    const data = this.staging.image.data, W = STAGE * N, f16 = F16 && new F16(data.buffer, data.byteOffset, data.length);
    list.forEach(({ sh }, k) => {
      for (let t = 0; t < SUB; t++) for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) {
        const from = shIndex(ix, iy, iz) * SH, at = (((t * N + iz) * N + stagedRow(this.renderer, iy, N)) * W + k * N + ix) * 4;
        for (let c = 0; c < 4; c++) { const j = t * 4 + c, v = j < SH ? sh[from + j] : 0; if (f16) f16[at + c] = v; else data[at + c] = half(v); }
      }
    });
    this.staging.needsUpdate = true;
    const zSub = N * this.layout.sz;
    list.forEach(({ slot }, k) => {
      const p = slotPlace(this.layout, slot);
      for (let t = 0; t < SUB; t++)
        copyRegion(this.renderer, this.staging, this.sh[to].texture, new THREE.Box3(new THREE.Vector3(k * N, 0, t * N), new THREE.Vector3(k * N + N, N, t * N + N)), new THREE.Vector3(p.x, p.y, t * zSub + p.z));
    });
  }

  /**
   * a rectangle of the layering maps (world texel numbers, within the landed window) from the CPU arrays into the ring block of the offset pool: split by staging size, each tile written into staging (the wide one for horizontal strips, the tall one for vertical) and uploaded once,
   * then split by the ring seam into ≤ 2 segments per axis (≤ 4 copyRegion calls) and copied to (texel number mod S, base + ...). Called by CoverRing.land (io.upload), CPU and GPU switch in the same frame.
   * no face is stored as ∓NOTHING (same as the value outside the map in heightField.node, the test compares false). @param {{ x0: number, z0: number, x1: number, z1: number }} r
   * @returns {number} bytes actually uploaded (a staging texture uploads whole each time)
   */
  writeCover(r) {
    const c = this.cover, S = c.size, st = r.z1 - r.z0 > r.x1 - r.x0 ? this.coverStage.tall : this.coverStage.wide, SW = st.image.width, SH = st.image.height;
    const data = /** @type {Float32Array} */ (st.image.data), at = /** @type {{ x: number, z: number }} */ (c.at);
    // segments of n texels along one axis from ring position p: [start in staging, start in the ring, length], two segments when crossing the seam. The position is taken from CoverRing.index (the same formula as the shader)
    const segs = (p, n) => p + n <= S ? [[0, p, n]] : [[0, p, S - p], [S - p, 0, n - (S - p)]];
    let bytes = 0;
    for (let z0 = r.z0; z0 < r.z1; z0 += SH) for (let x0 = r.x0; x0 < r.x1; x0 += SW) {
      const w = Math.min(SW, r.x1 - x0), h = Math.min(SH, r.z1 - z0);
      for (let j = 0; j < h; j++) {
        const row = stagedRow(this.renderer, j, SH) * SW;
        for (let i = 0; i < w; i++) {
          const k = c.index(x0 + i, z0 + j), q = (row + i) * 4;
          data[q] = Number.isNaN(c.top[k]) ? -NOTHING : c.top[k]; data[q + 1] = Number.isNaN(c.bottom[k]) ? NOTHING : c.bottom[k]; data[q + 2] = c.sky[k]; data[q + 3] = c.open[k];
        }
      }
      st.needsUpdate = true; bytes += data.byteLength;
      for (const [sx, dx, nx] of segs(c.index(x0, at.z) % S, w)) for (const [sz, dz, nz] of segs(Math.floor(c.index(at.x, z0) / S), h))
        copyRegion(this.renderer, st, this.offset.texture, new THREE.Box2(new THREE.Vector2(sx, sz), new THREE.Vector2(sx + nx, sz + nz)), new THREE.Vector2(dx, this.coverBase + dz));
    }
    return bytes;
  }

  dispose() {
    this.cover.dispose();
    this.sh.show.dispose(); this.sh.bake.dispose(); this.depth.dispose(); this.offset.dispose();
    this.index.show.dispose(); this.index.bake.dispose(); this.staging.dispose(); this.offsetStage.dispose(); this.coverStage.wide.dispose(); this.coverStage.tall.dispose();
  }
}

/**
 * shared-face sync (§10-15): src just finished a pass; write the probes of dst lying on the face the two share with the value of src at that point (trilinear of the src grid, which on a grid point is the probe itself).
 * At the same level it is the same physical point taking the new value; when src is coarser than dst (level 1 vs level 0) the odd probes on dst's face take the interpolation of the coarse grid, and the interface is C0 continuous. When src is finer than dst nothing is written (the coarse side wins:
 * the caller does the reverse, writing src's face from dst). Both arrays (target / shown) are written, returns how many probes were written.
 * face snapping (§11.5 R8): a probe on a shared face is stored once in each of the two bricks, the neighbor the snapping looks at is in only one of the bricks, and the two copies may be at different positions and layers (one snapped into the room, one left outside), each serving its own side;
 * so a probe whose dst copy snapped, or whose src probe snapped, or whose final offsets at the same level are not equal, is not synchronized (the light of one side is not laid over the other; level 0 / 1 stitching takes the same path, the same exception).
 * probes not sampled in src (captured is 0: open-air layer of an auto-placed brick, deactivated ones, 0 in the atlas) are not used for writing either.
 * @param {{ origin: number[], s: number, offsets?: Float32Array, snapped?: Uint8Array | null, captured?: Uint8Array | null }} src @param {Float32Array} srcSh
 * @param {{ origin: number[], s: number, offsets?: Float32Array, snapped?: Uint8Array | null }} dst @param {Float32Array[]} dstShs
 */
export function syncFaces(src, srcSh, dst, dstShs) {
  if (src.s < dst.s - 1e-9) return 0;
  const eps = 1e-4 * dst.s, lo = src.origin, hi = src.origin.map(v => v + (N - 1) * src.s);
  let n = 0;
  const p = [0, 0, 0], g = [0, 0, 0], i0 = [0, 0, 0], f = [0, 0, 0];
  for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) {
    const idx = [ix, iy, iz];
    if (!idx.some(v => v === 0 || v === N - 1)) continue;   // probe on dst's face only
    let inside = true, onFace = false;
    for (let a = 0; a < 3; a++) {
      p[a] = dst.origin[a] + idx[a] * dst.s;
      if (p[a] < lo[a] - eps || p[a] > hi[a] + eps) inside = false;
      if (Math.abs(p[a] - lo[a]) < eps || Math.abs(p[a] - hi[a]) < eps) onFace = true;
    }
    if (!inside || !onFace) continue;
    for (let a = 0; a < 3; a++) { g[a] = Math.min(N - 1, Math.max(0, (p[a] - lo[a]) / src.s)); i0[a] = Math.min(N - 2, Math.floor(g[a] + 1e-6)); f[a] = g[a] - i0[a]; if (f[a] < 1e-6) f[a] = 0; }
    const to = shIndex(ix, iy, iz) * SH, mine = probeIndex(ix, iy, iz);
    let apart = !!dst.snapped?.[mine];
    for (let c = 0; c < 8 && !apart; c++) {
      const ox = c & 1, oy = (c >> 1) & 1, oz = (c >> 2) & 1, w = (ox ? f[0] : 1 - f[0]) * (oy ? f[1] : 1 - f[1]) * (oz ? f[2] : 1 - f[2]);
      if (!w) continue;
      const theirs = probeIndex(i0[0] + ox, i0[1] + oy, i0[2] + oz);
      if (src.snapped?.[theirs] || src.captured && !src.captured[theirs]) apart = true;   // this src probe was not sampled (not used, 0 in the atlas): do not overwrite the other side with 0
      else if (src.s === dst.s && src.offsets && dst.offsets) for (let a = 0; a < 3; a++) if (Math.abs(src.offsets[theirs * 4 + a] - dst.offsets[mine * 4 + a]) > 1e-4 * dst.s) apart = true;
    }
    if (apart) continue;
    for (let k = 0; k < SH; k++) {
      let v = 0;
      for (let c = 0; c < 8; c++) {
        const ox = c & 1, oy = (c >> 1) & 1, oz = (c >> 2) & 1;
        const w = (ox ? f[0] : 1 - f[0]) * (oy ? f[1] : 1 - f[1]) * (oz ? f[2] : 1 - f[2]);
        if (w) v += w * srcSh[shIndex(i0[0] + ox, i0[1] + oy, i0[2] + oz) * SH + k];
      }
      for (const a of dstShs) a[to + k] = v;
    }
    n++;
  }
  return n;
}
