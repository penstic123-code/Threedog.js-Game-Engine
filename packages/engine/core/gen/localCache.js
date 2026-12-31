// The player-machine cache of generated outputs: a byte-capped, least-recently-used set of files over `host.cacheStore` (the browser's Cache Storage, native files).
// Lookup order of engine.assets.store: memory -> pack (shipped files) -> this cache -> generate; what is generated is written back here.
//
// Save safety comes first. In a browser the cache and the game's saves (IndexedDB) share ONE origin quota, and when storage is only best-effort the browser clears the whole origin at once, saves included.
// So: open() asks for persistent storage once; every write first asks the host for the quota (`cacheStore.quota()` = navigator.storage.estimate()) and the cache never holds more than
// `share` (default one half) of what is left for it, i.e. of the quota minus what everything else uses. Over that: the least recently used files go first, and when that is still not
// enough the write is not made (the output is only generated again next time). A write the browser refuses (quota exceeded) is also only skipped. Native has no shared quota (quota() is null) and only the byte cap applies.
//
// The index { id -> [bytes, last used] } is kept in memory and saved as one small entry (`_index`) after a burst of writes; a file the index does not know is never read. A read only moves a
// file's last use, which matters for nothing but which file goes first, so reads save the index at most every HIT_FLUSH_MS (a lost order only evicts a different file first).
// Files whose id starts with `pinned` are never evicted to make room: they are what makes the other files findable (the action shards of store.js), and losing one strands its outputs.
// A crash between a file write and the index save leaves that file in the backend unlisted (never read, never evicted): open() lists the backend (`list()`, when the host has it) and deletes what the index does not know.
const INDEX = '_index';
const FLUSH_MS = 300, HIT_FLUSH_MS = 30_000;
const GB = 1024 ** 3;

export class LocalCache {
  /**
   * @param {{ get(id: string): Promise<ArrayBuffer | null>, put(id: string, bytes: ArrayBuffer): Promise<void>, delete(id: string): Promise<void>, quota?(): Promise<{ usage: number, quota: number } | null>, persist?(): Promise<boolean>, list?(): Promise<string[]> }} backend `host.cacheStore`
   * @param {{ maxBytes?: number, share?: number, pinned?: string }} [o] maxBytes: the cap on what the cache holds (default 1 GB); share: the part of the remaining quota it may use (default 0.5);
   *   pinned: ids starting with it are never evicted (they still count against the cap: a write that only fits by evicting one is left out)
   */
  constructor(backend, { maxBytes = GB, share = 0.5, pinned = null } = {}) {
    this.backend = backend;
    this.maxBytes = maxBytes; this.share = share; this.pinned = pinned;
    /** @type {Map<string, { bytes: number, used: number }>} */ this.index = new Map();
    this.bytes = 0; this._clock = 0; this._chain = Promise.resolve(); this._timer = null; this._due = 0; this._dirty = false;
    /** What the cache did: writes and bytes written, writes left out (no room under the quota or the cap), files evicted, reads that hit @internal for describe().gen */
    this.stats = { writes: 0, skipped: 0, evicted: 0, hits: 0, persisted: null };
  }

  /** Ask for persistent storage once and load the index. Never rejects @returns {Promise<LocalCache>} */
  async open() {
    try { this.stats.persisted = (await this.backend.persist?.()) ?? null; } catch { this.stats.persisted = false; }
    try {
      const buf = await this.backend.get(INDEX);
      if (buf) for (const [id, bytes, used] of JSON.parse(new TextDecoder().decode(buf))) { this.index.set(id, { bytes, used }); this.bytes += bytes; this._clock = Math.max(this._clock, used); }
    } catch { this.index.clear(); this.bytes = 0; }   // an unreadable index: start empty (the old files are then orphans like the ones below and go with them)
    try {
      for (const id of (await this.backend.list?.()) ?? []) if (id !== INDEX && !this.index.has(id)) await this.backend.delete(id);
    } catch { /* a backend that cannot list or delete keeps its orphans: they cost space, never correctness */ }
    return this;
  }
  has(id) { return this.index.has(id); }
  /** The ids that start with `prefix` @param {string} prefix */
  ids(prefix) { return [...this.index.keys()].filter(id => id.startsWith(prefix)); }

  /** A file, or null; counts as a use @param {string} id @returns {Promise<ArrayBuffer | null>} */
  async get(id) {
    const e = this.index.get(id);
    if (!e) return null;
    let buf = null;
    try { buf = await this.backend.get(id); } catch { return null; }
    if (this.index.get(id) !== e) return null;   // a replacement or eviction overtook this read
    if (!buf) { this._drop(id); this._save(); return null; }   // already missing, no backend delete
    e.used = ++this._clock; this.stats.hits++; this._save(HIT_FLUSH_MS);
    return buf;
  }

  /**
   * Write a file if it fits. Writes run one after another (the byte accounting depends on it). Returns whether it was stored.
   * @param {string} id @param {ArrayBuffer} bytes @param {{ replace?: boolean }} [o] replace: an entry with this id is overwritten (the shards of the action table are never replaced, only added)
   * @returns {Promise<boolean>}
   */
  put(id, bytes, { replace = false } = {}) {
    return this._chain = this._chain.then(() => this._put(id, bytes, replace), () => this._put(id, bytes, replace));
  }
  /** Resolves when the writes queued so far are done @returns {Promise<any>} */
  idle() { return this._chain; }
  async _put(id, bytes, replace) {
    const n = bytes.byteLength, old = this.index.get(id);
    if (old && !replace) { old.used = ++this._clock; this._save(HIT_FLUSH_MS); return true; }
    const allowed = await this._allowed();
    if (n > allowed) { this.stats.skipped++; return false; }
    const fits = () => this.bytes - (this.index.get(id)?.bytes ?? 0) + n <= allowed;
    // least recently used first, never the file about to be written; what the cap allows after that is what is left
    for (const [k] of [...this.index].sort((a, b) => a[1].used - b[1].used)) {
      if (fits()) break;
      if (k === id || (this.pinned && k.startsWith(this.pinned))) continue;
      // A deferred delete could erase a later write to this same key. Count
      // its space as freed only after the backend confirms the eviction.
      try { await this.backend.delete(k); } catch { continue; }
      this._drop(k); this.stats.evicted++;
      this._save();
    }
    if (!fits()) { this.stats.skipped++; return false; }
    try { await this.backend.put(id, bytes); } catch { this.stats.skipped++; return false; }   // refused (quota exceeded, disk full): the output is generated again next time
    if (old) this._drop(id);
    this.index.set(id, { bytes: n, used: ++this._clock }); this.bytes += n; this.stats.writes++;
    this._save();
    return true;
  }
  /** What the cache may hold now: the byte cap, and a share of the quota that is left for it (the quota minus what everything else in the origin uses) */
  async _allowed() {
    let q = null;
    try { q = await this.backend.quota?.(); } catch { /* no estimate: the cap alone */ }
    if (!q || !(q.quota > 0)) return this.maxBytes;
    const others = Math.max(0, q.usage - this.bytes);   // usage counts the cache's own files
    return Math.min(this.maxBytes, Math.max(0, q.quota - others) * this.share);
  }
  _drop(id) {
    const e = this.index.get(id);
    if (!e) return;
    this.index.delete(id); this.bytes -= e.bytes;
  }
  /** @internal save the index within `ms`: a save already due sooner stands, a later one is brought forward @param {number} [ms] */
  _save(ms = FLUSH_MS) {
    this._dirty = true;
    const due = performance.now() + ms;   // wall-clock
    if (this._timer && this._due <= due) return;
    clearTimeout(this._timer); this._due = due;
    this._timer = setTimeout(() => this.flush(), ms);   // debug: index save debounce, no gameplay reads it
  }
  /** Save the index now */
  flush() {
    clearTimeout(this._timer); this._timer = null;
    // Snapshot after earlier writes, including a previous slow index save.
    const save = async () => {
      clearTimeout(this._timer); this._timer = null;
      if (!this._dirty) return;
      // Reads may change LRU order during put. Clear before the await so
      // their changes survive this snapshot, and retry a failed save.
      this._dirty = false;
      const list = [...this.index].map(([id, e]) => [id, e.bytes, e.used]);
      try { await this.backend.put(INDEX, new TextEncoder().encode(JSON.stringify(list)).buffer); }
      catch { this._dirty = true; }
    };
    return this._chain = this._chain.then(save, save);
  }
  describe() { return { ...this.stats, files: this.index.size, bytes: this.bytes, maxBytes: this.maxBytes }; }
}
