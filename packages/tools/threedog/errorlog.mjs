// Page errors from <workspace>/.threedog/errors.log (written by vite/vite-error-relay.js) as records with an id, a time, a source and a count.
//   threedog errors                new errors since the last read (moves the read position)
//   threedog errors latest [N]     the last N records (default 3); the same ones show again on every call
// Records with the same message and source print as one line: first and last id / time, summed count (×N)
//   threedog errors --since 5      records after id 5 (E5 also works); never moves the read position, so it is safe to repeat
// Ids are the order of appearance in the log (E1, E2…), restarting when the dev server restarts (the log is cleared then) and surviving the relay's size cut.
// A position (the read position, a reload, the start of a verify) is the last id and the counts: a repeat of an old error only raises its count, with no new
// record. The read position stores the log's first line too, so a restarted dev server does not hide its new errors behind an old position.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { hintFor } from 'threedog/error-hints';
import { oneLine } from '../lib/oneline.mjs';

const CUT = /^# …earlier content truncated, (\d+) records(?:, (\d+) errors)?/m;
export const recordsCut = text => Number(CUT.exec(text)?.[1] ?? 0);
const errorsCut = text => Number(CUT.exec(text)?.[2] ?? 0);

const HEAD = /^\[browser ([^\]×]+?)(?: ×(\d+), (\d+) total)?\] (\d\d:\d\d:\d\d)(?: tick (\d+))?(?: E(\d+))?/;

// Walk in arrival order. A summary advances the occurrence counter, never the record id.
function parseErrors(text, visit) {
  const out = new Map();
  let id = recordsCut(text);
  for (const match of text.matchAll(/^\[browser [\s\S]*?(?=\n\[browser |(?![\s\S]))/gm)) {
    const [head, ...rest] = match[0].split('\n'), m = HEAD.exec(head);
    if (!m) continue;
    const [, kind, repeat, total, time, tick, ref] = m;
    if (repeat) {
      const msg = head.slice(head.indexOf('same as above: ') + 'same as above: '.length);
      let prev = ref ? out.get(+ref) : [...out.values()].reverse().find(r => r.kind === kind && msg.startsWith(oneLine(r.message).slice(0, 100)));
      if (prev) prev.count += Number(repeat);
      else if (ref) {
        // The first report was cut. The summary still has its original identity and cumulative count.
        prev = { id: +ref, kind, time, tick: null, page: '', code: null, message: msg, source: '', count: +total, hint: null };
        out.set(prev.id, prev);
      }
      visit?.(match, kind, +repeat, prev?.id, ref);
      continue;
    }
    visit?.(match, kind, 0, id + 1);
    const page = rest.filter(l => l.startsWith('page| ')).map(l => l.slice(6));
    const end = page.findIndex((l, i) => i > 0 && /^\s*at /.test(l)), message = page.slice(1, end < 0 ? undefined : end).join('\n');
    const h = hintFor(message.replace(/\n\s*(Possible cause|Read):.*/g, ''));
    out.set(++id, { id, kind, time, tick: tick === undefined ? null : Number(tick), page: page[0] ?? '', code: h?.id ?? null,
      message, source: end < 0 ? '' : page[end].trim().replace(/^at /, ''), count: 1, hint: h ? `Possible cause: ${h.cause} Read: ${h.docs.join(', ')}` : null });
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

// A kept summary may reference a record outside the retained suffix. Tag it before dropping the original.
export function cutLog(text, keep) {
  const from = text.indexOf('\n[browser ', Math.max(0, text.length - keep));
  if (from < 0) return text;
  let gone = recordsCut(text), errors = errorsCut(text);
  const kept = [];
  parseErrors(text, (match, kind, repeat, id, ref) => {
    if (match.index < from) {
      if (!repeat) gone++;
      if (kind !== 'warning') errors += repeat || 1;
    } else {
      const block = match[0];
      kept.push(repeat && id <= gone && !ref ? block.replace(' same as above:', ' E' + id + ' same as above:') : block);
    }
  });
  return text.split('\n', 1)[0] + '\n# …earlier content truncated, ' + gone + ' records, ' + errors + ' errors\n' + kept.join('\n');
}

const logFile = dir => join(dir, '.threedog/errors.log'), cursorFile = dir => join(dir, '.threedog/errors.cursor');
const readLog = dir => existsSync(logFile(dir)) ? readFileSync(logFile(dir), 'utf8') : '';
/** Identifies one dev-server run: the log's first line holds the time it was cleared */
const epochOf = text => text.split('\n', 1)[0];

const allErrors = dir => parseErrors(readLog(dir));
/** Records that count as errors (warnings are listed but do not fail a check) */
export const isError = r => r.kind !== 'warning';

/** A position in the log: the last id, and the counts of the records that have repeated */
const markOf = (list, text) => ({ id: Math.max(recordsCut(text), list.at(-1)?.id ?? 0), counts: Object.fromEntries(list.filter(r => r.count > 1).map(r => [r.id, r.count])) });
/** Records that appeared or repeated after a position */
const after = (list, { id, counts }) => list.filter(r => r.id > id || r.count > (counts[r.id] ?? 1));

const reloadFile = dir => join(dir, '.threedog/errors-reload');
/** threedog reload and every hot update (vite-error-relay.js): errors logged so far belong to the code that is about to go. Ids restart with the log, so the log's first line is kept with the position */
export function markReload(dir) {
  const text = readLog(dir);
  mkdirSync(join(dir, '.threedog'), { recursive: true });
  writeFileSync(reloadFile(dir), JSON.stringify({ epoch: epochOf(text), ...markOf(parseErrors(text), text) }));
}
/** The errors of the page running now: those after the last reload, or all of them when the log has restarted since */
export function currentErrors(dir) {
  const all = allErrors(dir);
  try {
    const m = JSON.parse(readFileSync(reloadFile(dir), 'utf8'));
    return epochOf(readLog(dir)) === m.epoch ? after(all, m) : all;
  } catch { return all; }
}

/** Fast count of error occurrences (warnings excluded) in .threedog/errors.log; 0 when absent or clean */
export function errorCount(dir) {
  const text = readLog(dir);
  let total = errorsCut(text);
  parseErrors(text, (_, kind, repeat) => { if (kind !== 'warning') total += repeat || 1; });
  return total;
}
/** The position before a run */
export function errorMark(dir) {
  const text = readLog(dir);
  return { epoch: epochOf(text), ...markOf(parseErrors(text), text) };
}
/** Errors that appeared (or repeated) since errorMark(dir) or errorCount(dir) */
export function errorsSince(dir, mark) {
  if (typeof mark === 'number') {
    const text = readLog(dir), changed = new Set();
    let total = errorsCut(text);
    const list = parseErrors(text, (_, kind, repeat, id) => {
      if (kind === 'warning') return;
      total += repeat || 1;
      if (total > mark) changed.add(id);
    });
    return list.filter(r => changed.has(r.id));
  }
  const text = readLog(dir), list = parseErrors(text);
  return (mark.epoch !== undefined && mark.epoch !== epochOf(text) ? list : after(list, mark)).filter(isError);
}

/** Records after the saved read position; saves the new position */
function newErrors(dir) {
  const text = readLog(dir), list = parseErrors(text), epoch = epochOf(text), mark = markOf(list, text);
  let from = { id: 0, counts: {} };
  try { const c = JSON.parse(readFileSync(cursorFile(dir), 'utf8')); if (c.epoch === epoch && c.id <= mark.id) from = c; } catch { /* no position yet */ }
  if (existsSync(logFile(dir))) writeFileSync(cursorFile(dir), JSON.stringify({ ...mark, epoch }));
  return after(list, from);
}

const at = r => `E${r.id} ${r.time}${r.tick === null ? '' : ' tick ' + r.tick}`;
/** Records with the same kind, page, message and source as one group, in order of first appearance: { ...first, last, count summed } */
function merge(list) {
  const groups = new Map();
  for (const r of list) {
    const k = [r.kind, r.page, r.message, r.source].join('\0'), g = groups.get(k);
    if (g) { g.last = r; g.count += r.count; } else groups.set(k, { ...r, last: null });
  }
  return [...groups.values()];
}
// one line per group; one that came back as several records shows its first and last: "E3 12:00:01 tick 5 … E9 12:00:09 tick 80 ×7"
const one = r => (`${at(r)}${r.last ? ' … ' + at(r.last) : ''}${r.count > 1 ? ` ×${r.count}` : ''} `
  + `${r.kind === 'warning' ? 'warning' : 'error'}${r.code ? ` [${r.code}]` : ''} ${r.page} ${oneLine(r.message)}${r.source ? ' (' + r.source + ')' : ''}`)
  + (r.hint ? `\n  -> ${r.hint}` : '');

/** The errors command: { ok, text, data } for the dispatcher */
export function errorsCommand(dir, rest, opt) {
  const latest = rest[0] === 'latest', log = readLog(dir), all = parseErrors(log), total = Math.max(recordsCut(log), all.at(-1)?.id ?? 0);
  let list, label;
  if (opt.since !== undefined) {
    const n = Number(String(opt.since).replace(/^E/i, ''));
    if (!Number.isInteger(n) || n < 0) throw new Error(`--since takes an error id such as 5 or E5 (the cursor printed by threedog errors), got "${opt.since}"`);
    list = all.filter(r => r.id > n); label = `since E${n}`;
  } else if (latest) {
    const n = rest[1] === undefined ? 3 : Number(rest[1]);
    if (!(n >= 1)) throw new Error('errors latest takes a count, e.g. threedog errors latest 5');
    list = all.slice(-n); label = `latest ${list.length} of ${total}`;
  } else { list = newErrors(dir); label = 'new'; }
  const cursor = total, data = { errors: list.slice(-10).map(({ message, ...r }) => ({ ...r, message: oneLine(message) })), cursor, total };
  if (!list.length) return { ok: true, data, text: opt.since !== undefined || latest ? `✓ No errors ${opt.since !== undefined ? label : 'recorded'}` : '✓ No new errors' };
  // errors before warnings (each in order of appearance): with two lines shown, a page's standing warnings at load pushed the error that was asked about into "…N more"
  const merged = merge(list), groups = [...merged.filter(g => g.kind !== 'warning'), ...merged.filter(g => g.kind === 'warning')];
  const more = groups.length > 2 && !latest ? `\n…${groups.length - 2} more, see .threedog/errors.log or threedog errors --since ${Math.max(0, list[0].id - 1)}` : '';
  const shown = latest ? groups : groups.slice(0, 2);
  // count errors and warnings apart: a run that only produced warnings is not a failure and does not say "errors"
  const nErr = list.filter(r => r.kind !== 'warning').length, nWarn = list.length - nErr;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const counts = [nErr && plural(nErr, 'error'), nWarn && plural(nWarn, 'warning')].filter(Boolean).join(', ')
    + (groups.length < list.length ? ` (${groups.length} different)` : '');
  return { ok: nErr === 0, data, text: `${nErr ? '✗' : '!'} ${label}: ${counts}\n`
    + shown.map(one).join('\n') + more + `\nCursor E${cursor}: threedog errors --since ${cursor} lists only what comes after` };
}
