// engine.gen: core of the procedural-generation dependency graph (draws nothing). A kind = a pure ES module { name, cell?, inputs?, params?, run(ctx) }; an instance = (kind, cell).
// Instance key = hash(kind, codeHash, GEN_VERSION, params, world seed, cell, lod, each input's "output hash"), so when an upstream recompute leaves its output unchanged the downstream key is unchanged and hits directly (early cutoff).
// The action table key -> { outHash, bytes, ms, out } and the content table (outHash -> bytes) belong to engine.assets.store (core/gen/store.js): lookup order memory -> dev cache -> generate. Computing a key only reads the action table.
// Generation itself runs on the gen lane (a worker borrowed from engine.threads, same total thread budget); kinds not bundled into virtual:threedog-gen (hand-written module objects in tests) run on the main thread only, same code.
// Dev hot swap: when a generator file (or a helper it imports) changes, the vite plugin pushes the url of the rebuilt virtual:threedog-gen (hot); after swapping kind code on the main thread and in the worker, loaded cells are recomputed nearest first,
// and the recompute relies only on keys (a kind with changed codeHash gets a new key, an unchanged upstream key hits directly, a downstream whose upstream output hash is unchanged keeps its key); cells whose output hash changed are replaced whole (genChunks.refresh). describe().gen.lastSwap records the latest swap.
// When terrain is an input the height array is not hashed: hash(terrain cfg (incl. the game height function's source text and heightmap pixels), terrain edits within this instance's reach) stands in (engine.terrain.genInput).
import { hashValue } from '../../core/base/hash.js';
import { sizeOf, encodeBin } from '../../core/gen/store.js';
import { codedError } from '../../core/base/errorHints.js';
import { fmt } from '../../core/base/validate.js';
import { GEN_META, makeGenHandler, seedOf } from './genJob.js';
import { GenChunks } from './genChunks.js';
import { runProxy, usesOf, PROXY_VERSION } from './genProxy.js';
import { builderArgs } from '../../core/assets/namedModel.js';
import { list, bytesToBase64 } from '../../core/base/util.js';
import { neutralMaterial } from '../../render/neutral.js';

/** Key-rule version: bump it whenever the key layout changes so old caches naturally miss */
const GEN_VERSION = 1;
const STRINGS = {
  kind: "gen.add(): a kind is a module object { name, run(ctx), cell?, inputs?, params? } (or the default export of 'virtual:threedog-gen'); got {got}",
  cell: "gen.add('{name}'): cell must be a size in meters > 0, or left out for one global instance; got {got}",
  input: "gen.add('{name}'): input '{input}' must be a kind name, 'terrain', { from, reach?, lod? }, { file: 'path under the site root' } or { model: 'name' }; got {got}",
  unknown: "gen: kind '{name}' is not added; known: {known}. engine.gen.add(gens) with gens from 'virtual:threedog-gen'",
  cycle: 'gen: kinds read each other in a circle: {path}',
  global: "gen: kind '{name}' has no cell (one global instance) but reads '{from}', which is split into cells; give '{name}' a cell or read a global kind",
  show: "gen.add('{name}'): show must be { distance? } with distance in meters > 0 (or left out for the terrain's view distance); got {got}",
  showCell: "gen.add('{name}'): a kind with show is drawn per cell, give it a cell (a global kind has one instance and nothing to stream)",
  proxy: "gen.add('{name}'): engine: 'proxy' is a cell's far stand-in the engine makes from its inputs: { name, cell, inputs: { b: { from: 'buildings', lod: 2 } }, engine: 'proxy', show: { far: true } } with no run and no show.distance (the stand-in distance is engine.stream.standIns'); {why}",
  override: "gen.override(): an entry is { id: 'kind:cx,cz:anchor' (or 'kind:*:anchor'), set: { ... } } or { id, remove: true }; got {got}",
  ship: "gen.add('{name}'): ship is 'pack' (in the game's files), 'generate' (made on the player's machine) or 'auto' (decided at the bake by cost per byte); got {got}",
  pack: "gen.add('{name}'): a kind with cells shipped as 'pack' says which cells in pack: { cells: [cx0, cz0, cx1, cz1] } (end excluded, in cell indices); got {got}",
  needCell: "gen.get('{name}'): this kind is split into {size} m cells, pass the cell, e.g. engine.gen.get('{name}', [0, 0])",
};

/** bytes as base64: how the bake page hands them to Node */
/** f(v) when v is a plain value, v.then(f) when it is a promise: one body serves the synchronous chain and the one that waits */
const then = (v, f) => (v && typeof v.then === 'function' ? v.then(f) : f(v));
/** the list as it is when none of it is a promise, else a promise of the list */
const all = list => (list.some(v => v && typeof v.then === 'function') ? Promise.all(list) : list);
const instanceId = (kind, cell, lod) => kind + '@' + (cell ? cell.join(',') : '*') + (lod ? '#' + lod : '');

// Jobs and the fixed-tick collision fallback can take turns advancing one
// iterator. A finished generator's next() loses its return value (or error),
// so keep the terminal step until both callers have observed it.
function sharedSteps(it) {
  let done, failed = false, error;
  return {
    next() {
      if (failed) throw error;
      if (done) return done;
      try {
        const step = it.next();
        if (step.done) done = step;
        return step;
      } catch (err) { failed = true; error = err; throw err; }
    },
    finish() {
      while (!done) this.next();
      return done.value;
    },
  };
}
/** `kind:cx,cz:anchor` (a kind without cells: `kind:*:anchor`) -> its parts, or null */
const parseId = id => { const m = typeof id === 'string' ? /^([^:/]+):((?:0|-?[1-9]\d*),(?:0|-?[1-9]\d*)|\*):(.+)$/.exec(id) : null; return m && { kind: m[1], cell: m[2], anchor: m[3] }; };
const kindLike = m => m && typeof m === 'object' && typeof m.name === 'string' && (typeof m.run === 'function' || m.engine === 'proxy');

/**
 * engine.gen: declare procedural generator kinds and read their outputs per cell, with keys that only change when an input really changed.
 * @experimental
 */
export class Gen {
  /** @internal construct through engine.use(gen()) */
  constructor(engine, { seed }) {
    /** @internal the engine this module belongs to */ this.e = engine;
    /** @internal world seed every instance seed is derived from (instance seed = hash(seed, kind, cell, lod)) */
    this.seed = seed;
    /** @internal name -> module; the main-thread handler reads this same object, so a redefine is seen there at once */ this._kinds = Object.create(null);
    /** @internal name -> { codeHash, cell, inputs, params, bundled } */ this._info = new Map();
    /** @internal engine.assets.store: the action table (key -> { outHash, bytes, ms, out }) and the content files behind it */ this.store = engine.assets.store;
    /** @internal instance id -> key of its last result */ this._live = new Map();
    /** What the last hot swap did: { at, kinds, dirty, ms, runs, hits, cutoff, chunks }, or null before the first. Also engine.describe().gen.lastSwap @type {any} */
    this.lastSwap = null;
    // the vite plugin's page script finds the engines here (it cannot import the engine); a Gen takes itself out again in dispose()
    (globalThis[Symbol.for('threedog.gens')] ??= new Set()).add(this);
    /** @internal key -> in-flight promise and optional local iterator */ this._pending = new Map();
    /** @internal counters for describe().gen and tests */ this._stats = { runs: 0, hits: 0, merges: 0, kinds: Object.create(null) };
    this._local = makeGenHandler(this._kinds);
    this._lane = null; this._tcfg = null; this._thash = new WeakMap();
    /** Named materials of the visible kinds' shells (a kind's output names one): name -> a three.js material, or a function making it once. A name left out draws neutral gray (vertex colours kept) @type {Record<string, any>} */
    this.materials = {};
    /** @internal designer overrides (content/gen.js): id -> { set } | { remove: true }, and the same sorted by instance (`kind:cx,cz` -> { anchor: patch }) */ this._overrides = new Map(); this._ovIndex = new Map();
    /** @internal kind -> its chunk table (a kind with show) */ this._tables = new Map();
    /** @internal the bake's note of every instance key worked out (packRecords sets it): (kind, cell, key) => void @type {((kind: string, cell: number[] | null, key: string) => void) | null} */ this._tap = null;
    /** @internal neutral materials by vertex colours */ this._neutral = {};
  }

  /**
   * Add kinds: the default export of 'virtual:threedog-gen' (every picture/gen/*.js), or one module object. A kind added again replaces the old one;
   * its instances get new keys (the code hash changed) and what is already drawn is made again for it: swap resolves (with the same record describe().gen.lastSwap has) when every loaded cell
   * of the changed kinds and of what reads them is up to date; only the instances whose key really changed run, the rest hit. The handle's remove() takes these kinds out again (the ones not replaced since).
   * @param {Record<string, any> | { name: string, run: (ctx: any) => any }} kinds
   * @returns {{ kinds: string[], remove: () => void, swap: Promise<any> | null }}
   * @example import gens from 'virtual:threedog-gen'; engine.gen.add(gens);
   */
  add(kinds) { return this._install(kinds); }

  _install(kinds, { url = null, inputsChanged = false } = {}) {
    const list = kindLike(kinds) ? [kinds] : kinds && typeof kinds === 'object' ? Object.values(kinds) : null;
    if (!list || !list.every(kindLike)) throw codedError('gen-kind', fmt(STRINGS.kind, { got: JSON.stringify(kindLike(kinds) ? kinds.name : kinds && typeof kinds === 'object' ? Object.keys(kinds) : kinds) }));
    const infos = list.map(m => this._read(m));
    if (!this.e.stream && infos.some(info => info.show)) throw codedError('gen-kind', 'gen.add: visible cells need streaming:true. Omit show to build ordinary data with gen.get().');
    // Only replace the worker graph after the entire new declaration has passed validation.
    if (url) this._lane?.restart({ type: 'kinds', url }, 'kinds');
    const changed = list.filter((m, i) => {
      const old = this._info.get(m.name);
      return old && (old.signature !== infos[i].signature || old.retry);
    }).map(m => m.name);
    list.forEach((m, i) => { this._info.set(m.name, infos[i]); this._kinds[m.name] = m; this.e.world?.genKind(m.name); });   // world: ids `kind:cell:anchor` are generated
    if (changed.length) this.store.forgetCodes();
    const dirty = inputsChanged ? [...new Set([...changed, ...this._fileUsers()])] : changed;
    const swap = dirty.length ? this._swap(dirty).then(result => {
      // A failed refresh must be retryable, including a save that writes the same bytes.
      if (Object.values(result.chunks).some(chunk => chunk.failed)) {
        for (let i = 0; i < list.length; i++) if (dirty.includes(list[i].name)) infos[i].retry = true;
      }
      return result;
    }) : null;
    return { kinds: list.map(m => m.name), swap, remove: () => { for (const m of list) if (this._kinds[m.name] === m) { delete this._kinds[m.name]; this._info.delete(m.name); } } };
  }
  /**
   * Designer overrides of generated things (the data of content/gen.js): each entry names a thing by the stable id its generator gave it (`buildings:12,-4:lot_40_-8`) and either
   * sets fields of it (`{ id, set: { floors: 3 } }`) or leaves it out (`{ id, remove: true }`). The generator applies them with ctx.apply(anchor, def). An override is part of the
   * key of the one instance its id names, so only that instance is made again; what is loaded is brought up to date the way a changed generator is (swap resolves then).
   * @param {{ id: string, set?: Record<string, any>, remove?: boolean }[]} entries
   * @returns {{ remove: () => void, swap: Promise<any> | null }}
   * @example engine.gen.override([{ id: 'buildings:0,0:lot_12_-4', set: { floors: 5 } }]);
   */
  override(entries) {
    this.checkOverrides(entries);
    const next = new Map(this._overrides), mine = [];
    for (const e of entries) {
      next.set(e.id, e.remove ? { remove: true } : { set: e.set }); mine.push(e.id);
    }
    const swap = this._setOverrides(next);
    return { swap, remove: () => { const rest = new Map(this._overrides); for (const id of mine) rest.delete(id); this._setOverrides(rest); } };
  }
  /** @internal throw gen-kind for the first entry of an override list that is not { id, set } / { id, remove: true } @param {any[]} entries */
  checkOverrides(entries) {
    for (const e of entries) if (!parseId(e?.id) || !(e.remove === true) !== !!e.set || (e.set && (typeof e.set !== 'object' || Array.isArray(e.set)))) throw codedError('gen-kind', fmt(STRINGS.override, { got: JSON.stringify(e) }));
  }
  /** @internal what undoes the overrides added from now on (a failed content load puts them back): the function that does it */
  overridePoint() { const was = this._overrides; return () => { this._setOverrides(was); }; }
  /** @internal replace the overrides and make what is loaded of the instances they touch up to date; returns the swap, or null when nothing is loaded */
  _setOverrides(next) {
    const touched = new Set(), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    for (const id of new Set([...this._overrides.keys(), ...next.keys()])) if (!same(this._overrides.get(id), next.get(id))) touched.add(parseId(id).kind);
    this._overrides = next; this._ovIndex = new Map();
    for (const id of [...next.keys()].sort()) { const p = parseId(id), at = `${p.kind}:${p.cell}`; (this._ovIndex.get(at) ?? this._ovIndex.set(at, {}).get(at))[p.anchor] = next.get(id); }
    return touched.size && this._tables.size ? this._swap([...touched]) : null;
  }
  _read(m) {
    const { name, cell = null } = m, proxy = m.engine === 'proxy';
    if (m.engine != null && !proxy) throw codedError('gen-kind', `gen.add('${name}'): engine is 'proxy' or left out; got ${JSON.stringify(m.engine)}`);
    if (proxy) {
      const why = cell === null ? 'give it a cell' : typeof m.run === 'function' ? 'it has a run, which the engine would never call' : !Object.keys(m.inputs ?? {}).length ? 'it needs inputs (the cell kind it stands in for)' : m.show != null && !(m.show.far === true && Object.keys(m.show).length === 1) ? 'show is { far: true } or left out' : null;
      if (why) throw codedError('gen-kind', fmt(STRINGS.proxy, { name, why }));
    }
    if (m.show && cell === null) throw codedError('gen-kind', fmt(STRINGS.showCell, { name }));
    if (cell !== null && !(Number.isFinite(cell) && cell > 0)) throw codedError('gen-kind', fmt(STRINGS.cell, { name, got: JSON.stringify(cell) }));
    const inputs = Object.keys(m.inputs ?? {}).sort().map(input => {
      const v = m.inputs[input], o = typeof v === 'string' ? { from: v } : v;
      const kinds = o && typeof o === 'object' ? ['from', 'file', 'model'].filter(k => o[k] != null) : [];
      // a file or a model is an input of this kind alone: its content hash enters the keys of the instances that read it, no other kind's
      if (kinds.length === 1 && kinds[0] === 'file' && typeof o.file === 'string' && o.file && !o.file.startsWith('/') && !o.file.includes('..')) return { name: input, file: o.file };
      if (kinds.length === 1 && kinds[0] === 'model' && (typeof o.model === 'string' || Array.isArray(o.model))) return { name: input, model: o.model };
      if (!o || kinds.length !== 1 || typeof o.from !== 'string' || (o.reach != null && (!Number.isFinite(o.reach) || o.reach < 0))) throw codedError('gen-kind', fmt(STRINGS.input, { name, input, got: JSON.stringify(v) }));
      return { name: input, from: o.from, reach: o.reach ?? 0, lod: o.lod ?? 0 };
    });
    if (m.show != null && !proxy && !(typeof m.show === 'object' && (m.show.distance == null || (Number.isFinite(m.show.distance) && m.show.distance > 0)))) throw codedError('gen-kind', fmt(STRINGS.show, { name, got: JSON.stringify(m.show) }));
    const ship = m.ship ?? 'auto', cells = m.pack?.cells;
    if (!['pack', 'generate', 'auto'].includes(ship)) throw codedError('gen-kind', fmt(STRINGS.ship, { name, got: JSON.stringify(m.ship) }));
    if (cells != null ? !(Array.isArray(cells) && cells.length === 4 && cells.every(Number.isSafeInteger) && cells[2] > cells[0] && cells[3] > cells[1]) : ship === 'pack' && cell !== null) throw codedError('gen-kind', fmt(STRINGS.pack, { name, got: JSON.stringify(m.pack ?? null) }));
    const meta = m[GEN_META];
    // shortcut: a module added from outside virtual:threedog-gen hashes only its run() source (helpers it imports are not seen); upgrade when such kinds need cross-session caching
    // Bundled code hashes already include the declaration. Inline code alone does not describe
    // the size of ctx.cell or how its inputs are selected. Keep published pack keys stable.
    const src = meta?.codeHash ?? hashValue([proxy ? m.name : Function.prototype.toString.call(m.run), cell, inputs]);
    const codeHash = proxy ? hashValue([src, PROXY_VERSION]) : src;
    const signature = hashValue([codeHash, cell, inputs, m.params ?? {}]);
    return { kind: m, codeHash, signature, retry: false, cell, ship, packCells: cells ?? null, inputs, params: m.params ?? {}, bundled: !!meta?.bundled, proxy, show: proxy ? { distance: null, far: true } : m.show ? { distance: m.show.distance ?? null, far: false } : null };
  }

  /**
   * The output of one instance: taken from memory or the dev cache when its key is in the action table, else generated (on the gen lane, or in engine.jobs steps on the main thread).
   * @param {string} kind
   * @param {[number, number]} [cell] cell coordinates [cx, cz] (cell index, not meters); left out for a kind without cell
   * @param {{ lod?: number, priority?: number }} [opts] lod: level of detail the generator reads as ctx.lod (each level is its own instance); priority: the engine.jobs priority of a run on the main thread (higher first), what a chunk table passes so near chunks generate first
   * @returns {Promise<any>}
   * @example const district = await engine.gen.get('district', [2, -1]);
   */
  async get(kind, cell, { lod = 0, priority } = {}) { return (await this._resolve(kind, cell ?? null, lod, [], { priority })).out; }

  /**
   * Dev hot swap (the vite plugin sends it when a generator file or a helper it imports changed): load the rebuilt virtual:threedog-gen, give the gen worker the same code,
   * replace the kinds of it this engine has, and make what is loaded up to date (add() does that part). Resolves with this update's swap or null if nothing changed
   * @param {{ url: string, inputsChanged?: boolean }} msg url of the rebuilt module and simultaneous file edits
   * @internal the dev server's page script calls it (vite-threedog-cache.js GEN_HOT_CODE)
   */
  async hot({ url, inputsChanged = false }) {
    const request = this._loading = {};
    const { default: kinds } = await import(/* @vite-ignore */ url);
    if (this._loading !== request) return null;
    const fresh = Object.values(kinds).filter(k => this._info.get(k.name)?.bundled);
    return this._install(fresh, { url, inputsChanged }).swap;
  }

  /**
   * The output of one instance at once, on this thread, without waiting for a worker or a file: what it takes is made right here (a whole chain that is not in memory runs in this call).
   * What gameplay cannot wait for uses it (the collision circles of a house at the tick they take effect), so the answer never depends on how fast a worker was.
   * @param {string} kind @param {[number, number]} [cell] @param {{ lod?: number }} [opts]
   * @returns {any} the same output get() gives
   * @example const circles = engine.gen.getNow('buildings', [0, 0]).colliders;
   */
  getNow(kind, cell, { lod = 0 } = {}) { const o = { sync: true, priority: 0 }; return this._out(this._node(kind, cell ?? null, lod, [], o), o); }

  /** @internal { out, outHash } of one instance, its output in hand */
  async _resolve(name, cell, lod, stack, o = {}) {
    await this.store.ready();
    const node = await this._node(name, cell, lod, stack, o);
    return { out: await this._out(node, o), outHash: node.rec.outHash };
  }

  /**
   * @internal the node of an instance: its key from the outHash of every input (the action table knows those, so no upstream output is read or made to work it out),
   * and its record in the action table: found there, or the instance is run now. o: { priority, sync }. With sync everything is done on this thread in this call and nothing
   * returns a promise; without it a worker, a file or an engine.jobs step may be waited for (then / all pass a plain value through as it is)
   */
  _node(name, cell, lod, stack, o) {
    const plan = this._plan(name, cell, lod, stack);
    // the shipped pack's records of this instance's region first: the key worked out below is then found in the action table, and nothing upstream is made for it
    return then(o.sync ? null : this.store.packed(name, plan.cell), () => then(all(plan.ups.map(u => this._node(u.from, u.cell, u.lod, plan.path, o))), upNodes => {
      const { info, ins } = plan, hashes = {};
      let k = 0;
      for (const inp of ins) {
        if (inp.terrain || inp.file != null || inp.model != null) continue;
        inp.nodes = upNodes.slice(k, k += inp.cells ? inp.cells.length : 1);
        hashes[inp.name] = inp.cells ? inp.nodes.map(n => n.rec.outHash) : inp.nodes[0].rec.outHash;
      }
      const edits = plan.reach >= 0 ? this._ground(plan.box && { x0: plan.box.x0 - plan.reach, z0: plan.box.z0 - plan.reach, x1: plan.box.x1 + plan.reach, z1: plan.box.z1 + plan.reach }) : null;
      if (edits) hashes['#terrain'] = edits.hash;
      // what a stand-in merged is also the part models its inputs drew: their keys count, so a changed window rebuilds the stand-in and not the houses
      const uses = info.proxy ? [...new Set(ins.flatMap(i => (i.nodes ?? []).flatMap(n => n.rec.uses ?? [])))].sort() : [];
      const own = ins.filter(i => i.file != null || i.model != null);   // file / model inputs: their content hash, from the dev server, keys.json or the bytes
      return then(all([...own.map(i => i.file != null ? this.store.fileHash(i.file, o.sync) : this._partKey(i.model, o.sync)), ...uses.map(k => this._partKey(JSON.parse(k), o.sync))]), hs => {
        // a file hash not known yet cannot be waited for here: a key made with a null hash would miss even when the instance is cached under its real key
        if (o.sync) own.forEach((i, n) => { if (i.file != null && hs[n] == null) throw codedError('gen-kind', `gen: '${name}' reads the file input '${i.file}' and its hash is not known yet; read it once with engine.gen.get (getNow works after that)`); });
        own.forEach((i, n) => { i.hash = hashes[i.name] = hs[n]; });
        const partKeys = hs.slice(own.length);
        if (uses.length) hashes['#parts'] = uses.map((k, i) => [k, partKeys[i]]);
        const overrides = this._ovIndex.get(`${name}:${plan.cell ? plan.cell.join(',') : '*'}`);   // the designer's overrides of this very instance, and no other's
        if (overrides) hashes['#overrides'] = overrides;
        const key = hashValue([name, info.codeHash, GEN_VERSION, info.params, this.seed, plan.cell, lod, hashes]);
        this._tap?.(name, plan.cell, key);
        this._live.set(instanceId(name, plan.cell, lod), key);   // sizes only: describe().gen.instances
        const node = { key, name, cell: plan.cell, lod, info, size: info.cell, ins, edits: edits?.edits ?? null, context: edits?.context, overrides, rec: this.store.action(key) };
        const st = this._stats.kinds[name] ??= { runs: 0, hits: 0 };
        if (node.rec) { this._stats.hits++; st.hits++; return node; }
        return then(this._make(node, o), rec => { node.rec = rec; return node; });
      });
    }));
  }
  /** @internal what an instance reads: its upstream instances (cell lists for a layer with other cell sizes), whether it reads the terrain and how far */
  _plan(name, cell, lod, stack) {
    const info = this._info.get(name);
    if (!info) throw codedError('gen-kind', fmt(STRINGS.unknown, { name, known: [...this._info.keys()].join(', ') || '(none)' }));
    if (stack.includes(name)) throw codedError('gen-kind', fmt(STRINGS.cycle, { path: [...stack, name].join(' -> ') }));
    if (info.cell && !cell) throw codedError('gen-kind', fmt(STRINGS.needCell, { name, size: info.cell }));
    if (!info.cell) cell = null;
    else if (cell.length !== 2 || !Number.isSafeInteger(cell[0]) || !Number.isSafeInteger(cell[1]))
      throw codedError('gen-kind', `gen.get('${name}'): cell coordinates must be two safe integers`);
    const S = info.cell, box = cell ? { x0: cell[0] * S, z0: cell[1] * S, x1: (cell[0] + 1) * S, z1: (cell[1] + 1) * S } : null;
    const ins = [], ups = [], path = [...stack, name];
    let reach = -1;
    for (const inp of info.inputs) {
      if (inp.file != null || inp.model != null) { ins.push({ name: inp.name, file: inp.file, model: inp.model }); continue; }
      if (inp.from === 'terrain') { reach = Math.max(reach, inp.reach); ins.push({ name: inp.name, terrain: true }); continue; }
      const up = this._info.get(inp.from);
      if (!up) throw codedError('gen-kind', fmt(STRINGS.unknown, { name: inp.from, known: [...this._info.keys()].join(', ') }));
      if (!up.cell) { ins.push({ name: inp.name }); ups.push({ from: inp.from, cell: null, lod: inp.lod }); continue; }
      if (!box) throw codedError('gen-kind', fmt(STRINGS.global, { name, from: inp.from }));
      // the upstream cells this cell plus reach overlaps (cell sizes may differ between layers)
      const U = up.cell, r = inp.reach, cells = [];
      const x0 = Math.floor((box.x0 - r) / U), z0 = Math.floor((box.z0 - r) / U);
      const x1 = Math.ceil((box.x1 + r) / U), z1 = Math.ceil((box.z1 + r) / U);
      if (![x0, z0, x1, z1, (x1 - x0) * (z1 - z0)].every(Number.isSafeInteger))
        throw codedError('gen-kind', `gen.get('${name}'): input '${inp.name}' exceeds the safe cell range`);
      for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells.push([x, z]);
      ins.push({ name: inp.name, cells });
      for (const c of cells) ups.push({ from: inp.from, cell: c, lod: inp.lod });
    }
    return { info, cell, box, ins, ups, path, reach };
  }
  /** @internal the run message of a node: its inputs' outputs (each made, read or found in memory first) */
  _gather(node, o) {
    const wanted = node.ins.flatMap(inp => inp.nodes ?? []);
    const files = node.ins.filter(i => i.file != null);   // the bytes of file inputs: read now, when the instance really runs (a key never needs them)
    if (files.length && o.sync) throw codedError('gen-kind', `gen: '${node.name}' reads a file input, which is read asynchronously. Read it with engine.gen.get`);
    return then(all([...wanted.map(n => this._out(n, o)), ...files.map(i => this.store.fileBytes(i.file))]), got => {
      const outs = got.slice(0, wanted.length), fileBytes = got.slice(wanted.length), inputs = {};
      let k = 0;
      for (const inp of node.ins) {
        if (inp.file != null) inputs[inp.name] = { file: inp.file, hash: inp.hash, bytes: fileBytes[files.indexOf(inp)] };
        else if (inp.model != null) inputs[inp.name] = { model: inp.model, key: inp.hash };
        else if (inp.terrain) inputs[inp.name] = { terrain: true };
        else if (inp.cells) inputs[inp.name] = inp.cells.map(([cx, cz]) => ({ cx, cz, out: outs[k++] }));
        else inputs[inp.name] = outs[k++];
      }
      return { type: 'run', kind: node.name, cell: node.cell, size: node.size, seed: seedOf(this.seed, node.name, node.cell, node.lod), lod: node.lod, params: node.info.params, inputs, edits: node.edits, overrides: node.overrides };
    });
  }
  /** @internal the output of a node: in memory, else the dev cache's file, else made again (the table knew its hash but not its bytes) */
  _out(node, o) {
    const rec = node.rec;
    if (rec.out) { this.store.touch(rec); return rec.out; }
    const again = () => then(this._make(node, o), r => r.out);
    if (o.sync) return again();
    rec.loading ??= this.store.load(rec.outHash).then(out => { rec.loading = null; if (out) this.store.keep(rec, out); return out; });
    return rec.loading.then(out => out ?? rec.out ?? again());
  }
  /** @internal run a node and put the result in the action table; two readers of one instance share the run. A node whose key is known (its bytes were not kept) is made again into the same record */
  _make(node, o) {
    const current = this._pending.get(node.key);
    if (o.sync) {
      if (current?.steps) return current.publish(current.steps.finish());
      return this._settle(node, this._execute(this._gather(node, o), node, o));
    }
    if (current) return current.promise;
    let record;
    const task = { publish: result => {
      if (!record) record = this._settle(node, result);
      // Another synchronous instance may have evicted these bytes before
      // Jobs observed the completed step. Restore through the normal LRU.
      else if (record.out == null && result.out != null) this.store.keep(record, result.out);
      return record;
    } };
    const run = then(this._gather(node, o), msg => {
      // A synchronous request can finish the same key while its inputs load.
      const ready = this.store.action(node.key);
      return ready?.out != null ? ready : then(this._execute(msg, node, o, task), task.publish);
    });
    task.promise = Promise.resolve(run).finally(() => {
      if (this._pending.get(node.key) === task) this._pending.delete(node.key);
    });
    this._pending.set(node.key, task);
    return task.promise;
  }
  _settle(node, r) {
    const st = this._stats.kinds[node.name] ??= { runs: 0, hits: 0 };
    this._stats.runs++; st.runs++;
    let rec = this.store.action(node.key);
    if (rec?.outHash === r.outHash) this.store.keep(rec, r.out);   // made again: the same record gets its bytes back
    else this.store.record(node.key, rec = { outHash: r.outHash, bytes: sizeOf(r.out), ms: r.ms, out: r.out, uses: usesOf(r.out) });
    return rec;
  }
  /**
   * @internal run one message. With o.sync, here and now. Else a bundled kind goes to the gen lane when that has workers; anything else runs on the main thread in engine.jobs steps
   * (one step per yield of the kind, so a kind that yields is never one long frame): gen has no budget of its own, it spends the one per-frame share every loader spends
   * (an engine without jobs, as in a data-only test, runs it at once)
   */
  _execute(msg, node, o, task = null) {
    const { info, context } = node;
    if (info.proxy) {
      if (o.sync) throw codedError('gen-kind', `gen: '${msg.kind}' is a proxy kind: its merge needs the part models, which load asynchronously. Read it with engine.gen.get`);
      return runProxy(this, msg, o);
    }
    if (o.sync) return this._local(msg, info.kind, context);
    const local = () => {
      task.steps = sharedSteps(this._local.steps(msg, info.kind, context));
      // A plain await gen.get() must work even without a running frame loop.
      return this.e.jobs && (o.stream || this.e.jobs.live) ? this.e.jobs.add(task.steps, { priority: o.priority, label: 'gen:' + msg.kind }) : Promise.resolve().then(() => task.steps.finish());
    };
    if (info.bundled && this.e.threads && this.lane().describe().where === 'workers') {
      return this.lane().run({ ...msg, codeHash: info.codeHash, terrainHash: context?.hash }).then(r => r.stale ? local() : r);
    }
    return local();
  }

  /** @internal the gen lane, made on first use: workers come from engine.threads' one budget */
  lane() {
    if (!this._lane) {
      this._lane = this.e.threads.lane({ name: 'gen', create: () => new Worker(new URL('./genWorker.js', import.meta.url), { type: 'module' }), local: () => makeGenHandler(this._kinds, null, cfg => this.e.terrain?.genInput?.(null)?.make?.(cfg)) });
      if (this._tcfg) this._lane.broadcast({ type: 'terrain', cfg: this._tcfg, hash: this._thash.get(this._tcfg) }, 'terrain');
    }
    return this._lane;
  }

  /** @internal the ground as an input: its hash (config + edits in the box) and the edits a run carries; a new config is sent to both threads once */
  _ground(box) {
    const t = this.e.terrain?.genInput?.(box);
    // The terrain module may have been removed since the last broadcast.
    if (!t) return { hash: 'none', edits: null, context: { terrain: null, hash: 'none' } };
    let h = this._thash.get(t.cfg);
    if (!h) this._thash.set(t.cfg, h = hashValue(t.cfg));   // once per config: a height map is a megabyte of pixels
    if (t.cfg !== this._tcfg) {
      this._local({ type: 'terrain', cfg: t.cfg, make: t.make, hash: h });
      this._tcfg = t.cfg;
      this._lane?.broadcast({ type: 'terrain', cfg: t.cfg, hash: h }, 'terrain');
    }
    return { hash: hashValue([h, t.edits]), edits: t.edits, context: this._local.context() };
  }

  /**
   * @internal What `threedog bake --gen` asks of the running game (tools/gen-pack.mjs): make every instance of the kinds that ship 'pack' or 'auto' (a global kind, or the cells in its
   * pack.cells), and report every instance this touched, upstream ones included, as { kind, cell, key, outHash, bytes, ms, uses?, target, data? }. data is the encoded output of a target.
   * The pack and the player-machine cache are left out so every instance is made, not read. Resolves with { kinds: { name: { ship, global, proxy } }, records }
   * @param {{ only?: string[] }} [o]
   */
  async packRecords({ only } = {}) {
    await this.store.ready();
    this.store.pack = null; this.store.budget = () => Infinity;
    const seen = new Map(), targets = [], kinds = {};
    this._tap = (kind, cell, key) => seen.set(key, { kind, cell });
    try {
      for (const [name, info] of this._info) {
        if (info.ship === 'generate' || (only && !only.includes(name))) continue;
        kinds[name] = { ship: info.ship, global: info.cell === null, proxy: info.proxy };
        const [x0, z0, x1, z1] = info.packCells ?? [0, 0, 1, 1], cells = [];
        if (info.cell === null) cells.push(null);
        else if (info.packCells) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells.push([x, z]);
        for (let i = 0; i < cells.length; i += 8) await Promise.all(cells.slice(i, i + 8).map(async c => {
          const r = await this._resolve(name, c, 0, [], {});
          targets.push({ key: this._live.get(instanceId(name, c, 0)), out: r.out });
        }));
      }
    } finally { this._tap = null; }
    const own = new Map(targets.map(t => [t.key, t.out]));
    const records = [...seen].map(([key, s]) => {
      const rec = this.store.action(key), target = own.has(key);
      return { kind: s.kind, cell: s.cell, key, outHash: rec.outHash, bytes: rec.bytes, ms: rec.ms, uses: rec.uses, target, data: target ? bytesToBase64(encodeBin(own.get(key))) : null };
    });
    return { kinds, records };
  }

  /**
   * Development check of determinism: run one instance on the main thread and on the gen lane (a worker when there is one) and compare output hashes.
   * Different hashes mean the generator reads something besides ctx (Math.random, the clock, a global).
   * @param {string} kind
   * @param {[number, number]} [cell] default [0, 0] for a kind with cells
   * @returns {Promise<{ kind: string, cell: number[] | null, same: boolean, main: string, worker: string, where: string }>}
   * @example const v = await engine.gen.verify('district'); if (!v.same) console.warn(v);
   */
  async verify(kind, cell) {
    const info = this._info.get(kind);
    if (!info) throw codedError('gen-kind', fmt(STRINGS.unknown, { name: kind, known: [...this._info.keys()].join(', ') || '(none)' }));
    const c = info.cell ? cell ?? [0, 0] : null, o = {};
    await this.store.ready();
    const node = await this._node(kind, c, 0, [], o);
    await this._out(node, o);
    const msg = await this._gather(node, o);   // the same message the run used: its inputs come from the action table
    const main = this._local(structuredClone(msg)).outHash;
    const lane = info.bundled && this.e.threads ? this.lane() : null;
    const worker = lane ? (await lane.run(msg)).outHash : main;
    return { kind, cell: c, same: main === worker && main === node.rec.outHash, main, worker, where: lane?.describe().where ?? 'main-thread' };
  }

  /**
   * @internal the key of a part model as a stand-in sees it: what it is built from (its generator's source text, or the file's url), the params it is built with, the palette and the
   * hash of the files the generator imports (store.codeOf: the dev server's, or the release build's gen/keys.json). A string, or a Promise of it while the dev server is asked
   */
  _partKey(model, sync) {
    const a = this.e.assets, [name] = list(model), fn = a.builder(name), src = fn ? String(fn) : null;
    return then(src ? this.store.codeOf(name, src, sync) : null, code => hashValue([JSON.stringify(model), src ?? a.entries.get(name)?.url ?? null, fn ? JSON.stringify(builderArgs(this.e, model)) : null, fn ? JSON.stringify(a.palette) : null, code]));
  }
  /**
   * A file a kind reads as an input changed on disk (`inputs: { x: { file } }`): the hashes of the files are asked again and the loaded instances of the kinds that read a file or a model
   * get their key again; only those whose file really changed make a new output (the others find their key in the action table), what is downstream of a changed output follows
   * @returns {Promise<any> | null}
   */
  filesChanged() {
    const users = this._fileUsers();
    return users.length && this._tables.size ? this._swap(users) : null;
  }
  _fileUsers() {
    this.store.forgetFiles();
    return [...this._info].filter(([, i]) => i.inputs.some(x => x.file != null || x.model != null)).map(([n]) => n);
  }

  /** @internal A part model's generator changed (engine.assets swap hook): the stand-ins that merged it ask for their instance again (the key has the new part key; the houses' keys did not change) @returns {Promise<any> | null} */
  partsChanged() {
    this.store.forgetCodes();
    const proxies = [...this._info].filter(([n, i]) => i.proxy && this._tables.has(n)).map(([n]) => n);
    return proxies.length ? this._swap(proxies) : null;
  }
  /** @internal the proxy kind that stands in for a visible kind (it reads it as an input), or null */
  standInFor(kind) { for (const [n, i] of this._info) if (i.proxy && i.inputs.some(x => x.from === kind)) return n; return null; }

  /** @internal the shell material a visible kind's output names: engine.gen.materials, else one neutral gray (vertex colours on when the shell has colours) */
  material(name, vertexColors) {
    let m = name == null ? null : this.materials[name];
    if (typeof m === 'function') m = this.materials[name] = m();
    return m ?? (this._neutral[+vertexColors] ??= neutralMaterial('gen', { vertexColors }));
  }

  /** @internal module frame hook: one chunk table per visible kind, each following the stream sources (queue, release, cull). A kind whose code changed drops its chunks */
  update(sources, camera) {
    for (const [name, info] of this._info) {
      let t = this._tables.get(name);
      if (t && (!info.show || t.chunkSize !== info.cell)) { t.dispose(); this._tables.delete(name); t = null; }   // a new code hash alone keeps the chunks: _swap makes them again in place
      if (t) t.distance = info.show.distance;   // a stand-in table (far) has none: the distance is the stream's
      if (!t && info.show) this._tables.set(name, t = new GenChunks(this, name, info));
      t?.update(sources, camera);
    }
    for (const [name, t] of this._tables) if (!this._info.has(name)) { t.dispose(); this._tables.delete(name); }
  }
  /** The kinds whose output depends on any of `names`: themselves and everything that reads them, however far @param {string[]} names @returns {Set<string>} */
  _downstream(names) {
    const out = new Set(names);
    for (let grew = true; grew;) { grew = false; for (const [n, i] of this._info) if (!out.has(n) && i.inputs.some(x => out.has(x.from))) { out.add(n); grew = true; } }
    return out;
  }
  /**
   * Make what is loaded of the changed kinds (and of every kind that reads them) up to date: each visible kind's chunks, nearest to the stream sources first, ask for their instance again.
   * The key of an instance is worked out from the output hashes of its inputs, so only the instances whose code or input really changed run, the others hit the action table
   * (an upstream that gave the same bytes is the early cutoff); a chunk whose output hash is unchanged keeps its meshes, one with a new output is swapped whole (genChunks.refresh).
   */
  _swap(changed) {
    const t0 = performance.now(), dirty = this._downstream(changed), kinds = this._stats.kinds;   // measure
    const before = Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, { ...v }]));
    const tables = [...this._tables].filter(([name]) => dirty.has(name));
    const p = Promise.all(tables.map(([name, t]) => t.refresh().then(r => [name, r]))).then(done => {
      const runs = {}, hits = {};
      let cutoff = 0;
      for (const k of dirty) {
        const a = kinds[k] ?? { runs: 0, hits: 0 }, b = before[k] ?? { runs: 0, hits: 0 };
        runs[k] = a.runs - b.runs; hits[k] = a.hits - b.hits;
        if (!changed.includes(k)) cutoff += hits[k];   // an instance of a kind that only reads a changed one, found in the table: its inputs came out the same, so it was not made again
      }
      return this.lastSwap = { at: Date.now(), kinds: changed, dirty: [...dirty], ms: Math.round((performance.now() - t0) * 10) / 10, runs, hits, cutoff, chunks: Object.fromEntries(done) };   // wall-clock, measure
    });
    return p;
  }

  /** @internal circles of solid visible chunks near (x, z): fn(x, z, r). Joined into engine.ground.forEachCollider */
  forEachCollider(x, z, range, fn) { for (const t of this._tables.values()) t.forEachCollider(x, z, range, fn); }
  /** @internal whether every visible kind has the chunks around a position in the scene (the loading screen waits for it) */
  readyAt(position) {
    for (const [name, info] of this._info) if (info.show && !info.show.far) {
      const t = this._tables.get(name);
      if (!t || t.chunkSize !== info.cell || !t.readyAt(position)) return false;
    }
    return true;
  }

  /** @internal what engine.describe().gen shows */
  describe() {
    return { seed: this.seed, kinds: [...this._info.keys()], instances: this._live.size, actions: this.store.actions.size, cache: this.store.dev ? { ...this.store.stats } : null, pack: this.store.pack ? { ...this.store.pack.stats } : null, runs: this._stats.runs, hits: this._stats.hits, proxyMerges: this._stats.merges,
      byKind: structuredClone(this._stats.kinds), lastSwap: this.lastSwap, memory: { held: this.store.held, evicted: this.store.stats.evicted }, lane: this._lane ? this._lane.describe().where : 'unused',
      chunks: Object.fromEntries([...this._tables].map(([k, t]) => [k, { ...t.stats }])) };
  }
  /** @internal */
  dispose() {
    globalThis[Symbol.for('threedog.gens')]?.delete(this);
    this._loading = null;
    this._lane?.dispose(); this._lane = null;
    for (const t of this._tables.values()) t.dispose();
    this._tables.clear(); this._live.clear(); this._pending.clear();
  }
}
