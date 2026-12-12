// The pack: generated outputs shipped with the game (gen/pack/), read before the player-machine cache and before generating. `threedog bake --gen` writes it (tools/gen-pack.mjs),
// the store reads it (store.js). One file per kind and region (REGION x REGION cells of that kind, like a Minecraft region file) so a 98 000-cell island is a few hundred files, not
// a hundred thousand; a kind without cells is one file.
//   file   [magic u32][header length u32][header JSON, padded to 8][blobs]    header { v, entries: { key: [outHash, bytes, ms, uses?] }, blobs: { outHash: [offset, length] } }
//   index  gen/pack/index.json { v, kinds: { name: { ship, prints, regions: { "rx,rz" | "*": [file, header bytes] } } } }
// entries are the action table (key -> outHash...) of every instance the bake touched, blobs the output bytes (store.js encodeBin) only of the kinds that ship 'pack': an instance of a
// kind made on the player's machine still has its record here, so a packed kind that reads it finds its outHash without making it. A region is read by a ranged request for its header
// (its size is in the index), a blob by a ranged request for its bytes; a server that ignores Range sends the whole file, which the reader then keeps and cuts every later read out of
// (one download per file instead of one per blob; it costs the file's size in memory, the price of such a server).
// A file the server does not have (404) or that is not a region file is generated instead and not asked again. A failed request (5xx, network) is asked again on a later
// read of that region, at most TRIES times with a growing wait, then its cells are generated for this session and one warning says so.
// Pure and shared by the bake (Node) and the player (browser, native): no three, no DOM.
import { hashValue } from '../base/hash.js';
import { warnOnce } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';

const MAGIC = 0x4b504e33;   // '3NPK'
/** Cells of a kind per region side */
const REGION = 16;
/** What `ship: 'auto'` decides by (autoShip): a kind that takes at least this many ms per KB of output is worth shipping, and no kind ships more than this many bytes in all */
const AUTO = { msPerKB: 0.2, maxBytes: 32 * 1024 * 1024 };
/** Requests of one region file before it is given up for the session, and the wait before the first retry (doubled each time) */
const TRIES = 4, RETRY_MS = 2000;

/** The id of the region a cell is in: "rx,rz", or "*" for a kind without cells @param {number[] | null} cell */
export const regionOf = cell => (cell ? `${Math.floor(cell[0] / REGION)},${Math.floor(cell[1] / REGION)}` : '*');

/**
 * `ship: 'auto'` decided from what the bake measured of a kind: ship it when it is small in all and either is one global instance (a road graph: cheap to read, shared by every player)
 * or costs a lot of time per byte (reading it from the pack beats making it). A kind that is cheap per byte (houses) or too big is made on the player's machine and kept in its cache.
 * @param {{ global: boolean, count: number, bytes: number, ms: number }} s instances measured, their output bytes and generation ms in all
 * @returns {'pack' | 'generate'}
 */
export function autoShip({ global, bytes, ms }) {
  if (bytes > AUTO.maxBytes) return 'generate';
  return global || ms / Math.max(1, bytes / 1024) >= AUTO.msPerKB ? 'pack' : 'generate';
}

/** What identifies the set of instances a kind's bake made: the hash of its sorted keys. A kind whose fingerprint did not change needs no new files @param {{ key: string }[]} records */
export const fingerprint = records => hashValue(records.map(r => r.key).sort());

const pad8 = n => (n + 7) & ~7;
/**
 * The files of one kind. records: { key, cell, outHash, bytes, ms, uses?, data? }; data (the encoded output) is given only for what the pack holds the bytes of.
 * @param {string} kind @param {{ key: string, cell: number[] | null, outHash: string, bytes: number, ms: number, uses?: string[], data?: ArrayBuffer | null }[]} records
 * @returns {{ files: Map<string, Uint8Array>, regions: Record<string, [string, number]> }}
 */
export function packKind(kind, records) {
  const by = new Map();
  for (const r of records) { const id = regionOf(r.cell); (by.get(id) ?? by.set(id, []).get(id)).push(r); }
  const files = new Map(), regions = {};
  for (const [id, list] of by) {
    const entries = {}, blobs = {}, parts = [];
    let at = 0;
    for (const r of list) {
      entries[r.key] = r.uses?.length ? [r.outHash, r.bytes, r.ms, r.uses] : [r.outHash, r.bytes, r.ms];
      if (r.data && !blobs[r.outHash]) { blobs[r.outHash] = [at, r.data.byteLength]; parts.push([at, r.data]); at += pad8(r.data.byteLength); }
    }
    const head = new TextEncoder().encode(JSON.stringify({ v: 1, entries, blobs })), start = pad8(8 + head.length), file = new Uint8Array(start + at), dv = new DataView(file.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(4, head.length, true);
    file.set(head, 8);
    for (const [off, data] of parts) file.set(new Uint8Array(data), start + off);
    const name = `${encodeURIComponent(kind).replace(/%/g, '~')}.${id === '*' ? 'all' : id.replace(',', '_')}.pack`;
    files.set(name, file); regions[id] = [name, start];
  }
  return { files, regions };
}

/** Reads the pack of a release: the index in memory, region headers and blobs by ranged requests */
export class PackReader {
  /**
   * @param {(url: string, init?: any) => Promise<Response>} request host.fetch (the host's, so a test or native stands in) @param {string} base where gen/pack/ is, with the trailing slash
   * @param {{ v: number, kinds: Record<string, any> }} index gen/pack/index.json
   * @param {(entries: Record<string, any[]>) => void} onEntries called once for each region read, with its records (the store puts them in the action table)
   */
  constructor(request, base, index, onEntries) {
    this._request = request; this._base = base; this.index = index; this._on = onEntries;
    /** @internal region file -> its read, a promise until done */ this._heads = new Map();
    /** @internal outHash -> { file, at, length } */ this._blobs = new Map();
    /** @internal region file -> { n: failed requests, at: when it may be asked again } */ this._fails = new Map();
    /** @internal file -> its whole bytes, kept when the server answered without a range */ this._whole = new Map();
    /** Requests made, bytes taken, blobs served, region files missing or with a wrong header (read again never, generated instead), requests that failed: for describe().gen.pack and tests */
    this.stats = { regions: 0, blobs: 0, bytes: 0, bad: 0, failed: 0 };
  }
  /** Whether the pack ships this kind (its action records and, for 'pack' kinds, its bytes) @param {string} kind */
  ships(kind) { return !!this.index.kinds[kind]; }
  /**
   * The read of the region a cell is in: undefined when there is nothing to read (kind or region not in the pack, already read, or waiting to retry a failed request), else a promise that
   * resolves when its records are in the store (or the request failed: the instance is then made)
   * @param {string} kind @param {number[] | null} cell @returns {Promise<void> | undefined}
   */
  region(kind, cell) {
    const ent = this.index.kinds[kind]?.regions[regionOf(cell)], file = ent?.[0];
    if (!ent || this._heads.get(file) === true) return undefined;
    let p = this._heads.get(file);
    if (p) return p;
    const fail = this._fails.get(file);
    if (fail && performance.now() < fail.at) return undefined;   // wall-clock: a retry waits for the server, not for game time
    this._heads.set(file, p = this._read(ent).then(() => { this._heads.set(file, true); this._fails.delete(file); }, err => {
      const n = (fail?.n ?? 0) + 1;
      this.stats.failed++;
      if (n < TRIES) { this._heads.delete(file); this._fails.set(file, { n, at: performance.now() + RETRY_MS * 2 ** (n - 1) }); return; }   // wall-clock
      this._heads.set(file, true); this._fails.delete(file);
      warnOnce(`gen pack: '${file}' could not be read after ${TRIES} tries (last: ${err?.message ?? err}); its cells are generated on this machine for this session [gen-kind]`);
    }));
    return p;
  }
  /** @internal the header of one region file */
  async _read([file, start]) {
    const buf = await this._get(file, 0, start);
    const dv = buf && new DataView(buf);
    if (!buf || buf.byteLength < start || dv.getUint32(0, true) !== MAGIC) {   // missing, or not a region file (a server's html page, a cut download): its cells are generated instead, and it is not asked again
      this.stats.bad++;
      warnOnce(`gen pack: '${file}' is ${buf ? 'not a pack region file (wrong magic or short header)' : 'missing on the server (404)'}; its cells are generated on this machine. Run threedog bake --gen again [gen-kind]`);
      return;
    }
    const { entries, blobs } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, dv.getUint32(4, true))));
    for (const [h, [off, length]] of Object.entries(blobs)) this._blobs.set(h, { file, at: start + off, length });
    this.stats.regions++;
    this._on(entries);
  }
  /** @internal bytes [at, at + length) of a pack file; null when the server does not have it (404); throws on any other failed request, which may pass */
  async _get(file, at, length) {
    const whole = this._whole.get(file);
    if (whole) return whole.slice(at, at + length);
    const r = await this._request(this._base + file, { headers: { Range: `bytes=${at}-${at + length - 1}` } });
    if (r.status === 404) return null;
    if (!r.ok) throw codedError('gen-kind', `gen pack: '${file}' answered HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    this.stats.bytes += buf.byteLength;
    if (r.status === 206) return buf;
    this._whole.set(file, buf);   // the server sent all of it: every later read of this file is cut from memory
    return buf.slice(at, at + length);
  }
  /** Whether the pack holds the bytes of an output (its region has been read) @param {string} outHash */
  has(outHash) { return this._blobs.has(outHash); }
  /** The bytes of an output (store.js decodeBin reads them), or null @param {string} outHash @returns {Promise<ArrayBuffer | null>} */
  async blob(outHash) {
    const b = this._blobs.get(outHash);
    if (!b) return null;
    try { const buf = await this._get(b.file, b.at, b.length); if (buf) this.stats.blobs++; return buf; } catch { return null; }
  }
}
