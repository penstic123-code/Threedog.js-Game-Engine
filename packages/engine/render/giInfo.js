// What engine.gfx.gi reports (render/gi.js): the window check, describe().render.gi (volumes, pool, auto) and the covered boxes inspect gi reads. Mixed into Gi.prototype
// (gi.js), so `this` is the Gi.
import * as THREE from 'three/webgpu';
import { GIPool, slotPlace } from './giPool.js';
import { coveredProbeCounts } from './giClassify.js';
import { raysOwnIndirect } from './lit.js';
import { NP, SH, N, brickBox, Brick, brickCpuBytes, count } from './giBricks.js';
import { readProbeCell, readPointAt, probeIndex, shIndex, DEPTH_N, DEPTH_TILE } from './probeGridRead.tsl.js';
import { RELOCATE_MIN_FRONTFACE } from './probeVisibility.js';
import { decodeW } from './giCover.js';
import { coverShareAt } from './giCoverRead.js';
import { readLayer } from './backend.js';

/** the reader's class of a pool offset w, by name @param {number} w */
const layerName = w => { const d = decodeW(w); return d.inactive ? 'inactive' : d.covered ? 'covered' : d.lent ? 'eaveLent' : d.eave ? 'eave' : d.sky ? 'sky' : 'open'; };

export const giInfoMethods = {
  _cameraPosition() {
    const camera = this.e.camera;
    return camera.parent || !camera.matrixAutoUpdate || !camera.matrixWorldAutoUpdate ? camera.getWorldPosition(this._cameraWorld) : camera.position;
  },
  /** @internal the window's origin cell for the camera as it is now: the one rule _frame moves the window by and windowSync checks it against @param {GIPool} p */
  _windowOrigin(p, cam = this._cameraPosition()) {
    const B = p.brickSize, S = p.window.size, cell = a => Math.floor((cam.getComponent(a) - p.shift) / B) - Math.floor(S.getComponent(a) / 2);
    return new THREE.Vector3(cell(0), cell(1), cell(2));
  },
  /**
   * Whether the window (and with it the display index every lit pixel reads) is where the camera is now. The window only moves inside the frame hook, so a camera moved
   * since the last frame leaves it behind: a measurement taken then reads the old ring indices. applies = false when the window does not follow the camera at all (no
   * hook: GI never started or has wound down; the switch is off; no demand): nothing to wait for, and a check must not report "not synced" forever. @internal
   * @returns {{ applies: boolean, synced: boolean, why?: string }}
   */
  windowSync() {
    const p = this.pool;
    if (!this._hook || !p || !this.e.renderer || !this._row?.on.value() || (!this.list.length && !this.autoLive)) return { applies: false, synced: true };
    const want = this._windowOrigin(p), have = p.window.origin;
    if (want.equals(have)) return { applies: true, synced: true };
    return { applies: true, synced: false, why: `the GI window is at cell ${have.toArray()} but the camera is at cell ${want.toArray()}: the camera moved since the last frame, step a frame (engine.dev.step) before measuring` };
  },
  /** describe().render.gi.volumes @internal */
  info() { return this.list.map(v => v.info()); },
  /** describe().render.gi.pool: the brick pool (null before the first volume) @internal */
  poolInfo() {
    const p = this.pool;
    if (!p) return null;
    const all = [...this.bricks.values()], L = p.layout;
    return { spacing: p.spacing, brickSize: p.brickSize, capacity: L.capacity, ...(L.limitedBy ? { limitedBy: L.limitedBy } : {}), used: L.capacity - p.free.length,
      unsettled: all.filter(b => b.slot >= 0 && !b.failed && (!b.onGpu || b.dirty || b.faded >= 0 || (b.pending > 0 && b.bakes < this.passLimit) || b.refine > 0)).length,
      bricks: all.length, pending: all.filter(b => b.slot >= 0 && !b.onGpu && !b.failed).length, dropped: all.filter(b => b.slot < 0).length,
      window: { cells: p.window.size.toArray(), origin: p.window.origin.toArray().map(c => c * p.brickSize + p.shift) }, memoryMB: p.memoryMB,
      cpuMB: Math.round((p.cpuMB + brickCpuBytes(all) / 1048576) * 10) / 10, cover: { eaveFlips: all.reduce((n, b) => n + b.layers.eaveFlips, 0), overGuard: all.reduce((n, b) => n + b.layers.overGuard, 0), texels: p.cover.size, texelM: p.cover.texel, ready: !!p.cover.at, queued: p.cover.queue.length, lands: p.cover.stats.lands, lastMs: +p.cover.stats.lastMs.toFixed(2),
        requests: p.cover.stats.requests, merged: p.cover.stats.merged, redraws: p.cover.stats.redraws, passes: p.cover.stats.passes, drawMs: Math.round(p.cover.stats.drawMs), openQueued: p.cover.opens.length, openMs: Math.round(p.cover.stats.openMs),
        lastUploadKB: Math.round(p.cover.stats.lastUpload / 1024), relayered: p.cover.stats.relayered, buried: this.autoBuried, from: 'static casters above / below (render/heightField.js), ring window render/giCover.js' },
      auto: this._autoInfo(all), probes: { resident: all.filter(b => b.slot >= 0).length * NP, captured: all.reduce((n, b) => n + count(b.captured), 0) },
      // GI main-thread ms per frame: the frame hook plus visibility's work between frames; budgetedMs (cover passes, capture steps, visibility) is what the tier's budgetMs limits on average (giBake.js Pace)
      cpu: { ...this._pace.info(), budgetMs: this.tierInfo.budgetMs,
        activeBudgetMs: Number.isFinite(this._pace.budget) ? this._pace.budget : null, waitingForCredit: !!this._pace.waiting },
      ...(this._last ? { lastBatch: this._last } : {}) };
  },
  /** describe().render.gi.noPool: why auto placement runs without a pool (null when it has one or is not running) @internal @returns {string | null} */
  noPoolWhy() {
    return this.pool || !this.autoLive || this.list.length || this.off ? null
      : 'auto GI waits for the first static caster (a castShadow mesh, render/staticGeometry.js): with nothing to lay bricks under no brick pool is built (giLayout.js _needsPool)';
  },
  /** world boxes of the resident bricks whose first pass is baked (volume and auto-placed): inspect gi uses them to tell whether a pixel is covered @internal @returns {THREE.Box3[]} */
  covers() { return [...this.bricks.values()].filter(b => b.slot >= 0 && b.onGpu && !b.failed).map(b => brickBox(b)); },
  /** describe().render.gi.pool.auto: auto-placed bricks (with a slot), those whose first pass is baked, those waiting, those dropped because the pool is full (reason carries the pool size) @internal @param {Brick[]} all */
  _autoInfo(all) {
    const mine = all.filter(b => !b.owner), L = /** @type {GIPool} */ (this.pool).layout;
    return { on: this.autoLive, ...(this.autoOn && !this.autoLive ? { off: 'the renderer runs the ray path (render/lit.js raysOwnIndirect): it traces the bounce per pixel and reads no probes' } : {}), bricks: mine.length, candidates: this.autoCandidates, baked: mine.filter(b => b.onGpu).length, pending: mine.filter(b => !b.onGpu && !b.failed).length,
      coveredProbes: mine.reduce((n, b) => n + b.covered, 0), ...(this.excludes.length ? { excludes: this.excludes.length } : {}),
      ...(this.autoDropped ? { dropped: this.autoDropped, droppedWhy: `pool full (${L.capacity} bricks, ${/** @type {GIPool} */ (this.pool).memoryMB} MB): game volumes and nearby cells take priority, then covered probe count and distance; there the light is sky x the sky share` } : {}),
      from: 'probes under something that hides the sky (render/giCover.js coveredProbeCounts)' };
  },
  /** The GI light in the scene (inspect gi hides it for its baseline frame) @internal */
  lights() { return this.light ? [this.light] : []; },
  /**
   * What the GI reader uses at world points (a transect along a wall, the ground across a brick face): the same reading as the shader, on the CPU (readProbeCell, coverShareAt),
   * from what the shader sees: the display index cell, the pool's packed probe classes (_poolOffsets: sky and eaveLent substitutions included), the displayed SH and the
   * distance moments read back from the pool. Without a brick in the cell: the empty-cell fallback. irr is luminance of the indirect irradiance x the cell's display bounce,
   * keep the share left to three's environment light; light = irr + keep x E_env (the caller knows E_env). @internal
   * @param {{ pos: number[], normal: number[], view?: number[] }[]} points view = the camera position for the Chebyshev push (default the engine camera)
   */
  async readAt(points) {
    const p = /** @type {GIPool} */ (this.pool);
    if (!p) return null;
    const s0 = p.spacing, ring = p.cover, maps = ring.maps(), cam = this._cameraPosition().toArray(), sh = new THREE.SphericalHarmonics3(), v3 = new THREE.Vector3(), out = new THREE.Vector3();
    const lum = (/** @type {THREE.Vector3} */ c) => 0.2126 * Math.max(c.x, 0) + 0.7152 * Math.max(c.y, 0) + 0.0722 * Math.max(c.z, 0);
    const depth = new Map(), B = p.brickSize, half = THREE.DataUtils.fromHalfFloat;
    const rows = [];
    for (const { pos, normal: Nn, view = cam } of points) {
      const nl = Math.hypot(...Nn), Nrm = Nn.map(v => v / nl), V0 = view.map((v, a) => v - pos[a]), vl = Math.hypot(...V0) || 1, V = V0.map(v => v / vl);
      const R = readPointAt(pos, Nrm, RELOCATE_MIN_FRONTFACE * s0), P = pos.map((v, a) => v + (0.2 * Nrm[a] + 0.8 * V[a]) * 0.225 * s0);
      const on = !(this._row && !this._row.on.value());
      const cs = coverShareAt(maps, pos.map((v, a) => v + Nrm[a] * ring.texel), Nrm, ring.texel, [ring.x0, ring.z0]), dark = on ? (this.light?.dark ?? 0) : 0;
      const share = { ...cs, openSky: 1 - dark * (1 - cs.open) };   // giPoolNode.tsl.js: a sky probe reads as a cell without a brick
      const cell = R.map(v => Math.floor((v - p.shift) / B)), hit = this.cells.find(([x, y, z, b]) => x === cell[0] && y === cell[1] && z === cell[2] && b.slot >= 0 && !b.failed);
      const row = { pos, f: +share.f.toFixed(4), sky: +share.sky.toFixed(4), open: +share.open.toFixed(4), cell };
      // No brick shown in the cell (or gi.enabled=false): use the empty-cell fallback (L0 sky when disabled because light.dark = 0).
      if (!on || !hit || !hit[3].onGpu) { rows.push({ ...row, brick: hit ? { key: `${hit[3].lvl}:${hit[3].coord}`, slot: hit[3].slot, onGpu: !!hit[3].onGpu, ...(on ? {} : { enabled: false }) } : null, irr: 0, keep: +this._emptyKeep(share).toFixed(4) }); continue; }
      const b = hit[3], bounce = hit[4], pool = this._poolOffsets(b), shown = /** @type {Float32Array} */ (b.shown);
      if (!depth.has(b.slot)) {
        const at = slotPlace(p.layout, b.slot), dw = N * N * DEPTH_TILE, dh = N * DEPTH_TILE, d = await readLayer(this.e.renderer, p.depth, dw, dh, 0, at.bx * dw, at.by * dh);
        depth.set(b.slot, { d, dw, dh, ds: d.length / dh, dc: d.length / dh / dw });
      }
      const D = depth.get(b.slot);
      const tex = (/** @type {number} */ X, /** @type {number} */ Y, /** @type {number} */ c) => { const v = D.d[Math.min(D.dh - 1, Math.max(0, Y)) * D.ds + Math.min(D.dw - 1, Math.max(0, X)) * D.dc + c]; return D.d instanceof Uint16Array ? half(v) : v; };
      const bil = (/** @type {number} */ X, /** @type {number} */ Y) => { const x0 = Math.floor(X - 0.5), y0 = Math.floor(Y - 0.5), fx = X - 0.5 - x0, fy = Y - 0.5 - y0; return [0, 1].map(c => tex(x0, y0, c) * (1 - fx) * (1 - fy) + tex(x0 + 1, y0, c) * fx * (1 - fy) + tex(x0, y0 + 1, c) * (1 - fx) * fy + tex(x0 + 1, y0 + 1, c) * fx * fy); };
      const oct = (/** @type {number[]} */ v) => { const l = Math.abs(v[0]) + Math.abs(v[1]) + Math.abs(v[2]), ex = v[0] / l, ey = v[1] / l, sg = (/** @type {number} */ t) => t >= 0 ? 1 : -1; return v[2] / l < 0 ? [(1 - Math.abs(ey)) * sg(ex), (1 - Math.abs(ex)) * sg(ey)] : [ex, ey]; };
      // the shader's Chebyshev term (probeGridRead.tsl.js probeGridIrradiance) on the read-back moments
      const cheb = (/** @type {number[]} */ g, /** @type {any} */ _pp, /** @type {number[]} */ fromProbe, /** @type {number} */ d) => {
        const e = oct(fromProbe.map(v => v / Math.max(d, 1e-4))), m = bil((g[0] + g[1] * N) * DEPTH_TILE + 1 + (e[0] * 0.5 + 0.5) * DEPTH_N, g[2] * DEPTH_TILE + 1 + (e[1] * 0.5 + 0.5) * DEPTH_N);
        if (!(d > m[0])) return 1;
        const variance = Math.abs(m[0] * m[0] - m[1]), t = d - m[0], c = variance / (variance + t * t);
        return c * c * c;
      };
      const probe = (/** @type {number[]} */ g) => {
        const k = probeIndex(g[0], g[1], g[2]), w = decodeW(pool[k * 4 + 3]);
        return { at: [0, 1, 2].map(a => b.origin[a] + g[a] * b.s + b.offsets[k * 4 + a]), covered: w.covered, inactive: w.inactive, eave: w.eave, lent: w.lent, sky: w.sky,
          layer: layerName(pool[k * 4 + 3]), snapped: !!b.snapped?.[k], used: !!b.used?.[k], captured: !!b.captured?.[k],
          E: (/** @type {number[]} */ dir) => { sh.fromArray(shown, shIndex(g[0], g[1], g[2]) * SH); sh.getIrradianceAt(v3.set(dir[0], dir[1], dir[2]), out); return lum(out); } };
      };
      const r = readProbeCell({ origin: b.origin, s: b.s, probe, cheb }, R, P, pos, Nrm, Nrm, share), r4 = (/** @type {number} */ x) => +x.toFixed(4);
      rows.push({ ...row, brick: { key: `${b.lvl}:${b.coord}`, slot: b.slot, lvl: b.lvl, onGpu: b.onGpu, pending: b.pending, bakes: b.bakes, refine: b.refine, faded: +b.faded.toFixed(2), owner: b.owner?.name ?? null },
        irr: r4(r.irr * bounce), keep: r4(r.keep), c0: r4(r.c0), c1: r4(r.c1), ce: r4(r.ce), E0: r4(r.E0), E1: r4(r.E1), Ee: r4(r.Ee), alpha: r.alpha.map(r4),
        probes: r.probes.map(q => ({ g: q.g, at: q.at.map(r4), layer: q.layer, snapped: q.snapped, used: q.used, captured: q.captured, skipped: q.skipped, tri: r4(q.tri), see: r4(q.r ?? 0), w: r4(q.w ?? 0), E: q.skipped || q.sky ? null : r4(q.e) })) });
    }
    return rows;
  },
  /** the empty-cell fallback of giPoolNode.tsl.js on the CPU @internal @param {{ f: number, sky: number, open: number }} share */
  _emptyKeep(share) {
    const on = !(this._row && !this._row.on.value());
    const dark = on ? (this.light?.dark ?? 0) : 0;
    return 1 - dark * (1 - (share.f * share.sky + (1 - share.f) * share.open));
  },
};
