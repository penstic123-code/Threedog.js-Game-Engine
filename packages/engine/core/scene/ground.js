// Ground API (part of Engine, mixed into Engine.prototype): whoever provides ground height is the "terrain" -- a procedural terrain module, a hand-made level, or a flat plane.
// The queries below take (x, z), or a Vector3 / Object3D directly: engine.ground.height(mesh.position)
import { xzOf } from '../base/math.js';
import { warnOnce, fmt, DEV } from '../base/validate.js';
import { readParams, keysSchema } from '../base/params.js';
import { coded, codedError } from '../base/errorHints.js';

// Default ground: an infinite flat plane at y = 0. A terrain or level module replaces it
export const flatGround = {
  height: () => 0, slope: () => 0, type: () => 'default', waterLevel: -Infinity,
  // is there ground at (x, z): false only off the outline of terrain({ shape }), where height is -Infinity
  has: () => true,
  // height below which something has fallen out of the world (terrain:void); only an outline sets a finite one
  voidY: () => -Infinity,
};
const OVER_HOLDER = "engine.ground.set: module {holder} holds the ground and this call covers it until the next provider. A module gives the ground with provides: ['ground'] and ctx.ground.provide";
const NO_GROUND = '{who}: there is no ground at ({x}, {z}) (outside terrain({ shape })){left}; check engine.ground.has(x, z) first';
const noGround = (who, x, z, left = '') => fmt(NO_GROUND, { who, x: x.toFixed(1), z: z.toFixed(1), left });

/**
 * Ground height for a place-it-here entry (spawn, props, pickups, npcs, placeAt). Beyond terrain({ shape }) ground.height() is -Infinity, and that must never
 * reach a position (a save turns it into null / NaN and the object vanishes): a warning with the fix (once per caller), and `fallback` is used. @internal
 */
export function placeY(e, who, x, z, refY, fallback = 0) {
  const y = e.ground.height(x, z, refY);
  if (y !== -Infinity) return y;
  warnOnce(coded('ground-missing', noGround(who, x, z)), `ground-missing:${who}`);   // a warning: the fallback is safe, and a prop at the island's edge is legal game code
  return fallback;
}
/** Ground height for a visual-only reader (hud anchor, grid tiles, camera start, shot path): off the island use `fallback`, never throw. @internal */
export function surfaceOr(e, x, z, refY, fallback = 0) {
  const y = e.ground.height(x, z, refY);
  return y === -Infinity ? fallback : y;
}
/** Below this height something has left the world, on any ground: the rule 'fall' is asked about a body here, and a dev build tells of a player here */
export const FALL_Y = -200;
const WATER_KEYS = ['position', 'radius', 'halfWidth', 'halfDepth', 'level', 'query', 'bounds', 'mesh', 'volume'];

// engine.ground.forEachCollider = the provider's own followed by every added source; absent when there is none

// What the facade answers itself; every other member of the provider (forEachCollider, chunkSize, viewRange, chunkCollision...) is copied onto it as is
const OWN = new Set(['height', 'slope', 'type', 'has', 'voidY', 'waterLevel', 'water', 'waterBodies', 'snap', 'set', 'addWater', 'revision']);

// the provider's own colliders followed by every added source; absent when there is none
function colliderJoin(e) {
  const own = e._groundOwn ?? null, extra = e._groundExtra ?? [];
  const all = own ? [own, ...extra] : extra.slice();
  return all.length ? (x, z, range, fn) => { for (let i = 0; i < all.length; i++) all[i](x, z, range, fn); } : null;
}
/** Put the provider's extra members and the joined colliders on the facade (and take the previous provider's off) */
function syncFacade(e) {
  const g = e.ground;
  for (const k of e._groundKeys ?? []) delete g[k];
  e._groundKeys = Object.keys(e._groundNow).filter(k => !OWN.has(k) && k !== 'forEachCollider');
  for (const k of e._groundKeys) g[k] = e._groundNow[k];
  const join = colliderJoin(e);
  if (join) { g.forEachCollider = join; e._groundKeys.push('forEachCollider'); } else delete g.forEachCollider;
}
// _groundTurn counts providers: the facade never changes, so a copy of the ground cannot tell a new provider by identity, and two providers without staticVersion (or two levels whose counts agree) look alike by version
function writeGround(e, p) { e._groundOwn = p.forEachCollider ?? null; e._groundNow = { ...flatGround, ...p }; e._groundTurn = (e._groundTurn ?? 0) + 1; syncFacade(e); }

/** Build engine.ground (Engine.js, once): the unchanging door to ground height, slope, type and water; the provider behind it comes and goes */
export function createGround(e) {
  e._groundNow = { ...flatGround };
  e._groundTurn = 0;
  e._waterBodies = [];
  const at = (x, z, refY) => (typeof x === 'object' ? [...xzOf(x), z] : [x, z, refY]);
  return {
    /** Ground height. For multi-layer ground (bridges, caves) pass a reference height refY: it picks the highest layer not above refY plus one step; without it, the highest layer. When passing an object, the second argument is refY */
    height(x, z, refY) { if (typeof x === 'object') { refY = z; [x, z] = xzOf(x); } return e._groundNow.height(x, z, refY); },
    /** Slope; refY picks the layer on multi-layer ground, as in height() */
    slope(x, z, refY) { if (typeof x === 'object') { refY = z; [x, z] = xzOf(x); } return e._groundNow.slope(x, z, refY); },
    /** Ground type (grass, sand...), used by footsteps and particles; refY picks the layer as in height() */
    type(x, z, refY) { if (typeof x === 'object') { refY = z; [x, z] = xzOf(x); } return e._groundNow.type(x, z, refY); },
    /** Is there ground at (x, z): false only off the outline of terrain({ shape }), where height is -Infinity */
    has(x, z) { return e._groundNow.has(x, z); },
    /** Height below which something has fallen out of the world (terrain:void); only an outline sets a finite one */
    voidY() { return e._groundNow.voidY(); },
    /** The global water level (meters), -Infinity when there is none. Water bodies and per-point water come on top of it: read water(at) for a point */
    get waterLevel() { return e._groundNow.waterLevel; },
    set waterLevel(v) { e._groundNow.waterLevel = v; },
    /** The water bodies added with addWater (read-only list) */
    get waterBodies() { return e._waterBodies; },
    water(x, z, refY) { return waterAt(e, ...at(x, z, refY)); },
    snap(obj, offset = 0) { return snapToGround(e, obj, offset); },
    set(g) { setGround(e, g); },
    addWater(opts) { return addWaterBody(e, opts); },
    /** @internal Which ground answers now: the provider (counted, the facade itself never changes) and its own static version. Every copy of the ground follows this one value */
    revision() { return e._groundTurn + ':' + (e._groundNow.staticVersion?.() ?? ''); },
  };
}

/** The game's own door: it wins over a module's ground until the next provider. A module writes through ctx.ground.provide, which holds the 'ground' slot */
function setGround(e, g) {
  for (const k of ['height', 'slope', 'type', 'has', 'voidY']) if (g?.[k] !== undefined && typeof g[k] !== 'function') throw codedError('module-params', `engine.ground.set({ ${k} }): ${k} must be a function (x, z) => value, got ${JSON.stringify(g[k]) ?? String(g[k])}`);
  const holder = e.mod?.has('ground') ? e.mod.get('ground').value() : null;
  if (DEV && holder && e._curModule?.name !== holder) warnOnce(coded('shared-taken', fmt(OVER_HOLDER, { holder })));
  e._groundBy = null;
  writeGround(e, g);
}

/** Put an object on the ground beneath it (y = ground height + offset); returns the object. With multi-layer ground the object's current y is the reference height: things under a bridge stay on the ground, things on it land on the deck */
function snapToGround(e, obj, offset) {
  const p = obj.position, y = e.ground.height(p.x, p.z, p.y);
  if (y === -Infinity) {   // never write an infinite y: the object would vanish and poison bounds and physics
    warnOnce(coded('ground-missing', noGround('engine.ground.snap()', p.x, p.z, ', so the object was left where it is')), 'ground-missing:snap');
    return obj;
  }
  p.y = y + offset; return obj;
}
/** Water surface height at a point: the highest of the global water level and the water bodies (lake, pond, river segment) there; -Infinity if there is no water. refY (a height at the point) matters only to bodies with their own query (a second floor's pool) */
function waterAt(e, x, z, refY) {
  let lv = e._groundNow.water ? e._groundNow.water(x, z, refY) : e._groundNow.waterLevel;
  const bodies = e._waterBodies;
  for (let i = 0; i < bodies.length; i++) {   // indexed: runs per sample, no iterator
    const b = bodies[i];
    let v;
    if (b.query) {   // the game's own water: a query, bounds only skip the call
      const bb = b.bounds;
      if (bb && (x < bb.min.x || x > bb.max.x || z < bb.min.z || z > bb.max.z || (refY != null && (refY < bb.min.y || refY > bb.max.y)))) continue;
      v = b.query(x, z, refY); if (v == null) continue;
    } else {
      const inside = b.radius != null ? (x - b.x) ** 2 + (z - b.z) ** 2 < b.radius * b.radius
        : Math.abs(x - b.x) < b.hw && Math.abs(z - b.z) < b.hd;
      if (!inside) continue;
      v = b.level;
    }
    if (v > lv) lv = v;
  }
  return lv;
}
/**
 * Add a water body: a circle { position, radius, level } or a rectangle { position, halfWidth, halfDepth, level } (meters); the water module draws it.
 * Your own water (a river, a pool on a floor): { query(x, z, y) -> level | null, bounds?: Box3-like { min, max }, mesh? } or { volume: { contains({x,y,z}), bounds }, level };
 * the engine draws nothing for these, you add the mesh. Returns { body, remove() }
 */
function addWaterBody(e, opts) {
  readParams('engine.ground.addWater()', keysSchema(WATER_KEYS), opts);
  let b;
  if (opts.query || opts.volume) {
    const v = opts.volume, level = opts.level;
    if (!opts.query && !(v && typeof v.contains === 'function' && Number.isFinite(level))) throw codedError('module-params', 'engine.ground.addWater(): { volume } needs volume.contains(point) and a numeric level');
    if (opts.query && typeof opts.query !== 'function') throw codedError('module-params', 'engine.ground.addWater({ query }): query must be (x, z, y) => level | null');
    b = { query: opts.query ?? ((x, z, y) => v.contains({ x, y: y ?? level, z }) ? level : null), bounds: opts.bounds ?? v?.bounds ?? null, mesh: opts.mesh ?? null, level: level ?? null };
  } else {
  if (!Number.isFinite(opts.level)) throw codedError('module-params', `engine.ground.addWater(): a circle / rectangle needs a numeric level (the water's height), got ${JSON.stringify(opts.level) ?? String(opts.level)}`);
  const [x, z] = xzOf(opts.position);
  b = opts.radius != null ? { x, z, radius: opts.radius, level: opts.level }
    : { x, z, hw: opts.halfWidth ?? 1, hd: opts.halfDepth ?? 1, level: opts.level };
  }
  e._waterBodies.push(b); e.events.emit('water:add', b);
  const remove = () => {
    if (!e._waterBodies.includes(b)) return;
    e._waterBodies = e._waterBodies.filter(x => x !== b);
    e.events.emit('water:remove', b);
  };
  return { body: b, remove };
}

/** Ground plumbing for modules (ctx.ground.provide / addColliders), @internal: part of Engine.prototype */
export const groundMethods = {
  /** @internal ctx.ground.provide: the handle hands back the flat ground, unless the game wrote its own since */
  _provideGround(g) {
    const by = this._groundBy = {};
    writeGround(this, g);
    return { remove: () => { if (this._groundBy === by) { this._groundBy = null; writeGround(this, {}); } } };
  },
  /**
   * @internal module plumbing: add a source of static circle colliders (x, z, r) to engine.ground.forEachCollider, which collision and path
   * planning read. It survives a later ground.set (a level installed after the module), so a module streaming its own colliders
   * (plants scattered over a level model) need not care who provides the ground. Returns { remove() }
   * @param {(x: number, z: number, range: number, fn: (x: number, z: number, r: number) => void) => void} forEach
   */
  addGroundColliders(forEach) {
    const list = (this._groundExtra ||= []);
    list.push(forEach); syncFacade(this);
    return { remove: () => { const i = list.indexOf(forEach); if (i >= 0) { list.splice(i, 1); syncFacade(this); } } };
  },
};
