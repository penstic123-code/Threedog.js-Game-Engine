// Navmesh (Recast): the fine path layer; game code should always call the public async API `engine.characters.findPath` (worker-backed; uses navmesh automatically and falls back to A* when not installed).
//   engine.use(level({ url }), world(), colliders(), characters(), nav({ agentRadius: 0.4 }));
// Once installed, engine.nav exposes internal synchronous `findPath(from, to)` (for engine/worker use) and native objects navMesh / query / tileCache / crowd / helper.
// version: +1 on every rebuild / unload. Native objects (crowd agents etc.) are destroyed on rebuild; code that cached them keeps the object and compares it (NPCs compare crowd): version counts per module, so a replaced nav can show the same number.
//
// Two grounds, one owner each. A level (ground with staticTrimeshes): one TileCache mesh cut when it loads; boxes/circles in the collision module are TileCache
// obstacles, synced on add/remove. Terrain (no staticTrimeshes, engine.terrain): Recast tiles cut around the stream sources and the paths asked for, trees and colliders
// rasterised into each tile, terrain.edit re-cutting only the tiles it touches (terrainTiles.js). Terrain keeps a tile set per body class the paths asked for (bodyClass.js, the coarse layer's classes), and links are part of each tile's input. Recast (728 KB, 218 KB gzipped) starts loading when nav() is installed.
// Body sizes: Recast bakes the body's radius into the mesh, so a mesh is good for one size (Recast's own advice, and what Unreal's supported agents do: one mesh per size).
// api itself is the mesh of agentRadius; a findPath for another radius gets its own, built the first time that size is asked for and kept in api.meshes until the next rebuild or unload.
// Radii that round to the same cells share one. Each has its own tile cache, obstacles and seated links; revision covers them all, and a game with one size pays for nothing else.
// Collider layers (colliders.add { layer }) work the same way: a path for a body that passes some layers gets a mesh where colliders of those layers cut nothing,
// keyed by size and layer list. Why a mesh and not a Detour query filter: the tile cache cuts an obstacle out of the mesh for every query, and an obstacle that only
// marks polygons is not in this Recast build; Godot's advice for agents that need different geometry is the same, a map of their own. A game without layers builds none.
// Sizes the game declares (nav({ sizes }), and every Character's radius and passes) are cut at load, behind the loading screen. A size that first appears while the game runs is cut in a worker
// (lane 'navbuild', buildWorker.js) and imported as bytes: until it is there that mesh is pending (a sync findPath says notReady and warns, an async one waits in its queue). With no worker
// (threads off or crashed) the same code cuts on the main thread.
// A full obstacle pool grows the same way: the mesh is cut again with twice the room in the worker while the old one keeps answering, and the new one replaces it when it is imported.
// Links (Recast off-mesh connections): nav({ links: [{ id, from, to }] }) joins two places a walker cannot walk between, a gap to jump or a ladder to climb.
// generateTileCache has no offMeshConnections option (generateTiledNavMesh does), so they go in through the tile cache's mesh process, which Detour runs for
// every tile it builds: a tile rebuilt around an obstacle gets them back the same way. They live in the tile data, so exportMesh carries them to the path worker.
import { readParams, keysSchema } from '../../core/base/params.js';
import { xzOf, yOf } from '../../core/base/math.js';
import { follows } from '../../core/base/follows.js';
import { navSearch, OPTS } from './navPath.js';
import { sameFloor } from '../../core/scene/floor.js';
import { warnOnce } from '../../core/base/validate.js';
import { coded, codedError } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { passesOf, passesThrough } from '../collision/grid.js';
import { TerrainTiles } from './terrainTiles.js';
import { ladder, bodyClass } from './bodyClass.js';
import { linkMeshProcess, cutTileCache, buildHandler } from './buildJob.js';

const NAV_PARAMS = keysSchema(['cellSize', 'agentRadius', 'agentHeight', 'maxClimb', 'maxSlope', 'tileSize', 'crowd', 'debug', 'maxAgents', 'arrive', 'links', 'sizes']);
const SIZE_PARAMS = keysSchema(['radius', 'passes']);
const LINK_PARAMS = keysSchema(['id', 'from', 'to', 'oneWay', 'radius']);
const ANY_FLOOR = { halfExtents: { ...OPTS.halfExtents, y: 1e4 } };   // the search's reach sideways, every floor up and down: what stands at this spot, however far the height given is
const BASE = 'agent';   // the size of the mesh cut for agentRadius, which is api itself: cells alone can't name it, a wider body in the same cells needs more room round an obstacle
/**
 * TileCache obstacle pool, per mesh. Detour fixes it when the cache is made, so a mesh starts at FIRST_OBSTACLES and, when an add is refused, is cut again with twice
 * the room (grow()): a city of 3000 wall pieces needs more than a village, and a game cannot know its count up front. LAST_OBSTACLES only ends a loop a broken add would make.
 */
const FIRST_OBSTACLES = 1024, LAST_OBSTACLES = 1 << 20;
const NO_LINK = -1;   // Detour's DT_NULL_LINK, the end of a polygon's link list: 0xffffffff in C++, but the wrapper reads it back signed

export function nav(opts = {}) {
  readParams('nav', NAV_PARAMS, opts);
  // maxAgents: the crowd's fixed capacity (a crowd scene needs more than 128 agents). The obstacle pool has no option: it grows with the colliders (grow()).
  // arrive: meters past the character's radius a path may end short of its goal and still count as arrived (a ledge-strict platformer wants less)
  const { cellSize = 0.3, tileSize = 32, crowd = false, debug = false, maxAgents = 128, arrive = 0.6, links = [], sizes = [] } = opts;
  for (const l of links) readParams('nav links', LINK_PARAMS, l);
  for (const s of sizes) readParams('nav sizes', SIZE_PARAMS, s);
  // agent size defaults come from engine.control.movement (filled at install); opts values override them
  let agentRadius, agentHeight, maxClimb, maxSlope;
  let revision = 0;
  let e = null, lib = null, gen = null, wasm = null;   // wasm: the recast import + init begun at install
  // owed: a level mesh is due and not finished (level loaded, build not run yet or still cutting its declared sizes). The one ready truth: the load gate
  // (isReady) and async pathfinding (building) both read it, so neither the loading screen nor a path goes ahead on collision A* while a mesh is coming.
  // buildSeq: the latest build; an older one that finishes late does not clear owed for the newer
  let owed = false, buildSeq = 0;
  let lane = null, lateBuilds = 0, epoch = 0;   // the build worker's lane; meshes a path asked for before anyone declared the size; epoch: +1 per unload, so a cut that comes back after one is dropped
  const declared = new Map();   // key -> { radius, passes }: the body sizes the game declared (nav({ sizes }), declare()), cut with the level
  const processes = new Map();   // size -> what runs for every tile built, with links only: without them the generator's default is the same thing
  const cellsOf = r => Math.ceil(+(r / cellSize).toFixed(6));   // rounded first: 0.9 / 0.3 is a hair over 3

  const api = {
    ready: false, agent: null, links: [], navMesh: null, query: null, tileCache: null, crowd: null, helper: null,
    /** @internal this mesh's body: its size in api.meshes, walkableRadius in cells, the radius obstacles are grown by; obstacles: engine.colliders.mirror, collider -> its Recast obstacles (big boxes are cut into several pieces), of the collision module obstaclesOf. A mesh of another size has these too */
    /** @internal the terrain tiles (terrainTiles.js) when the ground is terrain, else null; tiled: this mesh is one, the path worker mirrors it tile by tile */
    terrain: null, tiled: false,
    size: BASE, cells: 0, radius: 0, obstacles: null, capacity: FIRST_OBSTACLES, full: false, growing: null, obstaclesOf: follows(() => e?.colliders ?? null),
    /** @internal size -> mesh ({ query, navMesh, links, ... }), this one included: async pathfinding looks a batch's mesh up here */
    meshes: new Map(),
    /** +1 on rebuild / unload: code that cached native objects such as crowd agents must re-create them when it changes */
    version: 0,
    /**
     * @internal Internal synchronous navmesh query [{ x, z }...] (meters) from `from` to `to`; null if not ready or unreachable.
     * Game code should call the public async API `engine.characters.findPath(from, to, done)` instead.
     * Pass { detailed: true } to get { status: 'ok' | 'noPath' | 'notReady', path }.
     */
    findPath(from, to, o = {}) {
      syncObstacles();
      const res = search(from, to, o);
      return o.detailed ? res : res.path;
    },
    /** @internal +1 whenever the walkable mesh changes (rebuild, unload, obstacle sync): async pathfinding re-sends the mesh to its workers and redoes answers computed on an older one */
    /** Any walkable change. A read of it is a read of the mesh, so it syncs first: a frozen engine runs no step, and a cached path asks here */
    get revision() { syncObstacles(); return revision; },
    /** @internal a mesh as bytes, imported by the pathfinding worker */
    exportMesh(m = api) { return lib.exportNavMesh(m.navMesh); },
    /** @internal the mesh for a body of this radius that goes through colliders of these layers, built the first time it is asked for; no radius: agentRadius. A mesh the build refused has no query, and every path on it is noPath */
    mesh(radius = agentRadius, passes, declaring = false) {
      if (!(radius >= 0)) throw codedError('character-option', `nav: a path's radius is a number of meters, 0 or more, got ${radius}`);
      if (api.terrain) return terrainSet(radius);   // layers (passes) are not told apart on terrain: colliders are input geometry of the tiles
      // a structured key: a layer name may hold a comma, and joined text would make the one layer "a,b" the same body as the two layers a and b
      const c = cellsOf(radius), size = c === api.cells && radius <= agentRadius ? BASE : c, through = passesOf('nav: passes', passes), key = through ? JSON.stringify([size, ...through]) : size;
      return api.meshes.get(key) ?? extraMesh(key, size, through, declaring);
    },
    /** @internal A body size the game will use: cut with the level, or at once (in the worker) when the level mesh is cut already, so its first path finds the mesh there. Characters call it with their radius and passes */
    declare(radius, passes) {
      const key = JSON.stringify([radius, passes ?? null]);
      if (declared.has(key)) return;
      declared.set(key, { radius, passes });
      if (api.navMesh && !api.terrain) api.mesh(radius, passes, true);   // navMesh, not ready: a size declared while build() waits for the others is cut too
    },
    /**
     * @internal is the mesh of this body still coming: the level mesh is owed (being built), or this size is being cut in the worker. Async pathfinding keeps its request
     * queued meanwhile. No radius: is the level mesh itself owed. Terrain tile sets are cut tile by tile, never pending as a whole
     */
    building(radius, passes) { return owed || (api.ready && !api.terrain && !!api.mesh(radius, passes).pending); },
    /**
     * @internal The one rule for a position given to the navmesh (search, links, async paths, crowd goals). No height: the ground. A height picks the nearest surface of the mesh at that
     * spot, which is what tells the floors of a building apart, and the point lands on it: a crowd target looks only a little way up and down. A height farther than a body from
     * every surface was not meant as a floor ([x, 0, z] on ground at 8), so it also warns. Before the mesh exists it stays as given; seatLinks asks again once it does.
     * m: the mesh the point is for: a passage only a small body fits is on no other
     */
    point(p, m = api) {
      syncObstacles();
      const [x, z] = xzOf(p), y = yOf(p);
      if (y === undefined) {
        const h = e.ground.height(x, z);
        if (Number.isFinite(h)) return { x, y: h, z };
        const near = m.query?.findNearestPoly({ x, y: 0, z }, ANY_FLOOR);
        return { x, y: near?.success && near.nearestRef ? near.nearestPoint.y : 0, z };
      }
      const near = m.query?.findNearestPoly({ x, y, z }, ANY_FLOOR);
      if (!near?.success || !near.nearestRef) return { x, y, z };
      const floor = near.nearestPoint.y, r = v => +v.toFixed(2);
      if (!sameFloor(y, floor, e.movement.height)) warnOnce(coded('nav-height', `nav: height ${r(y)} at x ${r(x)}, z ${r(z)} is on no floor, so ${r(floor)} is used, the nearest walkable surface there`), 'nav-height');
      return { x, y: floor, z };
    },
    /** @internal how far (m) a search may end from its goal for a body of this radius; the path search and the worker read it */
    reach(radius) { return (radius ?? agentRadius) + arrive; },
    /** @internal Unload the navmesh (frees native objects; level unload and module dispose call it); afterwards characters.findPath falls back to A*. Not public: a game that calls it leaves navigation unavailable until the next level load */
    _dispose() {
      api.ready = false; api.version++; revision++; epoch++; api.growing = null;
      if (api.helper) e.remove(api.helper);   // the debug mesh is built by us: remove it completely
      api.crowd?.destroy();
      if (api.terrain) {   // each tile set owns its mesh: freed once, there
        for (const m of api.meshes.values()) if (m !== api) { m.query.destroy(); m.terrain.dispose(); m.navMesh = m.query = null; }
        api.query.destroy(); api.terrain.dispose(); Object.assign(api, { terrain: null, tiled: false, navMesh: null, query: null });
      }
      for (const m of api.meshes.values()) { m.tileCache?.destroy(); m.navMesh?.destroy(); m.query?.destroy(); }
      for (const p of processes.values()) p.destroy?.();
      processes.clear();
      Object.assign(api, { navMesh: null, query: null, tileCache: null, crowd: null, helper: null });
      api.obstacles?.clear();
      api.meshes.clear(); api.meshes.set(BASE, api);
    },
  };

  function search(from, to, o) {
    if (!api.ready) return { status: 'notReady', path: null };
    const m = api.mesh(o.radius, o.passes);
    if (m.pending) {   // being cut in the worker: no answer yet, and a size the game never declared is worth saying so
      if (m.late) warnOnce(coded('nav-pending', `nav: no mesh for a body of radius ${o.radius} yet, it is being built; declare the size when the game loads (nav({ sizes }) or a character with that radius) so the first path finds it`), 'nav-pending');
      return { status: 'notReady', path: null };
    }
    return navSearch(m, api.point(from, m), api.point(to, m), api.reach(o.radius), e.movement.height);
  }

  /** Walkable triangle mesh of the ground (world coordinates), merged into one */
  function geometry() {
    const G = e.ground;
    const list = G.staticTrimeshes?.() || [];
    let n = 0, m = 0;
    for (const t of list) { n += t.positions.length; m += t.indices.length; }
    const positions = new Float32Array(n), indices = new Uint32Array(m);
    let pn = 0, im = 0;
    for (const t of list) { positions.set(t.positions, pn); for (let i = 0; i < t.indices.length; i++) indices[im + i] = t.indices[i] + pn / 3; pn += t.positions.length; im += t.indices.length; }
    return { positions, indices };
  }

  /** The links with their ends in 3D (a y left out is the ground there) and the catch radius: the mesh stops the agent radius, rounded up to cells, plus up to a cell short of an edge, and a ladder stands a little off that edge */
  function placeLinks(m) {
    return links.map((l, i) => ({ id: l.id ?? i, from: api.point(l.from, m), to: api.point(l.to, m), oneWay: !!l.oneWay, radius: l.radius ?? m.radius + cellSize * 3 }));
  }
  /** The mesh process of a size: the links that start in each tile built, read from the mesh as it is now (seatLinks moves them) */
  function linkProcess(size) {
    if (!processes.has(size)) processes.set(size, linkMeshProcess(lib, () => api.meshes.get(size).links));
    return processes.get(size);
  }
  /** The indexes of the links attached at both ends */
  function joinedLinks(m) {
    const mesh = m.navMesh, joined = new Set();
    for (let t = 0; t < mesh.getMaxTiles(); t++) {
      const tile = mesh.getTile(t), h = tile.header();
      for (let i = 0; h && i < h.offMeshConCount(); i++) {
        let ends = 0;
        for (let k = tile.polys(h.offMeshBase() + i).firstLink(); (k | 0) !== NO_LINK; k = tile.links(k).next()) ends++;
        if (ends >= 2) joined.add(tile.offMeshCons(i).userId());
      }
    }
    return joined;
  }
  /** Where an end meets the ground it reaches: on that ground and inside its tile (a tile's far edge belongs to the next one), or the end as given when it reaches none */
  function seat(m, p, radius) {
    const near = m.query.findNearestPoly(p, { halfExtents: { x: radius, y: maxClimb, z: radius } });
    if (!near.success || !near.nearestRef) return p;
    const h = m.navMesh.getTileAndPolyByRef(near.nearestRef).tile.header(), { x, y, z } = near.nearestPoint, pad = cellSize / 4;
    const within = (v, axis) => Math.min(Math.max(v, h.bmin(axis) + pad), h.bmax(axis) - pad);
    return { x: within(x, 0), y, z: within(z, 2) };
  }
  /**
   * Links on the finished mesh. Detour files an end under the tile its x, z fall in and looks for ground in that tile alone, so an end beside a tile's edge with its
   * ground across the edge stays loose (a ladder under a deck that starts in the next tile), and a start in a tile with no ground is dropped. Each end moves onto its
   * ground, and the tiles its start left and joined are rebuilt with it. m.links is then where walkers really step on and land, which a crowd NPC reads. On the ground
   * an end needs no reach beyond a cell or two, so an obstacle standing on it cuts the link and does not leave it hooked to ground past the obstacle.
   * A link Detour still could not attach at both ends does nothing, silently: say so once, at the build. Only for agentRadius: a ledge too narrow for a wide body is that body's limit, not the game's mistake.
   */
  function seatLinks(m) {
    if (!m.links.length) return;
    const tiles = new Map(), note = p => { const t = m.navMesh.calcTileLoc(p), x = t.tileX(), y = t.tileY(); tiles.set(`${x},${y}`, [x, y]); };
    for (const l of m.links) { note(l.from); l.from = seat(m, api.point(l.from, m), l.radius); l.to = seat(m, api.point(l.to, m), l.radius); l.radius = cellSize * 2; note(l.from); }
    for (const [x, y] of tiles.values()) m.tileCache.buildNavMeshTilesAt(x, y, m.navMesh);
    if (m !== api) return;
    const joined = joinedLinks(m);
    m.links.forEach((l, i) => { if (!joined.has(i)) warnOnce(coded('nav-link', `nav: link "${l.id}" does not join the mesh at both ends, so no path uses it`)); });
  }

  /** The cut of m's body out of the ground as a job for cutTileCache / the build worker; links: placeLinks(m), kept apart from m.links until the cut is adopted */
  function cutJob(m, { positions, indices }, links) {
    const ch = cellSize / 2;
    return { positions, indices, links: links.map(l => ({ ...l })), cfg: {
      cs: cellSize, ch, tileSize, expectedLayersPerTile: 4, maxObstacles: m.capacity,
      walkableSlopeAngle: maxSlope, walkableHeight: Math.ceil(agentHeight / ch), walkableClimb: Math.ceil(maxClimb / ch), walkableRadius: m.cells } };
  }
  /**
   * A cut mesh into m (links seated on it); the tile cache's mesh process is the size's, which reads m.links. A mesh that had one (its obstacle pool grew) frees it and its obstacles
   * are added anew by the next sync. The agent's mesh carries the crowd, which holds the old navMesh: a new crowd, and version moves so NPCs re-create their agents (header).
   */
  function adopt(m, tileCache, navMesh) {
    const replaced = !!m.tileCache;
    if (replaced) { m.full = false; m.obstacles?.clear(); m.tileCache.destroy(); m.navMesh.destroy(); m.query.destroy(); }
    m.tileCache = tileCache; m.navMesh = navMesh;
    m.query = new lib.NavMeshQuery(navMesh);
    seatLinks(m);
    if (!replaced || m !== api) return;
    api.version++;
    if (api.crowd) { api.crowd.destroy(); api.crowd = new lib.Crowd(api.navMesh, { maxAgents, maxAgentRadius: agentRadius * 2 }); }
    if (api.helper) { e.remove(api.helper); api.helper = null; }   // drew the old mesh; debug draws again from the next build
  }
  /** Cut the mesh of m's body out of the ground on this thread; false when Recast refuses */
  function cut(m, ground) {
    m.links = placeLinks(m);
    const job = cutJob(m, ground, m.links), r = cutTileCache(lib, gen, job, job.links.length ? linkProcess(m.size) : undefined);
    if (!r.success) { warnOnce(coded('nav-build', 'nav: ' + r.error)); return false; }
    adopt(m, r.tileCache, r.navMesh);
    return true;
  }
  /** The build worker's lane; its main-thread fallback hands the handler the Recast this module loaded */
  function buildLane() {
    return lane ??= e.threads.lane({ name: 'navbuild', create: () => new Worker(new URL('./buildWorker.js', import.meta.url), { type: 'module' }), local: () => buildHandler(() => lib, () => gen) });
  }
  /** Cut m's mesh in the build worker and import the bytes: the main thread pays only the import. Resolves true when m has its mesh */
  async function cutAsync(m) {
    const at = epoch, links = placeLinks(m), job = cutJob(m, geometry(), links), current = () => epoch === at && api.meshes.get(m.size) === m;   // not current: unloaded or rebuilt while it was cut, that level is gone
    let reply;
    try { reply = await buildLane().run(job, [job.positions.buffer, job.indices.buffer]); }
    catch { return current() && cut(m, geometry()); }   // the worker died after taking the buffers: cut it here instead
    if (!current()) return false;
    if (reply.error) { warnOnce(coded('nav-build', 'nav: ' + reply.error)); return false; }
    m.links = links;   // only now: until the new mesh is there the old one (a grown pool) rebuilds its tiles with the links it has
    const process = linkProcess(m.size), r = lib.importTileCache(reply.data, process);
    adopt(m, r.tileCache, r.navMesh);
    return true;
  }

  /**
   * The mesh of a size (and layer list) no one asked for before; key names it in api.meshes. The whole cell counts as its radius: it stands for every body that rounds to it, the agent's own size keeps the agent's.
   * passes: colliders of these layers cut nothing in it. It takes no part in revision: nothing walkable changed, and async pathfinding sends each mesh when a batch first needs it.
   * It is cut in the worker: m.pending until then, m.built the promise of that
   */
  function extraMesh(key, size, passes, declaring) {
    const cells = size === BASE ? api.cells : size, m = { size: key, cells, radius: size === BASE ? api.radius : cells * cellSize, passes, links: [], capacity: FIRST_OBSTACLES, full: false, growing: null, tileCache: null, navMesh: null, query: null, obstacles: null, obstaclesOf: follows(() => e.colliders ?? null), pending: true, late: !declaring };
    api.meshes.set(key, m);
    if (m.late) lateBuilds++;
    m.built = cutAsync(m).then(ok => { if (ok) syncMesh(m); }, err => reportError(e, err, 'nav build', { soft: true })).finally(() => { m.pending = false; });
    return m;
  }

  async function build() {
    const seq = ++buildSeq;
    owed = true;
    try { await cutLevel(); } finally { if (seq === buildSeq) owed = false; }
  }
  async function cutLevel() {
    if (api.navMesh) api._dispose();   // the mesh of a build still cutting its declared sizes (not ready yet) is freed too
    if (!e.ground.staticTrimeshes && e.terrain) return terrainMesh();
    const ground = geometry();
    if (!ground.indices.length || !cut(api, ground)) return;
    if (crowd) api.crowd = new lib.Crowd(api.navMesh, { maxAgents, maxAgentRadius: agentRadius * 2 });
    const built = api.navMesh;   // the mesh of this build: an unload or rebuild during the waits below replaces it (dispose clears it to null)
    // the sizes the game declared, cut now while the loading screen is up (init awaits build). ready comes after them: a declared size's first path finds its mesh
    const early = [];
    for (const { radius, passes } of declared.values()) early.push(api.mesh(radius, passes, true).built);
    await Promise.all(early);
    if (api.navMesh !== built) return;   // unloaded or rebuilt meanwhile: that build is gone
    api.ready = true; api.version++; revision++;
    syncObstacles();
    if (debug) {
      const three = await import('@recast-navigation/three');
      if (api.navMesh !== built) return;   // unloaded or rebuilt while the import ran: that mesh is gone (dispose clears it), a helper of it would draw freed data
      api.helper = new three.NavMeshHelper(api.navMesh);
      api.helper.position.y = 0.05; e.add(api.helper, { owner: 'engine:nav' });
    }
  }

  /** Terrain: an empty tiled mesh, filled tile by tile around the stream sources and the paths asked for (terrainTiles.js) */
  function terrainMesh() {
    const t = new TerrainTiles(e, lib, { gen, cellSize, cells: api.cells, agent: api.agent }, () => { revision++; });
    t.size = BASE;
    Object.assign(api, { terrain: t, tiled: true, navMesh: t.navMesh, query: new lib.NavMeshQuery(t.navMesh), links: [] });
    if (crowd) api.crowd = new lib.Crowd(api.navMesh, { maxAgents, maxAgentRadius: agentRadius * 2 });
    api.ready = true; api.version++; revision++;
    t.links = api.links = placeLinks(api);
    t.announce(BASE, api.version, api.links);
  }
  /**
   * The tile set of a body on terrain: its radius rounded up to a class of the coarse layer (bodyClass), the default class being the mesh itself. A set is made the first time a
   * body of its class asks (its tiles are then cut as a path needs them, like the default's), so a game with one body size pays for one.
   */
  function terrainSet(radius) {
    const i = bodyClass(e, radius), r = ladder(e)[i], cells = cellsOf(r);
    if (!i || cells <= api.cells) return api;
    if (api.meshes.has(cells)) return api.meshes.get(cells);
    const t = new TerrainTiles(e, lib, { gen, cellSize, cells, agent: api.agent }, () => { revision++; });
    t.size = cells;
    const m = { size: cells, cells, radius: cells * cellSize, passes: undefined, links: [], terrain: t, tiled: true, navMesh: t.navMesh, query: new lib.NavMeshQuery(t.navMesh) };
    t.links = m.links = placeLinks(m);
    api.meshes.set(cells, m);
    t.announce(cells, api.version, m.links);
    return m;
  }

  // collision-module colliders -> TileCache obstacles (engine.colliders.mirror diffs add / remove, shared with rigid), then rebuild affected tiles
  function obstacle(m, type, o) {
    const tc = m.tileCache, list = [];
    // request() keeps Detour's request queue from overflowing, so a failure left here is the obstacle pool itself: syncMesh grows it
    const added = res => { if (res.success) list.push(res.obstacle); else m.full = true; };
    if (passesThrough(o, m.passes)) return list;   // a gate this mesh's bodies walk through: no piece, and remove() has nothing to drop
    const y = (o.y ?? e.ground.height(o.x, o.z)) - maxClimb, h = (o.h ?? 6) + maxClimb;   // extend a bit downward: Recast ignores a bottom face lying exactly on the ground
    if (type === 'box') {
      // one obstacle affects at most 8 tiles: cut big boxes into pieces no larger than half a tile (along the box's own orientation)
      const hw = o.hw + m.radius, hd = o.hd + m.radius, piece = tileSize * cellSize / 2;   // add the agent radius so agents don't hug walls
      const nx = Math.ceil(hw * 2 / piece), nz = Math.ceil(hd * 2 / piece), c = Math.cos(o.rot), sn = Math.sin(o.rot);
      for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
        const lx = -hw + (i + 0.5) * hw * 2 / nx, lz = -hd + (j + 0.5) * hd * 2 / nz;
        added(request(m, () => tc.addBoxObstacle({ x: o.x + lx * c + lz * sn, y: y + h / 2, z: o.z - lx * sn + lz * c }, { x: hw / nx, y: h / 2, z: hd / nz }, -o.rot)));   // Detour's rotation direction is opposite to three's
      }
    } else added(request(m, () => tc.addCylinderObstacle({ x: o.x, y, z: o.z }, o.r + m.radius, h)));
    return list;
  }
  /** One mesh's obstacles up to date; true when any changed */
  function syncMesh(m) {
    if (!m.tileCache) return false;
    const col = e.colliders ?? null, swapped = m.obstaclesOf.sync(() => { m.obstacles?.clear(true); m.obstacles = null; });
    if (!col && !swapped) return false;
    m.obstacles ??= col?.mirror({ add: (type, o) => obstacle(m, type, o), remove: list => { for (const ob of list) request(m, () => m.tileCache.removeObstacle(ob)); } }) ?? null;
    if (!m.obstacles?.sync() && !swapped) return false;
    flush(m);
    if (m.full) grow(m);
    return true;
  }
  /**
   * The pool refused an obstacle: cut the mesh again with twice the room in the worker. The old mesh keeps answering paths (without the obstacles it refused) until the new one is imported;
   * the sync after that adds every obstacle anew, and if they still do not fit this runs again.
   */
  async function grow(m) {
    if (m.growing) return;
    const at = epoch;
    try {
      // Seating links can already have synced the new cache. Its mirror will skip a second sync at the same version, so read full here.
      while (m.full) {
        if (m.capacity >= LAST_OBSTACLES) return warnOnce(coded('nav-build', `nav: ${LAST_OBSTACLES} obstacles do not fit one navmesh, so some colliders cut nothing out of it`));
        m.full = false; m.capacity *= 2;
        m.growing = cutAsync(m);
        if (!await m.growing || at !== epoch) return;
        syncObstacles();
      }
    } catch (err) { reportError(e, err, 'nav build', { soft: true }); }
    finally { if (at === epoch) m.growing = null; }
  }
  function syncObstacles() {
    if (!api.ready || api.tiled) return;   // terrain: colliders are input geometry, terrainTiles.js re-cuts the tiles under them
    let changed = false;
    for (const m of api.meshes.values()) changed = syncMesh(m) || changed;
    if (!changed) return;
    revision++;
    api.helper?.update();
  }
  // obstacle requests are processed once a batch has built up, until all tiles are rebuilt. Detour holds at most 64 pending requests
  // (dtTileCache MAX_REQUESTS) and fails the rest, so every add / remove goes through request(): flushed before the queue fills, per piece,
  // not per box (a big wall box is cut into dozens of pieces, and the ones past 64 were dropped and paths ran through the wall)
  const BATCH = 48;
  let queued = 0;
  function flush(m) { queued = 0; for (let i = 0; i < 256 && !m.tileCache.update(m.navMesh).upToDate; i++); }
  function request(m, fn) { if (queued >= BATCH) flush(m); const res = fn(); if (res.success) queued++; return res; }

  return {
    name: 'nav', skipKind: 'none', type: 'world', provides: ['nav'], optional: { colliders: 'walls and obstacles are not cut out of the navmesh', level: 'no level mesh to build from', terrain: 'no terrain tiles: with no level either, paths stay on A*', characters: 'no path lane, so no terrain tiles are cut' }, params: NAV_PARAMS, options: opts, label: 'Navmesh',
    install(engine, ctx) {
      e = engine;
      e.i18n.set({ 'zh-CN': { 'module.nav': '导航网格' }, en: { 'module.nav': 'navmesh' } });
      const mv = e.movement;
      ({ agentRadius = mv.radius, agentHeight = mv.height, maxClimb = mv.stepHeight, maxSlope = mv.maxSlope } = opts);
      api.agent = { radius: agentRadius, height: agentHeight, maxClimb, maxSlope };
      api.radius = agentRadius; api.cells = cellsOf(agentRadius); api.meshes.set(BASE, api);
      for (const s of sizes) declared.set(JSON.stringify([s.radius, s.passes ?? null]), s);
    ctx.track(e.events.on('level:loaded', () => { if (lib) build().catch(err => reportError(e, err, 'nav build', { soft: true })); else owed = true; }));
      ctx.track(e.events.on('ground:change', box => { for (const m of api.meshes.values()) m.terrain?.drop(box); }));   // a level mesh stays as loaded: levels are not edited, terrain is
      ctx.track(e.events.on('level:unloaded', () => { owed = false; buildSeq++; if (api.navMesh) api._dispose(); }));   // every size was cut from the level that left
      owed = !!e.level?.ready || (!!e.terrain && !e.ground.staticTrimeshes);   // installed after the level loaded (that event is gone), or terrain: init builds the mesh
      // fetch and compile the WASM from install on, so it loads while the page builds the world instead of inside start()'s module inits
      wasm = Promise.all([import('@recast-navigation/core'), import('@recast-navigation/generators')]).then(async ([l, g]) => { await l.init(); return [l, g]; });
      wasm.catch(() => { owed = false; });   // a failure is reported by init (which awaits the same promise); no mesh is coming, so paths stand on A* rather than wait
      return api;
    },
    async init(_e, ctx) {
      [lib, gen] = await wasm;
      if (ctx?.signal?.aborted) return;
      if (owed) await build();
    },
    isReady() { return !!lib && !owed; },
    fixed() {
      if (api.terrain) for (const m of api.meshes.values()) m.terrain.fixed();
      syncObstacles();
      const wdt = e.time.dt('world');
      if (wdt > 0) api.crowd?.update(wdt);
    },
    describe() { return { ready: api.ready, version: api.version, obstacles: api.obstacles?.size ?? 0, capacity: api.capacity, links: api.links.length, meshes: api.ready ? api.meshes.size : 0, lateBuilds, tiles: api.terrain ? [...api.meshes.values()].reduce((n, m) => n + m.terrain.cuts, 0) : 0 }; },
    // engine.dispose(): the Recast navMesh / query / tileCache / crowd live in the WASM heap, not in JS, so the garbage collector never frees
    // them; an editor or test that makes engines over and over would grow that heap every time
    dispose() { api._dispose(); lane?.dispose(); lane = null; },   // the build lane is this module's: left open it would keep a worker and a slot of the thread budget per unload
  };
}

export const handRolled = 'none: a pathfinder of its own is explicitly allowed';
