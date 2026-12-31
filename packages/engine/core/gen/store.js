// engine.assets.store: the one content-addressed store of everything built from code, in two tables (Bazel's action cache + CAS):
//   action table   key -> { outHash, bytes, ms, uses? }   (uses: the part models the output draws, so a stand-in's key is worked out without reading the output) every generated node writes one, however cheap (a few dozen bytes); a downstream key needs only the outHash of its inputs,
//                                                       so a far cell's key is worked out from this table without reading or running anything upstream
//   content table  outHash -> bytes                    only what took cacheMinMs or more to make (reading the file would be slower for the rest); two nodes with the same
//                                                       output share one file
// Two users: engine.gen (cell outputs: the action table, and bin files in the content table) and engine.assets (named models: the dev server computes their key from the
// generator source and the project files it imports, and keeps them as GLB files in the content table). Lookup order is memory (the callers' own tables) -> dev cache -> build.
// The dev cache is the vite plugin's .threedog/cache (/__threedog/cache/*, tools/vite/vite-threedog-cache.js). Without it (a build, a plain vite server) nothing is stored and
// everything is built again, except what the player-machine cache (localCache.js over host.cacheStore) holds: ready() opens it when the host has one and dev is off, and the action table is
// kept there as small shards (`a<n>`, one per flush; shortcut: shards are never joined, so a long-lived install reads many small ones at start, upgrade by joining them at open). The pack (gen/pack/, core/gen/pack.js: region files `threedog bake --gen` wrote) sits between memory and this cache: a region's records go into the action table when an instance of it is first asked for, and the bytes of a 'pack' kind are read from it before the cache is asked.
//
// bin (cell outputs): [magic u32][header length u32][header JSON, padded to 8][typed arrays, each 8-aligned]. The header holds the plain data with every typed array replaced
// by { "\0a": index } and the list [{ type, offset, length }]; reading makes `new Float32Array(buffer, offset, length)` over the one buffer, no copy, so the arrays
// can be transferred to a worker or become a BufferAttribute as they are.
import { DEV_SERVER, BASE_URL } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { hashValue } from '../base/hash.js';
import { LocalCache } from './localCache.js';
import { PackReader } from './pack.js';

const CACHE = '/__threedog/cache/';
const MAGIC = 0x4e494233;   // 'NIB3'
const ARRAY = '\0a', SPECIAL = '\0s';
const TYPES = { Float32Array, Float64Array, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array, BigUint64Array };
const FLUSH_MS = 300;

/**
 * Plain data (objects, arrays, strings, numbers, booleans, null, typed arrays: what hashValue accepts) as one ArrayBuffer. A value JSON cannot hold (NaN, Infinity, -0, undefined)
 * is written as a marker, so what comes back hashes to the same outHash.
 * @param {any} value @returns {ArrayBuffer}
 */
export function encodeBin(value) {
  const arrays = [];
  const walk = v => {
    if (v === undefined) return { [SPECIAL]: 'u' };
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { [SPECIAL]: Object.is(v, -0) ? '-0' : String(v) };
    if (v === null || typeof v !== 'object') return v;
    if (ArrayBuffer.isView(v)) {
      if (!TYPES[v.constructor.name]) throw codedError('gen-kind', `gen store: cannot store a ${v.constructor.name}`);
      arrays.push(v); return { [ARRAY]: arrays.length - 1 };
    }
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  const json = walk(value), table = [];
  let at = 0;   // offsets are relative to the end of the header, which is padded to 8, so every array starts 8-aligned in the buffer
  for (const a of arrays) { table.push({ type: a.constructor.name, offset: at, length: a.length }); at += (a.byteLength + 7) & ~7; }
  const head = new TextEncoder().encode(JSON.stringify({ json, arrays: table })), start = (8 + head.length + 7) & ~7;
  const buf = new ArrayBuffer(start + at), u8 = new Uint8Array(buf), dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true); dv.setUint32(4, head.length, true);
  u8.set(head, 8);
  arrays.forEach((a, i) => u8.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), start + table[i].offset));
  return buf;
}

/** The value encodeBin wrote; its typed arrays are views on `buf` (no copy). Throws on a file that is not a bin or is cut short @param {ArrayBuffer} buf */
export function decodeBin(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength < 8 || dv.getUint32(0, true) !== MAGIC) throw codedError('gen-kind', 'gen store: not a gen bin file');
  const n = dv.getUint32(4, true), { json, arrays } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n))), start = (8 + n + 7) & ~7;
  const made = arrays.map(a => new TYPES[a.type](buf, start + a.offset, a.length));   // throws RangeError when the file is shorter than its header says
  const walk = v => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(walk);
    if (ARRAY in v) return made[v[ARRAY]];
    if (SPECIAL in v) { const s = v[SPECIAL]; return s === 'u' ? undefined : s === '-0' ? -0 : Number(s); }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return walk(json);
}

/** Bytes of the typed arrays in a value: what a stored output costs, without encoding it (the action table's `bytes`) @param {any} v @returns {number} */
export function sizeOf(v) {
  if (v === null || typeof v !== 'object') return 0;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  let n = 0;
  for (const x of Array.isArray(v) ? v : Object.values(v)) n += sizeOf(x);
  return n;
}

export class GenStore {
  /** @internal engine.assets makes it: `engine.assets.store` */
  constructor(engine) {
    this.engine = engine;
    /** Builds and generations faster than this many milliseconds are not written to the content table (reading the file would be slower), default 20 */
    this.cacheMinMs = 20;
    /** Whether the dev cache is there: true under npm run dev; a test with its own server (host.fetch answering /__threedog/cache/) sets it @type {boolean} */
    this.dev = DEV_SERVER;
    /** The action table in memory: key -> { outHash, bytes, ms, out? } (out: the output itself while this session holds it, set by the caller) @type {Map<string, any>} */
    this.actions = new Map();
    /** The player-machine cache (localCache.js), open after ready() on a host with `cacheStore` and without the dev cache; its byte cap is `cacheBytes` @type {LocalCache | null} */ this.local = null;
    /** How many bytes the player-machine cache may hold, default 1 GB (a game sets it per quality tier before ready()) */ this.cacheBytes = 1024 ** 3;
    /** The shipped pack (core/gen/pack.js), open after ready() in a build that has gen/pack/index.json; null otherwise @type {PackReader | null} */ this.pack = null;
    /** gen/keys.json of the release build ({ v, kinds, code, files }), or null in dev and in a game without one @type {any} */ this.keys = null;
    /** @internal source text -> code hash of its file and imports (dev), asked of the server once */ this._codes = new Map();
    /** @internal file input path -> content hash, asked of the server (dev) or of the build's own bytes once */ this._files = new Map();
    /** @internal outHash values whose bin file the dev cache holds */ this._have = new Set();
    /** @internal the dev cache's action table is fetched once */ this._loaded = null;
    /** @internal entries not yet sent to the dev cache */ this._outbox = {};
    this._timer = null; this._shard = 0;
    /** @internal counters for describe().gen and tests */ this.stats = { reads: 0, writes: 0, dedup: 0, evicted: 0 };
    /** How many bytes of outputs this session may hold in memory (rec.out): engine.assets sets it from the one memory budget (the device's memory x the quality's assetMemory share, models counted first); an output over it goes back to the content table / the generator, least recently used first @type {() => number} */
    this.budget = () => Infinity;
    /** @internal bytes of outputs held in memory now */ this._held = 0;
    /** @internal the records that hold an output, least recently used first (a Set keeps insertion order, so a use is delete + add): eviction walks only these, never the whole action table */ this._lru = new Set();
  }
  _fetch(path, init) { return this.engine.host.fetch(CACHE + path, init); }
  /** The URL of a file in the content table @param {string} id key or outHash @param {string} ext */
  url(id, ext) { return CACHE + id + '.' + ext; }

  /**
   * Ask the dev server for the key of a code-generated model (the generator source + the files it imports + params): { info: { key, hit, files }, why }.
   * info is null when there is no usable cache (why says what answered, for the caller's one-time message; null when it was a plain server without the plugin)
   * @param {{ name: string, src: string, params: any }} req
   */
  async assetKey(req) {
    try {
      const r = await this._fetch('key', { method: 'POST', body: JSON.stringify(req) }), text = await r.text();
      if (r.ok && !/^\s*</.test(text)) return { info: JSON.parse(text), why: null };
      return { info: null, why: r.ok ? null : `${r.status}${text ? ': ' + text.slice(0, 160) : ''}` };
    } catch (err) { return { info: null, why: String(err?.message ?? err) }; }
  }
  /**
   * The code hash of a part model's builder as far as files go: in dev the server's key over the file the source lives in and the project files it imports; in a release the build's
   * `code` hash (gen/keys.json); null when neither is there (the source text alone then). A string at once when known, else a Promise of it (the dev server is asked once per source)
   * @param {string} name @param {string} src @param {boolean} [sync] the caller cannot wait: only what is known already @returns {string | null | Promise<string | null>}
   */
  codeOf(name, src, sync) {
    if (!this.dev) return this.keys?.code ?? null;
    if (this._codes.has(src)) return this._codes.get(src);
    if (sync) return null;
    // A hot edit replaces the map. Late replies belong only to the old one.
    const codes = this._codes;
    return this.assetKey({ name, src, params: null }).then(({ info }) => { const k = info?.key ?? null; codes.set(src, k); return k; });
  }
  /** Forget the hashes asked of the dev server (a file changed) */
  forgetCodes() { this._codes = new Map(); }
  /**
   * The content hash of a file a kind reads as an input (`inputs: { x: { file } }`, a path under the site root such as 'textures/a.png'). Dev: the server's hash of the file; release: the one
   * the build wrote into gen/keys.json `files`; with neither (a test, a plain server) the bytes are fetched and hashed here. A string at once when known, else a Promise of it;
   * null when the caller cannot wait (sync) and it is not known yet
   * @param {string} path @param {boolean} [sync] @returns {string | null | Promise<string>}
   */
  fileHash(path, sync) {
    if (!this.dev && this.keys?.files?.[path]) return this.keys.files[path];
    if (this._files.has(path)) return this._files.get(path);
    if (sync) return null;
    const files = this._files;
    const ask = this.dev
      ? this._fetch('file', { method: 'POST', body: JSON.stringify({ path }) }).then(r => (r.ok ? r.json() : null)).then(j => j?.hash ?? null).catch(() => null)
      : Promise.resolve(null);
    return ask.then(async hash => { hash ??= hashValue(new Uint8Array(await this.fileBytes(path))); files.set(path, hash); return hash; });
  }
  /** The bytes of a file input (what a kind's run reads) @param {string} path @returns {Promise<ArrayBuffer>} */
  async fileBytes(path) {
    const r = await this.engine.host.fetch(BASE_URL + path);
    if (!r.ok) throw codedError('gen-kind', `gen: the file '${path}' a kind reads as an input could not be read (${r.status}); inputs: { x: { file } } is a path under the site root`);
    return r.arrayBuffer();
  }
  /** Forget the file hashes (a file input changed on disk or a new build): the next key asks again */
  forgetFiles() { this._files = new Map(); }
  /** A file of the content table, or null @param {string} id @param {string} ext @returns {Promise<ArrayBuffer | null>} */
  async read(id, ext) {
    try {
      const r = await this._fetch(id + '.' + ext);
      if (!r.ok || /text\/html/i.test(r.headers.get('content-type') || '')) return null;   // a dev server answers a missing path with its index.html
      this.stats.reads++;
      return await r.arrayBuffer();
    } catch { return null; }
  }
  /** Store a file in the content table (the dev cache; a failed write is only a rebuild next time) @param {string} id @param {string} ext @param {ArrayBuffer} bytes */
  write(id, ext, bytes) { this.stats.writes++; return this._fetch(id + '.' + ext, { method: 'PUT', body: bytes }); }

  /** Load the action table once (before the first key is worked out): the dev cache's, or the player-machine cache's shards. Without either it stays empty. Never rejects @returns {Promise<void>} */
  ready() {
    if (this._loaded) return this._loaded;
    if (!this.dev) return this._loaded = this._readyLocal();
    return this._loaded = this._fetch('actions').then(async r => {
      const text = await r.text();
      if (!r.ok || /^\s*</.test(text)) { this.dev = false; return this._readyLocal(); }   // no threedog plugin answering: the player-machine cache, if the host has one
      const { actions, blobs } = JSON.parse(text);
      for (const [k, [outHash, bytes, ms, uses]] of Object.entries(actions)) if (!this.actions.has(k)) this.actions.set(k, { outHash, bytes, ms, uses, out: null });
      for (const h of blobs) this._have.add(h);
    }).catch(() => { this.dev = false; });
  }
  /** @internal A synchronous result made during startup wins, then the newest shard. */
  async _readyLocal() {
    const host = this.engine.host, backend = host?.cacheStore;
    try {   // the build's hashes (tools/vite/vite-threedog-cache.js genKeys): a missing file is a game built without generators
      const r = await host.fetch(BASE_URL + 'gen/keys.json');
      if (r.ok) { const k = JSON.parse(await r.text()); if (k?.v === 1) this.keys = k; }
    } catch { /* no keys: part models are keyed by their own source text */ }
    try {   // the shipped pack: its index is small, regions and blobs are read when asked for
      const r = await host.fetch(BASE_URL + 'gen/pack/index.json');
      if (r.ok) { const i = JSON.parse(await r.text()); if (i?.v === 1) this.pack = new PackReader((u, init) => host.fetch(u, init), BASE_URL + 'gen/pack/', i, e => this._fromPack(e)); }
    } catch { /* no pack: everything is made or comes from the cache */ }
    if (!backend) return;
    try {
      this.local = await new LocalCache(backend, { maxBytes: this.cacheBytes, pinned: 'a' }).open();
      for (const id of this.local.ids('a').sort((a, b) => +b.slice(1) - +a.slice(1))) {
        this._shard = Math.max(this._shard, +id.slice(1) + 1);
        const buf = await this.local.get(id);
        if (buf) for (const [k, [outHash, bytes, ms, uses]] of Object.entries(JSON.parse(new TextDecoder().decode(buf)))) if (!this.actions.has(k)) this.actions.set(k, { outHash, bytes, ms, uses, out: null });
      }
    } catch { this.local = null; }
  }
  /** @internal a region's records (the pack's action table) join the memory table; one made or read before stays */
  _fromPack(entries) {
    for (const [k, [outHash, bytes, ms, uses]] of Object.entries(entries)) if (!this.actions.has(k)) this.actions.set(k, { outHash, bytes, ms, uses, out: null });
  }
  /**
   * Make sure the pack's records for the region of an instance are in the action table: undefined when there is nothing to wait for (no pack, kind not in it, region read), else a promise
   * @param {string} kind @param {number[] | null} cell @returns {Promise<void> | undefined}
   */
  packed(kind, cell) { return this.pack?.region(kind, cell); }
  /** A node's record. Memory only: ready() has loaded the dev cache's table @param {string} key */
  action(key) { return this.actions.get(key); }
  /**
   * Record a node's result in the action table, and its output in the content table when it was dear enough to make (an output already there is not written again)
   * @param {string} key @param {{ outHash: string, bytes: number, ms: number, out: any, uses?: string[] }} rec
   */
  record(key, rec) {
    const old = this.actions.get(key);
    if (old?.out) { this._held -= old.bytes; this._lru.delete(old); }
    this.actions.set(key, rec);
    if (rec.out) { this._held += rec.bytes; this._use(rec); this._cap(rec); }
    if (!this.dev && !this.local) return;
    this._outbox[key] = rec.uses?.length ? [rec.outHash, rec.bytes, rec.ms, rec.uses] : [rec.outHash, rec.bytes, rec.ms];
    this._timer ??= setTimeout(() => this.flush(), FLUSH_MS);   // debug: dev-cache write debounce, no gameplay reads it
    if (rec.ms < this.cacheMinMs) return;
    if (this.local) { this._putLocal(rec); return; }
    if (this._have.has(rec.outHash)) { this.stats.dedup++; return; }
    this._have.add(rec.outHash);
    this.write(rec.outHash, 'bin', encodeBin(rec.out)).catch(() => this._have.delete(rec.outHash));
  }
  /** Give a record its output back (read from the content table, or made again) and count it against the memory budget @param {any} rec @param {any} out */
  keep(rec, out) {
    if (!rec.out) this._held += rec.bytes;
    rec.out = out; this._use(rec);
    this._cap(rec);
  }
  /** Mark a record's output as used just now (the least recently used leave first when memory is over budget) @param {any} rec */
  touch(rec) { if (rec.out) this._use(rec); }
  /** @internal move a record that holds its output to the most recently used end */
  _use(rec) { this._lru.delete(rec); this._lru.add(rec); }
  /** Bytes of outputs held in memory */
  get held() { return this._held; }
  /** @internal over budget: drop the outputs used longest ago (never `spare`, the one just kept). The action table keeps their hashes, so a later read gets the bytes from the content table or runs the generator again */
  _cap(spare) {
    const limit = this.budget();
    if (this._held <= limit) return;
    for (const r of this._lru) {   // deleting the current entry while walking a Set is allowed and does not skip the next one
      if (this._held <= limit) break;
      if (r === spare) continue;
      r.out = null; this._held -= r.bytes; this._lru.delete(r); this.stats.evicted++;
    }
  }
  /** The output stored under an outHash, or null (not stored, evicted, or not readable) @param {string} outHash */
  async load(outHash) {
    if (this.pack?.has(outHash)) {
      const buf = await this.pack.blob(outHash);
      // A region index can outlive its bytes. Only a decoded hit outranks the cache for this same output hash.
      try { if (buf) { this.stats.reads++; return decodeBin(buf); } } catch { /* try the local or dev copy below */ }
    }
    if (this.local) {
      const buf = await this.local.get('o' + outHash);
      try { if (buf) { this.stats.reads++; return decodeBin(buf); } } catch { /* from another format: made again */ }
      return null;
    }
    if (!this.dev || !this._have.has(outHash)) return null;
    const buf = await this.read(outHash, 'bin');
    try { if (buf) return decodeBin(buf); } catch { /* cut short or from another format: made again */ }
    this._have.delete(outHash);
    return null;
  }
  /** Send the entries recorded since the last flush to the dev cache or the player-machine cache; resolves when what is queued there is written @returns {Promise<any>} */
  flush() {
    clearTimeout(this._timer); this._timer = null;
    const body = JSON.stringify(this._outbox);
    this._outbox = {};
    if (this.local) {
      // LocalCache serializes the index behind the shard and its outputs.
      // Another session can now reopen immediately after await store.flush().
      const written = body !== '{}' ? this.local.put('a' + this._shard++, new TextEncoder().encode(body).buffer) : this.local.idle();
      return this.local.flush().then(() => written);
    }
    if (body !== '{}') return this._fetch('actions', { method: 'POST', body }).catch(() => { /* the dev cache is gone or full: the entries are made again next start */ });
  }
  /** @internal a shared output (one file per outHash, the 'o' prefix) into the player-machine cache; a refused write only means it is made again next time */
  _putLocal(rec) {
    if (this.local.has('o' + rec.outHash)) { this.stats.dedup++; return; }
    this.local.put('o' + rec.outHash, encodeBin(rec.out)).then(ok => { if (ok) this.stats.writes++; });
  }
  /**
   * @internal Write what is recorded, then the player-machine cache's index. The index waits for the last shard write: saved before it, the shard would be unlisted and open() deletes unlisted files.
   * @returns {Promise<any>}
   */
  dispose() {
    const writes = this.flush();
    // A shard read already in progress can still update LRU order and arm
    // its hit timer. The final clean flush only joins the existing chain.
    return this._loaded ? Promise.all([writes, this._loaded]).then(() => this.local?.flush()) : Promise.resolve(writes);
  }
}
