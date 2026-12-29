// Browser side: the browser's save backend (IndexedDB, localStorage fallback); host.saveStore (core/engine/browserHost.js) hands it out.
import { codedError } from '../base/errorHints.js';
// Save storage layer: uses the browser's native IndexedDB (no third-party library) and falls back to localStorage when it is unavailable. Saves uses it; modules never touch it directly.
//
// Three stores in the database:
//   meta   key slot, value { slot, savedAt, rev, summary }   what Saves keeps in memory of each save (list() reads only this), so the boot never reads a save's text.
//          Written with its slot in one transaction; summary is null until built (a save made before this store existed: Saves._rebuildSummaries)
//   slots  key slot, value { slot, savedAt, json, rev }   world saves (json is JSON text, or a Blob of it for a save written part by part: IndexedDB stores a Blob without copying it on the frame, a 20 MB string is a ~40 ms clone; with no localStorage 5MB cap); rev names the write
//          (`<tab id>:<n>`), so a tab can tell "the save I last saw" from "a newer one another tab wrote" (cross-tab safety, Saves._put)
//   blobs  key [group, id], value { group, id, at, blob, meta, rev }   binary attachments (group tells the purpose, e.g. photos are 'photo'), stored separately and kept out of the world save;
//          rev as for slots. A row without one (an older build, a file import, the store used directly) claims nothing, so anyone may change it
// On the localStorage fallback: only world saves are stored (key prefix + slot); attachments are not persisted (blobs reads return empty, writes are ignored).
//   Its meta row is a small key '\x01meta:<prefix><slot>' = JSON { savedAt, rev, summary } outside the prefix (slots() must not list it as a save), trusted only while its rev
//   equals the slot's rev key: a save written without it (an older build, a failed small write) or by something that did not update it is read from the text.
// Every method returns a Promise; a failed write (quota, IndexedDB error) rejects and Saves reports it in one place.

const STORES = { slots: { keyPath: 'slot' }, blobs: { keyPath: ['group', 'id'] }, meta: { keyPath: 'slot' } };
const VERSION = 2;

/** Turn an IDBRequest / IDBTransaction into a Promise */
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const tx = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onabort = () => rej(t.error); });   // abort, not error: a failed request fires error first, with t.error still null, and aborts after
/** rev of a stored record: null = no record; '' = a record written before revs existed */
const revOf = r => r == null ? null : r.rev ?? '';
/** The stored record is not the one the caller expected: nothing was written. stale holds that record */
const staleError = (key, cur) => Object.assign(new Error(`'${key}' was written by another tab`), { stale: cur });
/** Does a stored attachment belong to someone this tab has not seen? */
const claimed = (cur, expect) => cur?.rev != null && cur.rev !== expect;
const checkBlob = b => { if (!(b.blob instanceof Blob)) throw codedError('save-write', `attachment '${b.group}/${b.id}' must be a Blob, got ${String(b.blob)}`); };

export class SaveStore {
  /** @param {string} name Database name (each game's saveKey differs, so they do not interfere)  @param {string} prefix Key prefix for the localStorage fallback */
  constructor(name, prefix) {
    this.name = name; this.prefix = prefix;
    /** 'idb' | 'localStorage': meaningful only after open() completes */
    this.mode = 'idb';
    this.db = null;
    /** @internal why open() fell back to localStorage */ this.openError = null;
  }

  /** Open the database; on failure (private mode, disabled) switch to localStorage. Returns whether IndexedDB is in use. */
  async open() {
    try {
      if (typeof indexedDB === 'undefined') throw codedError('indexeddb', 'indexedDB is unavailable');
      const r = indexedDB.open(this.name, VERSION);
      r.onupgradeneeded = ev => {
        for (const [n, o] of Object.entries(STORES)) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, o);
        // saves of version 1 have no meta row: make one from each (date and rev only, one text in memory at a time); their summaries are built later from the text
        if (ev.oldVersion === 1) {
          const slots = r.transaction.objectStore('slots'), meta = r.transaction.objectStore('meta'), c = slots.openCursor();
          c.onsuccess = () => { const cur = c.result; if (cur) { meta.put({ slot: cur.value.slot, savedAt: cur.value.savedAt, rev: cur.value.rev ?? '', summary: null }); cur.continue(); } };
        }
      };
      this.db = await req(r);
      this.db.onversionchange = () => this.db.close();   // yield when another tab wants to upgrade the database
      return true;
    } catch (e) { this.mode = 'localStorage'; this.openError = e; return false; }   // kept: the warning names the real cause, not always private mode
  }

  /** Whether this store keeps attachments (photos): false in localStorage mode; an import drops them instead of failing whole */
  get keepsAttachments() { return this.mode !== 'localStorage'; }

  /** Attachments live only in IndexedDB: in localStorage mode a write says so (save-write) instead of resolving as stored */
  _needIdb(b) { if (this.mode === 'localStorage') throw codedError('save-write', `attachment '${b.group}/${b.id}' was not stored: IndexedDB is unavailable, so attachments (such as photos) are not kept`); }

  _tx(store, mode = 'readonly') { return this.db.transaction(store, mode); }

  /** All world saves, without their text: [{ slot, savedAt, rev, summary }] (summary null = not built yet) */
  async slots() {
    if (this.mode === 'localStorage') {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith(this.prefix)) continue;
        const slot = k.slice(this.prefix.length), m = this._lsMeta(slot);
        if (m) { out.push({ slot, savedAt: m.savedAt, rev: m.rev, summary: m.summary }); continue; }
        const row = this._lsGet(slot);   // another tab can remove a key between enumeration and read
        if (row) out.push({ slot, savedAt: row.savedAt, rev: row.rev, summary: null });
      }
      return out;
    }
    return req(this._tx('meta').objectStore('meta').getAll());
  }
  /** localStorage fallback: where the meta row of a slot lives (a control character first, as the rev key: no game's own prefix can reach it) */
  _metaKey(slot) { return '\x01meta:' + this.prefix + slot; }
  /** localStorage fallback: the meta row of a slot (see the header), or null when it is missing, damaged, or not the one of the stored save (rev '' is never trusted: nothing tells whose it is) */
  _lsMeta(slot) {
    try {
      const m = JSON.parse(localStorage.getItem(this._metaKey(slot)));
      return m && m.rev && m.rev === localStorage.getItem(this._revKey(slot)) && typeof m.savedAt === 'number' ? m : null;
    } catch { return null; }
  }
  /** localStorage fallback: write the meta row; a failure only leaves the row out (the text is the truth) */
  _lsSetMeta(slot, savedAt, rev, summary) {
    try { localStorage.setItem(this._metaKey(slot), JSON.stringify({ savedAt, rev, summary })); } catch { localStorage.removeItem(this._metaKey(slot)); }
  }
  /** localStorage fallback: the rev lives under its own key, outside the prefix (slots() must not list it as a save) */
  _revKey(slot) { return 'rev:' + this.prefix + slot; }
  /** @internal localStorage read, synchronous (putSlot checks and writes in one turn) */
  _lsGet(slot) {
    const json = localStorage.getItem(this.prefix + slot);
    if (json == null) return null;
    let savedAt = 0; try { savedAt = JSON.parse(json).savedAt ?? 0; } catch { /* corrupt: readSave refuses it later */ }
    return { slot, savedAt, json, rev: localStorage.getItem(this._revKey(slot)) ?? '' };
  }
  /** One world save, { slot, savedAt, json, rev } or null */
  async getSlot(slot) {
    if (this.mode === 'localStorage') return this._lsGet(slot);
    const row = (await req(this._tx('slots').objectStore('slots').get(slot))) ?? null;
    if (row && typeof row.json !== 'string') row.json = await row.json.text();   // callers read text: a Blob row is read back here, once
    return row;
  }
  /**
   * Write a save, but only while the stored record is still the one this tab expects (rev `expect`; null = no record): compare and write in ONE
   * readwrite transaction, which IndexedDB runs one at a time across tabs, so two tabs can never both pass the check. A mismatch rejects with
   * { stale: stored record } and writes nothing. localStorage: get and set run in one synchronous turn, which is as atomic as it gets there.
   * blobs: attachment rows ([{ group, id, blob, meta, at, rev?, expect? }], an import's files) stored in the same transaction: the save and its attachments land together or not at all.
   * Needs IndexedDB (localStorage keeps no attachments)
   */
  async putSlot(slot, savedAt, json, rev, expect, summary = null, blobs = null) {
    if (blobs?.length) { blobs.forEach(checkBlob); this._needIdb(blobs[0]); }
    if (this.mode === 'localStorage') {
      if (typeof json !== 'string') json = await json.text();   // localStorage holds text only
      if (expect !== undefined) { const cur = this._lsGet(slot); if (revOf(cur) !== expect) throw staleError(slot, cur); }
      // the rev first: the small write cannot then fail after the save was already replaced
      const revKey = this._revKey(slot), old = localStorage.getItem(revKey);
      localStorage.setItem(revKey, rev ?? '');
      try { localStorage.setItem(this.prefix + slot, json); }
      catch (e) { if (old == null) localStorage.removeItem(revKey); else localStorage.setItem(revKey, old); throw e; }
      this._lsSetMeta(slot, savedAt, rev ?? '', summary);
      return;
    }
    return this._change(blobs?.length ? ['slots', 'meta', 'blobs'] : ['slots', 'meta'], slot, cur => expect !== undefined && revOf(cur) !== expect, (t, abort) => {
      t.objectStore('slots').put({ slot, savedAt, json, rev }); t.objectStore('meta').put({ slot, savedAt, rev: rev ?? '', summary });
      for (const { expect: seen, ...row } of blobs ?? []) {
        const store = t.objectStore('blobs');
        if (seen !== undefined) {
          // Requests on one transaction execute in order. Read before put, abort the whole import on conflict.
          const get = store.get([row.group, row.id]);
          get.onsuccess = () => {
            if (claimed(get.result, seen)) abort(codedError('save-stale', `Attachment '${row.group}/${row.id}' changed in another tab. Read saves.attachments('${row.group}') before replacing it.`));
          };
        }
        store.put(row);
      }
    });
  }
  /** Keep a summary built from the stored text beside it, only while the stored save is still the one it was built from (rev); another write won: nothing changes */
  async putSummary(slot, rev, summary) {
    if (this.mode === 'localStorage') {
      const cur = this._lsGet(slot);
      if (cur && cur.rev === rev) this._lsSetMeta(slot, cur.savedAt, rev, summary);
      return;
    }
    const t = this._tx('meta', 'readwrite'), st = t.objectStore('meta'), g = st.get(slot);
    g.onsuccess = () => { const row = g.result; if (row && (row.rev ?? '') === rev) st.put({ ...row, summary }); };
    await tx(t);
  }
  /** @internal Read the first store's record, ask clash(record), and change the stores in ONE readwrite transaction (write gets it): the compare every guarded write goes through */
  async _change(store, key, clash, write) {
    const t = this._tx(store, 'readwrite'), g = t.objectStore([store].flat()[0]).get(key);
    let lost = false, cur = null, threw = null;
    // a put that throws (a full quota) must abort the whole transaction and reach the caller, not escape as an uncaught error of the event handler
    const abort = err => { threw = err; t.abort(); };
    g.onsuccess = () => { cur = g.result ?? null; if ((lost = clash(cur))) t.abort(); else try { write(t, abort); } catch (e) { abort(e); } };
    try { await tx(t); } catch (e) { if (lost) throw staleError(key, cur); throw threw ?? e; }
  }
  /** Delete a save, with expect: only while the stored record is that one, as putSlot. A record already gone is no conflict: there is no newer progress to keep */
  async deleteSlot(slot, expect) {
    const clash = cur => expect !== undefined && cur != null && revOf(cur) !== expect;
    if (this.mode === 'localStorage') {
      const cur = this._lsGet(slot);
      if (clash(cur)) throw staleError(slot, cur);
      localStorage.removeItem(this.prefix + slot); localStorage.removeItem(this._revKey(slot)); localStorage.removeItem(this._metaKey(slot));
      return;
    }
    return this._change(['slots', 'meta'], slot, clash, t => { t.objectStore('slots').delete(slot); t.objectStore('meta').delete(slot); });
  }

  /** One group of attachments, newest first: [{ group, id, at, blob, meta }]; omit group for all */
  async blobs(group) {
    if (this.mode === 'localStorage') return [];
    const all = await req(this._tx('blobs').objectStore('blobs').getAll());
    return all.filter(b => group == null || b.group === group).sort((a, b) => b.at - a.at);
  }
  async putBlob(group, id, blob, meta = null, at = Date.now()) { return this.putBlobs([{ group, id, blob, meta, at }]); }   // wall-clock: when the attachment was stored, used for ordering
  /** Several attachments in one transaction: all stored or none (a restore must not leave half of them) */
  async putBlobs(list) {
    list.forEach(checkBlob);
    if (!list.length) return;
    this._needIdb(list[0]);
    const t = this._tx('blobs', 'readwrite'), st = t.objectStore('blobs');
    try { for (const b of list) st.put(b); } catch (e) { t.abort(); throw e; }
    await tx(t);
  }
  async deleteBlob(group, id) {
    if (this.mode === 'localStorage') return;
    const t = this._tx('blobs', 'readwrite');
    t.objectStore('blobs').delete([group, id]);
    await tx(t);
  }

  /** @internal One attachment, only if no other tab claimed the row since the rev this tab saw (putSlot's compare). row: as stored, with its own rev */
  async putBlobIf(row, expect) {
    checkBlob(row);
    this._needIdb(row);
    return this._change('blobs', [row.group, row.id], cur => claimed(cur, expect), t => t.objectStore('blobs').put(row));
  }
  /** @internal deleteBlob with the same compare */
  async deleteBlobIf(group, id, expect) {
    if (this.mode !== 'localStorage') return this._change('blobs', [group, id], cur => claimed(cur, expect), t => t.objectStore('blobs').delete([group, id]));
  }

  close() { this.db?.close(); this.db = null; }
}
