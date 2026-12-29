// SaveSlots: where saves live. The storage backend, the write queue, the in-memory index of slots (date, summary, rev), the cross-tab protocol
// (compare-and-write revs, BroadcastChannel notes) and the failure report. SaveWriter and Saves build on it.
// Storage: IndexedDB (SaveStore.js; localStorage fallback with a one-time warning), or any backend with SaveStore's methods passed as `store`
// (3dog.native: FsSaveStore, files on disk). Memory keeps only what list() shows of each save, { savedAt, summary }, read from the store's summary table / side files before start();
// a save's text is read from the store when it is needed (load, check, export): check and export are async. save / remove change memory first, then queue the disk write.
// Several tabs of one game share the storage. Each write carries a rev; a tab overwrites a slot only while the stored rev is the one it last read,
// wrote or loaded (compare-and-write in one IndexedDB transaction), so a forgotten tab's autosave can never replace newer progress made in another
// tab: that save is refused (false, toast, save-stale). A BroadcastChannel tells the other tabs a slot changed, so their list / load see it at once.
// remove deletes the save this tab lists and no newer one. Attachments carry a rev too: a tab changes one only if it wrote it or saw it (at boot, or by reading attachments).
import { toast } from '../../ui/UI.js';
import { warnOnce, fmt } from '../base/validate.js';
import { reportError } from '../base/errors.js';
import { codedError, coded } from '../base/errorHints.js';
import { summarize, summaryCurrent } from './saveVersions.js';

// Developer messages (console text for developers, never shown in the game UI)
const DEV_STRINGS = {
  stale: "[saves] slot '{slot}' was not written: another tab or window of this game saved it after this one last loaded or saved it, and overwriting would lose that newer progress. This tab now lists the newer save; load it to continue from it, or save into another slot",
  noIdb: '[saves] IndexedDB is unavailable (possibly private mode); saves fall back to localStorage (about 5MB cap) and attachments (such as photos) will not be saved.',
  staleRemove: "[saves] slot '{slot}' was not deleted: another tab or window of this game saved it after this one last saw it. This tab lists that save again",
  staleBlob: "[saves] attachment '{group}/{id}' was not changed: another tab or window of this game wrote it after this one last saw it. Read saves.attachments('{group}') first, or use another id",
};

/** The key of an attachment in the revs table: group and id cannot clash */
export const blobKey = (group, id) => JSON.stringify([group, id]);

/** The storage layer of engine.saves; SaveWriter extends it and Saves extends that */
export class SaveSlots {
  /**
   * @internal
   * store: the storage backend, SaveStore's methods (open, slots, getSlot, putSlot, deleteSlot, blobs, putBlob(s), putBlobIf, deleteBlob(If), close).
   * Omitted: the host's (the browser's: SaveStore, IndexedDB per game, shared by the game's tabs).
   */
  constructor(engine, { prefix = 'game-', store = null, files = true } = {}) {
    /** @internal */ this.engine = engine;
    /** @internal Start of the key names in the localStorage fallback and of the IndexedDB database name; a module asks storageKey(name) instead */
    this._prefix = prefix + 'save-';
    /** @internal The save parts Saves.define registered: the slot summaries are built from them @type {Map<string, any>} */ this.providers = new Map();
    this.files = files;
    if (!files) return;
    /** @internal Slot -> savedAt: which slots there are. A save's text is never kept: _text(slot) asks the store */ this._meta = new Map();
    /** @internal Slot -> the summary list() shows (saveVersions.js summarizeParts), kept in the store beside the text; one that is not current is rebuilt from the text (_rebuildSummaries) */ this._sum = new Map();
    /** @internal Slot -> rev of the newest write this tab queued or showed: a failed write undoes memory only while it is still the newest */ this._tip = new Map();
    /** @internal The summary rebuild that last ran or is running */ this._sumJob = Promise.resolve();
    /** @internal Disk-write queue: earlier saves are written first */ this._queue = Promise.resolve();
    /** @internal Slot -> rev of the copy in memory (a slot without a record is absent) */ this._rev = new Map();
    /** @internal Slot -> rev this tab may overwrite: the one it read at boot, last wrote or last loaded (absent = expects no record) */ this._mine = new Map();
    /** @internal Attachment (blobKey) -> rev this tab last wrote or saw: what it may change */ this._blobRevs = new Map();
    /** @internal This tab's writer id (revs are `<tab>:<n>`); not gameplay and never in the save text, so saves stay reproducible */
    this._tab = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${performance.now()}`;   // wall-clock: only a fallback id, unique per tab
    /** @internal */ this._n = 0;
    /** @internal other tabs of this game: 'slot changed' notes. Only the browser's storage is shared by tabs; a store passed in has one writer (its process) */
    this._bc = !store ? engine.host.broadcastChannel?.(this._prefix + 'db') ?? null : null;
    if (this._bc) this._bc.onmessage = ev => this._remote(ev.data?.slot);
    /**
     * Storage layer: saves in the IndexedDB slots store, attachments (by group, e.g. 'photo') in the blobs store; mode 'localStorage' without IndexedDB,
     * 'fs' for the native file store.
     * Its methods: open, slots, getSlot, putSlot, putSummary, deleteSlot, blobs, putBlob, putBlobIf, deleteBlob, deleteBlobIf, close; mode is 'idb' | 'localStorage' | 'fs'.
     * @type {any}
     * @experimental
     * @internal
     */
    this.store = /** @type {any} */ (store ?? engine.host.saveStore(this._prefix + 'db', this._prefix));
    /** @internal Slots deleted before _init finishes reading the store, so _init does not re-populate them */
    this._removedBeforeReady = new Set();
    /** @internal Resolves once the store is open and the slot index is in memory: the write queue starts after it @type {Promise<void>} */
    this._indexed = this._init();
  }
  // ---------- storage ----------
  /** @internal */
  async _init() {
    const idb = await this.store.open();
    if (!idb) warnOnce(coded('indexeddb', DEV_STRINGS.noIdb + (this.store.openError ? ` (IndexedDB said: ${this.store.openError.message})` : '')));
    try {
      for (const r of await this.store.slots()) {
        this._rev.set(r.slot, r.rev ?? '');
        this._mine.set(r.slot, r.rev ?? '');   // also for a save made before this ran: its write comes after and expects this record
        if (this._removedBeforeReady?.has(r.slot)) continue;
        if (!this._meta.has(r.slot)) { this._meta.set(r.slot, r.savedAt); this._tip.set(r.slot, r.rev ?? ''); if (r.summary) this._sum.set(r.slot, r.summary); }
      }
      this._sawBlobs(await this.store.blobs());
    } catch (e) { this._fail(e); } finally { this._removedBeforeReady = null; }
  }
  /** @internal Disk writes run in call order once storage is ready, and flush waits for them: the one place that order is kept */
  _enqueue(fn) {
    const p = this._queue.then(() => this._indexed).then(fn);
    this._queue = p.catch(() => {});   // the caller gets p and handles the failure; the queue only has to keep running for the writes after it
    return p;
  }
  /** @internal A save failed: console (or the error tiers, for a part that threw) plus an on-screen toast, never silent */
  _fail(err, slot, report = false) {
    const detail = err?.name === 'QuotaExceededError' ? 'storage full' : err?.message || String(err);
    const why = this.engine.i18n?.t('saves.failed', { why: detail }) ?? detail;
    if (report) reportError(this.engine, err, `saves.save('${slot}')`);
    else warnOnce(coded('save-write', `[saves] failed to write ${slot ? `slot "${slot}"` : 'save'}: ${err?.message ?? err}`));
    if (this.engine.ui) toast(this.engine, why, { kind: 'error', ms: 5000 });
  }
  /** @internal */
  _blobStale(e, group, id) { throw e?.stale !== undefined ? codedError('save-stale', fmt(DEV_STRINGS.staleBlob, { group, id })) : e; }
  /** @internal This tab has looked at these rows: it may change them */
  _sawBlobs(rows) { for (const b of rows) if (b.rev != null) this._blobRevs.set(blobKey(b.group, b.id), b.rev); return rows; }
  /**
   * @internal Note a save in memory (its date and summary, not its text) and queue the disk write; returns Promise<boolean> (write succeeded).
   * summary: what the save's parts gave (partSteps); omitted (an import, a test), it is read from the text. blobs: an import's attachments, stored with the slot in one write.
   */
  _put(slot, json, savedAt, summary = typeof json === 'string' ? summarize(json, this.providers) : null, blobs = null) {
    const rev = this._newRev();
    this._meta.set(slot, savedAt); this._sum.set(slot, summary); this._tip.set(slot, rev);
    const still = () => this._tip.get(slot) === rev;   // no later save of this slot was asked
    // expect is read when the write runs, not now: an earlier queued save of this tab moves _mine first
    return this._enqueue(async () => {
      // Attachments are shared across slots. Importing into a new slot cannot bypass their writer check.
      const rows = blobs?.map(b => ({ ...b, rev, expect: this._blobRevs.get(blobKey(b.group, b.id)) ?? null })) ?? null;
      await this.store.putSlot(slot, savedAt, json, rev, this._mine.get(slot) ?? null, summary, rows);
      if (rows) this._sawBlobs(rows);
    }).then(() => {
      this._rev.set(slot, rev); this._mine.set(slot, rev);
      this._tell(slot);
      return true;
    }, async e => {
      if (e?.stale !== undefined) {   // another tab wrote it: memory shows that newer save (list / load offer it); this playthrough is not written
        if (still()) this._show(slot, e.stale);
        warnOnce(coded('save-stale', fmt(DEV_STRINGS.stale, { slot })));
        if (this.engine.ui) toast(this.engine, this.engine.i18n?.t('saves.otherTab', { slot }) ?? 'Save changed in another tab', { kind: 'error', ms: 6000 });
        return false;
      }
      await this._showStored(slot, still);
      this._fail(e, slot); return false;
    });
  }
  /**
   * @internal A write the store refused: memory goes back to what the disk holds (unless a later save already replaced what failed, which still() tells), so list / load / continue
   * never disagree with it. Read, not remembered: the text before may be a queued save that failed too
   */
  async _showStored(slot, still) {
    if (this.engine.phase === 'disposed' || !still()) return;
    let stored;
    try { stored = await this.store.getSlot(slot); }
    catch (e) { if (this.engine.phase !== 'disposed') reportError(this.engine, e, `saves slot '${slot}' could not be read back after a failed write; the list keeps the last known record, which the disk may not hold`, { soft: true }); return; }   // "cannot read" is not "no save": dropping the slot would hide a save that may exist
    if (this.engine.phase !== 'disposed' && still()) this._show(slot, stored);
  }
  /** @internal */
  _newRev() { return `${this._tab}:${++this._n}`; }
  /** @internal Memory shows a stored record (null = none); a stored record leaves the rev this tab may overwrite as it was */
  _show(slot, r) {
    if (!r) { this._meta.delete(slot); this._sum.delete(slot); this._tip.delete(slot); this._rev.delete(slot); this._mine.delete(slot); return; }   // deleted: no newer progress to protect, so the next save may write
    this._meta.set(slot, r.savedAt); this._rev.set(slot, r.rev ?? ''); this._tip.set(slot, r.rev ?? '');
    this._sum.set(slot, r.summary ?? (typeof r.json === 'string' ? summarize(r.json, this.providers) : null));
  }
  /**
   * @internal The record the store holds for a slot, { slot, savedAt, json, rev } or null, once every write this tab queued has landed. What list() shows catches up when
   * the record is not the one it showed (a save another tab wrote and the note about it has not come yet)
   */
  async _record(slot) {
    const tipBefore = this._tip.get(slot);
    const r = await this._enqueue(() => this.store.getSlot(slot));
    // Like a broadcast, this read can finish after a new write has already updated the in-memory index.
    const changed = r == null ? this._meta.has(slot) : r.rev != null && r.rev !== this._rev.get(slot);
    if (changed && this._tip.get(slot) === tipBefore && this.engine.phase !== 'disposed') this._show(slot, r);
    return r;
  }
  /** @internal The text of a stored save, or null: the one way to read it (load, check, export and the specs go through here; memory keeps no text) @param {string} slot @returns {Promise<string | null>} */
  async _text(slot) { return (await this._record(slot))?.json ?? null; }
  /**
   * @internal Slots whose stored summary was not built for the parts marked now (an old save, or a part marked since) get one from their text; the result is
   * kept beside the save too. Runs in the write queue, so it never races a save of this tab. Resolves once done: start() waits for it (summariesReady)
   */
  _rebuildSummaries() {
    return (this._sumJob = this._enqueue(async () => {
      for (const slot of [...this._meta.keys()]) {
        if (summaryCurrent(this._sum.get(slot), this.providers)) continue;
        const r = await this.store.getSlot(slot);
        if (!r || (r.rev ?? '') !== this._rev.get(slot) || summaryCurrent(this._sum.get(slot), this.providers)) continue;   // changed since: its own write brought a summary
        const sum = summarize(r.json, this.providers);
        this._sum.set(slot, sum);
        await this.store.putSummary(slot, r.rev ?? '', sum);
      }
    }).catch(e => { if (this.engine.phase !== 'disposed') reportError(this.engine, e, 'saves: building the summaries of stored saves', { soft: true }); }));
  }
  /** @internal Resolves once the stored saves are indexed and every summary is current for the parts defined so far (start() waits for it, so list() is complete) @returns {Promise<void>} */
  async summariesReady() { if (!this.files) return; await this._indexed; await this._rebuildSummaries(); }
  /** @internal Another tab changed a slot: read it again (after this tab's queued writes, so a late note cannot undo a newer own write) */
  _remote(slot) {
    if (typeof slot !== 'string' || !this._bc) return;
    const tipBefore = this._tip.get(slot);
    this._enqueue(() => this.store.getSlot(slot)).then(r => {
      if (this.engine.phase === 'disposed' || this._tip.get(slot) !== tipBefore) return;
      this._show(slot, r);
    }, () => {});
  }
  /** @internal Tell the other tabs a slot changed (they read it again from storage: the note carries no save text, which can be MBs) */
  _tell(slot) { this._bc?.postMessage({ slot }); }   // BroadcastChannel, not a worker
  /**
   * @internal A slot was loaded: this playthrough now continues from it, so this tab may overwrite it. rev: the rev of the record that was read and applied, not what
   * the list shows now: a note from another tab may have brought a newer save in while the load ran, and that one was never read, so it must still be refused as stale
   */
  _adopt(slot, rev) { this._mine.set(slot, rev ?? ''); }
  /** @internal Forget a slot in memory now and delete it from the store in the write queue; a newer save another tab wrote meanwhile is kept (save-stale) */
  _erase(slot) {
    // the revs are cleared when the delete runs, not now: a save queued before this remove sets _mine when its write lands,
    // and a _mine left over for a deleted record would refuse every later save of this slot as "another tab saved"
    // what it expects is the newest rev this tab had when it was asked (_tip, taken before it is cleared below): a save another tab wrote after the player chose
    // to delete was never seen, so it is kept (save-stale)
    const expect = this._tip.get(slot) ?? null;
    this._removedBeforeReady?.add(slot);
    this._meta.delete(slot); this._sum.delete(slot); this._tip.delete(slot);
    // a stored record that carries this tab's own rev is not another tab's newer save: the write that expect names failed (quota), the record is an older save of this tab, and it is the one to delete
    const own = e => e?.stale?.rev != null && String(e.stale.rev).startsWith(this._tab + ':');
    return this._enqueue(async () => { await this.store.deleteSlot(slot, expect).catch(e => { if (!own(e)) throw e; return this.store.deleteSlot(slot, e.stale.rev); }); this._rev.delete(slot); this._mine.delete(slot); })
      .then(() => this._tell(slot), async e => {
        if (e?.stale === undefined) { await this._showStored(slot, () => !this._meta.has(slot)); return this._fail(e, slot); }
        if (!this._meta.has(slot)) this._show(slot, e.stale);
        warnOnce(coded('save-stale', fmt(DEV_STRINGS.staleRemove, { slot })));
        if (this.engine.ui) toast(this.engine, this.engine.i18n?.t('saves.otherTabKept', { slot }) ?? 'Kept the save from another tab', { kind: 'error', ms: 6000 });
      });
  }
}
