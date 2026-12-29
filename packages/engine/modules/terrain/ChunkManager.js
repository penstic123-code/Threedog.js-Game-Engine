// Terrain data part: chunk streaming. Chunks around the engine.stream sources (player, camera focus, teleport destination...) are generated on
// engine.threads workers, kept while near a source, released when far from all.
// LOD is split by ring from the nearest source: the chunk a source stands in plus the one ring around it is ring 1, and so on.
// Mesh detail follows how far the chunk looks from the render cameras (viewDistance, the engine's one distance-LOD measure, core/assets/assetLod.js):
// within fullCells grid cells a chunk is full resolution, and the resolution halves each time the distance doubles past that (lod 1, 2, ... down to one
// cell per chunk), with 10% hysteresis on the way back. Why: with one resolution everywhere the triangle count grows with the square of the view
// distance (3 km was 3.8 million). The stream sources' rings only say what is loaded, not how fine. A chunk is built at its lod and built again by the
// worker when the distance asks for another (remesh, queued with the new chunks nearest first); skirts under its border (terrainSkirt.js) hide the
// step to a neighbor of another lod. Two kinds of chunk stay full whatever the distance: those physics reads (within rigid's terrainRing of a physics
// source) and those with an edit near them (c.edited), so collision and edits only ever see the full grid.
// Visuals and gameplay take effect separately: a generated chunk is handed to the looks at once; collision (forEachCollider, chunkCollision) only takes
// effect at the tick set by engine._commits (c.solid), and is generated on the main thread on the spot if not done by then -- machine speed never
// changes whether the player bumps into a tree (see core/threads/Commits.js).
// Data only: this file makes no mesh and touches no material. Each generated chunk keeps its arrays in c.data (pos, nor, col, uv, tex, top...),
// collision and queries read them, and draw parts subscribe with watch({ add, change, remove, show }) (terrain/draw.js is the engine's own).
// Vegetation plugs in as the chunk planter (its data part sets terrain.plants): this file never reads engine.vegetation.
import * as THREE from 'three/webgpu';
import { createTerrain } from './terrainGen.js';
import { chunkHandler } from './chunkJob.js';
import { TerrainEdits } from './terrainEdit.js';
import { DRAW_KEYS } from './terrainDefaults.js';
import { ChunkStream, bookCollision, colliderLag, defineChunkSettings, syncChunkLevel, watchChunkView } from '../../core/stream/chunkStream.js';
import { chunkQueries } from './chunkQueries.js';
import { reportError } from '../../core/base/errors.js';
import { codedError } from '../../core/base/errorHints.js';
import { viewSet, nearestView } from '../../core/assets/assetLod.js';

/** Planter stand-in while no vegetation is installed (the vegetation data part replaces it) */
const NO_VEG = {
  baseNames: () => [], nearNames: () => [], list: () => [], get: _name => null,
  mount(_chunk, _name, _data, _held = false) {}, unmount(_chunk, _name) {}, release(_chunk, _name) {}, drop(_chunk) {},
};
// A failed ground job is sent again up to this many times in all (a worker that crashed or ran out of memory usually passes next time); then the
// chunk is marked failed and reported. Before, it sat in 'pending' for ever and the loading screen waited without a word.
const MAX_TRIES = 3;
const HYSTERESIS = 0.1;   // share of a lod's distance: a chunk comes back to the finer lod only 10% inside the line (as hlod)
const _mid = new THREE.Vector3();
/** Grid cells from a source drawn at full resolution, per 'gfx.terrain' level (precision only: every level runs the same halving, the far rings start later) */
export const FULL_CELLS = { low: 32, medium: 48, high: 64 };

export class ChunkManager {
  constructor(engine, terrainCfg, ctx) {
    this.engine = engine;
    this.generator = createTerrain(terrainCfg);          // main-thread copy: height queries for the character and camera
    this.chunks = new Map();
    /** @internal view distance (m), the rings of chunks it needs, and vegetation density: the module sets distance and density at install (terrain/index.js holds the defaults) */ this._viewDistance = 0; this._viewChunks = 0; this._density = 0;
    // Worker back-pressure (jobs in flight at once), not a frame budget: what the main thread spends per frame is engine.jobs' (core/stream/chunkStream.js steps)
    this.maxInFlight = 4;
    this.inFlight = 0;
    this.ready = [];                              // worker results not yet taken (each is one engine.jobs step: _arrive; _forceReady may take one first)
    this._takeMs = 0;                             // ms spent taking results since the last update (stats.applyMs smooths it per frame)
    this._want = [];                              // chunks not yet dispatched (nearest first)
    this.gen = 0;
    this._bookDue = false;                        // book the near-only collider tickets in the next update (_bookNear)
    this._rid = 0;                                // remesh request counter: an answer to an older request is dropped
    this._cid = 0;                                // chunk identity counter: a chunk released and made again at the same coordinate is another chunk
    this.vgen = 0;                                // +1 on a density or species change: plants placed before it are asked again
    this.stats = { builtThisFrame: 0, applyMs: 0, queued: 0, failed: 0 };
    /** @internal the draw parts drawing these chunks (watch()) */ this.views = new Set();
    /** @internal the vegetation data part, or NO_VEG */ this.plants = NO_VEG;
    /** @internal the engine's terrain drawing (draw.js), null when a game's picture holds the slot */ this.drawPart = null;
    this.lowest = 0;                              // lowest island point loaded (default voidY)
    /** @internal grid cells (in viewDistance metres / cell size) drawn at full resolution (the drawing half sets it from 'gfx.terrain'; FULL_CELLS) */ this._fullCells = FULL_CELLS.high;
    /** @internal this frame's render cameras (assetLod viewSet, worked out once per frame in update) */ this._eyes = [];
    /** @internal chunk coordinates of the physics stream sources, pairs (set in update) */ this._phys = [];
    // which chunks the sources need, ring, culling: shared with vegetation's own-ground chunks (core/stream/chunkStream.js)
    this._stream = new ChunkStream(this, { show: (c, v) => this._emit('show', c, v), level: (c, ring) => this._setLevel(c, ring), detail: c => this._detail(c),
      count: c => { let n = 0; for (const k in c.plants) n += c.plants[k].n; return n; } });

    // one lane of chunk workers (engine.threads); with threads: false or no Worker the same handler runs on the main thread, and a crashed worker
    // falls back to it
    this.lane = engine.threads.lane({ name: 'chunks', create: () => new Worker(new URL('./chunkWorker.js', import.meta.url), { type: 'module' }), local: chunkHandler });
    this.lane.broadcast({ type: 'init', terrain: terrainCfg, species: {} }, 'init');
    this._genCfg = null; this._cfg = terrainCfg;
    /** @internal edit records (saved with the save) */ this.edits = new TerrainEdits(engine, this, ctx);
  }

  get chunkSize() { return this.generator.CHUNK; }
  /**
   * Below it the player or a moving body fell out of the world (terrain:void): shape.voidY, else 50 m under the lowest island
   * chunk loaded (at most -50); -Infinity without a shape
   * @example engine.events.on('terrain:void', ({ who }) => { if (who === engine.players.local.character) engine.players.local.character.placeAt(home); });
   */
  get voidY() { return this.generator.shape ? this.generator.shape.voidY ?? Math.min(0, this.lowest) - 50 : -Infinity; }
  /** Grid spacing (meters): edits snap to it, and paint colors whole cells of this size. Set by chunkSize / resolution */
  get cellSize() { return this.generator.CELL; }
  /**
   * Change the ground: dig, raise, flatten, or paint the ground type. Call it from an op or a fixed step (it is saved gameplay state).
   * Heights snap to grid points and paint to cells (cellSize); the nearest one is taken when the shape is smaller than a cell.
   * engine.ground.height / slope / groundType, collision, paths and vegetation (what grew there is removed) follow at once; it is saved,
   * and a chunk unloaded and generated again comes back edited. Paint colors come from biomeColors[type] (gray when the game gave none).
   * @param {import('three/webgpu').Vector3 | {x:number,z:number} | number[]} position
   * @param {{ radius?: number, shape?: 'circle' | 'square', raise?: number, lower?: number, flatten?: number, paint?: string | null }} opts
   *   radius meters (default half a cell); one of raise / lower (meters) / flatten (target height); paint a type name, null gives back the generated type
   * @returns {{ heights: number, cells: number }} how many grid points and cells changed (0 and 0 off a shape outline)
   * @example
   * engine.ops.define('farm.till', { args: { at: 'position' },
   *   run(e, a) { e.terrain.edit(a.at, { shape: 'square', radius: e.terrain.cellSize / 2, paint: 'tilled' }); } });
   * engine.terrain.edit(pos, { radius: 3, lower: 1.5 });              // dig a pit
   * engine.terrain.edit(pos, { shape: 'square', radius: 6, flatten: engine.ground.height(pos) });   // level a foundation
   */
  edit(position, opts) { return this.edits.edit(position, opts); }

  /**
   * Hand the terrain its planter (the vegetation data part calls this): it is told when chunks mount, unmount and drop. Returns a handle;
   * remove() puts the empty planter back if this one is still set.
   * @param {object} planter
   * @returns {{ remove(): void }}
   * @internal
   */
  setPlanter(planter) {
    this.plants = planter;
    const registration = this._planterRegistration = {};
    return { remove: () => {
      if (this._planterRegistration !== registration) return;
      this._planterRegistration = null;
      this.plants = NO_VEG;
      // everything it put into the terrain goes with it: the rules in the workers, the jobs in flight (a newer vgen sends their results back), the colliders' tickets
      this.vgen++;
      for (const sp of planter.list()) this.lane.broadcast({ type: 'species', name: sp.name, rule: null }, 'species:' + sp.name);
      for (const c of this.chunks.values()) {
        c.regrow = null; c.detailDone.clear();
        for (const n of [...c.near.keys()]) this._cancelNear(c, n);
      }
    } };
  }

  /**
   * Draw these chunks. Hooks: add(c) (generated: c.data holds the arrays pos / nor / col / uv / tex, c.cx / c.cz the chunk, c.lod its mesh detail: 0 full,
   * k = resolution / 2^k far from the render cameras; the skirts that hide the step to a neighbor of another lod are in the arrays from c.data.skirt on),
   * change(c) (an edit rewrote c.data, or the chunk was built again at another lod or skirt depth; the vertex count can differ), remove(c) (released), show(c, visible) (in the camera view or not). Chunks already loaded are added at
   * once. This is how a draw part that replaces 'terrain-draw' draws the ground. Returns { remove() } (ctx.track it).
   * @example ctx.track(engine.terrain.watch({ add(c) { draw(c) }, remove(c) { undraw(c) } }))
   * @param {{ add?: (c: any) => void, change?: (c: any) => void, remove?: (c: any) => void, show?: (c: any, visible: boolean) => void }} v
   * @returns {{ remove(): void }}
   */
  watch(v) {
    return watchChunkView(this.views, v, () => {
      for (const c of this.chunks.values()) if (c.state === 'ready') v.add?.(c);
    }, () => {
      for (const c of this.chunks.values()) if (c.state === 'ready') v.remove?.(c);
    });
  }
  /** @internal tell every view */
  _emit(k, c, a) { for (const v of this.views) v[k]?.(c, a); }

  /**
   * @internal vegetation plumbing: a species was added or defined again. Only its plants are placed again on the loaded chunks; the ground,
   * its collision and the other species stay (before, the whole terrain was dropped: about 1 s with no ground collision and no trees)
   */
  registerSpecies(name, rule = undefined) {
    // A density image only changes the main-thread filter in mount(). In-flight placements can still be used.
    if (rule !== undefined) {
      this.lane.broadcast({ type: 'species', name, rule }, 'species:' + name);
      this.vgen++;
    }
    if (rule !== null && this.plants.get(name)?.nearOnly) { this._regrowNear([name]); return; }
    // Removed or promoted from near-only to base: its old ticket cannot apply to the new definition.
    const names = [name];
    for (const c of this.chunks.values()) {
      this._cancelNear(c, name); c.detailDone.delete(name);
      if (rule === null) this._forgetBase(c, name);
      else if (c.state === 'ready') this._queuePlants(c, names);
    }
  }
  /**
   * What engine.gen needs to treat this ground as an input: cfg rebuilds the same ground in another thread (createTerrain(cfg); the game's height / groundType
   * functions are in it as source text, a loaded height map as its pixels; picture keys left out, a recolor changes no generated thing), and the edits on the grid
   * points under the box x0..x1, z0..z1 (meters; null box = every edit), in the form the chunk workers get them. The same cfg object comes back until the config is replaced.
   * @param {{ x0: number, z0: number, x1: number, z1: number } | null} box
   * @returns {{ cfg: object, edits: { h: number[], t: any[] } | null }}
   * @example const { cfg, edits } = engine.terrain.genInput({ x0: 0, z0: 0, x1: 64, z1: 64 });
   */
  genInput(box) {
    this._genCfg ??= Object.fromEntries(Object.entries(this._cfg).filter(([k]) => !DRAW_KEYS.includes(k)));
    const C = this.generator.CELL;
    const edits = box ? this.edits.inGrid(Math.floor(box.x0 / C), Math.floor(box.z0 / C), Math.ceil(box.x1 / C), Math.ceil(box.z1 / C)) : this.edits.h.size || this.edits.t.size ? this.edits.save() : null;
    return { cfg: this._genCfg, edits, make: createTerrain };
  }
  /** Replace the terrain config in every worker (height map loaded, recolor); species is the full rule table */
  reinit(terrainCfg, species) {
    this.generator = createTerrain(terrainCfg);
    this._cfg = terrainCfg; this._genCfg = null;
    this.edits.attach();
    this.lane.broadcast({ type: 'init', terrain: terrainCfg, species }, 'init');
    this.rebuild();
  }

  // dispatch the next task as soon as a result returns: a worker need not wait for the next frame to get work (a frame can be very long while loading)
  _send(job) {
    this.inFlight++;
    const t0 = performance.now();   // measure
    this.lane.run(job).then(r => { this.inFlight--; this.engine.dev?.budget.cost.transit(t0, r); this._arrive(r); this._pump(); },
      err => { this.inFlight--; this._failed(job, err); this._pump(); });
  }
  // A job that threw or whose worker died. Its slot is freed here (otherwise maxInFlight failures stop streaming for good). A ground job is
  // queued again until MAX_TRIES; after that the chunk is 'failed', counted in describe().perf.chunks.failed, emitted as terrain:chunkFailed and
  // reported with the chunk and the cause. A plants-only job marks its species done so the LOD pass does not ask again every ring change.
  _failed(job, err) {
    const key = job.cx + ',' + job.cz, c = this.chunks.get(key);
    if (!c || job.gen !== this.gen || job.cid !== c.id) return;   // gen: the table; cid: this chunk, not an older one at the same coordinate
    // a remesh keeps the mesh it has and is not asked again for the same detail (a rule that throws would throw every frame); another detail asks again
    if (job.remesh) {
      if (c.remesh?.id === job.remesh) { c.remesh = null; c.remeshFailed = job.lod + ':' + job.skirt; }
      reportError(this.engine, err, 'terrain chunk remesh', { soft: true });   // soft: only the look waits (the old mesh stays), play goes on
      return;
    }
    if (!job.terrain) {
      if (!this._finishPlants(c, job, true)) return;   // a replaced rule or edit owns its own tickets
      reportError(this.engine, err, 'terrain chunk worker job');   // one key: a broken rule fails every chunk, report it once
      return;
    }
    if (c.state !== 'pending') return;
    c.tries = (c.tries ?? 0) + 1;
    if (c.tries < MAX_TRIES) { c.state = 'queued'; this._want.unshift(c); return; }
    c.state = 'failed'; this.stats.failed++;
    this.engine.events.emit('terrain:chunkFailed', { cx: c.cx, cz: c.cz, error: err });
    reportError(this.engine, codedError('terrain-chunk-failed', `terrain chunk ${key} failed ${c.tries} times and stays empty (no ground, no collision there): `
      + `${err?.message ?? err}. Usually the game's height / groundType / placement rule throws at that spot; engine.terrain.retry() sends failed chunks again`),
    'terrain chunk ' + key);
  }
  /** Send failed chunks (terrain:chunkFailed) again, e.g. after fixing what their rule reads. Returns how many were queued */
  retry() {
    let n = 0;
    for (const c of this.chunks.values()) if (c.state === 'failed') { c.state = 'queued'; c.tries = 0; this._want.unshift(c); n++; }
    this.stats.failed -= n;
    return n;
  }

  /** @internal chunk size in meters */
  get chunkMeters() { return this.generator.CHUNK; }
  /** @internal how far the loaded rings of chunks reach from a source (m): at least the view distance, up to the chunk after it */
  get loadedRange() { return this._viewChunks * this.generator.CHUNK; }
  /** The view distance the signal uViewDistance gets with terrain({ viewFog: true }) (meters), else null; never scene.fog itself */
  get viewFogFar() { return this.viewFog ? this._viewDistance : null; }
  // One queued or running placement per chunk. Only unfinished base species hold readyAt. Near-only names are picked from the current ring at dispatch.
  _queuePlants(c, base) {
    if (base) for (const name of base) (c.regrow ??= new Set()).add(name);
    if (c.grow) return;
    c.grow = 'queued';
    if (!c.remesh || c.remesh.sent) { this._want.push(c); this._wantSorted = false; }
  }
  _forgetBase(c, name) {
    if (c.regrow?.delete(name) && !c.regrow.size) c.regrow = null;
  }
  _sendPlants(c) {
    const ring = this._ring(c);
    const names = c.regrow ? [...c.regrow] : this.plants.list()
      .filter(s => s.nearOnly && ring <= s.maxRing && !c.plants[s.name] && !c.detailDone.has(s.name)).map(s => s.name);
    if (!names.length) { c.grow = null; return; }
    c.grow = 'pending';
    this._send({ ...this._job(c, false, names), regrow: !!c.regrow });
  }
  _finishPlants(c, r, failed = false) {
    c.grow = null; c.level = -1;   // let the next ring pass pick any near detail still needed
    const current = r.vgen === this.vgen && r.ev === this.edits.version(c.key);
    if (current) for (const name of failed ? r.species : Object.keys(r.veg)) {
      if (r.regrow) this._forgetBase(c, name);
      else { c.detailDone.add(name); if (failed) this._cancelNear(c, name); }
    }
    if (c.regrow) this._queuePlants(c);   // stale results do not settle a newer request
    return current;
  }
  // near-only species: dropped here, and the LOD pass places them again on the chunks within their ring (never on the far ones _regrow would reach)
  _regrowNear(names) {
    for (const c of this.chunks.values()) { for (const n of names) { this._forgetBase(c, n); this._unplantNear(c, n); } c.level = -1; }
    this._bookDue = true;
  }

  rebuild() {
    this._stream.drop();
    this.ready = [];
    this.gen++;
  }

  /** Ring of a chunk from the nearest stream source; a 'simple' source counts as the outer ring (far picture, no near detail) */
  _ring(c) { return this._stream.ring(c); }

  /**
   * @internal The lod the distance alone asks for (no edit, no physics): 0 within fullCells cells, then one more halving per doubling of the distance.
   * Coming back to a finer lod needs the distance 10% under the line (HYSTERESIS, as hlod and assets.lod), so a camera resting on it does not rebuild
   * the chunk every frame. Measured from the chunk's center (its sphere once built, its middle on the ground before), the nearest render camera.
   */
  _farLod(c) {
    const G = this.generator, F = this._fullCells * G.CELL, at = (d) => (d <= F ? 0 : Math.min(G.maxLod, Math.floor(Math.log2(d / F)) + 1));
    // not built yet: its middle on the ground (a camera high above must not pull an unbuilt far chunk near)
    let p;
    if (c.sphere) p = c.sphere.center;
    else {
      const x = (c.cx + 0.5) * G.CHUNK, z = (c.cz + 0.5) * G.CHUNK, h = G.surface(x, z);
      p = _mid.set(x, h === -Infinity ? G.waterLevel : h, z);
    }
    const d = nearestView(this._eyes, p).vd;
    if (d === Infinity) return 0;   // no camera yet
    const now = c.farLod, want = at(d);
    if (now < 0 || want >= now) return want;
    return Math.min(now, at(d / (1 - HYSTERESIS)));
  }
  /**
   * @internal Whether physics reads this chunk: within rigid's terrainRing (+ `extra` rings) of a physics stream source (its collision is the chunk's own
   * mesh, so that must be full). The drawing asks with one ring more (_lodFor), so the full mesh is normally in before physics asks (chunkCollision, which
   * asks for the ring itself and makes the chunk full on the spot if the worker was late)
   */
  _physical(c, extra = 0) {
    const R = this.engine.rigid?.terrainRing, P = this._phys;
    if (R == null) return false;
    for (let i = 0; i < P.length; i += 2) if (Math.max(Math.abs(c.cx - P[i]), Math.abs(c.cz - P[i + 1])) <= R + extra) return true;
    return false;
  }
  /**
   * @internal A ready chunk physics reads but that is still coarse (the remesh to full is on its way, or not even sent): build the full mesh here, with the
   * same code as the worker, and take it in. Why: whether a body lands on this ground must not depend on how fast the worker answered, and the answer a tick
   * earlier or later would be the same. The remesh still in flight is cancelled (c.remesh = null: its answer is dropped).
   */
  _makeFull(c) {
    const t = this.generator.buildChunk(c.cx, c.cz, null, 0, Math.max(0, c.farLod));
    c.remesh = null;
    this._adopt(c, t); this._emit('change', c);
    c.colToken = {};
  }
  /** @internal The lod a chunk is built at: 0 when physics reads it or an edit is near it, else what the distance asks (c.farLod, refreshed by _detail) */
  _lodFor(c) {
    // a chunk not built yet takes its distance's lod before its first build, so a far chunk is made coarse at once, not full and then again coarse (_detail only sees ready chunks)
    if (c.farLod < 0 && this._eyes.length) c.farLod = this._farLod(c);
    return c.edited || this._physical(c, 1) ? 0 : Math.max(0, c.farLod);
  }
  /** @internal how far full-resolution chunks reach, in grid cells (FULL_CELLS); every chunk's lod follows on the next frame */
  setFullCells(n) { this._fullCells = n; }

  /**
   * @internal Per frame for each ready chunk (ChunkStream.cull): its lod and its skirts' lod (the coarser of its own and the distance's, so a full chunk
   * among coarse ones hangs skirts deep enough for them). A change queues a remesh; asking again for what the chunk already holds cancels one in flight
   * (its answer is then dropped), and a remesh that failed is not asked again for the same detail.
   */
  _detail(c) {
    c.farLod = this._farLod(c);
    const lod = this._lodFor(c), skirt = Math.max(lod, c.farLod);
    if (lod === c.lod && skirt === c.skirt) { c.remesh = null; return; }
    const r = c.remesh;
    if ((r && r.lod === lod && r.skirt === skirt) || c.remeshFailed === lod + ':' + skirt) return;
    const queued = (r && !r.sent) || c.grow === 'queued';   // already waiting in _want: only the target changes
    c.remesh = { lod, skirt, id: ++this._rid, sent: false };
    if (!queued) this._want.push(c);
    this._wantSorted = false;
  }

  /**
   * Build a queued chunk entry and register the tick when its collision takes effect. Registered when the chunk is first needed (decided by stream
   * source positions), not when actually sent to the worker (which depends on how busy the worker is) -- so the effect time depends on gameplay only.
   * Ring 1, which the loading screen waits for, takes effect the moment play starts (lag 0); farther rings get more worker time
   */
  _queue(cx, cz, key) {
    const c = {
      cx, cz, key, id: ++this._cid, near: new Map(), state: 'queued', data: null, lod: 0, skirt: 0, farLod: -1, remesh: null, remeshFailed: null,
      edited: !!this.edits.forChunk(cx, cz),   // an edit near it keeps it full; kept up to date by TerrainEdits._touch
      plants: {}, colliders: {}, inView: true, grow: null,
      detailDone: new Set(), level: -1, sphere: null, solid: false, gen: this.gen, regrow: null,
    };
    this.chunks.set(key, c);
    this._bookGround(c);
    return c;
  }
  _bookGround(c, lag) {
    bookCollision(this, c, this._ring(c), {
      lag,
      apply: () => {
        if (c.state !== 'ready') { c.ticket = null; return; }   // failed before the due tick
        c.solid = true; c.colToken = {};
      },
      fallback: () => {
        try { return this._forceReady(c); }
        catch (err) {
          c.ticket = null;   // Commits already consumed the ticket, even if a draw hook threw after the ground arrived
          if (c.state === 'ready') this._groundReady(c);
          throw err;
        }
      },
    });
  }
  _groundReady(c) {
    if (!c.ticket && this.chunks.get(c.key) === c && c.gen === this.gen) this._bookGround(c, 1);   // missed deadline: next fixed step
    c.ticket?.resolve(true);
  }
  /**
   * Dispatch tasks from the queue until maxInFlight are running; while the loading screen is up send all of them (a main-thread frame is long,
   * waiting for replies would idle the worker)
   */
  _pump() {
    if (!this._want.length) return;
    if (!this._wantSorted) { this._stream.order(this._want); this._wantSorted = true; }   // remeshes added since the last plan take their place by distance
    const species = this.plants.baseNames(), max = this.engine.ready ? Math.max(this.maxInFlight, 2 * this.lane.size) : Infinity;
    while (this.inFlight < max && this._want.length) {
      const c = this._want.shift();
      if (this.chunks.get(c.key) !== c) continue;   // released
      if (c.state === 'ready') {
        const r = c.remesh;
        if (r && !r.sent) {
          r.sent = true; this._send({ ...this._job(c, true, [], r.lod, r.skirt), remesh: r.id });
          if (c.grow === 'queued') this._want.push(c);
        } else if (c.grow === 'queued') this._sendPlants(c);
        continue;
      }
      if (c.state !== 'queued') continue;   // already generated on the spot
      c.state = 'pending';
      const lod = this._lodFor(c);
      this._send(this._job(c, true, species, lod, Math.max(lod, c.farLod)));
    }
  }

  /**
   * sources: engine.stream.sources() (every stream source; a source radius caps the view distance); camera: the one the frustum culls for;
   * views: every render camera (engine.cameras.renderCameras(), split screen), whose nearest distance picks each chunk's lod
   */
  update(sources, camera, views = [camera]) {
    // the cameras' lens factors once per frame, and where the physics sources stand (the chunks physics reads stay full)
    viewSet(views, this._eyes);
    const P = this._phys, CH = this.generator.CHUNK; P.length = 0;
    for (const s of sources) if (s.physics) P.push(Math.floor(s.x / CH), Math.floor(s.z / CH));
    if (this._stream.follow(sources, this.generator.CHUNK, this._viewChunks)) this._bookDue = true;   // queue what a source needs, release what is far from all
    if (this._bookDue) { this._bookDue = false; this._bookNear(); }

    // 2. worker results are taken in engine.jobs steps (_arrive), inside the one frame budget every loader shares; here only the per-frame stats roll over
    // (the jobs of the frame before ran after this hook, so they describe the last frame)
    this.stats.applyMs += (this._takeMs - this.stats.applyMs) * 0.1; this._takeMs = 0; this.stats.builtThisFrame = 0;

    // 3. LOD + frustum (the draw parts get show(c, visible) when it changes)
    const { visible, instances } = this._stream.cull(camera);
    this.stats.visible = visible; this.stats.loaded = this.chunks.size; this.stats.instances = instances;
    // 4. send work: after the lod pass, so a remesh it asked for leaves this frame with the new chunks, nearest first
    this._pump();
    this.stats.queued = this._want.length;
  }

  /**
   * A worker result came back: it waits in this.ready (where _forceReady can take it on the spot when the chunk's collision is due) and is taken in an
   * engine.jobs step at the chunk's place in the near-to-far order (ChunkStream.step). A result taken or dropped before its step (forced, rebuild) is no
   * longer in this.ready, and the step does nothing.
   */
  _arrive(r) {
    const c = this.chunks.get(r.cx + ',' + r.cz);
    if (!c || r.gen !== this.gen || r.cid !== c.id) return;   // released or rebuilt meanwhile: nothing to take
    this.ready.push(r);
    this._stream.step(c, () => {
      const i = this.ready.indexOf(r);
      if (i < 0) return;
      this.ready.splice(i, 1);
      const t0 = performance.now();   // measure: chunkApplyMs
      try { this._take(r); } finally { this._takeMs += performance.now() - t0; }   // measure
    }, 'terrain chunk result');
  }

  /** One worker result: a chunk's ground (then its plants, asked again when placed with an old density or species list), or plants for a loaded chunk */
  _take(r) {
    const c = this.chunks.get(r.cx + ',' + r.cz);
    if (!c || r.gen !== this.gen || r.cid !== c.id) return;
    if (r.remesh) {   // the same chunk at another lod: only the mesh changes (plants and tickets stay)
      if (c.remesh?.id !== r.remesh) return;   // asked again since (or cancelled): a newer answer is coming, or none is wanted
      c.remesh = null;
      if (c.state !== 'ready' || r.ev !== this.edits.version(c.key)) return;   // edited meanwhile: the edit rebuilt it; the next frame asks again if needed
      this._adopt(c, r.terrain); this._emit('change', c);
      c.colToken = {};   // a chunk physics starts reading had no collision while coarse (chunkCollision): its full mesh is in now
      return;
    }
    if (r.terrain) {
      if (c.state === 'ready') return;
      if (r.ev !== this.edits.version(c.key)) { c.state = 'queued'; this._want.unshift(c); return; }
      this._applyTerrain(c, r.terrain);
    } else if (c.state !== 'ready' || !this._finishPlants(c, r)) return;
    this.stats.builtThisFrame++;
    if (r.vgen !== this.vgen) {   // placed with an old density or species list: keep the ground, ask for the plants again
      const names = this.plants.baseNames();
      if (names.length) this._queuePlants(c, names);
    } else {
      for (const name in r.veg) this._mountPlants(c, name, r.veg[name]);
    }
    c.level = -1;
  }

  _job(c, terrain, species, lod = 0, skirt = lod) {
    const ev = this.edits.version(c.key), edits = this.edits.forChunk(c.cx, c.cz);
    return { type: 'job', cx: c.cx, cz: c.cz, terrain, species, lod, skirt, density: this.density, gen: this.gen, cid: c.id, vgen: this.vgen, ev, edits };
  }

  // a generated chunk: keep its arrays and bounds, tell the draw parts
  _applyTerrain(c, t) {
    c.sphere = new THREE.Sphere();
    this._adopt(c, t);
    c.state = 'ready';
    this._groundReady(c);
    this._emit('add', c);
  }
  /** @internal the arrays a chunk now holds, freshly generated or rebuilt by an edit */
  _adopt(c, t) {
    c.data = t; c.lod = t.lod; c.skirt = t.skirtLod;
    if (t.top != null) this.lowest = Math.min(this.lowest, t.minH);   // island: the lowest point loaded sets the default voidY
    c.sphere.center.set(t.sphere[0], t.sphere[1], t.sphere[2]); c.sphere.radius = t.sphere[3];
  }

  // due but not ready: if the worker result already arrived take it now, else generate on the main thread (same code, same result).
  // A failed chunk is not tried here (it was reported; the main thread would throw the same error at every commit)
  _forceReady(c) {
    if (c.state === 'ready' || c.state === 'failed') return true;
    const i = this.ready.findIndex(r => r.terrain && r.cx === c.cx && r.cz === c.cz && r.gen === c.gen && r.cid === c.id && r.ev === this.edits.version(c.key));
    let r = i >= 0 ? this.ready.splice(i, 1)[0] : null;
    if (!r || r.vgen !== this.vgen) {
      const lod = this._lodFor(c);
      r = { terrain: r?.terrain ?? this.generator.buildChunk(c.cx, c.cz, null, lod, Math.max(lod, c.farLod)), veg: {} };
      for (const name of this.plants.baseNames()) r.veg[name] = this.generator.place(c.cx, c.cz, this.plants.get(name).rule, this.density);
    }
    this._applyTerrain(c, r.terrain);
    for (const name in r.veg) this.plants.mount(c, name, r.veg[name]);
    c.level = -1;
    return true;
  }

  // near-only species are placed when a chunk comes within their ring and dropped past it; the vegetation drawing picks its own LOD (plants.ring)
  _setLevel(c, ring) {
    const P = this.plants;
    syncChunkLevel(c, ring, P.list(), sp => {
      // detailDone: this species was already placed here and came back empty; without it the empty result would reset the level and re-ask forever
      if (!c.detailDone.has(sp.name)) this._queuePlants(c);
    }, sp => this._unplantNear(c, sp.name), (ch, r) => P.ring?.(ch, r));
  }
  // A near-only species with a collider is gameplay (it blocks), so its colliders take effect on a tick booked from where the sources stand, not when the
  // worker answers: a fast and a slow machine block the same spot at the same step. The fallback places it on the main thread when due (the same
  // code as the worker), as the chunk's own collision does (_forceReady). Booked for every chunk, ready or not, in the frame a source changes chunk
  // (the stream planned: _bookDue), a species changes or a record is withdrawn; the chunk's own ticket (same lag, booked earlier) is due first
  _bookNear() {
    for (const sp of this.plants.list()) if (sp.nearOnly && sp.rule.collider) for (const c of this.chunks.values()) this._book(c, sp);
  }
  /** @internal book one chunk's near-only collider ticket if its ring wants the species and none is booked */
  _book(c, sp) {
    const name = sp.name, ring = this._ring(c);
    if (c.state === 'failed' || ring > sp.maxRing || c.near.has(name) || c.detailDone.has(name)) return;
    const e = { mounted: false, done: false, ticket: null };
    c.near.set(name, e);
    this._bookPlant(c, sp, e, colliderLag(this, ring));
  }
  _bookPlant(c, sp, e, lag) {
    const name = sp.name, valid = () => this.chunks.get(c.key) === c && c.near.get(name) === e;
    e.ticket = this.engine._commits.request({
      lag, valid,
      apply: r => {
        try {
          if (c.ticket) this._forceReady(c);   // a source came closer after the chunk was booked: its ground first
          if (c.state !== 'ready' || !valid()) return;
          if (e.mounted) this.plants.release(c, name); else this.plants.mount(c, name, r);
          e.done = true;
        } finally { if (!e.done) e.ticket = null; }
      },
      fallback: () => {
        try { return this.generator.place(c.cx, c.cz, sp.rule, this.density); }
        catch (err) { e.ticket = null; throw err; }
      },
    });
  }
  /** @internal the one way plants of a chunk are mounted (job result, terrain edit): a near-only collider species waits for its ticket, then it is plain */
  _mountPlants(c, name, r) {
    const e = c.near.get(name), held = !!e && !e.done;
    if (held) {
      if (!e.ticket) {   // failed fallback: retry only once a real result is available
        const sp = this.plants.get(name);
        if (!sp || this.chunks.get(c.key) !== c || c.gen !== this.gen) return;
        this._bookPlant(c, sp, e, 1);
      }
      e.mounted = true; e.ticket.resolve(r);
    }
    this.plants.mount(c, name, r, held);
  }
  _cancelNear(c, name) {
    const e = c.near.get(name);
    if (e) {
      e.ticket?.remove();
      c.near.delete(name);
      this._bookDue = true;
    }
  }
  _unplantNear(c, name) { this.plants.unmount(c, name); this._cancelNear(c, name); c.detailDone.delete(name); }

  /** Stop the chunk workers and release the chunks with their commit tickets (called by terrain dispose; in-flight results are discarded) */
  dispose() { this.lane.dispose(); this.rebuild(); }
  /** @internal vegetation / settings plumbing */
  refreshLevels() { for (const c of this.chunks.values()) c.level = -1; }

  /** @internal leaving the table: what must go at once (the near colliders' tickets, the failed count), before the picture part (_dispose) runs as a release job */
  _release(c) {
    if (c.near) for (const e of c.near.values()) e.ticket?.remove?.();
    if (c.state === 'failed') this.stats.failed--;   // the count is of failed chunks loaded now: retry() can only send those
  }
  _dispose(c) {
    if (c.state !== 'ready') return;
    this.plants.drop(c);
    this._emit('remove', c);
  }
}
Object.assign(ChunkManager.prototype, chunkQueries);
defineChunkSettings(ChunkManager.prototype, {
  onView(m) { this.engine.viewFar(m + 150); },   // chunks in view must not be clipped (the engine layer of view.far.base: a game entry or an owned camera.far stays above)
  onDensity() {
    this.vgen++;
    const base = this.plants.baseNames();
    if (base.length) for (const c of this.chunks.values()) if (c.state === 'ready') this._queuePlants(c, base);
    this._regrowNear(this.plants.nearNames());
  },
});
