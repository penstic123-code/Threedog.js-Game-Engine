// Vegetation on any ground (no terrain module): a level model, a code-built ground, the flat default. Chunks of the same shape as the terrain's
// ({ cx, cz, state, plants, colliders, ring, inView, ... }), streamed around every engine.stream source, placed by the same rule code
// (core/stream/scatter.js) over engine.ground.height / slope / groundType -- whoever provides the ground. Data only: the vegetation drawing draws c.plants.
//
// Why the main thread and not a worker: a ground provider is arbitrary main-thread code (a level heightfield, a game's closure), not
// serializable data like a terrain generator. Placement is cheap (a few height lookups per attempt); one chunk is one engine.jobs step, so it shares the
// one per-frame budget with every other loader (terrain results, stream builds).
// Collision circles take effect at the tick engine._commits sets (lag by ring, built on the spot if still pending): machine speed never
// changes whether the player bumps into a tree, the same contract as terrain chunks.
// The ground changing (setGround, a level loaded or switched: ground.revision()) rebuilds every chunk.
import { follows } from '../../core/base/follows.js';
import * as THREE from 'three/webgpu';
import { makePlacer, makeNoise } from '../../core/stream/scatter.js';
import { ChunkStream, bookCollision, collidersNear, ringsFor, ringsReady, defineChunkSettings, syncChunkLevel } from '../../core/stream/chunkStream.js';
import { select } from './densityMap.js';

export const GROUND_DEFAULTS = { chunkSize: 32, viewDistance: 85, density: 1, seed: 1 };   // shown by engine.dev.catalog too

export class GroundChunks {
  /** opts: chunkSize (m), viewDistance (m drawn around each source), density, area { min: [x, z], max: [x, z] } or null (a level's walkable bounds when a level provides the ground, else unbounded), seed */
  constructor(engine, veg, opts = {}) {
    const { chunkSize = GROUND_DEFAULTS.chunkSize, viewDistance = GROUND_DEFAULTS.viewDistance,
      density = GROUND_DEFAULTS.density, seed = GROUND_DEFAULTS.seed, area = null } = opts;
    this.engine = engine; this.veg = veg;
    this.chunkSize = chunkSize; this._viewDistance = viewDistance; this._viewChunks = ringsFor(viewDistance, chunkSize); this._density = density; this.area = area; this.seed = seed;
    this.chunks = new Map();
    this.gen = 0;
    this.stats = { loaded: 0, visible: 0, instances: 0, queued: 0 };
    this._want = []; this._ground = follows(() => engine.ground, G => G.revision());
    // which chunks the sources need, ring, culling: the same helper as the terrain chunks (core/stream/chunkStream.js), so both rings mean the same
    this._stream = new ChunkStream(this, { show: (c, v) => this.veg._emit('show', c, v), level: (c, ring) => this._setLevel(c, ring),
      count: (c, ring) => { let n = 0; for (const k in c.plants) { const sp = this.veg.get(k); if (sp && ring <= sp.maxRing) n += c.plants[k].n; } return n; },
      inArea: (cx, cz) => this._inArea(cx, cz) });
    const e = engine, { fbm } = makeNoise(seed);
    this._place = makePlacer({ chunk: chunkSize, seed, fbm,
      surface: (x, z) => e.ground.height(x, z), slope: (x, z) => e.ground.slope(x, z), typeAt: (x, z) => e.ground.type(x, z) });
  }

  /**
   * @internal vegetation plumbing: a species was added or defined again. Only its plants are placed again on the loaded chunks; the other
   * species and their collision stay (dropping every chunk left the whole map without trees and tree collision until rebuilt)
   */
  registerSpecies(name) {
    const sp = this.veg.get(name);
    if (!sp) return;
    for (const c of this.chunks.values()) {
      if (c.state !== 'ready') continue;
      if (!sp.nearOnly || this._ring(c) <= sp.maxRing) { this._grow(c, sp); this._bound(c); }
      else this.veg.unmount(c, name);   // a redefined near-only species outside its ring: the next ring change places it again
    }
  }
  /** @internal vegetation / settings plumbing */
  refreshLevels() { for (const c of this.chunks.values()) c.level = -1; }
  /** Drop every chunk; they are placed again around the stream sources (call it after changing the ground behind the same provider) */
  rebuild() {
    this._stream.drop();
    this.gen++;
  }

  // the rectangle plants may grow in, or null (unbounded). No area given: a level that provides the ground bounds it (its walkable meshes), so plants
  // never grow past the model's edge onto the flat fallback ground around it; with no level (setGround / flat default) it is unbounded
  _rect() {
    const b = this.area ? null : this.engine.level?.heightfield?.bounds;
    return this.area ?? (b && !b.isEmpty() ? { min: [b.min.x, b.min.z], max: [b.max.x, b.max.z] } : null);
  }
  _inArea(cx, cz) {
    const a = this._rect();
    if (!a) return true;
    const CH = this.chunkSize;
    return (cx + 1) * CH > a.min[0] && cx * CH < a.max[0] && (cz + 1) * CH > a.min[1] && cz * CH < a.max[1];
  }
  // a chunk overlapping the area still holds spots outside it: each plant (and its collider, same index) is tested by its own position
  _clip(c, r) {
    const a = this._rect();
    if (!a || !r.n) return r;
    const CH = this.chunkSize, ox = c.cx * CH, oz = c.cz * CH, keep = [];
    for (let i = 0; i < r.n; i++) {
      const x = ox + r.m[i * 16 + 12], z = oz + r.m[i * 16 + 14];
      if (x >= a.min[0] && x < a.max[0] && z >= a.min[1] && z < a.max[1]) keep.push(i);
    }
    return select(r, keep);
  }
  _ring(c) { return this._stream.ring(c); }

  /** @internal module frame hook: follow the ground, queue / release chunks around the sources, place them in engine.jobs steps, LOD and culling */
  update(sources, camera) {
    this._ground.sync(() => this.rebuild());
    this._stream.follow(sources, this.chunkSize, this._viewChunks);   // queue what a source needs (each placed in its own jobs step), release what is far from all
    this.stats.queued = this._want.length;
    const { visible, instances } = this._stream.cull(camera);
    const st = this.stats; st.loaded = this.chunks.size; st.visible = visible; st.instances = instances;
  }

  _queue(cx, cz, key) {
    const c = { cx, cz, key, state: 'queued', plants: {}, colliders: {}, collidersAll: {}, inView: true, level: -1, sphere: null, solid: false, gen: this.gen };
    this.chunks.set(key, c);
    bookCollision(this, c, this._ring(c), {
      apply: () => { c.solid = true; },
      fallback: () => { if (c.state !== 'ready') this._build(c); return true; },   // due before the budget got to it: place it now, same result
    });
    // placed in an engine.jobs step at its place in the near-to-far order; skipped when placed on the spot (collision due) or released meanwhile
    this._stream.step(c, () => { if (c.state === 'queued' && this.chunks.get(c.key) === c) this._build(c); }, 'vegetation placement');
    return c;
  }

  // place every species that this ring shows (near-only ones only within their ring)
  _build(c) {
    const CH = this.chunkSize;
    c.state = 'ready'; c.lo = Infinity; c.hi = -Infinity;
    const ring = this._ring(c);
    for (const sp of this.veg.list()) if (!sp.nearOnly || ring <= sp.maxRing) this._grow(c, sp);
    if (c.lo > c.hi) { c.lo = c.hi = this.engine.ground.height(c.cx * CH + CH / 2, c.cz * CH + CH / 2); }
    this._bound(c);
    c.ticket?.resolve(true);
  }
  // culling sphere around the plants placed so far (a species added later can raise the top)
  _bound(c) {
    const CH = this.chunkSize;
    c.sphere ??= new THREE.Sphere();
    c.sphere.center.set(c.cx * CH + CH / 2, (c.lo + c.hi) / 2 + 3, c.cz * CH + CH / 2);
    c.sphere.radius = Math.hypot(CH / 2, CH / 2, (c.hi - c.lo) / 2 + 8);
  }
  _grow(c, sp) {
    const r = this._clip(c, this._place(c.cx, c.cz, sp.rule, this.density));
    for (let i = 0; i < r.n; i++) { const y = r.m[i * 16 + 13]; if (y < c.lo) c.lo = y; if (y > c.hi) c.hi = y; }
    this.veg.mount(c, sp.name, r);
  }

  _setLevel(c, ring) {
    syncChunkLevel(c, ring, this.veg.list(), sp => this._grow(c, sp), sp => this.veg.unmount(c, sp.name), (ch, r) => this.veg.ring(ch, r));
  }

  _dispose(c) {
    if (c.state === 'ready') this.veg.drop(c);
  }
  dispose() { this.rebuild(); }

  /** @internal Collision circles of solid chunks near (x, z): fn(x, z, r, trunkHeight). Joined into engine.ground.forEachCollider (collision, path planning) */
  forEachCollider(x, z, range, fn) { collidersNear(this.chunks, this.chunkSize, x, z, range, fn, n => this.veg.get(n)?.rule.colliderHeight); }

  /** @internal chunk size in meters (what the shared stream helper reads from every chunk table) */
  get chunkMeters() { return this.chunkSize; }

  /** Whether chunks within `rings` (default 1) of a position are placed (loading screen / stream ready check) */
  readyAt(position, { rings = 1 } = {}) {
    return ringsReady(this.chunks, this.chunkSize, position, rings, (c, cx, cz) => !this._inArea(cx, cz) || c?.state === 'ready');
  }
}
defineChunkSettings(GroundChunks.prototype, {
  onView() { this.refreshLevels(); },
  onDensity() {
    for (const c of this.chunks.values()) if (c.state === 'ready') for (const sp of this.veg.list()) if (!sp.nearOnly || c.plants[sp.name]) this._grow(c, sp);
  },
});
