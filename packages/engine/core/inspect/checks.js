// Consistency checks a game (or an AI) can call in dev and tests as engine.dev.checkSkip / engine.dev.checkSave (core/inspect/dev.js, which documents them). They never
// throw on a mismatch: they return { ok, diffs }, so a test or the dev bridge prints the first differing paths instead of a bare "false".
//   await engine.dev.checkSkip(600)   // engine.time.skip(600 calendar seconds) vs stepping the same time in fixed steps: same saved state?
//   await engine.dev.checkSave()      // save -> load: same saved state?
// "State" is what engine.saves.collect() returns (every save part), so a module that keeps state outside its save part is invisible here: that is the point
// of the check, a skip or a load that loses it shows up as a diff of the part's data.
import { codedError } from '../base/errorHints.js';
import { failure } from '../ops/opsFail.js';

import { parseSave } from '../saves/saveVersions.js';
import { stringifySave } from '../saves/saveTyped.js';
const MAX_DIFFS = 20;

/** Flatten two JSON values into the paths where they differ: [{ path, a, b }] (at most MAX_DIFFS; numbers within 1e-6 are equal) */
function diffState(a, b, ignore = []) {
  const out = [];
  const walk = (x, y, path) => {
    if (out.length >= MAX_DIFFS || ignore.some(p => path === p || path.startsWith(p + '.'))) return;
    if (Object.is(x, y)) return;
    if (typeof x === 'number' && typeof y === 'number' && Math.abs(x - y) <= 1e-6) return;
    if (ArrayBuffer.isView(x) || ArrayBuffer.isView(y)) {
      if (x?.constructor !== y?.constructor) { out.push({ path, a: x?.constructor?.name, b: y?.constructor?.name }); return; }
      for (let i = 0; i < Math.max(x.length, y.length) && out.length < MAX_DIFFS; i++) walk(x[i], y[i], path + '.' + i);
      return;
    }
    if (x && y && typeof x === 'object' && typeof y === 'object' && Array.isArray(x) === Array.isArray(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? path + '.' + k : k);
      return;
    }
    const printable = v => typeof v === 'bigint' ? String(v) + 'n' : v && typeof v === 'object' ? JSON.parse(stringifySave(v)) : v;
    if (x !== y) out.push({ path, a: printable(x), b: printable(y) });
  };
  walk(a, b, '');
  return out;
}

/** What a save file would hold of the state now, read back the way a load reads it (typed arrays stay typed arrays, as saves.define's copyData): the data checkSave / checkSkip apply */
function savedCopy(e) { return parseSave(stringifySave(e.saves.collect())); }

/** The comparable state: a JSON copy of collect() without the timestamp */
function snapshot(e) { const d = savedCopy(e); delete d.savedAt; return d; }

/** @param {any} e @param {number} seconds @param {{ ignore?: string[] }} [opts] */
export async function checkSkip(e, seconds, { ignore = [] } = {}) {
  if (!e.saves) throw codedError('engine-misuse', 'engine.dev.checkSkip needs state:true to snapshot and restore the game.');
  // Refuse where the two paths cannot be the same thing: frozen gameplay does not step, and a stopped calendar (rate or world speed 0) makes "seconds" mean nothing
  const refuse = (why, b) => Object.assign(failure({ code: why, facts: { fix: b } }), { diffs: [{ path: '(precondition)', a: why, b }] });
  if (e.time.frozen) return refuse('frozen', 'unfreeze first (stepping obeys freezes): ' + e.mod.get('freeze').names().join(', '));
  const perFixed = e.time.speed;   // calendar seconds per real second
  if (!(perFixed > 0)) return refuse('rate0', `calendar stopped (engine.time.rate ${e.time.rate}, world speed ${e.time.scale('world')}); end the mod that sets it to 0, e.g. engine.mod('time.rate', { owner: 'game', set: 1 })`);
  e._commits.tick(Infinity);   // pending background results land first, so they cannot sit in one path's state and not the other's
  const before = savedCopy(e), rewind = e.time._mark();
  await e.time.skip({ seconds });
  const skipped = snapshot(e);
  rewind();   // real too: the stepped path must start where the skip started, and no save restores this clock
  if (!(await e.saves.apply(before, 'checkSkip'))) return { ok: false, diffs: [{ path: '(rewind)', a: 'applied', b: 'refused' }] };
  e._commits.rebase();   // like a new playthrough: anything requested during the skip was due on the tick count just undone
  await e.dev.step(seconds / perFixed, { render: false });   // await: an async data step makes it a Promise
  const diffs = diffState(skipped, snapshot(e), ignore);
  return { ok: diffs.length === 0, diffs };
}

/** @param {any} e @param {{ ignore?: string[] }} [opts] */
export async function checkSave(e, { ignore = [] } = {}) {
  if (!e.saves) throw codedError('engine-misuse', 'engine.dev.checkSave needs state:true to snapshot and restore the game.');
  // A provider may collect a changing value and a load hook may mutate its input.
  // Decode the same file twice to keep an independent reference for the diff.
  const file = stringifySave(e.saves.collect());
  if (!(await e.saves.apply(parseSave(file), 'checkSave'))) return { ok: false, diffs: [{ path: '(load)', a: 'applied', b: 'refused' }] };
  const before = parseSave(file); delete before.savedAt;
  const diffs = diffState(before, snapshot(e), ignore);
  return { ok: diffs.length === 0, diffs };
}
