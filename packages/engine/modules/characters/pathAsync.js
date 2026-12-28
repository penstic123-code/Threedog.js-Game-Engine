// engine.characters.findPath: many paths off the main thread, answered on a fixed step (part of the characters module).
// Requests queue up; each fixed step at most pathsPerStep of them leave as one batch (counted in requests, not milliseconds, so the result never depends on machine speed).
// A batch runs in an engine.threads lane (pathWorker.js) and lands PATH_LAG steps later through engine._commits; late or no workers -> the same
// solver runs here, sliced (see below), starting at the due step. The batch is tagged with the walkable state it was computed on (navmesh revision or collision version);
// if that changed before it lands, it is recomputed here on the current state, so threads on / off / slow / crashed give the same paths.
// The contract is the answer, not the step: threads on or off, the same request gets the same path; the step it lands on may differ (a worker reply arrives when it
// arrives), and the engine promises no step, across threads or machines. What is held is that the main thread never pays for a long step.
// Long asks first get a route over the portal graph (pathCoarse.js). Threads on: the main thread only samples block lattices (BlockSampler, one slice each) and the path
// worker links them and searches (a route it has not answered within ROUTE_LAG steps is searched here, as a late batch is solved here); threads 0: the same graph is built and searched here.
// Everything that runs on the main thread is sliced: lattice samples, threads-0 block links and route searches, and a late batch's fine searches (astar.js findPathSteps)
// each yield a slice of about half a millisecond, and every fixed step spends SLICES_PER_STEP of them in all.
// (engine.jobs packs slices by real time, so a busy machine would spend more of a step on paths; a count keeps the step's cost flat.)
// A request belongs to the world it was asked in, like any background result: one still queued when a save load, new game or level change
// invalidates engine._commits is dropped (its done never runs), the same as a batch already sent.
// done stays a callback on purpose: it runs inside the fixed step. A Promise's then runs after the whole frame's steps, so a write there would depend on how many
// steps a frame ran, and a dropped request would leave the Promise pending forever.
import { xzOf, yOf } from '../../core/base/math.js';
import { surfaceOr } from '../../core/scene/ground.js';
import { floorsDown } from '../../core/scene/floor.js';
import { solveBatchSteps, pathHandler, defaultStep, RES, TILE, tileOf } from './pathJob.js';
import { PortalGraph, BlockSampler, WAIT, blockOf } from './pathCoarse.js';
import { bodyClass } from '../nav/bodyClass.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { withHeights } from './moveHelpers.js';
import { reportError } from '../../core/base/errors.js';
import { warnOnce } from '../../core/base/validate.js';
import { passesOf } from '../collision/grid.js';
import { runToEnd } from '../../core/base/util.js';

/** Steps between sending a batch and its answers taking effect (4 = 67 ms): enough for a worker round trip, short enough that an NPC barely waits */
const PATH_LAG = 4;
/** A cached ground raster tile is reused for this many fixed steps (5 s), then sampled again: streamed terrain may have added trees meanwhile */
const TILE_TTL = 300;
/** Straight-line distance up to which one fine search answers; farther goes through the portal graph (pathCoarse.js) and the answer is the first legs of the route */
export const FINE_MAX = 96;
/** Meters a fine search may wander beyond the box of its start and goal; its cell count (the node cap) comes from that box */
const FINE_MARGIN = 32;
/** Nodes a fine search may expand per cell of its box: a node is a cell and a floor, so two floors in a cell (a deck over the ground) need two */
const NODES_PER_CELL = 2;
/** Slices of main-thread work (lattice sample, threads-0 block link or route search, late fine search: each about half a millisecond) all the requests share in one fixed step: the main-thread cost of the path system is at most this */
const SLICES_PER_STEP = 3;
/**
 * Fixed steps a route asked of the path worker may take before the main thread searches it itself (the threads-0 search, sliced like the rest): a route has no due step of its own as a
 * batch has (PATH_LAG), and a page that steps without returning to its event loop (engine.dev.step over many steps, a tool's synchronous run) never reads the worker's reply, so the
 * route would never come. A count of steps, not milliseconds, like every limit here; long enough that a worker on a normal page answers first (its search is the same, so is the answer)
 */
const ROUTE_LAG = 30;

// A worker owns only this dispatch's reply. Falling back or retrying drops the
// flight, so a late completion cannot retain or mutate the recycled request.
function routeFlight(key, sent, job) {
  const flight = { key, sent, reply: null };
  job.then(v => { flight.reply = v; }, () => { flight.reply = { fail: true }; });
  return flight;
}
/** Route searches in progress at once: each holds its open set, so a burst of far asks waits in the queue instead */
const MAX_ROUTING = 8;
/** Of those, coarse asks (far NPCs' routes, nobody sees them) at most this many: a hopeless far search can run long, and must not take the slots a near walker's long path waits for */
const MAX_COARSE_ROUTING = 2;
/** Failed coarse routes remembered (exact endpoints with their asked heights, body class, under one routeKey): the same ask answers noPath at once, until a collider or the ground changes */
const MAX_FAILED = 512;
/** Legs of a long route refined per request: the rest is planned again from where the walker ends up */
const REFINE_LEGS = 2;
/** Meters around a leg's start and goal whose terrain tiles must be cut before it is sent (the navmesh search sees no farther: like the A* box below, smaller since a tile costs a cut) */
const TILE_MARGIN = 16;
const NO_DONE = 'characters.findPath(from, to, done): done must be a function (path, status) => { ... }; it runs on a fixed step when the path is ready';

const lanes = new WeakMap();
/** The path lane (pathWorker.js) of an engine, started on first use: findPath batches, routes, and the nav module's terrain tile cuts all go through this one lane */
function pathLane(e) {
  let l = lanes.get(e);
  if (!l) lanes.set(e, l = e.threads.lane({ name: 'path', create: () => new Worker(new URL('./pathWorker.js', import.meta.url), { type: 'module' }), local: pathHandler }));
  return l;
}

/** A position in any form as the plain point a path source reads and writes */
const point = p => { const [x, z] = xzOf(p); return { x, y: yOf(p), z }; };

/**
 * What the characters.path rule says for one request, as a search answer; null when the built-in search answers ('walk'). A game's source returns a list of points, null or an empty list for no way, 'walk' to fall back.
 * The points are copied: walkers fill in heights and eat the path as they go, and the list may be one the game keeps and hands to everyone.
 * Why it runs on the main thread at the due step, also for findPath: a game's function cannot go to a worker, and done must still come on a fixed step
 */
function sourcePath(e, rule, from, to, o) {
  const d = rule.decide(o.id, { from: point(from), to: point(to), o });
  if (d === 'walk') return null;
  if (d && !Array.isArray(d)) throw codedError('character-option', `rule 'characters.path': a path source returns a list of { x, y?, z } points, null or 'walk', got ${JSON.stringify(d)}`);
  return d?.length ? { status: 'ok', path: d.map(p => ({ ...p, ...point(p) })) } : { status: 'noPath', path: null };
}

/**
 * nav() is installed but cannot answer, and has no walkable mesh (procedural terrain has none): paths silently stand on collision A*. Say so once,
 * in dev. Which method answers is unchanged. Also said while a level is still loading, so the text names both causes (characters may not import the level module).
 */
function noteAStarStandIn(e) {
  if (!e.nav || e.nav.ready) return;
  warnOnce(coded('nav-fallback', 'nav() is installed but has no navmesh (the level is still loading, or the ground is neither a level nor engine.terrain), so characters.findPath uses collision A* instead. Paths work, but are coarser than a navmesh and nav links / crowds do not apply.'), 'nav-fallback');
}

/** @internal */
export class AsyncPaths {
  constructor(e, rule) {
    this.e = e;
    this.rule = rule;
    this.queue = [];
    this.perStep = 32;   // fixed: not a public knob (a request count, so the answer never depends on machine speed)
    this.lane = null;
    this.sent = { from: null, meshes: new Map(), ver: -1 };   // what the workers mirror, and of which provider: mesh size -> its revision, collision version
    this.turn = 0;   // bumps with every provider
    this.ground = 0;   // bumps with every ground:change: a batch computed on the ground before a terrain edit must not land (the navmesh / collision numbers do not move for it)
    this.tiles = new Map();             // 'tx:tz' -> { data, trees, at, bv }
    this.coarse = new PortalGraph(e);   // threads 0: the graph, built and searched here
    this.sampler = new BlockSampler(e);   // threads on: the lattices the worker's graph is fed
    this.failed = { ver: null, keys: new Set() };   // coarse asks the portal graph found no route for, under routeKey ver
    this.routing = [];   // requests whose route over the portal graph is being searched: h.search is the generator (here) or h.need the blocks the worker asked for
    this.late = [];      // batches no worker answered by the due step: { gen, batch, list }, solved a few slices a step
    this.spent = 0;      // slices the last step spent (never above SLICES_PER_STEP: tests read it)
    this.rr = 0;         // which routing request gets the next slice (round robin: one long search cannot starve the others)
  }
  request(from, to, done, o) { const h = this.handle(from, to, done, o); this.queue.push(h); return h; }
  /** A request's handle, checked and not queued yet (request queues it, requestNow answers it) */
  handle(from, to, done, o = {}) {
    if (typeof done !== 'function') throw codedError('character-option', NO_DONE);
    if (o.radius !== undefined && !(o.radius >= 0)) throw codedError('character-option', `characters.findPath(): radius is a number of meters, 0 or more, got ${o.radius}`);   // here, not at the step that solves it: a throw there would stop the step
    const [sx, sz] = xzOf(from), [gx, gz] = xzOf(to), passes = passesOf('characters.findPath()', o.passes);
    if (passes !== o.passes) o = { ...o, passes };   // the read form: one set of layers is one navmesh
    const h = { sx, sz, gx, gz, sy: yOf(from), gy: yOf(to), o, cls: bodyClass(this.e, o.radius), done, epoch: this.e._commits.epoch, canceled: false, remove() { h.canceled = true; } };
    return h;
  }
  /**
   * The same request, answered before this returns where nothing it needs is a worker's job: no fixed step will come to land it (engine.time.skip's jump, engine.time.jumping).
   * The solvers are the ones a step uses (the threads-0 portal search, solveBatchSteps as land() runs it here), only not sliced; a part that waits for terrain tiles the
   * path worker cuts goes on the ordinary way (queue, or routing already routed) and lands on a later step. One main-thread search per call: the price of a whole span at once
   */
  requestNow(from, to, done, o) {
    const h = this.handle(from, to, done, o);
    const one = () => { const batch = this.build([h]); this.deliver(batch, [h], runToEnd(solveBatchSteps(batch, { meshes: this.e.nav?.meshes, grid: this.e.colliders?.grid }))); };
    if (!this.needsRoute(h)) {
      if (h.o.coarse) { this.answerCoarse(h, { pts: [] }); return h; }
      h.legs = [{ s: { x: h.sx, z: h.sz, y: h.sy }, g: { x: h.gx, z: h.gz, y: h.gy } }];
      if (this.tilesReady(h)) one(); else this.queue.push(h);
      return h;
    }
    if (h.o.coarse && this.knownFailure(h)) { this.answerCoarse(h, null); return h; }
    const g = this.searchOf(h);
    let s;
    while (!(s = g.next()).done) if (s.value === WAIT) this.coarse.pump();   // the block it parks on is queued: build it now
    const route = s.value;
    if (h.o.coarse) { if (!route) this.noteFailure(h); this.answerCoarse(h, route); return h; }
    h.legs = this.legsOf(h, route);
    if (this.tilesReady(h)) one(); else { h.route = route; h.routeAt = this.routeKey(); h.routed = true; this.routing.push(h); }   // flush() sends a routed one once its tiles are cut
    return h;
  }
  /** Requests waiting, portal blocks held, their estimated bytes (the budget evicts by these) and portal blocks built so far (tests and tools) */
  stats() { return { spent: this.spent, queued: this.queue.length + this.routing.length, late: this.late.length, blocks: this.coarse.blocks.size + this.sampler.cache.size, bytes: this.coarse.blocks.bytes + this.sampler.cache.bytes, built: this.coarse.built + this.sampler.built }; }
  /** The module is unloading: nothing queued or on its way may answer, the world it was asked in has no characters now. A lane is the engine's: it ends with engine.threads */
  stop() { this.queue.length = this.routing.length = this.late.length = 0; this.stopped = true; }
  /** Which walkable state answers now: navmesh revision, collision version, or nothing */
  key() {
    const e = this.e, from = e.nav?.ready ? e.nav : e.colliders;
    if (from === e.colliders) noteAStarStandIn(e);
    // another provider starts its numbers over, so equal ones say nothing: what the workers mirror goes, and a batch of the old one cannot match the new key
    if (from !== this.sent.from) { this.sent = { from, meshes: new Map(), ver: -1 }; this.turn++; }
    // terrain tiles: no global number, a batch is judged by the revisions of the tiles it read (revsOf), so tiles streaming in elsewhere do not stale it
    if (from === e.nav && e.nav?.tiled) return `t${this.turn}.${this.ground}`;
    return !from ? '-' : from === e.nav ? `n${this.turn}.${e.nav.revision}.${this.ground}` : `g${this.turn}.${e.colliders.version}.${this.ground}`;   // neither installed: from and e.nav are both undefined
  }
  /** Does the request go over the portal graph first: a long one on the collision-A* provider (navmesh and no-provider requests are one search each) */
  needsRoute(h) {
    const k = this.key()[0];
    // a coarse ask (a far NPC's route, no fine legs) wants the portal graph on any provider: a navmesh search of kilometres is not a thing to run for a body nobody sees
    return (h.o.coarse ? !!this.e.colliders : k === 'g' || (k === 't' && !!this.e.colliders)) && Math.hypot(h.gx - h.sx, h.gz - h.sz) > FINE_MAX;
  }
  /** The threads-0 route search of a request (the worker's is the same call, from the 'route' message) */
  searchOf(h) { return this.coarse.search({ x: h.sx, y: h.sy, z: h.sz }, { x: h.gx, y: h.gy, z: h.gz }, h.cls, this.linkList(), this.e.control.movement.stepHeight, h.o.passes); }
  /** The explicit connections the portal graph may cross: the nav links (nav({ links }) is their one declaration), as plain [{ from: { x, y?, z }, to, oneWay }]: the y picks the floor an end joins */
  linkList() {
    const links = this.e.nav?.links ?? [], flat = ({ x, y, z }) => (y === undefined ? { x, z } : { x, y, z });
    return links.map(({ from, to, oneWay }) => ({ from: flat(from), to: flat(to), oneWay: !!oneWay }));
  }
  // A blocked cell does not prove that other points in either block are unreachable.
  failKey(h) { return JSON.stringify([h.sx, h.sy, h.sz, h.gx, h.gy, h.gz, h.cls, h.o.passes]); }
  knownFailure(h) {
    const f = this.failed, v = this.routeKey();
    if (f.ver !== v) { f.ver = v; f.keys.clear(); }
    return f.keys.has(this.failKey(h));
  }
  noteFailure(h) {
    const f = this.failed;
    if (f.ver !== this.routeKey()) return;   // a collider or the ground changed while it searched: its verdict is of the old world
    if (f.keys.size >= MAX_FAILED) f.keys.delete(f.keys.values().next().value);
    f.keys.add(this.failKey(h));
  }
  /**
   * A coarse ask is answered with the route itself, the portals then the goal ([goal] alone for a short way: { pts: [] }; route null: none). Each portal carries c, the walking cost of
   * the leg that ends there (the lattice cost, longer than the straight line when the leg goes round something inside a block): a body walking it by cost takes as long as one with a model.
   * y where the portal's column has floors, and on the goal the floor the search picked for it (not the asked y): none is the top floor
   */
  answerCoarse(h, route) {
    if (!route) return this.answer(h, null, 'noPath');
    let from = 0;
    const pts = route.pts.map(({ x, z, y, g }) => { const c = g - from; from = g; return y === undefined ? { x, z, c } : { x, z, y, c }; });
    this.answer(h, [...pts, route.y === undefined ? { x: h.gx, z: h.gz } : { x: h.gx, z: h.gz, y: route.y }], 'ok');
  }
  /** The legs of one request from the portal route (null = none): [{ s, g }], two at most, each end with the floor the route crosses it on (y, none: the top floor); a short request is one leg */
  legsOf(h, route) {
    if (!route) return [];
    const at = ({ x, z, y }) => (y === undefined ? { x, z } : { x, z, y });
    const pts = [{ x: h.sx, z: h.sz, y: h.sy }, ...route.pts.map(at), { x: h.gx, z: h.gz, y: h.gy }], legs = [];
    for (let i = 0; i < REFINE_LEGS && i + 1 < pts.length; i++) legs.push({ s: pts[i], g: pts[i + 1] });
    h.partial = pts.length > REFINE_LEGS + 1;
    return legs;
  }
  /**
   * Spend this step's slices, one source after the other so none starves: the oldest block build, one route search (round robin), the oldest late batch.
   * A search parked on a block (WAIT) is skipped for free, the build it waits for is the work.
   */
  work() {
    const epoch = this.e._commits.epoch;
    let left = SLICES_PER_STEP, checked = null;
    for (let moved = true; left > 0 && moved;) {
      moved = false;
      if (this.coarse.pump()) { left--; moved = true; }
      if (left > 0 && this.sampler.pump()) { left--; moved = true; }
      for (let k = 0; k < this.routing.length && left > 0; k++) {
        const i = (this.rr + k) % this.routing.length, h = this.routing[i];
        if (h.canceled || h.epoch !== epoch) { this.routing.splice(i, 1); k--; continue; }   // dropped: its search is garbage
        if (!h.search || h.routed) continue;   // routed in the worker (remote()), or answered this step: a finished generator would answer undefined
        // the ground or the colliders changed under a search: start it over, it holds blocks of the old state (the worker's search is asked again the same way, so both answer alike)
        if (h.routeAt !== this.routeKey()) { h.search = this.searchOf(h); h.routeAt = this.routeKey(); }
        const s = h.search.next();
        if (s.done) { h.route = s.value; h.routed = true; }
        else if (s.value === WAIT) continue;
        left--; moved = true; this.rr = i + 1; break;
      }
      if (left > 0 && this.late.length) {
        const j = this.late[0];
        if (checked !== j && !this.current(j.batch, j.list)) {
          this.late.shift(); this.retry(j.list); left--; moved = true; continue;
        }
        checked = j;
        const s = j.gen.next();
        if (s.done) {
          this.late.shift();
          if (this.current(j.batch, j.list)) this.deliver(j.batch, j.list, s.value);
          else this.retry(j.list);
        }
        left--; moved = true;
      }
    }
    this.spent = SLICES_PER_STEP - left;
  }
  /** The walkable state a route is searched on: ground edits, and what the blocks are sampled for (BlockSampler.stamp: collision module and version, body, ground provider) */
  routeKey() {
    const links = this.e.nav?.links;
    if (this.routeLinks !== links) { this.routeLinks = links; this.linkVersion = (this.linkVersion ?? 0) + 1; }
    return this.ground + ':' + (this.e.colliders ? this.sampler.stamp() : '-') + ':' + (this.linkVersion ?? 0);
  }
  /** The path lane (pathWorker.js), started on first use */
  laneOf() { return this.lane ??= pathLane(this.e); }
  /** The terrain tile set a request's body walks (nav makes the set of its class the first time one asks); null off terrain */
  terrainOf(h) { const n = this.e.nav; return n?.tiled ? n.mesh(h.o.radius, h.o.passes).terrain : null; }
  /** Is the mesh the request needs there: a level mesh of a size cut in the build worker waits here until it is imported; terrain: are the tiles every leg reads cut, in the set of the body (those that are not are cut first)? Other grounds: always */
  tilesReady(h) { if (this.e.nav?.building(h.o.radius, h.o.passes)) return false; const t = this.terrainOf(h); return !t || h.legs.every(({ s, g }) => t.need(...legBox(s, g))); }
  /** The tile revisions a batch's legs read ('' off terrain) */
  revsOf(list) { return list.flatMap(h => { const t = this.terrainOf(h); return t ? h.legs.map(({ s, g }) => t.revs(...legBox(s, g))) : []; }).join('|'); }
  /** Do long routes go to the worker: threads on and its lane not crashed (a crashed lane answers on the main thread in one go, so routes come back here, sliced) */
  routeRemote() { return this.e.threads.size > 0 && this.lane?.max !== 0; }
  /**
   * Worker routes, each fixed step after work(): a reply that came in is read (blocks it lacks are queued, a route ends the search), and a request whose blocks are all sampled
   * asks again, after this step's new lattices went out. A reply computed before a ground:change or a colliders change is asked again: it saw the old blocks.
   */
  remote() {
    let sent = false;
    for (const h of this.routing) {
      if (h.search || h.routed || h.canceled || h.epoch !== this.e._commits.epoch) continue;   // a dropped one leaves the list in work()
      if (!this.routeRemote()) { h.flight = undefined; h.search = this.searchOf(h); h.routeAt = this.routeKey(); continue; }   // the lane crashed: the rest of the way is the threads-0 one
      const flight = h.flight, r = flight?.reply;
      if (r) {
        h.flight = undefined;
        if (r.fail || flight.key !== this.routeKey()) h.need = [];   // failed or stale: ask again
        else if (r.need) { h.need = r.need; this.sampler.lack(r.need, h.o.passes); }
        else { h.route = r.route; h.routeAt = flight.key; h.routed = true; continue; }
      } else if (flight) {
        const age = this.e.time.tick - flight.sent;
        // late (or a page that never read the reply): the rest of the way is the main thread's, the same search; the reply, if it still comes, is not read (h.search is set)
        if (!(age >= 0 && age < ROUTE_LAG)) { h.flight = undefined; h.search = this.searchOf(h); h.routeAt = this.routeKey(); }
        continue;
      }
      if (!h.need.every(([bx, bz]) => this.sampler.ready(bx, bz, h.o.passes))) continue;
      if (!sent) { sent = true; this.sendBlocks(); }
      h.flight = routeFlight(this.routeKey(), this.e.time.tick, this.laneOf().run({ type: 'route', passes: h.o.passes, s: { x: h.sx, y: h.sy, z: h.sz }, g: { x: h.gx, y: h.gy, z: h.gz }, c: h.cls, links: this.linkList(), climb: this.e.control.movement.stepHeight, stamp: this.sampler.stamp() }));
    }
  }
  /** Broadcast the lattices sampled since the last time, and ground:change boxes (one key: a worker started later replays only the last, and asks again for what it lacks) */
  sendBlocks(drop = []) {
    const put = this.sampler.take();
    if (put.length || drop.length) this.laneOf().broadcast({ type: 'blocks', put, drop }, 'coarse');
  }
  /** Each fixed step (characters fixed): spend the step's slices, then send the requests that are ready (up to perStep) as one batch */
  flush() {
    const list = [], defer = [], epoch = this.e._commits.epoch;
    for (let i = this.routing.length; i--;) if (this.routing[i].canceled || this.routing[i].epoch !== epoch) this.routing.splice(i, 1);   // dropped asks free their slots now, not when a slice reaches them
    // a level mesh is being built: the queue waits for it, so no request is answered on collision A* (no nav links) while the mesh is moments away
    const held = !!this.e.nav?.building();
    while (!held && this.queue.length && list.length < this.perStep) {
      const h = this.queue.shift();
      if (h.canceled || h.epoch !== epoch) continue;
      if (!this.needsRoute(h)) {
        if (h.o.coarse) { this.answerCoarse(h, { pts: [] }); continue; }
        h.legs = [{ s: { x: h.sx, z: h.sz, y: h.sy }, g: { x: h.gx, z: h.gz, y: h.gy } }]; if (this.tilesReady(h)) list.push(h); else defer.push(h); }
      else if (h.o.coarse && this.knownFailure(h)) this.answerCoarse(h, null);
      else if (this.routing.length < MAX_ROUTING && (!h.o.coarse || this.routing.reduce((n, r) => n + !!r.o.coarse, 0) < MAX_COARSE_ROUTING)) {
        if (this.routeRemote()) h.need = [[blockOf(h.sx), blockOf(h.sz)], [blockOf(h.gx), blockOf(h.gz)]];   // its own two blocks first: a search without them asks for nothing else
        else { h.search = this.searchOf(h); h.routeAt = this.routeKey(); }
        this.routing.push(h);
      }
      else defer.push(h);
    }
    this.queue.push(...defer);
    this.work();
    this.remote();
    for (let i = 0; i < this.routing.length; i++) {
      const h = this.routing[i];
      if (!h.routed) continue;
      if (h.routeAt !== this.routeKey()) { this.routing.splice(i--, 1); this.retry([h]); continue; }
      if (h.o.coarse) { this.routing.splice(i--, 1); if (!h.route) this.noteFailure(h); this.answerCoarse(h, h.route); continue; }
      h.legs ??= this.legsOf(h, h.route);
      if (!this.tilesReady(h)) continue;   // its terrain tiles are being cut: it waits here, routed
      this.routing.splice(i--, 1);
      list.push(h);
    }
    if (!list.length) return;
    const e = this.e, T = e.threads, batch = this.build(list);
    const t = e._commits.request({ lag: PATH_LAG, fallback: () => null, apply: r => this.land(batch, list, r) });
    if (!T.size || batch.key === '-') return;
    this.mirror(batch);
    this.laneOf().run(batch).then(r => t.resolve(r), () => {});   // a failed run is ignored: land() computes the same answer here
  }
  /** Plain-data batch: everything the solver needs that the worker does not mirror */
  build(list) {
    const e = this.e, key = this.key(), mode = 'nt'.includes(key[0]) ? 'nav' : key[0] === 'g' ? 'grid' : 'none', tiles = {}, heights = {}, lower = {}, trees = [], seen = new Set();
    const take = (tk, tx, tz) => {
      if (tiles[tk]) return;
      const c = this.tile(tk, tx, tz); tiles[tk] = c.data;
      heights[tk] = c.top;
      if (c.lower) lower[tk] = c.lower;
      for (let i = 0; i < c.trees.length; i += 3) { const id = c.trees[i] + ',' + c.trees[i + 1]; if (!seen.has(id)) { seen.add(id); trees.push(c.trees[i], c.trees[i + 1], c.trees[i + 2]); } }
    };
    const reqs = [], counts = [];
    for (const { sx, sy, sz, gx, gy, gz, o, legs } of list) {
      if (mode === 'nav') {
        const m = e.nav.mesh(o.radius, o.passes), each = legs ?? [{ s: { x: sx, z: sz, y: sy }, g: { x: gx, z: gz, y: gy } }];
        for (const { s, g } of each) reqs.push({ mode, size: m.size, s: e.nav.point([s.x, s.y, s.z], m), g: e.nav.point([g.x, g.y, g.z], m), reach: e.nav.reach(o.radius), body: e.control.movement.height });
        counts.push(each.length); continue;
      }
      if (mode === 'none') { reqs.push({ mode }); counts.push(1); continue; }
      const radius = o.radius ?? e.control.movement.radius, step = defaultStep(radius);
      const at = (x, z, y) => surfaceOr(e, x, z, y, y);
      const each = legs ?? [{ s: { x: sx, z: sz, y: sy }, g: { x: gx, z: gz, y: gy } }];
      for (const { s, g } of each) {
        // the fine search stays in the box of its start and goal plus FINE_MARGIN: only those tiles are sent (the rest counts as blocked), and the node cap is their cell count times NODES_PER_CELL
        const x0 = tileOf(Math.min(s.x, g.x) - FINE_MARGIN), x1 = tileOf(Math.max(s.x, g.x) + FINE_MARGIN), z0 = tileOf(Math.min(s.z, g.z) - FINE_MARGIN), z1 = tileOf(Math.max(s.z, g.z) + FINE_MARGIN);
        for (let tx = x0; tx <= x1; tx++) for (let tz = z0; tz <= z1; tz++) take(tx + ':' + tz, tx, tz);
        const maxNodes = Math.ceil(NODES_PER_CELL * (x1 - x0 + 1) * (z1 - z0 + 1) * (TILE * RES) ** 2 / step ** 2);
        reqs.push({ mode, s: { x: s.x, y: at(s.x, s.z, s.y), z: s.z }, g: { x: g.x, y: g.y === undefined ? undefined : at(g.x, g.z, g.y), z: g.z }, body: e.control.movement.height, climb: e.control.movement.stepHeight, radius, passes: o.passes, step, maxNodes, navPending: !!e.nav });
      }
      counts.push(each.length);
    }
    return { type: 'batch', key, revs: this.revsOf(list), reqs, counts, tiles, heights, lower, trees };
  }
  /**
   * One tile of the ground, sampled here (height / water / slope and terrain trees are main-thread functions) and cached for TILE_TTL steps:
   * data = can the top floor be walked, top = its height, lower = the floors under it by cell index, { y, ok } each (null when no cell has one), trees = [x, z, r, ...] of the ground's colliders around the tile.
   */
  tile(k, tx, tz) {
    const e = this.e;
    // another collision module counts from zero, so an equal number says nothing; a new playthrough restarts the tick, so a negative age is an old tile, not a young one
    const from = e.colliders, g = e.ground.revision();
    if (from !== this.tilesOf || g !== this.tilesGround) { this.tiles.clear(); this.tilesOf = from; this.tilesGround = g; }   // the issuer beside what it issued (architecture 8.2); the ground by its revision, the facade object never changes
    const c = this.tiles.get(k), bv = e.colliders.version, age = c ? e.time.tick - c.at : -1;
    if (c && c.bv === bv && age >= 0 && age < TILE_TTL) return c;
    const data = new Uint8Array(TILE * TILE), top = new Float32Array(TILE * TILE), col = e.colliders, trees = [], span = TILE * RES, body = e.control.movement.height, height = e.ground.height;
    let lower = null;
    // field colliders (shape: 'field') are functions and cannot go to a worker: they are sampled into this same raster (the worker sees blocked cells as unwalkable).
    // A cell counts as blocked if fn is true at its centre or on a ring of half a cell (blockedAt), so a 1 m cell never hides a thin river; bounds skip the sampling outside.
    for (let j = 0; j < TILE; j++) for (let i = 0; i < TILE; i++) {
      const x = (tx * TILE + i) * RES, z = (tz * TILE + j) * RES;
      const c = j * TILE + i, free = !col.blockedAt(x, z, RES / 2), t = e.ground.height(x, z);
      data[c] = free && col.groundWalkable(x, z) ? 1 : 0;
      top[c] = t;
      const under = floorsDown(height, x, z, t, body);
      if (under.length) (lower ??= {})[c] = under.map(b => ({ y: b, ok: free && col.groundWalkable(x, z, b) ? 1 : 0 }));
    }
    // every collider that can touch a point of the tile: half diagonal + the largest character radius we expect + 1 (the same reach walkableAt uses)
    e.ground.forEachCollider?.((tx + 0.5) * span, (tz + 0.5) * span, span * 0.71 + 3, (x, z, r) => { trees.push(x, z, r); });
    const v = { data, top, lower, trees, at: e.time.tick, bv };
    this.tiles.set(k, v);
    if (this.tiles.size > 4096) for (const [kk, o] of this.tiles) { const a = e.time.tick - o.at; if (a < 0 || a >= TILE_TTL) this.tiles.delete(kk); }
    return v;
  }
  /** Forget cached tiles overlapping a world box and retire batches in flight (ground:change) */
  dropTiles({ x0, z0, x1, z1 }) {
    this.coarse.drop({ x0, z0, x1, z1 });
    this.sampler.drop({ x0, z0, x1, z1 });
    if (this.lane && this.routeRemote()) this.sendBlocks([{ x0, z0, x1, z1 }]);
    this.ground++;   // also ends the batches in flight: key() reads it, land() recomputes them on the edited ground
    const span = TILE * RES;
    for (const k of this.tiles.keys()) {
      const [tx, tz] = k.split(':').map(Number);
      if ((tx + 1) * span + 3 >= x0 && tx * span - 3 <= x1 && (tz + 1) * span + 3 >= z0 && tz * span - 3 <= z1) this.tiles.delete(k);
    }
  }
  /** Bring the workers' mirror up to the state this batch is tagged with (broadcasts arrive before the batch: one message queue per worker) */
  mirror({ key, reqs }) {
    const e = this.e, sent = this.sent.meshes;
    this.laneOf();
    if (key[0] === 'n') for (const size of new Set(reqs.map(q => q.size))) {   // terrain ('t') needs nothing here: its mesh and tiles are broadcast as they are cut (terrainTiles.js)
      const m = e.nav.meshes.get(size);
      if (sent.get(size) === e.nav.revision || !m.navMesh) continue;
      sent.set(size, e.nav.revision);
      this.lane.broadcast({ type: 'mesh', size, version: e.nav.version, data: e.nav.exportMesh(m), links: m.links }, 'mesh' + size);
    }
    if (key[0] === 'g' && this.sent.ver !== e.colliders.version) {
      this.sent.ver = e.colliders.version;
      const items = [];
      e.colliders.forEachStatic((type, o) => items.push(type === 'box' ? { x: o.x, y: o.y, z: o.z, h: o.h, r: o.r, c: o.c, s: o.s, hw: o.hw, hd: o.hd, ly: o.ly, box: true } : { x: o.x, z: o.z, r: o.r, ly: o.ly, box: false }));
      this.lane.broadcast({ type: 'colliders', items }, 'colliders');
    }
  }
  /**
   * Due step: the worker's answer if it arrived and the walkable state is unchanged, else the same solver on the current state, here and sliced (work()): the answer comes
   * a few steps later, never in one long step
   */
  land(batch, list, r) {
    if (this.stopped) return;
    const e = this.e;
    if (!this.current(batch, list)) return this.retry(list);
    if (r) return this.deliver(batch, list, r);
    this.late.push({ gen: solveBatchSteps(batch, { meshes: e.nav?.meshes, grid: e.colliders?.grid }), batch, list });
  }
  current(batch, list) {
    return batch.key === this.key() && this.revsOf(list) === batch.revs &&
      list.every(h => h.routeAt === undefined || h.routeAt === this.routeKey());
  }
  retry(list) {
    for (const h of list) {
      if (h.canceled || h.epoch !== this.e._commits.epoch) continue;
      h.search = h.route = h.routeAt = h.legs = h.flight = h.need = undefined;
      h.routed = h.partial = false;
      this.queue.push(h);
    }
  }
  answer(h, path, status) {
    try { h.done(path, status); } catch (err) { reportError(this.e, err, 'findPath done', { soft: true }); }
  }
  /** Hand each request of a batch its answer */
  deliver(batch, list, r) {
    if (this.stopped) return;
    const e = this.e, epoch = e._commits.epoch;
    let at = 0;
    list.forEach((h, i) => {
      const own = r.slice(at, at += batch.counts[i]);
      if (h.canceled || h.epoch !== epoch) return;   // asked in a world a load has replaced since (a late batch is not judged by commits)
      const from = { x: h.sx, y: h.sy, z: h.sz }, to = { x: h.gx, y: h.gy, z: h.gz };
      let a;
      try { a = sourcePath(e, this.rule, from, to, h.o) ?? joinLegs(own, h.partial); } catch (err) { reportError(e, err, 'findPath source', { soft: true }); a = { status: 'noPath', path: null }; }   // a game's source answering nonsense is its bug, reported; it must not stop the step or the rest of the batch
      if (a.path) withHeights(e, a.path, from, to);
      this.answer(h, a.path, a.status);   // one request's throw must not leave the rest of the batch without an answer
    });
  }
}


/** The box (x0, z0, x1, z1) whose terrain tiles a leg's search reads */
function legBox(s, g) { return [Math.min(s.x, g.x) - TILE_MARGIN, Math.min(s.z, g.z) - TILE_MARGIN, Math.max(s.x, g.x) + TILE_MARGIN, Math.max(s.z, g.z) + TILE_MARGIN]; }

/** One answer from a request's legs: the legs up to the first that found nothing, joined at the portals; 'partial' when that is not the whole way to the goal */
function joinLegs(own, partial) {
  if (own.length < 2 && !partial) return own[0] ?? { status: 'noPath', path: null };   // one search, or none at all (the portal graph found no route)
  if (!own[0]?.path) return own[0] ?? { status: 'noPath', path: null };
  const ok = own.findIndex(a => !a.path), got = ok < 0 ? own : own.slice(0, ok);
  const path = got.flatMap((a, i) => i ? a.path.slice(1) : a.path);
  return { status: got.length === own.length && !partial ? got.at(-1).status : 'partial', path };
}
