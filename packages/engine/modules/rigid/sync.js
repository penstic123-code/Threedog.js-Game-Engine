// Colliders the rigid module keeps in sync with what the game draws: terrain chunks (trimesh + trunk cylinders), trunks on a level or code-built ground, the
// collision module's houses / pillars, and a level's static ground. Each function takes the RigidBodies instance as `r` and is called from its step().
import * as THREE from 'three/webgpu';
import { copyContactFrequency } from './rapierCompat.js';

// Chunks around physics stream sources ([cx, cz, rings] each): terrain uses triangle-mesh colliders (identical to what is drawn), vegetation uses cylinders.
// Data comes from the ground API ground.chunkCollision
// Building a trimesh costs a few ms and the broadphase pays again on the next world step; a whole new ring (9 chunks, or after a teleport) in one fixed step
// was the worst frame of streaming. So once playing, the chunk under the source is built at once and the others go CHUNKS_PER_STEP per step, nearest first.
// Returns true while chunks are still waiting, so the caller syncs again on the next step instead of after 0.5 s.
// all: build every chunk now (a load just rebuilt the world): spread over steps, the NPCs out there walked their first steps on the grid mover while
// the game that was saved had them on colliders, and "save, load, walk on" landed off "walk on".
const CHUNKS_PER_STEP = 1;
export function syncTerrain(r, src, all = false) {
  const e = r.engine, R = r.rapier, want = new Set(), todo = [];
  for (const [pcx, pcz, n] of src) for (let dz = -n; dz <= n; dz++) for (let dx = -n; dx <= n; dx++) {
    const cx = pcx + dx, cz = pcz + dz, key = cx + ',' + cz; if (want.has(key)) continue; want.add(key);
    todo.push({ cx, cz, key, d: Math.max(Math.abs(dx), Math.abs(dz)) });
  }
  todo.sort((a, b) => a.d - b.d);
  let built = 0, pending = false;
  for (const { cx, cz, key, d } of todo) {
    const have = r.terrain.get(key);
    const data = e.ground.chunkCollision(cx, cz);
    if (have?.ready && data && have.token === data.token) continue;
    if (data && d > 0 && e.ready && !all && built >= CHUNKS_PER_STEP) { pending = true; continue; }   // keeps the old collider until its turn
    if (have) dropTerrain(r, key);
    if (data && d > 0) built++;
    if (!data) { r.terrain.set(key, { ready: false, colliders: [] }); continue; }
    // a chunk wholly in the void (terrain({ shape })) has no triangles: nothing to collide with, and Rapier rejects an empty trimesh
    if (!data.positions.length) { r.terrain.set(key, { ready: true, token: data.token, colliders: [] }); continue; }
    const t0 = performance.now();   // measure: the 'collider' stage of engine.dev.budget.cost
    const idx = new Uint32Array(data.positions.length / 3); for (let i = 0; i < idx.length; i++) idx[i] = i;
    const ground = R.ColliderDesc.trimesh(new Float32Array(data.positions), idx).setTranslation(data.ox, 0, data.oz).setFriction(0.9);
    const colliders = [r.world.createCollider(ground)];
    r._behind = true;
    r.terrain.set(key, { ready: true, token: data.token, colliders });
    e.dev.budget.cost.end('collider', t0);
  }
  for (const key of [...r.terrain.keys()]) if (!want.has(key)) { dropTerrain(r, key); dropTrees(r, key); }
  return pending;
}

// The physics region: what the vertical static copies (trunk cylinders, houses, pillars) exist for. Rapier only needs them where something can touch them, because
// every resident static costs world.step time (measured: linear in the count). Anchors = every physics stream source (one per local player's body, a teleport
// target; a camera source has physics: false), and every non-fixed body (a walking NPC outside the region is on the grid mover and is no anchor). Each anchor
// covers REGION metres; a copy is dropped only beyond REGION + REGION_KEEP, so something on the border does not thrash. Two players = two regions, no
// "the player" in the code. REGION is 40 m, measured (docs/plans/2026-12-08-collision-nav-design.md, "M1 实测"): not a game option.
// The copies serve contact only: engine.colliders queries skip them (QUERY_FILTER) and read the grid, which has the whole map.
const REGION = 40, REGION_KEEP = 8;
// Trunk colliders built per fixed step across all chunks: a count, never wall-clock, so replays agree. 32 is about 0.3 ms (0.01 ms per collider, M1).
// Chunks right at an anchor (URGENT metres) are built whole at once: a body must never reach a trunk that has no collider yet.
const COLLIDERS_PER_STEP = 32, URGENT = 4;
// The copies' own collision group (membership 0x0002, touches everything). Rapier's default membership 0xFFFF includes 0x0002 too, so a query that
// excludes group 0x0002 (filter 0xFFFD) can skip exactly the copies and still see every other collider.
const COPY_GROUP = (0x0002 << 16 | 0xffff) >>> 0;
/** The query filter of engine.colliders (sweep, overlap): every collider except the copies. The grid half answers for upright statics, on the whole map, so Rapier's copies must not answer a second time */
export const QUERY_FILTER = (0xffff << 16 | 0xfffd) >>> 0;
/** One vertical static copy, on the single fixed body all copies share (fewer Rapier bodies than one each), in the copy group */
const makeCopy = (r, desc) => r.world.createCollider(desc.setCollisionGroups(COPY_GROUP), r._copies);
// A circle through forEachCollider that comes without a trunk height (a building of gen, a level collider) stands 6 m tall. Plants over a level or a code-built ground bring their species' height as the 4th argument.
const UNKNOWN_TRUNK_HEIGHT = 6;

function anchors(r) {
  const a = r._anchors; a.length = 0;
  for (const s of r.engine.stream.sources(PHYSICS)) a.push(s.x, s.z);
  for (const b of r._bodies) if (!b.fixed) a.push(b._x, b._z);
  return a;
}
const PHYSICS = { physics: true };
/** Is (x, z) within the region of some anchor (REGION, plus REGION_KEEP when `was`: it is inside now). Reads the anchors of the last fixed step */
export function inRegion(r, x, z, was) {
  const a = r._anchors, reach = REGION + (was ? REGION_KEEP : 0);
  for (let i = 0; i < a.length; i += 2) if (Math.hypot(a[i] - x, a[i + 1] - z) <= reach) return true;
  return false;
}
/** Did the chunks any anchor needs change since the last call (compared in place, runs every fixed step) */
export function treesChanged(r, CH) {
  const a = anchors(r), m = r._treeMemo;
  let same = m.length === a.length * 4, k = 0;
  for (let i = 0; i < a.length; i++, k += 4) {
    if (span(m, k, a[i], REGION, CH)) same = false;
    if (span(m, k + 2, a[i], URGENT, CH)) same = false;
  }
  m.length = k;
  return !same;
}
// chunk span of [c - d, c + d] stored at m[k], m[k + 1]; true when it changed
function span(m, k, c, d, CH) {
  const lo = Math.floor((c - d) / CH), hi = Math.floor((c + d) / CH);
  if (m[k] === lo && m[k + 1] === hi) return false;
  m[k] = lo; m[k + 1] = hi; return true;
}
/** Chunks whose Chebyshev distance to (x, z) is <= d: callback fn(cx, cz, dist) for each */
function nearChunks(x, z, d, CH, fn) {
  for (let cz = Math.floor((z - d) / CH); cz <= Math.floor((z + d) / CH); cz++) for (let cx = Math.floor((x - d) / CH); cx <= Math.floor((x + d) / CH); cx++) {
    fn(cx, cz, Math.max(Math.max(cx * CH - x, x - (cx + 1) * CH, 0), Math.max(cz * CH - z, z - (cz + 1) * CH, 0)));
  }
}
/** Build / drop trunk cylinders for the chunks near the anchors (only where the terrain collider is already built). Returns true while chunks are still queued. all: no budget (as syncTerrain) */
export function syncTrees(r, CH, all = false) {
  const e = r.engine, a = anchors(r), want = new Map(), keep = new Set();
  for (let i = 0; i < a.length; i += 2) {
    nearChunks(a[i], a[i + 1], REGION + REGION_KEEP, CH, (cx, cz, d) => {
      const key = cx + ',' + cz; keep.add(key);
      if (d > REGION || !r.terrain.get(key)?.ready) return;
      const w = want.get(key);
      if (!w) want.set(key, { cx, cz, key, d });
      else if (d < w.d) w.d = d;
    });
  }
  const todo = [...want.values()].sort((p, q) => p.d - q.d);
  let budget = COLLIDERS_PER_STEP, pending = false;
  for (const { cx, cz, key, d } of todo) {
    const have = r.trees.get(key), data = e.ground.chunkCollision(cx, cz);
    if (!data) continue;
    // both tokens: the ground changing moves trunk heights, the tree circles changing (density, a felled tree) changes which trunks exist
    // and the heights: a species defined again with another height keeps its circles (and so its tree token) but needs new cylinders
    const same = have?.token === data.token && have?.trees === data.treeToken && sameHeights(have.heights, data.heights);
    if (same && have.done) continue;
    const urgent = d <= URGENT || !e.ready || all;
    if (!urgent && budget <= 0) { pending = true; continue; }   // keeps the old cylinders until its turn
    let entry = have;
    if (!same) {
      if (have) dropTrees(r, key);
      entry = { token: data.token, trees: data.treeToken, colliders: [], kinds: Object.keys(data.circles), heights: { ...data.heights }, k: 0, i: 0, done: false };
      r.trees.set(key, entry);
    }
    budget -= buildTrunks(r, entry, data, urgent ? Infinity : budget);
    if (!entry.done) pending = true;
  }
  for (const key of [...r.trees.keys()]) if (!keep.has(key)) dropTrees(r, key);
  return pending;
}
const sameHeights = (a, b) => { for (const k in b) if (a[k] !== b[k]) return false; return true; };
/** Make up to `max` more trunk cylinders of a chunk (data.circles: its [x, z, r, ...] array per species name, data.heights: each species' trunk height), from where the entry stopped last step (entry.k = the species, entry.i = the circle). Answers how many it made */
function buildTrunks(r, entry, data, max) {
  const e = r.engine, R = r.rapier;
  let n = 0;
  for (; entry.k < entry.kinds.length; entry.k++, entry.i = 0) {
    const k = data.circles[entry.kinds[entry.k]], half = data.heights[entry.kinds[entry.k]] / 2;
    for (; entry.i < k.length; entry.i += 3) {
      if (n >= max) return n;
      const x = k[entry.i], z = k[entry.i + 1], h = e.ground.height(x, z);
      entry.colliders.push(makeCopy(r, R.ColliderDesc.cylinder(half, k[entry.i + 2]).setTranslation(x, h + half, z)));
      n++;
      r._behind = true;
    }
  }
  entry.done = true;
  return n;
}
function dropColliderEntry(r, map, key) {
  const t = map.get(key);
  if (t) {
    for (const c of t.colliders) {
      r.world.removeCollider(c, false);
      r._behind = true;
    }
  }
  map.delete(key);
}
const dropTrees = (r, key) => dropColliderEntry(r, r.trees, key);
// Vegetation on a level model or code-built ground has no chunked collision: its trunks reach us only as circles through
// ground.forEachCollider (the same source character collision and path planning read). Make them cylinders around the physics sources
export function syncGroundTrees(r, src, CH) {
  const e = r.engine, G = e.ground, R = r.rapier, want = new Set();
  if (G.forEachCollider) for (const [pcx, pcz, n] of src) {
    G.forEachCollider((pcx + 0.5) * CH, (pcz + 0.5) * CH, (n + 0.5) * CH * Math.SQRT2, (x, z, rad, height = UNKNOWN_TRUNK_HEIGHT) => {
      const key = x + ',' + z + ',' + rad + ',' + height;   // the height is in the key: a species defined again taller gets new cylinders
      want.add(key);
      if (r.groundTrees.has(key)) return;
      const h = e.ground.height(x, z), half = height / 2;
      r.groundTrees.set(key, makeCopy(r, R.ColliderDesc.cylinder(half, rad).setTranslation(x, h + half, z)));
      r._behind = true;
    });
  }
  for (const [key, col] of r.groundTrees) {
    if (!want.has(key)) {
      r.world.removeCollider(col, false);
      r.groundTrees.delete(key);
      r._behind = true;
    }
  }
}
const dropTerrain = (r, key) => dropColliderEntry(r, r.terrain, key);
// Chunk copies of a ground source that left: terrain and trunks are copies of the ground too, and nothing else asks for them once chunkCollision is gone. Answers whether any went.
export function dropChunks(r) {
  if (r.engine.ground.chunkCollision || !(r.terrain.size || r.trees.size)) return false;
  for (const key of [...r.terrain.keys()]) dropTerrain(r, key);
  for (const key of [...r.trees.keys()]) dropTrees(r, key);
  return true;
}
// Houses and pillars from the collision module, as physics colliders, only those inside the physics region (a city of 3000 wall segments is not resident far from
// everything that could touch it): engine.colliders.mirror does the add / remove diff (shared with nav), `where` is the region test, and the stamp tells it the region
// moved (an anchor travelled STATICS_SLACK metres since the last look, or one came or went). This only says how one collider is built and dropped. Built lazily: the mirror lives on the colliders module, which rigid requires. A mirror knows one module, so another
// colliders module (replaces) drops the old colliders and starts a new mirror. Answers whether a collider changed.
const UP = new THREE.Vector3(0, 1, 0), Q = new THREE.Quaternion();
const STATICS_SLACK = 4;
// bumps when the anchors moved enough to change which statics are in range (REGION is 40 m, so 4 m of slack never leaves a touchable static out)
function regionStamp(r) {
  const a = anchors(r), at = r._regionAt;
  let moved = at.length !== a.length;
  for (let i = 0; i < a.length && !moved; i += 2) moved = Math.hypot(a[i] - at[i], a[i + 1] - at[i + 1]) > STATICS_SLACK;
  if (moved) { at.length = 0; at.push(...a); r._regionStamp++; }
  return r._regionStamp;
}
export function syncStatics(r) {
  r._collision.sync(() => { r._statics?.clear(true); r._statics = null; });
  r._statics ??= r.engine.colliders?.mirror({
    where(o, had) {
      const a = r._anchors, reach = REGION + (had ? REGION_KEEP : 0) + o.r;
      for (let i = 0; i < a.length; i += 2) if (Math.hypot(a[i] - o.x, a[i + 1] - o.z) <= reach) return true;
      return false;
    },
    add(type, o) {
      const R = r.rapier, g = o.y ?? r.engine.ground.height(o.x, o.z);
      Q.setFromAxisAngle(UP, o.rot ?? 0);
      const shape = type === 'box' ? R.ColliderDesc.cuboid(o.hw, o.h / 2, o.hd).setRotation({ x: Q.x, y: Q.y, z: Q.z, w: Q.w }) : R.ColliderDesc.cylinder(o.h / 2, o.r);
      const c = makeCopy(r, shape.setTranslation(o.x, g + o.h / 2, o.z));
      if (o.y == null) r._onGround.set(o, c);
      if (o.ly !== undefined) r._layered.set(c, o);
      return c;
    },
    remove(c, o) { r._onGround.delete(o); r._layered.delete(c); r.world.removeCollider(c, false); },
  }) ?? null;
  return !!r._statics?.sync(regionStamp(r));
}

/** The ground moved under a world box: a collider that stands on the ground, one with no y of its own, stands on what is there now. Mirror data keeps no height, so nothing else would tell it. No area: all of them */
export function restandStatics(r, { x0 = -Infinity, z0 = -Infinity, x1 = Infinity, z1 = Infinity } = {}) {
  for (const [o, c] of r._onGround) if (o.x + o.r >= x0 && o.x - o.r <= x1 && o.z + o.r >= z0 && o.z - o.r <= z1) { c.setTranslationWrtParent({ x: o.x, y: r.engine.ground.height(o.x, o.z) + o.h / 2, z: o.z }); r._behind = true; }   // WrtParent: an attached collider is placed relative to its body (the shared copy body sits at the origin); a plain setTranslation left queries on the old height
}

// Ground of a level (hand-built scene): one static triangle mesh, rebuilt when the level changes. The provider's staticTrimeshes names the source
// (engine.ground itself is a fresh object whenever a collider source joins, and that alone must not rebuild it). A new ground of any kind stands the world boxes on it again:
// a level at another height sends no ground:change. Answers whether the triangles changed.
export function syncLevel(r) {
  r._standOn.sync(() => restandStatics(r));
  return !!r._level.sync(() => {
    const G = r.engine.ground, old = r._levelColliders || [];
    r._levelColliders = [];   // before anything can throw: the retry must not remove these twice
    for (const c of old) r.world.removeCollider(c, false);
    const desc = t => r.rapier.ColliderDesc.trimesh(t.positions, t.indices).setFriction(0.9);
    for (const t of G.staticTrimeshes?.() ?? []) r._levelColliders.push(r.world.createCollider(desc(t)));
  });
}

// A ground with no collision of its own stands on an infinite flat plane at y = 0 (a Rapier half-space: no edge to fall off at any distance), unless the game turned it off. One more copy of the ground, so it comes and goes with the ground
// source: left standing it is an invisible floor over a level installed later. Answers whether it changed.
export const wantsFloor = r => { const G = r.engine.ground; return r.fallbackFloor && !G.chunkCollision && !G.staticTrimeshes; };
export function syncFloor(r) {
  return !!r._floor.sync(() => {
    const want = wantsFloor(r);
    if (want && !r._floorCollider) r._floorCollider = r.world.createCollider(new r.rapier.ColliderDesc(new r.rapier.HalfSpace({ x: 0, y: 1, z: 0 })));
    else if (!want && r._floorCollider) { r.world.removeCollider(r._floorCollider, false); r._floorCollider = null; }
  });
}

// ---------- Game-set body / collider state across RigidBodies._fresh ----------
// What the game wrote on a Rapier body / collider, carried onto the rebuilt one when _fresh starts the physics world over (newGame, load).
// Why: the rebuild exists so physics after newGame matches a fresh page exactly, but the game owns body.* / collider.* (direct Rapier writes are plain
// API use, as three.js writes are): gravityScale, ccd, dominance, sensor, collision groups, enabled... must survive it. A setter only runs when the
// value differs from the rebuilt default, so an untouched body is built exactly as on a fresh page (no extra mass-property or wake-up work).

const LOCKS = ['lockTranslations', 'setEnabledTranslations', 'lockRotations', 'setEnabledRotations'];

/**
 * Remember axis locks on a body: Rapier has setters but no getters for them, so the calls are recorded and replayed on a rebuilt body.
 * @internal
 */
export function recordLocks(entry, body) {
  const locks = entry._locks ??= new Map();
  for (const k of LOCKS) {
    const f = body[k];
    // the later of lockRotations / setEnabledRotations wins in Rapier, so one slot per group keeps only the last call
    body[k] = (...a) => { const g = k.includes('Rot') ? 'rot' : 'trans'; locks.delete(g); locks.set(g, [k, a]); return f.apply(body, a); };
  }
}

/** @internal Copy game-set body state from the old body onto the rebuilt one (before old.free()) */
export function carryBody(entry, o, n) {
  if (o.bodyType() !== n.bodyType()) n.setBodyType(o.bodyType(), false);
  if (o.gravityScale() !== n.gravityScale()) n.setGravityScale(o.gravityScale(), false);
  if (o.isCcdEnabled() !== n.isCcdEnabled()) n.enableCcd(o.isCcdEnabled());
  if (o.softCcdPrediction() !== n.softCcdPrediction()) n.setSoftCcdPrediction(o.softCcdPrediction());
  if (o.dominanceGroup() !== n.dominanceGroup()) n.setDominanceGroup(o.dominanceGroup());
  if (o.additionalSolverIterations() !== n.additionalSolverIterations()) n.setAdditionalSolverIterations(o.additionalSolverIterations());
  // damping is not copied: the engine writes it itself (buoyancy swaps in water drag) and rebuilds from the entry's damping / angularDamping
  if (o.userData !== undefined) n.userData = o.userData;
  // wakeUp (the last argument) is false: a rebuilt body starts like a fresh one
  for (const [k, a] of entry._locks?.values() ?? []) n[k](...a.slice(0, k.startsWith('lock') ? 1 : 3), false);
  recordLocks(entry, n);
  if (!o.isEnabled()) n.setEnabled(false);
}

/** @internal Copy the solver settings a game wrote on the old world (numSolverIterations, maxCcdSubsteps, contact_natural_frequency...) onto the rebuilt one.
 *  Every Rapier setter with a getter but dt (the engine writes the timestep each step), read from the prototype so a setting a Rapier update adds is carried too.
 *  contact_natural_frequency has no getter in rapier3d-compat 0.21: it is read back from contact_erp (erp = a·f / (a·f + c), a = 2π·dt, c Rapier's
 *  hidden damping term), with c measured on the new world by setting a known frequency there, so no Rapier constant is copied here */
export function carryWorld(o, n) {
  const proto = Object.getPrototypeOf(o), d = k => Object.getOwnPropertyDescriptor(proto, k);
  for (const k of Object.getOwnPropertyNames(proto)) if (k !== 'dt' && d(k).set && d(k).get && o[k] !== n[k]) n[k] = o[k];
  copyContactFrequency(o, n);
}

/** @internal Copy game-set collider state from the old collider onto the one rebuilt from the entry's desc */
export function carryCollider(o, n) {
  const pairs = [['isSensor', 'setSensor'], ['collisionGroups', 'setCollisionGroups'], ['solverGroups', 'setSolverGroups'], ['friction', 'setFriction'],
    ['restitution', 'setRestitution'], ['frictionCombineRule', 'setFrictionCombineRule'], ['restitutionCombineRule', 'setRestitutionCombineRule'],
    ['activeEvents', 'setActiveEvents'], ['activeHooks', 'setActiveHooks'], ['activeCollisionTypes', 'setActiveCollisionTypes'],
    ['contactForceEventThreshold', 'setContactForceEventThreshold'], ['contactSkin', 'setContactSkin'], ['mass', 'setMass']];
  for (const [get, set] of pairs) { const v = o[get](); if (v !== n[get]()) n[set](v); }
  if (!o.isEnabled()) n.setEnabled(false);
}
