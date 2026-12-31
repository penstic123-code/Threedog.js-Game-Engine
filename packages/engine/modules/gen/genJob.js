// Procedural generation "run one instance": the main-thread fallback and the gen worker share this same code, so the thread switch never changes results.
// No three import, no DOM (worker safe). Terrain input is rebuilt here with createTerrain(cfg) (same code as the terrain worker; the height function arrives as source text inside cfg),
// and the task carries the terrain edits within this instance's reach (the same way terrainEdit sends edits to the terrain worker); nothing is queried from the main thread.
import { hashValue } from '../../core/base/hash.js';
import { mulberry32 } from '../../core/base/mulberry32.js';
import { codedError } from '../../core/base/errorHints.js';

/** Hidden marker on a kind module (non-enumerable, not hashed): { codeHash, bundled }. Only kinds bundled by virtual:threedog-gen go into the worker */
export const GEN_META = Symbol.for('threedog.gen');

/**
 * Called by virtual:threedog-gen: attaches codeHash to each module (the plugin computes it from the module file + the project files it imports), marks it "also in the worker", and returns { kindName: module }.
 * @param {[any, string][]} list [module default export, codeHash]
 * @internal
 */
export function bundledKinds(list) {
  const out = {};
  for (const [mod, codeHash] of list) {
    if (!mod || typeof mod.name !== 'string' || (typeof mod.run !== 'function' && mod.engine !== 'proxy')) continue;   // helper files in the gen folder (no kind default export) stay out of the list
    Object.defineProperty(mod, GEN_META, { value: { codeHash, bundled: true }, configurable: true });   // configurable: the same module object may be marked again with a newer hash
    out[mod.name] = mod;
  }
  return out;
}

/** 32-bit string hash (FNV-1a): instance seed = hash(world seed, kind name, cell); integer math, bit-identical across JS engines */
const fnv = t => { let h = 0x811c9dc5 | 0; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193); return h >>> 0; };
/** @param {number} worldSeed @param {string} kind @param {number[] | null} cell @param {number} lod */
export const seedOf = (worldSeed, kind, cell, lod = 0) => fnv(`${worldSeed}|${kind}|${cell ? cell.join(',') : '*'}|${lod}`);
/** A replayable random stream (mulberry32); returns () => [0, 1) */
const stream = seed => { const r = { state: seed | 0 }; return () => mulberry32(r); };

/**
 * Run one instance in steps: each yield is one step, finally returns { out, outHash, ms }. If run is a generator it pauses at every yield; a plain function run finishes in one step (plus a separate "compute output hash" step).
 * The main-thread fallback hands each step to engine.jobs (an instance taking 13-16 ms does not blow a half frame); the worker and sync path use runKind to run it all at once, with the same result.
 * msg: { kind, cell: [cx, cz] | null, size, seed, lod, params, inputs: { name: upstream output | { terrain: true } }, edits, overrides?: { anchor: { set } | { remove: true } } }
 * @param {any} k module that supplied the action key
 * @param {any} msg
 * @param {{ terrain: any }} env this thread's terrain copy (built on init broadcast)
 */
function* stepKind(k, msg, env) {
  if (!k) throw codedError('gen-kind', `gen: kind '${msg.kind}' is not in this thread's list (virtual:threedog-gen); gen.add only modules from it, or kinds that run on the main thread`);
  const { cell, size } = msg;
  const box = cell ? { cx: cell[0], cz: cell[1], size, x0: cell[0] * size, z0: cell[1] * size, x1: (cell[0] + 1) * size, z1: (cell[1] + 1) * size } : null;
  const input = {};
  for (const [name, v] of Object.entries(msg.inputs)) input[name] = v?.terrain ? ground(env, msg.edits) : v;
  const ctx = { cell: box, lod: msg.lod, params: msg.params, in: input, seed: msg.seed, rng: stream(msg.seed),
    /** Take an independent stream by stable id: deleting one tile does not shift another tile's random numbers (as scatter.js does) */
    rngFor: id => stream(fnv(msg.seed + '|' + id)),
    /** Designer override (content/gen.js): anchor is a stable name within this instance; no override returns def unchanged, { remove: true } returns null, { set } overlays fields (arrays are replaced whole) */
    apply: (anchor, def) => { const o = msg.overrides?.[anchor]; return !o ? def : o.remove ? null : { ...def, ...o.set }; } };
  // the thread's one terrain copy serves every instance that runs here and steps of several instances interleave: each step sets this instance's edits again
  const edit = () => { if (env.terrain && Object.values(msg.inputs).some(v => v?.terrain)) env.terrain.setEdits(msg.edits ?? null); };
  let ms = 0, out;   // measure: times only run itself (sum of steps), goes into the action table's ms (the cache decides whether bytes are stored), does not affect output
  const t0 = performance.now();   // measure
  const r = k.run(ctx);
  if (r && typeof r.next === 'function' && typeof r[Symbol.iterator] === 'function') {
    let s = r.next();
    ms += performance.now() - t0;   // measure
    while (!s.done) {
      yield;
      edit();
      const t1 = performance.now();   // measure
      s = r.next();
      ms += performance.now() - t1;   // measure
    }
    out = s.value ?? null;
  } else { ms = performance.now() - t0; out = r ?? null; }   // measure
  yield;   // hashing a multi-MB output is its own step
  let outHash;
  try { outHash = hashValue(out); } catch (err) { throw codedError('gen-kind', `gen: kind '${msg.kind}' returned something that is not plain data (${err.message}); return plain objects and typed arrays, build three.js objects on the main thread`); }
  return { out, outHash, ms };
}

/** Run one instance in one go (worker and sync path): all steps of stepKind back to back */
function runKind(k, msg, env) {
  const it = stepKind(k, msg, env);
  for (let s = it.next(); ; s = it.next()) if (s.done) return s.value;
}

function ground(env, edits) {
  const T = env.terrain;
  if (!T) throw codedError('gen-kind', 'gen: a kind reads the terrain, but no terrain module is installed (engine.use(terrain(...)) before engine.use(gen()))');
  T.setEdits(edits ?? null);
  return { height: (x, z) => T.surface(x, z), slope: (x, z) => T.slope(x, z), type: (x, z) => T.biomeAt(x, z, T.surface(x, z), T.slope(x, z)), waterLevel: T.waterLevel };
}

/**
 * The handler shared by both thread sides: { type: 'terrain', cfg } swaps the terrain copy (broadcast), { type: 'kinds', url } swaps kind code (broadcast, dev hot swap), { type: 'run', ... } runs one instance.
 * @param {Record<string, any>} kinds kind table; modified in place on hot swap
 * @param {(url: string) => Promise<any>} [load] passed only by the worker: re-imports virtual:threedog-gen by url (main-thread kinds are swapped directly by Gen.add; a kinds message does nothing there)
 * @param {(cfg: any) => any} [buildTerrain] optional terrain builder (injected by genWorker or engine.terrain.genInput so gen stays free of static L3 terrain imports)
 */
export function makeGenHandler(kinds, load, buildTerrain = null) {
  let env = { terrain: null, hash: null };
  const handler = (msg, kind = kinds[msg.kind], context = env) => {
    if (msg.type === 'terrain') {
      const mk = msg.make ?? buildTerrain;
      env = { terrain: msg.cfg && mk ? mk(msg.cfg) : null, hash: msg.hash };
      return null;
    }
    // a promise: serve() holds every later message until it settles, so no run sees the old code after this one
    if (msg.type === 'kinds') return load ? load(msg.url).then(m => { Object.assign(kinds, m.default); return null; }) : null;
    // A lane restart replays open messages after loading the new graph.
    // Decline a stale dispatch before invoking the wrong generator.
    if ((msg.codeHash != null && kind?.[GEN_META]?.codeHash !== msg.codeHash) ||
        (msg.terrainHash != null && context.hash !== msg.terrainHash)) return { stale: true };
    return runKind(kind, msg, context);
  };
  /** the same run as steps (one per yield of the kind): the main thread gives each to engine.jobs */
  handler.steps = (msg, kind = kinds[msg.kind], context = env) => stepKind(kind, msg, context);
  handler.context = () => env;
  return handler;
}
