// This machine's check baseline: .threedog/check-baseline.json in the checked folder (the game, or the repo root), the warnings a plain check saw
// when it was saved. A plain check then lists only warnings not in it, plus one count line per rule; --all / --verbose / --rule list every one, as before.
// Why: a game with years of docs carries hundreds of standing warnings (living planet: 539, 492 of them R18), so the one new warning a change
// introduced was a number in a count line nobody could pick out. Errors (✗) never go through the baseline.
// The key leaves the line number out: an edit above a standing warning moves it, and that is not a new warning.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const CHECK_BASELINE = '.threedog/check-baseline.json';

/** The identity of a warning across runs: rule, file and message @param {string} rule @param {{ file?: string, msg?: string, message?: string }} r */
export const warnKey = (rule, r) => `${rule}|${r.file ?? ''}|${r.msg ?? r.message ?? ''}`;

/** The saved keys, or null when there is none (or it cannot be read: then the run saves a new one) @param {string} dir @returns {Set<string> | null} */
export function loadCheckBaseline(dir) {
  const file = join(dir, CHECK_BASELINE);
  if (!existsSync(file)) return null;
  try { return new Set(JSON.parse(readFileSync(file, 'utf8')).warnings); } catch { return null; }
}

/** @param {string} dir @param {string[]} keys */
export function saveCheckBaseline(dir, keys) {
  const file = join(dir, CHECK_BASELINE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ saved: new Date().toISOString(), warnings: [...new Set(keys)].sort() }, null, 1));
}
