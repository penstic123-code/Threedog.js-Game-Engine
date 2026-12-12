// The save store of 3dog.native: the methods of the 3.x SaveStore (open / slots / getSlot / putSlot / deleteSlot / attachments / close), passed as the
// store option of the 3.x Saves. define checks, collecting, foreign parts, version upgrades, load rollback and error codes all live in Saves; this file only
// handles files.
// One <slot>.json per slot, holding the save envelope text of saveVersions.js, so a save text exported from 3.x can be dropped into the folder and read.
// <slot> is slotStem(slot name): slot names are case-sensitive (the browser's 'Hero' and 'hero' are two saves) while NTFS and APFS are not, so the stem
// escapes every uppercase letter and two distinct names never share a file. Files named with the earlier stem (letter case kept) move to it on open().
// Beside it, <slot>.meta is the little Saves keeps in memory (save time and summary): slots() reads only that, so startup reads no full save; missing or
// damaged, it is rebuilt from one read of the full text.
// Beside it, <slot>.rev is the number of this write (the `<tab>:<n>` Saves gives): putSlot / deleteSlot carry the number the caller saw last (expect), and
// when the number on disk differs they refuse and throw { stale: the save on disk }, which Saves reports as save-stale; two game processes sharing a save
// folder cannot silently overwrite each other's newer write. The comparison runs before the temporary file is written and again before rename; another
// process can still slip in between, so the window is down to one rename (there is no cross-process lock).
// A save without .rev (written by an older version) has the number '', matching what Saves reads.
// Atomic replace: write a temporary file in the same folder and fsync it, then rename it over the old save; if any step before the rename fails, the old
// save is untouched (Saves reports save-write).
// Reads and writes go through fs.promises: fsync on a spinning disk takes tens to hundreds of milliseconds and must not hold the main thread (autosaves
// and door saves are asked from the game loop).
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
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
/** Temporary file number: several stores in one process on one folder (a tool and the game in one process, two in a check) each write their own temporary file, never truncating and interleaving another's */
let tmpSeq = 0;
/** Attachments (binary data such as photos and replays) have no file version: like the browser's localStorage fallback, a write says it was not stored (save-write) and reads are empty */
const noBlobs = b => { throw codedError('save-write', `attachment '${b.group}/${b.id}' was not stored: the native file store keeps world saves only, not attachments`); };

/** The folder one game keeps its saves and errors.log in: dir when given, else %APPDATA%/threedog-native/<game> */
export const gameDir = (game, dir) => dir ?? join(process.env.APPDATA || join(homedir(), '.local', 'share'), 'threedog-native', enc(game || 'default'));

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
  async _revOf(slot) {
    const p = this.fs.promises;
    try { return await p.readFile(this._revPath(slot), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    try { await p.access(this._path(slot)); return ''; } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  /** The number on disk is not the one the caller expected: nothing is written, and stale carries the save on disk (the same contract as the browser SaveStore; Saves shows the newer save written elsewhere from it) */
  async _stale(slot, expect) {
    const cur = await this._revOf(slot);
    if (expect === undefined || cur === expect) return;
    throw Object.assign(new Error(`'${slot}' was written by another process`), { stale: await this._read(slot) });
  }

  /** true = the main store is usable (Saves mentions a fallback only on false) */
  async open() { await this.fs.promises.mkdir(this.dir, { recursive: true }); await this._restem(); return true; }

  /**
   * Saves written under the earlier stem (enc: letter case and '_' kept) take slotStem's name, side files with them: the save first, so a stop halfway leaves it
   * readable (a missing .rev reads as '', a missing .meta is rebuilt). A save whose new name is taken already (an old export dropped into the folder) stays
   * where it is, unlisted, and is never written over. A rename that fails leaves the file for the next open, with a warning
   */
  async _restem() {
    const p = this.fs.promises, names = await p.readdir(this.dir), taken = new Set(names);
    for (const f of names) {
      if (!f.endsWith('.json') || f === HOST_FILE) continue;
      const old = f.slice(0, -5);
      let slot; try { slot = decodeURIComponent(old); } catch { continue; }
      const stem = slotStem(slot);
      if (stem === old || taken.has(`${stem}.json`)) continue;
      try {
        for (const ext of ['.json', '.rev', '.meta']) await p.rename(join(this.dir, old + ext), join(this.dir, stem + ext)).catch(e => { if (e.code !== 'ENOENT') throw e; });
      } catch (e) { warnOnce(coded('save-write', `[saves] slot '${slot}' is still under its earlier file name ${f} (${e.message}); it is renamed on the next start`)); }
    }
  }

  async slots() {
    let names;
    try { names = await this.fs.promises.readdir(this.dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    // .json only: a .tmp left by a half-done write is not a save
    const out = [];
    // and slotStem's names only: an earlier-stem file left behind (_restem) or the host's own file is not a slot
    for (const f of names) {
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
    const r = await this._read(slot);
    if (!r) return null;
    await this._writeMeta(slot, r.savedAt, null, r.rev);
    return { slot, savedAt: r.savedAt, rev: r.rev, summary: null };
  }

  /** The side file is derived: a failed write must not fail the save (the next start rebuilds it), so the error is swallowed here */
  async _writeMeta(slot, savedAt, summary, rev = '') {
    try { await this._writeSmall(this._metaPath(slot), JSON.stringify({ savedAt, summary, rev })); } catch { /* rebuilt on the next start */ }
  }
  /** Atomic replace of a small file (temporary file + rename); throws on failure, with the temporary file removed */
  async _writeSmall(path, text) {
    const p = this.fs.promises, tmp = `${path}.${process.pid}-${++tmpSeq}.tmp`;
    try { await p.writeFile(tmp, text, 'utf8'); await p.rename(tmp, path); } catch (e) { await p.unlink(tmp).catch(() => {}); throw e; }
  }

  async getSlot(slot) { return this._read(slot); }

  async _read(slot) {
    let json;
    try { json = await this.fs.promises.readFile(this._path(slot), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    let savedAt = 0; try { savedAt = JSON.parse(json).savedAt ?? 0; } catch { /* a damaged save is listed too: Saves.check says corrupt, and a new save can overwrite it */ }
    return { slot, savedAt, json, rev: await this._revOf(slot) ?? '' };
  }

  /** expect (the number seen last, null = no save) differing from the disk throws { stale } and writes nothing; undefined = no check */
  async putSlot(slot, savedAt, json, rev, expect, summary = null, blobs = null) {
    if (blobs?.length) noBlobs(blobs[0]);   // before anything is written: a save with attachments is refused whole
    const p = this.fs.promises, path = this._path(slot), tmp = `${path}.${process.pid}-${++tmpSeq}.tmp`;   // not ending in .json: slots() does not take it for a save
    await p.mkdir(this.dir, { recursive: true });
    await this._stale(slot, expect);
    await p.unlink(this._metaPath(slot)).catch(() => {});   // drop the old side file first: a crash mid-write cannot leave it describing the wrong save (a missing one is rebuilt)
    const fh = await p.open(tmp, 'w');
    // a live save hands over its text as a Blob (built part by part off the frame); the file takes its bytes
    try { await fh.writeFile(typeof json === 'string' ? json : new Uint8Array(await json.arrayBuffer()), 'utf8'); await fh.sync(); } finally { await fh.close(); }
    // the number changes before the save: if the small write fails the old save is still there; if the rename fails the old number goes back, or the next save would report a false conflict against a number that never took
    const old = await this._revOf(slot);
    let swapped = false;
    try {
      await this._stale(slot, expect).catch(async e => { await p.unlink(tmp).catch(() => {}); throw e; });   // conflict: nothing written, no temporary file left
      await this._writeSmall(this._revPath(slot), rev ?? ''); swapped = true;
      await p.rename(tmp, path);   // a rename in the same folder replaces the old save atomically; on failure the temporary file stays as evidence (slots() ignores it)
    } catch (e) {
      if (swapped) await (old ? this._writeSmall(this._revPath(slot), old) : p.unlink(this._revPath(slot))).catch(() => {});
      throw e;
    }
    await this._writeMeta(slot, savedAt, summary, rev ?? '');
  }

  /** A summary filled in from the full text is kept beside it; without a side file (just replaced) nothing is written, the save's own write brings its summary */
  async putSummary(slot, rev, summary) {
    let m;
    try { m = JSON.parse(await this.fs.promises.readFile(this._metaPath(slot), 'utf8')); } catch { return; }
    if ((m.rev ?? '') !== rev) return;   // the summary came from another version of the save: not written
    await this._writeMeta(slot, m.savedAt, summary, rev);
  }

  /** With expect given and a save on disk whose number differs: not deleted (newer progress was written elsewhere); a save already gone is no conflict */
  async deleteSlot(slot, expect) {
    const cur = await this._revOf(slot);
    if (expect !== undefined && cur !== null) await this._stale(slot, expect);
    await this.fs.promises.unlink(this._metaPath(slot)).catch(() => {});
    await this.fs.promises.unlink(this._revPath(slot)).catch(() => {});
    try { await this.fs.promises.unlink(this._path(slot)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }

  async blobs() { return []; }
  async putBlob(group, id) { noBlobs({ group, id }); }
  async putBlobs(list) { if (list.length) noBlobs(list[0]); }
  async putBlobIf(row) { noBlobs(row); }
  async deleteBlob() {}
  async deleteBlobIf() {}

  close() {}
}
