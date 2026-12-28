// Text helpers for the game map generator (used by packages/tools/gamemap.mjs): table cells, truncation, row caps. The source helpers
// (summary, bracket pairing, argument splitting) come from lib/text.mjs.
import { join } from 'node:path';
import { read, uniq, balanced, balancedAll, splitTop, noComments } from '../lib/text.mjs';
import { ENGINE } from '../paths.mjs';
export { read, uniq, summary, balanced, balancedAll, splitTop, noComments } from '../lib/text.mjs';

export const MAX_ROWS = 12;
export const cell = s => String(s ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
export const cut = (s, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
// If a list is too long, truncate it and say so
export const capped = (rows, file) => rows.length > MAX_ROWS ? [...rows.slice(0, MAX_ROWS), `- …${rows.length - MAX_ROWS} more, see ${file}`] : rows;

/** Module names in openWorld's return list: part('colliders') entries and direct calls; the camera is a variable (cam), so it is not listed */
const presetParts = body => [...(balanced(body, 'return [') || '').matchAll(/part\('(\w+)'\)|(\w+)\(/g)].map(x => x[1] ?? x[2]).filter(x => !['part', 'filter',
  'on'].includes(x));
/** The modules an openWorld(args) call installs: the preset's list without the ones args turn off */
export const openWorldModules = args => {
  const src = noComments(read(join(ENGINE, 'kits-open-world-internal.js'))), start = src.indexOf('export function openWorld(');
  if (start < 0) return [];
  // Both the game map (arguments) and how (a whole call) read the same outer object. A nested option cannot turn off a module.
  const obj = noComments(args).trim().replace(/^openWorld\s*\(\s*/, ''), off = new Set();
  if (obj.startsWith('{')) for (const entry of splitTop(obj.slice(1))) {
    const m = entry.match(/^(['"]?)(\w+)\1\s*:\s*([\s\S]+)$/);
    if (m) { if (m[3] === 'false') off.add(m[2]); else off.delete(m[2]); }
  }
  return uniq(presetParts(src.slice(start))).filter(x => !off.has(x));
};
/** The module functions a game's code installs: each engine.use argument, openWorld opened into its parts. The game map and threedog how both read this list */
export const installedCalls = code => uniq(balancedAll(noComments(code), 'engine.use(').flatMap(u => splitTop(u.body)).flatMap(arg => {
  const fn = arg.match(/^(\w+)\s*\(/)?.[1];
  if (fn !== 'openWorld') return fn ? [fn] : [];
  return ['openWorld', ...openWorldModules(arg)];
}));
