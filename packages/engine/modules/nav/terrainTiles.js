// Terrain navmesh: the fine path layer on ground without staticTrimeshes (engine.terrain), as Recast tiles cut where they are needed (design §5, M2 (a)).
// Why tiles and not one mesh: a 20 km island at 0.3 m cells is far too big, so tiles of about 32 m are cut around every stream source and around the box a path
// asks for, and dropped again far from both. Each tile is cut from its own input geometry: the ground as 1 m triangles, the trees (ground.forEachCollider) and
// the static colliders (engine.colliders) as prisms rasterised into it. No TileCache obstacles: a cut tree or a new wall rebuilds the tiles it touches (M2: ~13 ms
// a tile in a worker), and the tiles keep only Detour's data (~6.5 MB/km²) instead of a whole compressed layer.
// Who does what: heights and trees are main-thread functions, so the geometry is sampled here, one row per engine.jobs step; the cut runs in the path lane
// (pathJob.js 'tile', the same worker and the same code the lane's main-thread fallback runs, so threads on and off cut the same bytes); the finished tile goes
// into the nav module's mesh and, as 'navtile', into every worker mirror. Each tile has a revision: a path batch remembers those of the tiles it read and is
// recomputed only when one of them changed (pathAsync.js), so tiles streaming in elsewhere do not stale it. terrain.edit ('ground:change') rebuilds the tiles
// in its box only; the old tile answers until the new one lands. Felling or planting a tree does the same without an event: each tile remembers the ground's
// tree stamp (ground.colliderStamp: per chunk, so coarse) of what it was cut from; when a stamp moves fixed() hashes the trees the tile really reads and re-cuts it only if that moved.
// One TerrainTiles is one body class (agent radius in cells): nav makes one per class a path asked for. Nav links (off-mesh connections) are cut into the tile their start lies in.
import { follows } from '../../core/base/follows.js';
import { prism, TileMesh, buildTile } from './tileBuild.js';
import { sameStamp } from '../../core/stream/chunkStream.js';
import { reportError } from '../../core/base/errors.js';
import { coded } from '../../core/base/errorHints.js';

// Worker mirrors only exist while characters owns a path lane. Local tile cutting uses the same Recast builder.
const pathLane = e => e.characters?.pathLane();

/** Tile side in meters (M2: 32 m is ~11 ms a tile; 64 m ~70 ms with no gain); the cell count is rounded from it */
const TILE_M = 32;
/** Tiles are kept cut within this many meters of a stream source (a fine search reaches FINE_MAX 96 m) */
const RADIUS = 96;
/** A tile farther than this from every source and not asked for by a path for DROP_STEPS steps is dropped: it is cut again when wanted */
const KEEP = 192, DROP_STEPS = 600;
/** Tiles being sampled or cut at once: the lane serves path batches too */
const IN_FLIGHT = 4;
/** Ground sample spacing (m): the ground's own detail, like the A* raster it replaces */
const STEP = 1;
/** A built tile's tree stamp is compared every this many steps: a felled tree shows up within STAMP_EVERY / 60 s */
const STAMP_EVERY = 8;
/** Detour sizes: 2^12 tiles of 2^10 polygons fit a 32-bit polygon ref (22 bits, the rest is the salt) */
const MAX_TILES = 1 << 12, MAX_POLYS = 1 << 10;

export class TerrainTiles {
  /**
   * @param {any} e engine
   * @param {any} lib @recast-navigation/core
   * @param {{ cellSize: number, cells: number, agent: { radius: number, height: number, maxClimb: number, maxSlope: number } }} o
   * @param {() => void} changed the nav module's revision bump
   */
  constructor(e, lib, o, changed) {
    this.e = e; this.lib = lib; this.gen = o.gen; this.changed = changed;
    const cs = o.cellSize, ch = cs / 2, n = Math.round(TILE_M / cs);
    this.W = n * cs;
    this.cfg = { cs, ch, tileSize: n, walkableSlopeAngle: o.agent.maxSlope, walkableHeight: Math.ceil(o.agent.height / ch), walkableClimb: Math.ceil(o.agent.maxClimb / ch), walkableRadius: o.cells };
    this.margin = (o.cells + 3) * cs + 1.5;   // Recast's border plus a trunk and a cell of slack: geometry this far past the edge still shapes the tile
    this.height = o.agent.height;
    this.params = { orig: { x: 0, y: 0, z: 0 }, tileWidth: this.W, tileHeight: this.W, maxTiles: MAX_TILES, maxPolys: MAX_POLYS };
    this.store = new TileMesh(lib, this.params);
    this.navMesh = this.store.navMesh;
    /** 'tx:tz' -> { tx, tz, rev, built, busy, dirty, asked } */
    this.tiles = new Map();
    this.arrived = [];   // cut tiles back from the lane, put in at the next fixed step (a reply lands between steps)
    this.busy = 0;
    this.cuts = 0;       // tiles cut so far (tests, describe)
    this.times = [];     // the worker's build time (ms) of the last tiles, and below, bytes of each built tile: what a tile costs, measured where it runs (tests, inspect)
    this.links = [];   // nav links in their placed form (index.js placeLinks), set by nav; each goes into the tile its start is in
    this.statics = new Map();   // collider -> its type ('box' | 'circle'), kept by the mirror below: the tile cut reads this, never collision's own list
    this.colliderOwner = follows(() => e.colliders);
    this.obstacles = null;   // engine.colliders.mirror: collider -> the box it covers, so an add or remove re-cuts the tiles under it
  }
  /** The lane mirror's empty mesh of this size; sent once, tiles follow one by one */
  announce(size, version, links) {
    this.mesh = { type: 'mesh', size, version, params: this.params, links };
    this.lane = pathLane(this.e);
    this.lane?.broadcast(this.mesh, 'mesh' + size);
  }
  publish(t, data) {
    this.lane?.broadcast({ type: 'navtile', size: this.size, tx: t.tx, tz: t.tz, data }, 'navtile' + this.size + ':' + t.k);
  }
  // A late or returning lane needs the current tiles even when no new cuts are due.
  syncLane() {
    const lane = pathLane(this.e);
    if (lane === this.lane) return;
    this.lane = lane;
    if (!lane || !this.mesh) return;
    lane.broadcast(this.mesh, 'mesh' + this.size);
    for (const t of this.tiles.values()) if (t.built && t.bytes) {
      this.publish(t, this.store.bytes(t.tx, t.tz));
    }
  }
  /** The circle a tile's geometry reads trees from */
  reach(t) { return [(t.tx + 0.5) * this.W, (t.tz + 0.5) * this.W, this.W * 0.71 + this.margin]; }
  /** The ground's tree stamp for that circle: it changes when a tree in any chunk it touches is felled or planted (chunk-sized, so most changes are not this tile's); empty for a ground without one */
  stampOf(t) { return this.e.ground.colliderStamp?.(...this.reach(t)) ?? []; }
  /** A number that changes when the trees the tile reads change: how many, and where (to a centimetre-ish) */
  treesOf(t) {
    let h = 0, n = 0;
    this.e.ground.forEachCollider?.(...this.reach(t), (x, z, r) => { n++; h = Math.imul(h ^ Math.round(x * 64), 0x9e3779b1); h = Math.imul(h ^ Math.round(z * 64), 0x85ebca6b); h ^= Math.round(r * 64); });
    return n + ':' + h;
  }
  of(v) { return Math.floor(v / this.W); }
  tile(tx, tz) {
    const k = tx + ':' + tz;
    let t = this.tiles.get(k);
    if (!t) this.tiles.set(k, t = { k, tx, tz, rev: 0, built: false, busy: false, dirty: true, urgent: false, retryAt: 0, asked: -Infinity });
    return t;
  }
  each(x0, z0, x1, z1, fn) { for (let tx = this.of(x0); tx <= this.of(x1); tx++) for (let tz = this.of(z0); tz <= this.of(z1); tz++) fn(this.tile(tx, tz)); }
  /** Are all tiles of this box cut (an old tile waiting for its re-cut counts: it answers until then)? Those that are not are cut first. A path asks before it is sent */
  need(x0, z0, x1, z1) {
    let all = true;
    const now = this.e.time.tick;
    this.each(x0, z0, x1, z1, t => { t.asked = now; t.urgent = true; if (!t.built) all = false; });
    return all;
  }
  /** 'k@rev' of every tile in the box: a batch read these */
  revs(x0, z0, x1, z1) { const out = []; this.each(x0, z0, x1, z1, t => out.push(t.k + '@' + t.rev)); return out.join(' '); }
  /** ground:change: the tiles under the box are cut again */
  drop({ x0, z0, x1, z1 }) { const m = this.margin; this.each(x0 - m, z0 - m, x1 + m, z1 + m, t => { t.dirty = true; t.urgent = true; }); }
  /** Each fixed step: put in what came back, follow the colliders, drop far tiles, start cuts nearest a source first */
  fixed() {
    const e = this.e;
    this.syncColliders();
    this.syncLane();
    for (const { t, data, rev, ms, error } of this.arrived.splice(0)) {
      t.busy = false; this.busy--;
      if (this.tiles.get(t.k) !== t || rev !== t.cut || t.dirty) continue;
      try {
        if (error) throw error;
        this.store.put(t.tx, t.tz, data);
      } catch (err) {
        // If Detour could not even reinstall the old buffer, invalidate that route on both sides.
        if (t.bytes && !this.navMesh.getTileRefAt(t.tx, t.tz, 0)) {
          t.built = false; t.bytes = 0; t.rev++;
          this.publish(t, null);
          this.changed();
        }
        // Do not retry a failing build every step.
        t.dirty = t.urgent = true;
        t.retryAt = e.time.tick + 30;
        reportError(e, err, 'nav terrain tile', { soft: true });
        continue;
      }
      this.publish(t, data);
      t.built = true; t.rev++; this.cuts++; t.bytes = data?.length ?? 0;
      if (ms !== undefined) { this.times.push(ms); if (this.times.length > 2048) this.times.shift(); }
      this.changed();
    }
    const src = e.stream.sources(), near = (t, r) => src.some(s => Math.abs((t.tx + 0.5) * this.W - s.x) <= r + this.W / 2 && Math.abs((t.tz + 0.5) * this.W - s.z) <= r + this.W / 2);
    for (const s of src) this.each(s.x - RADIUS, s.z - RADIUS, s.x + RADIUS, s.z + RADIUS, () => {});
    const now = e.time.tick, todo = [];
    const look = now % STAMP_EVERY === 0;
    for (const t of this.tiles.values()) {
      if (look && t.built && !t.dirty && !t.busy) {
        const s = this.stampOf(t);
        if (!sameStamp(s, t.stamp)) { t.stamp = s; if (this.treesOf(t) !== t.trees) { t.dirty = true; t.urgent = near(t, RADIUS); } }
      }
      if (!near(t, KEEP) && now - t.asked > DROP_STEPS) { if (!t.busy) this.forget(t); continue; }
      if (t.dirty && !t.busy && now >= t.retryAt && (t.urgent || near(t, RADIUS))) todo.push(t);
    }
    // requests a path waits for first, then nearest a source: a count, not milliseconds, so which tile goes when does not depend on machine speed
    const d = t => Math.min(...src.map(s => Math.hypot((t.tx + 0.5) * this.W - s.x, (t.tz + 0.5) * this.W - s.z)), Infinity);
    todo.sort((a, b) => (b.urgent - a.urgent) || d(a) - d(b) || a.tx - b.tx || a.tz - b.tz);
    for (const t of todo) { if (this.busy >= IN_FLIGHT) break; this.cut(t); }
  }
  forget(t) {
    if (t.built) this.store.put(t.tx, t.tz, null);
    this.tiles.delete(t.k);
    if (!t.built) return;
    this.publish(t, null);
    this.changed();
  }
  /** Sample the tile's geometry a row per engine.jobs step, then send it to the lane to be cut */
  cut(t) {
    const e = this.e, self = this, cut = (t.cut ?? 0) + 1;
    t.cut = cut; t.stamp = this.stampOf(t); t.trees = this.treesOf(t); t.busy = true; t.dirty = false; t.urgent = false; this.busy++;
    const valid = () => this.tiles.get(t.k) === t;
    const back = result => { if (valid()) this.arrived.push({ t, rev: cut, ...result }); };
    const failed = error => back({ error: error instanceof Error ? error : Error(String(error)) });
    e.jobs.add(function* navTileSample() {
      const g = yield* self.geometry(t);
      if (t.dirty) return back({});
      const { positions, indices, y0, y1 } = g, x0 = t.tx * self.W, z0 = t.tz * self.W;
      const msg = { type: 'tile', cfg: self.cfg, tx: t.tx, tz: t.tz, bmin: [x0, y0, z0], bmax: [x0 + self.W, y1, z0 + self.W], positions, indices, links: self.linksIn(t) };
      const lane = pathLane(e);
      const task = lane ? lane.run(msg, [positions.buffer, indices.buffer]) : Promise.resolve().then(() => buildTile(self.lib, self.gen, msg));
      task.then(r => r.error ? failed(coded('nav-build', r.error)) : back(r), failed);
    }, { valid }).catch(failed);
  }
  /** The nav links whose start is in this tile, as Detour's off-mesh connection params (it keeps a connection in its start's tile and joins the far end when that tile is there) */
  linksIn(t) {
    const x0 = t.tx * this.W, z0 = t.tz * this.W, out = [];
    this.links.forEach((l, i) => { if (l.from.x >= x0 && l.from.x < x0 + this.W && l.from.z >= z0 && l.from.z < z0 + this.W) out.push({ startPosition: l.from, endPosition: l.to, radius: l.radius, bidirectional: !l.oneWay, userId: i }); });
    return out;
  }
  /** The tile's input geometry: ground triangles over the tile plus margin (cells the ground calls unwalkable, water or too steep, left out), then tree and collider prisms */
  *geometry(t) {
    const e = this.e, m = this.margin, G = e.ground, col = e.colliders;
    const x0 = t.tx * this.W - m, z0 = t.tz * this.W - m, n = Math.ceil((this.W + 2 * m) / STEP);
    const P = [], I = [], hs = new Float32Array((n + 1) * (n + 1)), valid = new Uint8Array((n + 1) * (n + 1));
    let y0 = Infinity, y1 = -Infinity;
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const idx = j * (n + 1) + i;
        const raw = G.height(x0 + i * STEP, z0 + j * STEP);
        const ok = Number.isFinite(raw);
        const y = ok ? raw : 0;
        hs[idx] = y;
        valid[idx] = ok ? 1 : 0;
        P.push(x0 + i * STEP, y, z0 + j * STEP);
        if (ok) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
      yield;
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
        if (!valid[a] || !valid[b] || !valid[c] || !valid[d]) continue;
        // a cell the ground refuses (water, steep) or a blocked area (a river field) is no floor: the mesh must not route through what the mover then stops at
        if (col) { const cx = x0 + (i + 0.5) * STEP, cz = z0 + (j + 0.5) * STEP; if (!col.groundWalkable(cx, cz) || col.blockedAt(cx, cz, STEP / 2)) continue; }
        I.push(a, c, b, b, c, d);   // counter-clockwise seen from above: Recast takes the up-facing side as floor
      }
      if (j % 8 === 7) yield;
    }
    const top = this.height + 2, [cx, cz, reach] = this.reach(t);
    G.forEachCollider?.(cx, cz, reach, (x, z, r) => {
      const y = G.height(x, z);
      if (!Number.isFinite(y)) return;
      prism(P, I, x, z, r, y - 1, y + top);
    });
    for (const [o, type] of this.statics) {
      if (Math.abs(o.x - cx) > reach + (o.r ?? 0) || Math.abs(o.z - cz) > reach + (o.r ?? 0)) continue;
      const y = o.y ?? G.height(o.x, o.z), h = o.h ?? 6;
      if (!Number.isFinite(y)) continue;
      if (type === 'box') boxPrism(P, I, o, y - 1, y + h);
      else prism(P, I, o.x, o.z, o.r, y - 1, y + h);
    }
    if (!Number.isFinite(y0) || !Number.isFinite(y1)) { y0 = 0; y1 = 0; }
    return { positions: new Float32Array(P), indices: new Uint32Array(I), y0: y0 - 2, y1: y1 + top + 6 };
  }
  /** Colliders added or removed: re-cut the tiles under each (the mirror diffs them; add and remove both name the box) */
  syncColliders() {
    const col = this.e.colliders;
    const swapped = this.colliderOwner.sync(() => {
      this.obstacles?.clear();
      this.obstacles = null;
      this.statics.clear();
    });
    // a blocked area has no box to name its tiles: one added or removed re-cuts every built tile
    if (swapped || col?.blockedVersion !== this.blockedSeen) { this.blockedSeen = col?.blockedVersion; for (const t of this.tiles.values()) if (t.built || t.busy) { t.dirty = true; t.urgent = true; } }
    if (!col) return;
    const mark = (o) => { const r = (o.r ?? Math.hypot(o.hw ?? 0, o.hd ?? 0)) + this.margin; this.each(o.x - r, o.z - r, o.x + r, o.z + r, t => { if (t.built || t.busy) { t.dirty = true; t.urgent = true; } }); return o; };
    this.obstacles ??= col.mirror({ add: (type, o) => { this.statics.set(o, type); return mark(o); }, remove: (_p, o) => { this.statics.delete(o); mark(o); } });
    this.obstacles.sync();
  }
  dispose() { this.obstacles?.clear?.(); this.statics.clear(); this.store.destroy(); this.tiles.clear(); this.arrived.length = this.busy = 0; }
}

/** A box collider (half sizes hw / hd, turned by rot about y) as a 4-sided prism */
function boxPrism(P, I, o, y0, y1) {
  const c = Math.cos(o.rot ?? 0), s = Math.sin(o.rot ?? 0), b = P.length / 3;
  for (const [lx, lz] of [[-o.hw, -o.hd], [o.hw, -o.hd], [o.hw, o.hd], [-o.hw, o.hd]]) { const x = o.x + lx * c + lz * s, z = o.z - lx * s + lz * c; P.push(x, y0, z, x, y1, z); }
  for (let k = 0; k < 4; k++) { const i = b + k * 2, j = b + ((k + 1) % 4) * 2; I.push(i, j, i + 1, j, j + 1, i + 1); }
}
