// Atomic file write + "check, restore on failure": the one copy shared by content write-back (content-write.mjs, content-ids.mjs).
// Why temp file + rename: a crash or a full disk halfway through leaves either the old file or the new one, never half of each (a half-written
// content file would not even load, and the dev server would serve it at once).
// Why the retry: on Windows a rename over a file another process has open fails with EPERM or EBUSY for a moment. A dev server reads a content file as soon as it changes, and
// three busy readers made 77 of 100 renames fail in a measured loop. Other errors, and a file still held after the last try, throw as before.
// Why restore also when the check throws: a check that crashes on the new text is a failed check, not a reason to keep a file nobody validated.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';

// Synchronous group of atomic replacements. Keep previous files on the same volume until
// the final manifest succeeds. This handles ordinary write failures, not process crashes.
export function publishBatch(commit) {
  const undo = [], dirs = new Map();
  function change(path, apply, exclusive = false) {
    const before = outputStat(path);
    if (exclusive && before) throw new Error(`File already exists: ${path}`);
    let backup;
    if (before) {
      const parent = dirname(path);
      if (!dirs.has(parent)) dirs.set(parent, fs.mkdtempSync(join(parent, '.rollback-')));
      backup = join(dirs.get(parent), String(undo.length));
      fs.copyFileSync(path, backup, fs.constants.COPYFILE_EXCL);
    }
    apply();
    undo.push({ path, backup });
  }
  const keep = new Set();
  try {
    return commit({
      write: (path, data, exclusive = false) => change(path, () => writeAtomic(path, data, fs, { exclusive }), exclusive),
      move: (tmp, path) => change(path, () => publishTemp(tmp, path)),
      remove: path => change(path, () => fs.unlinkSync(path)),
    });
  } catch (error) {
    const failures = [];
    for (const { path, backup } of undo.reverse()) {
      try { if (backup) fs.renameSync(backup, path); else fs.rmSync(path, { force: true }); }
      catch (e) { failures.push(e); if (backup) keep.add(dirname(backup)); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `Rollback incomplete: ${error.message}. Backups: ${[...keep].join(', ')}`);
    throw error;
  } finally {
    for (const dir of dirs.values()) if (!keep.has(dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); }
      catch (e) { console.warn(`Could not remove ${dir}: ${e.message}`); }
    }
  }
}

/** Check a planned output before editing an existing project. Call on parents first,
 * including empty directories. lstat sees broken symlinks and directory junctions too. */
export function outputStat(path, directory = false) {
  const st = fs.lstatSync(path, { throwIfNoEntry: false });
  if (st && !(directory ? st.isDirectory() : st.isFile()))
    throw new Error(`Expected a regular ${directory ? 'directory' : 'file'} at ${path}. Check for a link or a path conflict.`);
  return st;
}

const BUSY = ['EPERM', 'EBUSY', 'EACCES'], TRIES = 5, PAUSE = new Int32Array(new SharedArrayBuffer(4));

function discard(tmp, io) {
  try { io.rmSync?.(tmp, { force: true }); }
  catch (e) { console.warn(`Could not remove temporary file ${tmp}: ${e.message}`); }   // cleanup cannot undo a successful publish or hide its original error
}

/**
 * Write text or bytes to path through a temp file next to it. A create-only publish must still refuse a competing writer at the final syscall.
 * @param {string} path  @param {string | Uint8Array} text
 * @param {{ writeFileSync: Function, renameSync: Function, rmSync?: Function, linkSync?: Function, copyFileSync?: Function }} [io]  create-only writes also need linkSync and copyFileSync
 * @param {{ exclusive?: boolean }} [options]
 */
export function writeAtomic(path, text, io = fs, { exclusive = false } = {}) {
  const tmp = `${path}.threedog-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tmp`;
  try { io.writeFileSync(tmp, text, { flag: 'wx' }); }
  catch (e) { if (e.code !== 'EEXIST') discard(tmp, io); throw e; }
  if (!exclusive) return publishTemp(tmp, path, io);
  try { io.linkSync(tmp, path); }
  catch (e) {
    if (!['EXDEV', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS', 'EPERM'].includes(e.code)) throw e;
    // Some filesystems do not support hard links. A copy can be seen mid-write there but must never replace an existing file.
    io.copyFileSync(tmp, path, fs.constants.COPYFILE_EXCL);
  } finally { discard(tmp, io); }
}

/** Commit a completed same-directory temporary file. Leave the previous output untouched on failure. */
export function publishTemp(tmp, path, io = fs) {
  for (let i = 1; ; i++) {
    try { return io.renameSync(tmp, path); }
    catch (e) { if (i === TRIES || !BUSY.includes(e.code)) { discard(tmp, io); throw e; } }
    Atomics.wait(PAUSE, 0, 0, i * 20);   // the write is synchronous for its callers, so this sleeps; 200 ms in all
  }
}

/**
 * Write `after`, run check(); when it returns problems or throws, write `before` back. Returns { ok: true } or { ok: false, problems: string[] }
 * @param {string} path  @param {string} before  the file text now (what a failure restores)  @param {string} after
 * @param {() => Promise<string[]> | string[]} check  problems after the write (empty = keep it)
 * @param {any} [io]  needs readFileSync as well
 */
export async function writeChecked(path, before, after, check, io = fs) {
  writeAtomic(path, after, io);
  let problems;
  try { problems = await check(); } catch (e) { problems = [`the check threw: ${e.message}`]; }
  if (problems.length) {
    if (io.readFileSync(path, 'utf8') === after) writeAtomic(path, before, io);   // only our own text: a hand save during the check is newer than `before`
    return { ok: false, problems };
  }
  return { ok: true, problems: [] };
}
