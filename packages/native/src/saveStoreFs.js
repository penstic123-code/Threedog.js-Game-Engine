// The save store of 3dog.native: the methods of the 3.x SaveStore (open / slots / getSlot / putSlot / deleteSlot / attachments / close), passed as the
// store option of the 3.x Saves. define checks, collecting, foreign parts, version upgrades, load rollback and error codes all live in Saves; this file only
// handles files.
// One <slot>.json per slot, holding the save envelope text of saveVersions.js, so a save text exported from 3.x can be dropped into the folder and read.
// <slot> is slotStem(slot name): slot names are case-sensitive (the browser's 'Hero' and 'hero' are two saves) while NTFS and APFS are not, so the stem
// escapes every uppercase letter and two distinct names never share a file. Files named with the earlier stem (letter case kept) move to it on open().
// Beside it, <slot>.meta is the little Saves keeps in memory (save time and summary): slots() reads only that, so startup reads no full save; missing or
// damaged, it is rebuilt from one read of the full text.
// The slot's JSON rename is the only commit point. The revision file identifies
// the outgoing and incoming file by their filesystem IDs. A crash on either side
// of the rename leaves one readable generation, with a matching revision. Old
// plain revision files and pre-revision JSON still load. One prior good save is
// retained as <slot>.previous; it is never silently loaded over the active file.
// Atomic replace: write a temporary file in the same folder and fsync it, then rename it over the old save; if any step before the rename fails, the old
// save is untouched (Saves reports save-write).
// Reads and writes go through fs.promises: fsync on a spinning disk takes tens to hundreds of milliseconds and must not hold the main thread (autosaves
// and door saves are asked from the game loop).
import * as nodeFs from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { codedError, coded } from '../../engine/core/base/errorHints.js';
import { warnOnce } from '../../engine/core/base/validate.js';

// reversible file name encoding (two slot names never meet); of the * ' ( ) ! ~ that encodeURIComponent lets through only * is illegal on Windows, all are encoded
export const enc = s => encodeURIComponent(s).replace(/[*'()!~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hex = c => '%' + c.charCodeAt(0).toString(16).toUpperCase();
/** Windows device names, reserved with any extension (con.json cannot be created): a stem that would start with one gets its first letter escaped */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/;
/**
 * A slot's file name without extension, decoded by decodeURIComponent. enc() plus every uppercase letter and '_' escaped: the letters left outside escapes are
 * lowercase and the hex digits inside them uppercase, so two stems equal ignoring case are equal, and distinct slot names never share a file on a case-insensitive
 * file system. No stem starts with '_': the host's own files beside the saves (HOST_FILE) are outside the slot names.
 */
export const slotStem = s => enc(s).replace(/%[0-9A-F]{2}|[A-Z_]/g, m => m.length === 3 ? m : hex(m)).replace(DEVICE, m => hex(m[0]) + m.slice(1));
/** The native host's localStorage stand-in (nativeHost.js), kept in the save folder: no slot's file (no stem starts with '_'), and _restem leaves it alone */
export const HOST_FILE = '_storage.json';
/** The slot a file stem names, or null when the stem is not slotStem's (an earlier stem, a damaged name) */
const slotOf = stem => { try { const slot = decodeURIComponent(stem); return slotStem(slot) === stem ? slot : null; } catch { return null; } };
// The writer guard is a machine-local named pipe with no protocol or TCP socket.
// The OS drops it on process exit, even after a crash. It protects the short
// check/rename sequence, never serialization or the large temporary data write.
async function exclusive(path, run) {
  const key = createHash('sha256').update(resolve(path).toLowerCase()).digest('hex');
  const pipe = (process.platform === 'win32' ? '\\\\.\\pipe\\' : '\0') + 'threedog-save-' + key;
  const guard = createServer(socket => socket.destroy());
  for (let i = 0; ; i++) {
    try { await once(guard.listen({ path: pipe, exclusive: true }), 'listening'); break; }
    catch (err) {
      if (err.code !== 'EADDRINUSE' || i >= 200) throw err;
      await delay(Math.min(4 + i, 25));
    }
  }
  try { return await run(); } finally { guard.close(); }
}

const identity = stat => String(stat.ino);
const stamp = stat => String(stat.size) + '-' + stat.mtimeNs;
const temporary = file => file + '.' + randomUUID() + '.tmp';
const missing = err => { if (err.code !== 'ENOENT') throw err; return null; };
/** Attachments (binary data such as photos and replays) have no file version: like the browser's localStorage fallback, a write says it was not stored (save-write) and reads are empty */
const noBlobs = b => { throw codedError('save-write', `attachment '${b.group}/${b.id}' was not stored: the native file store keeps world saves only, not attachments`); };

// A game name is one directory component even when it is all dots or a DOS device.
const gameStem = name => enc(name).replace(/^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, m => hex(m[0]) + m.slice(1)).replace(/\.+$/, dots => '%2E'.repeat(dots.length));

/** The folder one game keeps its saves and errors.log in: dir when given, else %APPDATA%/threedog-native/<game> */
export const gameDir = (game, dir) => dir ?? join(process.env.APPDATA || join(homedir(), '.local', 'share'), 'threedog-native', gameStem(game || 'default'));

export class FsSaveStore {
  /**
   * @param {string} game the game's name, which picks the folder %APPDATA%/threedog-native/<game>
   * @param {{ dir?: string, fs?: { promises: typeof nodeFs.promises } }} [o] dir overrides the folder; fs can be swapped (a check injects a failure before promises.rename)
   */
  constructor(game, { dir, fs = nodeFs } = {}) {
    this.fs = fs;
    this.dir = gameDir(game, dir);
    this.mode = 'fs';
    /** The file store keeps world saves only (see noBlobs): an import drops attachments instead of failing whole */
    this.keepsAttachments = false;
    /** Saves reads it to say why the main store is not in use; the file store has no fallback, a failed open throws */
    this.openError = null;
  }

  _path(slot) { return join(this.dir, `${slotStem(slot)}.json`); }
  /** A side file: not ending in .json, so slots() does not take it for a save */
  _metaPath(slot) { return join(this.dir, `${slotStem(slot)}.meta`); }
  _revPath(slot) { return join(this.dir, `${slotStem(slot)}.rev`); }

  /** This slot's number on disk: null = no save, '' = a save without a number (written by an older version) */
  async _generation(slot, stat, body) {
    const p = this.fs.promises;
    const current = stat ?? await p.stat(this._path(slot), { bigint: true }).catch(missing);
    if (!current) return null;
    const id = identity(current), fingerprint = stamp(current);
    const text = await p.readFile(this._revPath(slot), 'utf8').catch(missing) ?? '';
    if (!text.startsWith('{')) return { id, rev: text, stamp: null };
    let pair;
    try { pair = JSON.parse(text); } catch { /* imported or damaged revision */ }
    for (const row of [pair?.next, pair?.old]) {
      if (row?.id !== id || typeof row.rev !== 'string') continue;
      if (row.stamp == null && row.rev.startsWith('external:')) break;   // a failed commit may have recorded this import as "old"
      if (row.stamp == null || row.stamp === fingerprint) return row;
      // Copying over an existing file can keep its ID. Only a changed stamp costs a
      // body read. Keep the last good summary and allow repair of a broken body.
      const json = body ?? await p.readFile(this._path(slot), 'utf8');
      try { if (JSON.parse(json)?.parts) break; } catch { /* damaged body */ }
      return row;
    }
    // A file copied in independently of the store cannot borrow a stale writer's revision.
    return { id, rev: 'external:' + id + ':' + fingerprint, stamp: null };
  }
  async _revOf(slot) { return (await this._generation(slot))?.rev ?? null; }

  async _checkGeneration(slot, expect) {
    const old = await this._generation(slot);
    if (expect === undefined || (old?.rev ?? null) === expect) return old;
    throw Object.assign(new Error(`'${slot}' was written by another process`), { stale: await this._read(slot) });
  }

  // A damaged or externally changed body must not evict the recovery copy.
  async _backup(slot, old) {
    const p = this.fs.promises, path = this._path(slot), file = this._previous(slot);
    if (old.stamp == null) {
      const body = await p.readFile(path, 'utf8');
      try { if (!JSON.parse(body)?.parts) return; } catch { return; }
    } else if (stamp(await p.stat(path, { bigint: true })) !== old.stamp) return;
    const tmp = temporary(file);
    try { await p.copyFile(path, tmp); await p.rename(tmp, file); }
    finally { await p.unlink(tmp).catch(() => {}); }
  }
  _previous(slot) { return join(this.dir, slotStem(slot) + '.previous'); }

  async open() {
    try {
      await this.fs.promises.mkdir(this.dir, { recursive: true });
      await this._restem();
      return true;
    } catch (error) {
      if (['EPERM', 'EACCES', 'EROFS'].includes(error.code)) {
        error.message += ' Select a writable directory with createEngine({ saveDir: "./.threedog/saves" }). Existing saves stay in ' + this.dir;
      }
      throw error;
    }
  }

  // Migrate only exact legacy names. Claim destinations without replacing them, under the same
  // lock as ordinary saves. A crash may leave two names for a file. A later open finishes the
  // group only when those names still refer to the same file. Keep the old JSON until last.
  async _restem() {
    const p = this.fs.promises;
    for (const f of await p.readdir(this.dir)) {
      if (!f.endsWith('.json') || f.toLowerCase() === HOST_FILE) continue;
      const old = f.slice(0, -5);
      let slot; try { slot = decodeURIComponent(old); } catch { continue; }
      const stem = slotStem(slot);
      if (!slot || stem === old || enc(slot) !== old) continue;
      try {
        await exclusive(this._path(slot), async () => {
          const parts = [];
          const stat = name => p.lstat(name, { bigint: true }).catch(missing);
          for (const ext of ['.json', '.rev', '.meta', '.previous']) {
            const from = join(this.dir, old + ext), to = join(this.dir, stem + ext);
            const src = await stat(from), dst = await stat(to);
            if (ext === '.json' && !src) return;
            if ((src && !src.isFile()) || (dst && !dst.isFile())) return;
            if (dst && src && (src.dev !== dst.dev || src.ino !== dst.ino)) return;
            if (dst && !src && !parts[0]?.linked) return;   // an unrelated destination sidecar
            if (src) parts.push({ from, to, linked: !!dst });
          }
          parts.reverse(); // publish the JSON last, after all side files, so slots() cannot cache a partial group
          for (const part of parts) if (!part.linked) await p.link(part.from, part.to);
          for (const part of parts) await p.unlink(part.from);
        });
      } catch (e) { warnOnce(coded('save-write', `[saves] kept the legacy name ${f} for '${slot}' (${e.message}). Migration will retry at the next start.`)); }
    }
  }

  async slots() {
    let names;
    try { names = await this.fs.promises.readdir(this.dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    // .json only: a .tmp left by a half-done write is not a save
    const out = [];
    // and slotStem's names only: an earlier-stem file left behind (_restem) or the host's own file is not a slot
    for (const entry of names) {
      if (!entry.isFile()) continue;
      const f = entry.name;
      const slot = f.endsWith('.json') ? slotOf(f.slice(0, -5)) : null;
      if (slot == null) continue;
      const r = await this._meta(slot); if (r) out.push(r);
    }
    return out;
  }

  /** One slot's { slot, savedAt, rev, summary }: read from the side file; missing or damaged, rebuilt from one read of the full save (summary null, Saves fills it in from the full text later) */
  async _meta(slot) {
    try {
      const m = JSON.parse(await this.fs.promises.readFile(this._metaPath(slot), 'utf8'));
      const rev = await this._revOf(slot);
      if (Number.isFinite(m?.savedAt) && (m.rev ?? '') === rev) return { slot, savedAt: m.savedAt, rev, summary: m.summary ?? null };   // the side file records the number it belongs to: once another process replaced the save it is not trusted
    } catch { /* missing or damaged: rebuilt below */ }
    // A writer may have installed a new summary while we missed its cache.
    return exclusive(this._path(slot), async () => {
      const r = await this._read(slot);
      if (!r) return null;
      const text = await this.fs.promises.readFile(this._metaPath(slot), 'utf8').catch(missing);
      let meta;
      try { meta = JSON.parse(text); } catch { /* rebuild the derived file */ }
      if (Number.isFinite(meta?.savedAt) && (meta.rev ?? '') === r.rev)
        return { slot, savedAt: meta.savedAt, rev: r.rev, summary: meta.summary ?? null };
      await this._writeMeta(slot, r.savedAt, null, r.rev);
      return { slot, savedAt: r.savedAt, rev: r.rev, summary: null };
    });
  }

  /** The side file is derived: a failed write must not fail the save (the next start rebuilds it), so the error is swallowed here */
  async _writeMeta(slot, savedAt, summary, rev = '') {
    try { await this._writeSmall(this._metaPath(slot), JSON.stringify({ savedAt, summary, rev })); } catch { /* rebuilt on the next start */ }
  }
  /** Atomic replace of a small file (temporary file + rename); throws on failure, with the temporary file removed */
  async _writeSmall(path, text, flush = false) {
    const p = this.fs.promises, tmp = temporary(path);
    try { await p.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx', flush }); await p.rename(tmp, path); } catch (e) { await p.unlink(tmp).catch(() => {}); throw e; }
  }

  async getSlot(slot) { return this._read(slot); }

  async _read(slot) {
    const fh = await this.fs.promises.open(this._path(slot), 'r').catch(missing);
    if (!fh) return null;
    try {
      const stat = await fh.stat({ bigint: true });
      const json = await fh.readFile('utf8');
      const current = await this._generation(slot, stat, json);
      let savedAt = 0;
      try { savedAt = JSON.parse(json).savedAt ?? 0; } catch { /* Saves.check reports corrupt */ }
      return { slot, savedAt, json, rev: current.rev };
    } finally { await fh.close(); }
  }

  /** expect (the number seen last, null = no save) differing from the disk throws { stale } and writes nothing; undefined = no check */
  async putSlot(slot, savedAt, json, rev, expect, summary = null, blobs = null) {
    if (blobs?.length) noBlobs(blobs[0]);   // before anything is written: a save with attachments is refused whole
    const p = this.fs.promises, path = this._path(slot), tmp = temporary(path);
    await p.mkdir(this.dir, { recursive: true });
    const fh = await p.open(tmp, 'wx');
    try {
      try {
        await fh.writeFile(typeof json === 'string' ? json : new Uint8Array(await json.arrayBuffer()), 'utf8');
        await fh.sync();
      } finally { await fh.close(); }
      // On NTFS the last-write time is final only when the write handle closes.
      const stat = await p.stat(tmp, { bigint: true });
      const next = { id: identity(stat), rev: rev ?? '', stamp: stamp(stat) };
      await exclusive(path, async () => {
        const old = await this._checkGeneration(slot, expect);
        if (old) await this._backup(slot, old);
        await this._writeSmall(this._revPath(slot), JSON.stringify({ old, next }), true);
        await p.rename(tmp, path);
        await this._writeMeta(slot, savedAt, summary, next.rev);
      });
    } finally { await p.unlink(tmp).catch(() => {}); }
  }

  async putSummary(slot, rev, summary) {
    return exclusive(this._path(slot), async () => {
      let m;
      try { m = JSON.parse(await this.fs.promises.readFile(this._metaPath(slot), 'utf8')); } catch { return; }
      if ((m.rev ?? '') !== rev || await this._revOf(slot) !== rev) return;
      await this._writeMeta(slot, m.savedAt, summary, rev);
    });
  }

  async deleteSlot(slot, expect) {
    const p = this.fs.promises, path = this._path(slot);
    return exclusive(path, async () => {
      if (await this._revOf(slot) !== null) await this._checkGeneration(slot, expect);
      // A sharing violation must leave the version and menu intact.
      await p.unlink(path).catch(missing);
      for (const file of [this._metaPath(slot), this._revPath(slot), this._previous(slot)])
        await p.unlink(file).catch(missing);
    });
  }
  async blobs() { return []; }
  async putBlob(group, id) { noBlobs({ group, id }); }
  async putBlobs(list) { if (list.length) noBlobs(list[0]); }
  async putBlobIf(row) { noBlobs(row); }
  async deleteBlob() {}
  async deleteBlobIf() {}

  close() {}
}
