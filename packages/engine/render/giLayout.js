// The brick pool's life for engine.gfx.gi (render/gi.js): create / free the pool and its light, lay the volumes and auto bricks onto the world grid (_rebuild), write the index
// textures, layer and classify bricks, the per-brick probe offsets and uploads. Mixed into Gi.prototype (gi.js), so `this` is the Gi.
import * as THREE from 'three/webgpu';
import { GIPoolLight } from './giPoolNode.tsl.js';
import { GIPool, STAGE, BAKE_DARK, poolLayout } from './giPool.js';
import { probeIndex } from './probeGridRead.tsl.js';
import { relocatedPosition } from './probeVisibility.js';
import { softwareGpu, maxTextureSize, max3DTextureSize } from './backend.js';
import { brickTouches, decodeW, encodeW, TEXELS_PER_SPACING } from './giCover.js';
import { coverHeights } from './giCoverDraw.js';
import { classifyBrick, coveredProbeCounts, keepBricks } from './giClassify.js';
import { engineOwned } from '../core/scene/things.js';
import { sceneVisitor } from '../core/scene/sceneDelta.js';
import { isStaticMesh } from './staticGeometry.js';
import { reportError } from '../core/base/errors.js';
import { N, NP, brickBox, boxOverlap, Brick, bakeIndexBounce } from './giBricks.js';
import { neighbours } from './giBake.js';

const SOFT = 2;            // software rasterization multiplies the spacing by it (one cube capture takes seconds on SwiftShader, same reason as for the sky grid)
const BLEND_S = 0.4;       // time constant (seconds) of the fade-in of a new pass
const COL_BIAS = 0x2000000, COL_STRIDE = 0x4000000;   // integer column key packing (±33M cells, exact in float64)
const colKey = (x, z) => (x + COL_BIAS) * COL_STRIDE + (z + COL_BIAS);
const MIN_REBUILD_COLS = 16;   // guaranteed forward progress per frame-sliced _rebuild pass

export const giLayoutMethods = {
  /** pool and light: built when GI first needs them (_needsPool) and a renderer exists; rebuilt when the tier changes the spacing (all bricks rebake) @internal */
  _ensurePool() {
    const e = this.e, t = this.tierInfo, spacing = t.spacing * (softwareGpu(e.renderer) ? SOFT : 1);
    if (this.pool && this.pool.spacing === spacing || this.off) return !!this.pool;
    this._drop();
    // the height maps cover the horizontal range of the index window, texel = level-0 spacing / 4 (the same texels-per-meter share on every tier, only the spacing differs)
    const size = Math.max(t.window[0], t.window[2]) * (N - 1) * TEXELS_PER_SPACING;
    const L = poolLayout(t.capacity, maxTextureSize(e.renderer), max3DTextureSize(e.renderer), size);
    if (!L.fits) {   // no degrade (no real device reaches here, giPool.js poolLayout): reported once, GI is off and falls back to L0
      this.off = L.limitedBy;
      reportError(e, new Error(`gi: ${L.limitedBy}. This device's MAX_TEXTURE_SIZE is below what the GI pool needs; the bounce layer stays off (L0 only)`), 'gi pool');
      return false;
    }
    const heights = this.heights = coverHeights(e.renderer, size);
    this.pool = new GIPool(e.renderer, { capacity: t.capacity, spacing, window: t.window, cover: {
      size,
      // the two height maps draw only this; camera center height = vertical middle of the index window (the drawn depth range ±500 m covers it)
      // buried counts are drawn only while auto placement is running (only it reads them), y = world row number of the window's first probe row when the item was queued
      draw: (r, o) => { const p = /** @type {GIPool} */ (this.pool); return heights.draw(e.scene, r, p.cover, (p.window.origin.y + p.window.size.y / 2) * p.brickSize, e.camera.layers.mask, this._counting ? o : { solidOnly: o.solidOnly }); },
      relayer: rects => this._relayer(rects),
      buried: rects => this._uncache(rects),
      error: err => reportError(e, err, 'gi cover height maps', { soft: true }),
    } });
    this._statics = this._watchStatics();
    this.light = engineOwned('gi', new GIPoolLight(this.pool));
    this.light.name = 'gi:pool';
    this.light.giStatus = () => {
      const on = !(this._row && !this._row.on.value());
      const all = [...this.bricks.values()];
      const baked = all.filter(b => b.slot >= 0 && b.onGpu && !b.failed).length;
      const coveredProbes = all.reduce((n, b) => n + (b.slot >= 0 && b.onGpu && !b.failed ? b.covered : 0), 0);
      return { mounted: true, enabled: on, autoOn: this.autoOn, autoLive: this.autoLive, volumes: this.list.length, bricks: all.length, baked, coveredProbes, contributing: on && baked > 0 };
    };
    e.scene.add(this.light);
    this.dirty = true;
    // loading waits for the auto-placed bricks near the camera (screenshots and start() wait too): a room not baked yet is a flash of flat light
    if (this._autoReady) this.e.loading?.track('gi:auto', () => this.autoReady, { critical: false }).catch(() => {});   // silent-ok: a failure is already recorded on this (non-critical) loading task
  },
  /**
   * Draw every cover pass of the whole wanted window once and drop the result, behind the loading screen (_compileCapture). Why: each pass kind (top, bottom,
   * buried counts) keeps its own render object per static, made by the first pass that draws it; the invalidations held during the load are drawn as one rectangle
   * right after ready, and on a streamed town those passes made about 3,900 per kind (0.4-0.7 s each) and their programs in frames the player sees. A hidden draw is
   * the one way to build them ahead (render/passCompile.js shortcut: compileAsync cannot queue an override pass). Nothing lands: the ring's queue is untouched.
   * @internal
   */
  _warmCover() {
    const c = this.pool?.cover, w = c?.want;
    if (!c || !w) return;
    const steps = c.io.draw({ x0: w.x, z0: w.z, x1: w.x + c.size, z1: w.z + c.size }, { y: w.y, solidOnly: false });
    let s;
    do s = steps.next(); while (!s.done);
    s.value.catch(() => {});   // the readback is not wanted; a failed one changes nothing here
  },
  /** Whether GI needs the pool: it has one, a volume, or auto placement with a static caster in the scene. Auto bricks go only under what the height maps draw
   *  (static casters, heightField.js castersOnly), so an empty scene or a 2D page has nothing to lay and builds no pool (its storage comes with it, giPool.js).
   *  Until the first caster arrives a scene visitor watches for it (its first sync walks the whole scene); then _frame builds the pool as for any late demand @returns {boolean} */
  _needsPool() {
    // A replacement scene can occupy the same world coordinates. Neither
    // the previous cover nor baked cells are valid there, even at the same tier.
    if (this.pool && this._statics && this._statics.scene !== this.e.scene) this._drop();
    if (this.pool || this.list.length) return true;
    if (!this.autoLive) { this._casterWait?.v.remove(); this._casterWait = null; return false; }
    if (!this._casterWait || this._casterWait.scene !== this.e.scene) {
      this._casterWait?.v.remove();
      const w = this._casterWait = { scene: this.e.scene, hit: false, v: /** @type {any} */ (null) };
      w.v = sceneVisitor(w.scene, { enter: o => { if (!w.hit && isStaticMesh(o) && o.castShadow === true) w.hit = true; } });
    }
    const w = this._casterWait;
    w.v.sync();
    if (!w.hit) return false;
    w.v.remove(); this._casterWait = null;
    return true;
  },
  /** The cover is drawn where the window moves and where a volume refreshes; a static mesh added or removed later (what the height maps draw: casters in the top map,
   *  every static mesh in the bottom map, giCoverDraw.js coverHeights), such as a level added after start() or a floor laid after its walls, redraws the cover over its bounds, or auto GI never sees its roof or floor. sync() runs once a frame
   *  (giFrame.js _frame) and hands the union of what entered or left to cover.invalidate, which merges it into the window's one pending redraw (CoverRing); what was in the scene when the pool was made is drawn by the first window draw */
  _watchStatics() {
    const box = new THREE.Box3(), part = new THREE.Box3();
    let seeded = false;
    const see = o => { if (seeded && isStaticMesh(o)) { o.updateWorldMatrix(true, false); box.union(part.setFromObject(o)); } };
    const scene = this.e.scene;
    const v = sceneVisitor(scene, { enter: see, leave: see });
    v.sync(); seeded = true;
    return { scene, sync: () => { v.sync(); if (!box.isEmpty()) { this.pool?.cover.invalidate(box); box.makeEmpty(); } }, remove: () => v.remove() };
  },
  /** baking resources (per-batch capture and visibility targets, the stand-in sun's shadow map): released when the pool has no brick and no batch is running, the next batch's _start builds them again (_targets non-empty = a batch has run; the stand-in sun built by the startup compile stays until the first batch) */
  _freeBake() {
    for (const t of this._targets) t.dispose();
    for (const t of this._vis) { t.depth.dispose(); t.offset.dispose(); }
    this._targets = []; this._vis = [];
    this._sun?.shadow.dispose(); this._sun = null;
  },
  /** tears down the pool, the light and all bricks (tier changed the spacing, dispose) */
  _drop() {
    this.job = null;
    this._pace.release();   // wake cancelled visibility work to release temporary targets
    this._statics?.remove(); this._statics = null;
    this._casterWait?.v.remove(); this._casterWait = null;
    for (const b of this.bricks.values()) b.gone = true;
    this.bricks.clear(); this.cells = []; this.colCache.clear(); this._colY = NaN;
    this.light?.removeFromParent(); this.light = null;
    this.pool?.dispose(); this.pool = null;
    this.heights?.dispose(); this.heights = null;
    this._coverMark = null;   // a queue number of the ring that went
    for (const v of this.list) v.bricks.clear();
  },
  /**
   * volumes and auto placement -> cells -> bricks: a volume is rasterized onto level-0 cells (only inside the index window), overlapping cells go to the higher priority (the later one on a tie); among cells no volume holds, one with covered probes (after the layering maps landed,
   * not inside an exclude box) gets an auto-placed level-0 brick (one covered probe is enough). When the pool is full keepBricks decides who stays: game volumes first, then nearby automatic cells, then covered probe count and distance;
   * a kept brick without a slot takes one (nearer first), a dropped one releases its slot (there it falls back to L0 x sky-visibility ratio, counted in dropped). A brick whose key stays keeps its baked light.
   * When budgetMs is finite, column classification fills colCache incrementally and leaves this.dirty = true until every column in the window is cached.
   * @param {number} [budgetMs]
   */
  _rebuild(budgetMs = Infinity, cam = this._cameraPosition()) {
    const p = /** @type {GIPool} */ (this.pool), B = p.brickSize, o = p.window.origin, S = p.window.size, sh = p.shift;
    if (this.autoLive && p.cover.at) {
      if (this._colY !== o.y) { this.colCache.clear(); this._colY = o.y; }
      // Retain overlapping columns for incremental rebuilds, never the trail behind the window.
      for (const [key, c] of this.colCache) {
        if (c.x < o.x || c.z < o.z || c.x >= o.x + S.x || c.z >= o.z + S.z) this.colCache.delete(key);
      }
      const ring = p.cover, baseMaps = ring.maps();
      // candidates look only at probes on grid points, so they carry the buried counts (CoverRing.solidAt): probes buried in solid do not count as covered
      const maps = ring.solid ? { ...baseMaps, solid: (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z) => ring.solidAt(x, y, z) } : baseMaps;
      const g = { s: p.spacing, shift: sh, n: N }, timed = budgetMs < Infinity, t0 = timed ? performance.now() : 0;
      let built = 0;
      for (let z = o.z; z < o.z + S.z; z++) for (let x = o.x; x < o.x + S.x; x++) {
        const col = colKey(x, z);
        if (this.colCache.has(col)) continue;
        if (timed && built >= MIN_REBUILD_COLS && performance.now() - t0 >= budgetMs) { this.dirty = true; return false; }
        const tally = { eaveFlips: 0, overGuard: 0, buried: 0 };
        this.colCache.set(col, { x, z, counts: coveredProbeCounts(maps, x, z, o.y, o.y + S.y - 1, g, tally), buried: tally.buried });
        built++;
      }
    }
    // Local row index only for this rebuild. Keep insertion order for equal-distance ties.
    const index = (x, y, z) => x - o.x + S.x * (y - o.y + S.y * (z - o.z));
    const owner = new Map();
    for (const v of [...this.list].sort((a, b) => a.order - b.order)) {
      const step = 2 ** v.lvl, lo = [0, 0, 0], hi = [0, 0, 0];
      for (let a = 0; a < 3; a++) {
        const min = v.box.min.getComponent(a), max = v.box.max.getComponent(a), oa = o.getComponent(a);
        // a level-l brick covers 2^l level-0 cells: align it to its cells first, then clamp into the window
        lo[a] = Math.max(oa, Math.floor((min - sh) / (B * step)) * step);
        hi[a] = Math.min(oa + S.getComponent(a) - 1, (Math.floor((max - sh - 1e-6) / (B * step)) + 1) * step - 1);
      }
      for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
        const k = index(x, y, z), w = owner.get(k);
        if (!w || v.spec.priority >= w.spec.priority) owner.set(k, v);
      }
    }
    // Rank references to cells, not Bricks. Only coarse bricks can repeat; use the first
    // occurrence for stable ties and the last owner for dropped and reclassification.
    const candidates = [], coarse = new Map(), bounds = new THREE.Box3();
    const offer = (x, y, z, v, covered) => {
      const lvl = v?.lvl ?? 0, step = 2 ** lvl;
      const bx = Math.floor(x / step), by = Math.floor(y / step), bz = Math.floor(z / step);
      const key = lvl ? `${lvl}:${bx},${by},${bz}` : index(x, y, z);
      const prior = lvl && coarse.get(key);
      if (prior) { prior.owner = v; return prior; }
      const size = step * B;
      bounds.min.set(bx * size + sh, by * size + sh, bz * size + sh);
      bounds.max.copy(bounds.min).addScalar(size);
      const dist = bounds.distanceToPoint(cam);
      const entry = { b: key, game: !!v, covered, dist, near: dist <= B * 2, owner: v, bx, by, bz, brick: null };
      candidates.push(entry);
      if (lvl) coarse.set(key, entry);
      return entry;
    };
    const plane = S.x * S.y, manualCells = [];
    for (const [i, v] of owner) {
      manualCells.push(offer(o.x + i % S.x, o.y + Math.floor(i / S.x) % S.y, o.z + Math.floor(i / plane), v, NP));
    }
    const manual = candidates.length;
    if (this.autoLive && p.cover.at) {
      this.autoBuried = 0;
      for (let z = o.z; z < o.z + S.z; z++) for (let x = o.x; x < o.x + S.x; x++) {
        const c = /** @type {{ x: number, z: number, counts: Map<number, number>, buried: number }} */ (this.colCache.get(colKey(x, z)));
        this.autoBuried += c.buried;
        for (const [y, n] of c.counts) {
          if (owner.has(index(x, y, z))) continue;
          if (this.excludes.length) {
            bounds.min.set(x * B + sh, y * B + sh, z * B + sh); bounds.max.copy(bounds.min).addScalar(B);
            if (this.excludes.some(e => boxOverlap(e.box, bounds))) continue;
          }
          offer(x, y, z, null, n);
        }
      }
    }
    const keep = new Map(), cells = [], prevOwner = new Map();
    for (const v of this.list) { v.bricks.clear(); v.dropped = 0; }
    const selected = candidates.length > p.layout.capacity ? keepBricks(candidates, p.layout.capacity) : null;
    let dropped = 0;
    for (const entry of candidates) {
      const { b: id, owner: v, covered, bx, by, bz } = entry;
      if (selected && !selected.has(id)) { if (v) v.dropped++; else dropped++; continue; }
      const lvl = v?.lvl ?? 0, key = `${lvl}:${bx},${by},${bz}`, step = 2 ** lvl;
      const b = this.bricks.get(key) ?? new Brick(lvl, [bx, by, bz], p.spacing * step, sh);
      prevOwner.set(b, b.owner);
      b.owner = v; b.covered = covered;
      keep.set(key, b);
      entry.brick = b;
    }
    // A coarse brick can cover several cells with different bounce factors.
    let row = 0;
    for (const [i, v] of owner) {
      const b = manualCells[row++].brick;
      if (b) cells.push([o.x + i % S.x, o.y + Math.floor(i / S.x) % S.y, o.z + Math.floor(i / plane), b, v.spec.bounce]);
    }
    for (let i = manual; i < candidates.length; i++) {
      const { bx, by, bz, brick } = candidates[i];
      if (brick) cells.push([bx, by, bz, brick, 1]);
    }
    for (const [key, b] of this.bricks) if (!keep.has(key)) { b.gone = true; p.give(b.slot); b.slot = -1; }
    const want = [...keep.values()].filter(b => b.slot < 0).sort((a, b) => brickBox(a).distanceToPoint(cam) - brickBox(b).distanceToPoint(cam));
    for (const b of want) b.slot = p.take();
    for (const b of keep.values()) {
      if (b.owner) b.owner.bricks.add(b);
      // owner changed (volume deleted, auto placement took over, or the reverse): the probes in use changed, so re-layer what visibility already did (when newly used probes were never sampled, _classify makes it bake once more)
      if (prevOwner.get(b) !== b.owner && !b.needVis && b.slot >= 0) this._classify(b);
    }
    this.autoDropped = dropped; this.autoCandidates = candidates.length - manual;
    if (this.job) this.job.bricks = this.job.bricks.filter(b => !b.gone && b.slot >= 0);
    this.bricks = keep; this.cells = cells; this.dirty = false; this.indexDirty = true;
    return true;
  },
  /** two indexes: display = bricks already uploaded to the display pool carry the game's bounce (omitted when gi.enabled=false so shading falls back to L0 sky); bake = bakeIndexBounce (1 for a baked one, BAKE_DARK for a cold one) */
  _writeIndex() {
    const on = !(this._row && !this._row.on.value());
    /** @type {any[]} */ const rows = [];
    for (const [x, y, z, b, bounce] of this.cells) {
      if (b.slot < 0 || b.failed) continue;
      rows.push([x, y, z, b, on && b.onGpu ? bounce : null, this.firstHopOnly ? BAKE_DARK : bakeIndexBounce(b)]);
    }
    /** @type {GIPool} */ (this.pool).writeIndex(rows);
    this.indexDirty = false;
  },
  /** auto placement: a column touched by a landed layering map or buried count is invalidated (a column's probe footprint is half a spacing wider than the cell), rasterized again next frame (io.buried of CoverRing goes through here too) @param {{ x0: number, z0: number, x1: number, z1: number }[]} rects */
  _uncache(rects) {
    if (!this.autoLive) return;
    const p = /** @type {GIPool} */ (this.pool), B = p.brickSize, sh = p.shift, m = p.spacing / 2;
    for (const [col, v] of this.colCache) {
      const x0 = v.x * B + sh - m, z0 = v.z * B + sh - m, x1 = x0 + B + 2 * m, z1 = z0 + B + 2 * m;
      if (rects.some(r => r.x0 < x1 && r.x1 > x0 && r.z0 < z1 && r.z1 > z0)) this.colCache.delete(col);
    }
    this.dirty = true;
  },
  /** after the layering maps landed (io.relayer of CoverRing.land): resident bricks whose footprint touches the change are re-layered by the new maps; those whose visibility is not done are left alone (they layer themselves when done) */
  _relayer(rects) {
    const p = /** @type {GIPool} */ (this.pool);
    this._uncache(rects);
    let n = 0;
    for (const b of this.bricks.values()) if (!b.needVis && b.slot >= 0 && brickTouches(b.origin, b.s, N, rects)) { this._classify(b); n++; }
    p.cover.stats.relayered = n;
  },
  /** layers one brick's probes by the height maps (offset w), decides which probes are used (_used), and writes the offsets into the pool (giPool.js writeOffsets, _poolOffsets).
   *  Newly used probes that were not sampled last time (layering maps changed, owner changed): bake once more (within the pass limit of this signature) */
  _classify(b) {
    const p = /** @type {GIPool} */ (this.pool);
    if (p.cover.at) b.layers = classifyBrick(b.offsets, b.origin, b.s, p.spacing, p.cover.maps(), N, b.freeMax ? { dist: b.free, maxDist: b.freeMax } : null, b.snapped);
    b.need = this._used(b);
    this._reconcile(b, true);
    for (const n of neighbours(this, b)) if (n.lvl === b.lvl && n.need) this._reconcile(n, false);
  },
  /**
   * used = the brick's own need plus every probe whose copy in an equal-level classified neighbour is needed there (one world probe, stored in each brick that holds its grid point).
   * Why: _used judges an open probe by its 26 neighbours inside its own brick, and a probe on a brick face sees a different neighbourhood in each copy; the copy left unneeded is
   * written sky (ambient L0) while the other is sampled, so the same probe read sampled light on one side and L0 on the other and continuous ground stepped at the face (doorway
   * fixture, x = 0.5: 0.90 -> 0.69 of no-GI). Copies at different positions (snapped, or moved apart) serve their own sides and are left alone, as giPool.js syncFaces does.
   * write = write the pool offsets even when nothing changed (the layering itself may have) @param {Brick} b @param {boolean} write
   */
  _reconcile(b, write) {
    const used = /** @type {Uint8Array} */ (b.need).slice(), eps = 1e-4 * b.s;
    for (const n of neighbours(this, b)) {
      if (n.lvl !== b.lvl || !n.need) continue;
      const d = b.origin.map((v, a) => Math.round((v - n.origin[a]) / b.s));   // b's index 0 in n's indices (equal levels share one lattice)
      for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
        const jx = ix + d[0], jy = iy + d[1], jz = iz + d[2];
        if (jx < 0 || jy < 0 || jz < 0 || jx >= N || jy >= N || jz >= N) continue;
        const k = probeIndex(ix, iy, iz), j = probeIndex(jx, jy, jz);
        if (used[k] || !n.need[j] || b.snapped?.[k] || n.snapped?.[j]) continue;
        if ([0, 1, 2].some(a => Math.abs(b.offsets[k * 4 + a] - n.offsets[j * 4 + a]) > eps) || decodeW(b.offsets[k * 4 + 3]).inactive) continue;
        used[k] = 1;
      }
    }
    const changed = !b.used || used.some((u, i) => u !== b.used?.[i]);
    b.used = used;
    if (b.captured && b.bakes > 0 && used.some((u, i) => u && !b.captured?.[i])) this._wake(b, 1);
    if (write || changed) /** @type {GIPool} */ (this.pool).writeOffsets(this._poolOffsets(b), b.slot);
  },
  /** probes whose SH is sampled (design §11.4-1): deactivated ones are not wanted; an auto-placed brick wants the covered layer and the eave layer (eave probes are written as eaveLent in the pool, not accumulated as open air, see _poolOffsets; they are sampled because the outer wall face under the eave and
   *  the ground under the eave are covered points, and same-layer covered probes are inside the wall so they can only be borrowed, probeGridRead.tsl.js), and the open-air probes in the same cell as a covered probe (26 neighbors, all 8 corners of a cell are in one brick).
   *  Why the latter: a reader's open-air share first reads the visible open-air probes (c₀), and the part it cannot see borrows from the covered layer; with no open-air probe in the cell c₀ = 0, and an open-air point outside a door / window opening or at the eave edge borrows all its light from the room.
   *  With the same-cell open-air probes sampled, c₀ there comes from real outdoor light; cells farther from the house that are wholly open air are not sampled and are written as sky in the pool (_poolOffsets): the reader reads them as the same L0 as outside the brick, going trilinearly from the sampled row to L0, with no jump at the brick edge.
   * a game's volume also wants those within one spacing outside the box (open-air ones too: the game asked for that block, e.g. a yard); grid points farther out are just extra from brick alignment @param {Brick} b */
  _used(b) {
    const u = new Uint8Array(NP), v = b.owner, box = v ? v.box.clone().expandByScalar(b.s) : null, at = new THREE.Vector3();
    const open = [];
    for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
      const k = probeIndex(ix, iy, iz), w = decodeW(b.offsets[k * 4 + 3]);
      if (w.inactive) continue;
      if (box) u[k] = box.containsPoint(relocatedPosition(b, N, ix, iy, iz, at)) ? 1 : 0;
      else if (w.covered || w.eave) u[k] = 1;
      else open.push(ix, iy, iz, k);
    }
    // second pass: an open-air probe with a covered one among its 26 neighbors (eave probes do not count: they are themselves borrowed from the open-air side)
    const covered = (x, y, z) => x >= 0 && y >= 0 && z >= 0 && x < N && y < N && z < N && decodeW(b.offsets[probeIndex(x, y, z) * 4 + 3]).covered;
    for (let i = 0; i < open.length; i += 4) {
      const ix = open[i], iy = open[i + 1], iz = open[i + 2], k = open[i + 3];
      search: for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (covered(ix + dx, iy + dy, iz + dz)) { u[k] = 1; break search; }
    }
    return u;
  },
  /** offsets in the pool: unused probes and probes not captured last time (they are 0 in the atlas) are written as sky if open air (the reader reads them as ambient L0, giCover.js COVER), otherwise marked deactivated and skipped by the reader;
   *  eave probes of an auto-placed brick (no owner) are written as eaveLent: lent only to the covered share, not used as open-air probes. The CPU offsets keep the true layering (re-layering, snapping and shared-face sync read it) @param {Brick} b */
  _poolOffsets(b) {
    const out = b.offsets.slice(), off = encodeW({ inactive: true }), sky = encodeW({ sky: true }), lent = encodeW({ eave: true, lent: true });
    for (let k = 0; k < NP; k++) {
      const w = decodeW(out[k * 4 + 3]);
      if (b.used && (!b.used[k] || b.captured && !b.captured[k])) out[k * 4 + 3] = w.inactive || w.covered || w.eave ? off : sky;
      else if (!b.owner && w.eave) out[k * 4 + 3] = lent;
    }
    return out;
  },
  /** display pool upload: bricks just baked, fading in, or whose faces a neighbor changed, one staged upload per frame, at most STAGE of them (the rest take turns, each fading by the seconds since its own last upload) */
  _uploads() {
    const now = performance.now() / 1000;
    const due = [...this.bricks.values()].filter(b => b.slot >= 0 && b.shown && (b.dirty || b.faded >= 0));
    if (!due.length) return;
    due.sort((a, b) => (+a.onGpu - +b.onGpu) || a.fadeAt - b.fadeAt);
    const list = due.slice(0, STAGE);
    for (const b of list) {
      if (b.faded >= 0) {
        const step = Math.max(0, now - b.fadeAt), k = 1 - Math.exp(-step / BLEND_S), a = b.shown, t = b.target;
        for (let i = 0; i < a.length; i++) a[i] += (t[i] - a[i]) * k;
        if ((b.faded += step) > 6 * BLEND_S) { a.set(t); b.faded = -1; }   // counted as arrived after 6 time constants: watching the difference itself never gets there (float32 steps stop short of the target)
      }
      b.fadeAt = now; b.dirty = false;
      if (!b.onGpu) { b.onGpu = true; this.indexDirty = true; }
    }
    /** @type {GIPool} */ (this.pool).upload(list.map(b => ({ slot: b.slot, sh: b.shown })));
  },
};
