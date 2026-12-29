// Chunk streaming shared by every chunk table (terrain chunks, vegetation on its own ground): which chunks the engine.stream sources need, which
// are far from all of them, the ring of a chunk and frustum culling. The tables keep only what differs: how a chunk is made (a worker job or
// main-thread placement), what it holds and who is told.
//
// Why one helper: the two tables were near copies, and the copy had drifted (it rebuilt its source list and a key string every frame). Ring,
// keep distance and queue order must mean the same in both, or trees load a ring later than the ground under them.
//
// A table gives: chunks (Map key -> chunk { cx, cz, key, state, sphere, inView }), _want (queued chunks, nearest first), _queue(cx, cz, key)
// (make + register a queued chunk), _dispose(c) (release a chunk's content: the picture part), optional _release(c) (bookkeeping that must go with the chunk
// at once: tickets, counts). Hooks passed here: show(c, visible), level(c, ring) (near-only
// detail per ring), count(c, ring) (instances drawn, for stats). Main-thread work per chunk goes through step(c, fn): one engine.jobs step each, ordered near
// to far on the same ruler as stream entries (a later chunk loader, such as a far terrain ring or generated content, uses it the same way).
import * as THREE from 'three/webgpu';
import { xzOf, cameraFrustum } from '../base/math.js';
import { STEP } from '../time/time.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { checkChunkSize } from './streamCells.js';

/** @internal Attach a drawing view only for the lifetime of its registration.
 * A failed initial replay must not keep throwing on subsequent chunk events. */
export function watchChunkView(views, view, replay, release) {
  views.add(view);
  try { replay(); }
  catch (error) { views.delete(view); throw error; }
  let removed = false;
  return { remove() {
    if (removed) return;
    removed = true;
    if (views.delete(view)) release();
  } };
}

// Collision of a chunk takes effect when its worker has had time to build it, but before a fast source can reach it. Both are metres and seconds, so the
// fixed step length and the chunk size change nothing about them: the lag is turned into steps only at the end.
const BUILD_S = 0.5;        // seconds of worker time per ring a chunk is out (ring r waits BUILD_S * (1 + r))
const REACH_SPEED = 60;     // m/s of the fastest source the lag keeps ahead of (a car); a chunk is solid by the time one at this speed arrives
const VIEW_MARGIN = 0.3;    // chunks of ground past the view distance, so the edge of the loaded ring stays beyond the fog
const plantsOnly = c => c.grow === 'queued' && (!c.remesh || c.remesh.sent);

/** Rings of chunks (size m) a view distance in metres needs @param {number} meters @param {number} size */
export function ringsFor(meters, size) {
  const rings = Math.max(1, Math.ceil(meters / checkChunkSize(size) + VIEW_MARGIN - 1e-9));
  // follow walks the square from -rings to +rings. Even two finite distances can overflow their ratio.
  if (!Number.isFinite(meters) || !Number.isSafeInteger((2 * rings + 1) ** 2))
    throw codedError('stream-option', 'viewDistance must be finite and fit the chunk grid. Reduce viewDistance or increase chunkSize');
  return rings;
}
/** The view distance in metres that `rings` rings of chunks (size m) show: the inverse of ringsFor */
export const viewMeters = (rings, size) => (rings - VIEW_MARGIN) * size;

/**
 * Seconds until a chunk in this ring (chunks of `size` m) counts for collision: the worker's build time, but no later than the nearest edge of the chunk
 * ((ring - 1) chunks away at least, one for the rings beside the source) is reached at REACH_SPEED. A chunk this near is only booked fresh at start or after a teleport, which the stream's ready check waits for.
 * @param {number} ring @param {number} size
 */
export const colliderLagSeconds = (ring, size) => Math.min(BUILD_S * (1 + ring), Math.max(1, ring - 1) * size / REACH_SPEED);

/** Fixed steps (each `step` seconds, rounded down: never later than the reach time) until collision of a chunk in this ring counts: 0 for the ring the loading screen waits for, else colliderLagSeconds @param {any} table @param {number} ring @param {number} [step] */
export const colliderLag = (table, ring, step = STEP) => !table.engine.ready && ring <= 1 ? 0 : Math.floor(colliderLagSeconds(ring, table.chunkMeters) / step + 1e-9);

/**
 * Book the tick a queued chunk's collision takes effect (engine._commits): set from gameplay alone, so machine speed never changes it. Ring 1, which the
 * loading screen waits for, counts the moment play starts. A table gives gen (bumped on a rebuild), so a ticket of a replaced chunk does nothing.
 * @param {any} table @param {any} c @param {number} ring @param {{ apply: Function, fallback: Function, lag?: number }} steps
 */
export function bookCollision(table, c, ring, { apply, fallback, lag = colliderLag(table, ring) }) {
  c.ticket = table.engine._commits.request({
    lag, apply, fallback,
    valid: () => table.chunks.get(c.key) === c && c.gen === table.gen,
  });
}

// Every loop below advances by one integer. Guard both its endpoints and the total span before touching the table.
function checkSpan(x0, x1, z0, z1) {
  if (!Number.isSafeInteger(x0) || !Number.isSafeInteger(x1) || !Number.isSafeInteger(z0) || !Number.isSafeInteger(z1) ||
      x0 > x1 || z0 > z1 || !Number.isSafeInteger((x1 - x0 + 1) * (z1 - z0 + 1)))
    throw codedError('stream-option', 'Source position and range must fit the chunk grid');
}

// Packed circles are replaced as a unit. Cache the largest radius per buffer and per table,
// so both navigation stamps and exact collision queries include overhanging neighbours.
const circleRadii = new WeakMap(), tableRadii = new WeakMap();
export function collidersChanged(chunks) { tableRadii.delete(chunks); }
function colliderRadius(chunks) {
  const cached = tableRadii.get(chunks);
  if (cached !== undefined) return cached;
  let max = 0;
  for (const c of chunks.values()) {
    for (const name in c.colliders) {
      const circles = c.colliders[name];
      let radius = circleRadii.get(circles);
      if (radius === undefined) {
        radius = 0;
        for (let i = 2; i < circles.length; i += 3) radius = Math.max(radius, circles[i]);
        circleRadii.set(circles, radius);
      }
      max = Math.max(max, radius);
    }
  }
  tableRadii.set(chunks, max);
  return max;
}

/** fn(chunk or undefined) for every chunk a circle of this range around (x, z) touches @param {Map<string, any>} chunks @param {number} size chunk size */
function chunksNear(chunks, size, x, z, range, fn) {
  range += colliderRadius(chunks);
  const x0 = Math.floor((x - range) / size), x1 = Math.floor((x + range) / size), z0 = Math.floor((z - range) / size), z1 = Math.floor((z + range) / size);
  checkSpan(x0, x1, z0, z1);
  for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) fn(chunks.get(cx + ',' + cz));
}

/**
 * Collision circles of solid chunks near (x, z): fn(cx, cz, r, height). `height` is the species' trunk height in metres when `heightOf(speciesName)` is given and knows it (the
 * plants of a chunk are grouped by species), else undefined: a circle of some other source (a building) has none. @param {Map<string, any>} chunks @param {number} size chunk size
 * @param {(name: string) => number | undefined} [heightOf]
 */
export function collidersNear(chunks, size, x, z, range, fn, heightOf) {
  chunksNear(chunks, size, x, z, range, c => {
    if (!c?.solid) return;
    for (const n in c.colliders) {
      const k = c.colliders[n], h = heightOf?.(n);
      for (let i = 0; i < k.length; i += 3) {
        const dx = k[i] - x, dz = k[i + 1] - z, rr = range + k[i + 2];
        if (dx * dx + dz * dz < rr * rr) fn(k[i], k[i + 1], k[i + 2], h);
      }
    }
  });
}

/**
 * A list of tokens that changes when the tree colliders collidersNear would give for this circle change: per chunk its tree token (vegetation sets a new one when it places, fells or
 * regrows trees), counted once the chunk is solid. A chunk with no trees reads null solid or not. A consumer of the colliders (the nav tiles) keeps the list with what it built and
 * compares it item by item (sameStamp), so it needs no event. @param {Map<string, any>} chunks @param {number} size chunk size
 */
export function collidersStamp(chunks, size, x, z, range) {
  const out = [];
  chunksNear(chunks, size, x, z, range, c => out.push(c?.solid && c.treeToken ? c.treeToken : null));
  return out;
}
/** Are two stamps the same list of tokens? */
export const sameStamp = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Does ok(chunk or undefined, cx, cz) hold for every chunk within `rings` rings of a position? @param {Map<string, any>} chunks @param {number} size chunk size */
export function ringsReady(chunks, size, position, rings, ok) {
  const [x, z] = xzOf(position), pcx = Math.floor(x / size), pcz = Math.floor(z / size);
  checkSpan(pcx - rings, pcx + rings, pcz - rings, pcz + rings);
  for (let cz = pcz - rings; cz <= pcz + rings; cz++) for (let cx = pcx - rings; cx <= pcx + rings; cx++)
    if (!ok(chunks.get(cx + ',' + cz), cx, cz)) return false;
  return true;
}

/** @internal Shared viewDistance (metres) / density accessor definitions for chunk tables (terrain & ground vegetation). A table has chunkMeters; _viewChunks is the rings the distance needs */
export function defineChunkSettings(proto, { onView, onDensity }) {
  Object.defineProperties(proto, {
    viewDistance: { get() { return this._viewDistance; }, set(m) { this._viewChunks = ringsFor(m, this.chunkMeters); this._viewDistance = m; onView.call(this, m); }, configurable: true },
    density: { get() { return this._density; }, set(d) { this._density = d; onDensity.call(this, d); }, configurable: true },
  });
}

/** @internal Sync near-only species visibility on one chunk when its LOD ring changes */
export function syncChunkLevel(c, ring, list, onEnter, onLeave, onRing) {
  if (c.level === ring) return;
  c.level = ring;
  for (const sp of list) {
    if (!sp.nearOnly) continue;
    const has = !!c.plants[sp.name];
    if (ring <= sp.maxRing && !has) onEnter(sp);
    else if (ring > sp.maxRing + 1 && has) onLeave(sp);
  }
  onRing?.(c, ring);
}

export class ChunkStream {
  /** @param {any} table @param {{ show: Function, level: Function, count: Function, inArea?: Function }} hooks */
  constructor(table, hooks) {
    this.table = table; this.hooks = hooks;
    /** stream sources in chunk units: { cx, cz, R, simple }, reused objects (set by follow) */ this.centers = [];
    this._for = [NaN, NaN];   // view distance and table version the wanted list was last built for
    this.ver = 0;             // +1 whenever the table is cleared: the next follow() plans again
    this._frustum = new THREE.Frustum();
    this._d2 = c => { let m = Infinity; for (const s of this.centers) m = Math.min(m, (c.cx - s.cx) ** 2 + (c.cz - s.cz) ** 2); return m; };
    this._byDist = (a, b) => Number(plantsOnly(a)) - Number(plantsOnly(b)) || this._d2(a) - this._d2(b);
  }

  /**
   * Main-thread work for chunk c as one engine.jobs step, in the one near-to-far order every loader shares: the priority is minus the distance to the
   * nearest source over the view distance, the same ruler as a stream entry's (its priority minus distance / radius), so a house beside the player is
   * built before a far chunk's plants and the jobs heap does the ordering. what names the work in an error report.
   */
  step(c, fn, what = null) {
    const T = this.table;
    const job = T.engine.jobs.add(fn, { priority: this.priority(c), label: `${what || fn.name || 'chunk'}:${c.cx},${c.cz}` });
    if (what) job.catch(err => reportError(T.engine, err, what, { soft: true }));
    return job;   // a caller awaiting completion reports its own errors
  }
  /** The jobs priority of work for chunk c: step() uses it, and a table that starts background work for the chunk (a generator instance) hands it on, so that work keeps the same order */
  priority(c) { return -Math.sqrt(this._d2(c)) / Math.max(1, this.table._viewChunks); }

  /** Ring of a chunk from the nearest source; a 'simple' source counts as the outer ring (far picture, no near detail) */
  ring(c) {
    let r = Infinity;
    for (const s of this.centers) r = Math.min(r, Math.max(Math.abs(c.cx - s.cx), Math.abs(c.cz - s.cz), s.simple ? this.table._viewChunks : 0));
    return r;
  }

  /**
   * Follow the sources: centers are reused and compared field by field, so a quiet frame allocates nothing. When a source changed chunk (or
   * the view distance / table changed) queue the chunks any source needs and release those far from all. Returns whether it planned.
   */
  follow(sources, chunkSize, viewChunks) {
    const C = this.centers, V = viewChunks, T = this.table;
    let changed = C.length !== sources.length || this._for[0] !== V || this._for[1] !== this.ver;
    C.length = sources.length;
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i], cx = Math.floor(s.x / chunkSize), cz = Math.floor(s.z / chunkSize), simple = s.detail === 'simple';
      const view = viewMeters(V, chunkSize), range = s.reach?.(view) ?? Math.max(view, s.cover ?? 0);
      // Radius caps the load radius even when cover expands the view. Do not add a fog margin past that cap.
      const capped = s.radius != null && s.radius <= range;
      const R = capped ? Math.max(1, Math.ceil(s.radius / chunkSize)) : range === view ? V : ringsFor(range, chunkSize);
      try { checkSpan(cx - R, cx + R, cz - R, cz + R); }
      catch (err) { this._for[0] = NaN; throw err; }   // no partial plan can be reused
      const c = C[i] ??= { cx: NaN, cz: 0, R: 0, simple: false };
      if (c.cx !== cx || c.cz !== cz || c.R !== R || c.simple !== simple) { c.cx = cx; c.cz = cz; c.R = R; c.simple = simple; changed = true; }
    }
    if (!changed) return false;
    this._for[0] = V; this._for[1] = this.ver;
    const fresh = [], inArea = this.hooks.inArea;
    for (const s of C) {
      const R = s.R, lim = R * R + R;
      for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
        const cx = s.cx + dx, cz = s.cz + dz, key = cx + ',' + cz;
        if (dx * dx + dz * dz <= lim && !T.chunks.has(key) && (!inArea || inArea(cx, cz))) fresh.push(T._queue(cx, cz, key));
      }
    }
    // keep one ring past the load radius so a source pacing on a chunk border does not load / release the same chunks every step
    const kept = c => C.some(s => (c.cx - s.cx) ** 2 + (c.cz - s.cz) ** 2 <= (s.R + 1) * (s.R + 1) + s.R + 1);
    // the chunk leaves the table and its tickets at once (gameplay and queries must not see it); dropping its picture is real work (meshes, instance
    // buffers) and a source crossing a chunk border releases a whole row, so that part is a release job: behind the builds, one at least each frame
    for (const [key, c] of T.chunks) if (!kept(c)) {
      c.ticket?.remove(); T._release?.(c); T.chunks.delete(key); collidersChanged(T.chunks);
      T.engine.jobs.add(() => T._dispose(c), { release: true, label: `chunk:${c.cx},${c.cz} release` }).catch(err => reportError(T.engine, err, 'chunk release', { soft: true }));
    }
    // Keep queued remeshes and planting work too. Ground goes first, so repeated density changes cannot starve a new chunk.
    T._want = T._want.filter(c => (c.state === 'queued' || c.remesh || c.grow === 'queued') && T.chunks.get(c.key) === c).concat(fresh).sort(this._byDist);
    return true;
  }

  /** @internal Sort a list of chunks nearest source first, the order the wanted list keeps (a table adding to it between plans) */
  order(list) { return list.sort(this._byDist); }

  /** Drop every chunk (before(c) first for a table's own cleanup); the next follow() places them again around the sources */
  drop(before) {
    const T = this.table;
    for (const c of T.chunks.values()) { c.ticket?.remove(); before?.(c); T._release?.(c); T._dispose(c); }   // a pending commit ticket is withdrawn with its chunk
    T.chunks.clear(); collidersChanged(T.chunks); T._want = []; this.ver++;
  }

  /**
   * LOD + frustum over ready chunks: level(c, ring) each, the optional detail(c) each (a table's own per-chunk choice by camera distance, such as
   * the terrain's mesh lod), show(c, visible) when it changes. Returns { visible, instances } (reused object)
   */
  cull(camera) {
    camera.updateMatrixWorld();
    cameraFrustum(camera, this._frustum);
    const H = this.hooks, out = this._out ??= { visible: 0, instances: 0 };
    out.visible = 0; out.instances = 0;
    for (const c of this.table.chunks.values()) {
      if (c.state !== 'ready') continue;
      const ring = this.ring(c);
      H.level(c, ring);
      H.detail?.(c);
      const v = ring <= 1 || this._frustum.intersectsSphere(c.sphere);
      if (v !== c.inView) { c.inView = v; H.show(c, v); }
      if (v) { out.visible++; out.instances += H.count(c, ring); }
    }
    return out;
  }
}
