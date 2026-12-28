// Project-local capability index and brief directory generator (Batch 20).
// Pure data over normalized Entry records + static project manifest/call hints (never scans disk, never reads device/runtime state).
import { formatGuard } from './capability-contract.mjs';

export const INDEX_MAX_LINES = 24;
export const INDEX_MAX_CODEPOINTS = 1600;
export const BRIEF_MAX_CODEPOINTS = 900;

const PKG_ORDER = [
  'threedog',
  '@threedog/kits/open-world',
  '@threedog/kits/rpg',
  '@threedog/kits/photo',
];

const codePointLength = s => [...String(s)].length;

function groupFactories(entries) {
  const byPkg = new Map();
  const seen = new Map(); // "from#name" -> { from, name, modules, mounts }
  for (const e of entries ?? []) {
    if (e.kind !== 'module' || !e.factory) continue;
    const key = `${e.factory.from}#${e.factory.name}`;
    let rec = seen.get(key);
    if (!rec) {
      rec = { from: e.factory.from, name: e.factory.name, modules: [], mounts: [] };
      seen.set(key, rec);
      if (!byPkg.has(e.factory.from)) byPkg.set(e.factory.from, []);
      byPkg.get(e.factory.from).push(rec);
    }
    rec.modules.push(e.id);
    if (e.mount) rec.mounts.push(e.mount);
  }
  const ordered = [];
  for (const pkg of [...PKG_ORDER, ...[...byPkg.keys()].filter(k => !PKG_ORDER.includes(k)).sort()]) {
    const list = byPkg.get(pkg);
    if (!list?.length) continue;
    list.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    ordered.push({ pkg, factories: list });
  }
  return ordered;
}

/**
 * Build a deterministic, serializable project capability index from normalized entries and static facts.
 * Never includes absolute paths, transient device state, or download/install probes.
 * @param {Array<Record<string, any>>} entries
 * @param {{ packages?: string[], calls?: string[], modulesMeta?: Record<string, any> }} [facts]
 */
export function buildIndex(entries, facts = {}) {
  const pkgs = [...new Set((facts.packages ?? []).filter(p => typeof p === 'string' && (p === 'threedog' || p === 'threedog-native' || p.startsWith('@threedog/'))))].sort();
  const calls = [...new Set((facts.calls ?? []).filter(c => typeof c === 'string' && c))].sort();
  const grouped = groupFactories(entries);

  const constraints = [];
  for (const e of entries ?? []) {
    if (e.kind !== 'module' || !e.guards?.length || !e.factory) continue;
    for (const g of e.guards) {
      constraints.push(formatGuard(g, e.factory.name, facts.modulesMeta ?? null));
    }
  }
  constraints.sort((a, b) => a.localeCompare(b, 'en'));

  const unconfirmed = [];
  if (!pkgs.length) unconfirmed.push('manifest packages: none declared for threedog');
  if (!calls.length) unconfirmed.push('static engine.use calls: none detected (runtime mounts unknown)');
  else unconfirmed.push('runtime mounts and dynamic options: unconfirmed statically');

  return {
    declaredPackages: pkgs,
    staticCalls: calls,
    unconfirmed,
    constraints,
    catalog: grouped,
  };
}

/**
 * Render the project capability index for GAMEMAP.md ("Engine choices").
 * Guarantees <= 24 lines and <= 1600 Unicode code points; constraints come before examples; drops whole lines on overflow.
 * @param {ReturnType<typeof buildIndex>} index
 */
export function renderIndex(index) {
  const lines = [];
  for (const c of index.constraints ?? []) {
    lines.push(`- Limit: ${c}`);
  }
  lines.push(`- Manifest packages: ${index.declaredPackages.length ? index.declaredPackages.join(', ') : '(none declared)'}`);
  lines.push(`- Static module call hints: ${index.staticCalls.length ? index.staticCalls.map(c => `${c}()`).join(', ') : '(none detected)'}`);
  lines.push(`- Unconfirmed statically: ${index.unconfirmed.join('; ')}`);
  for (const g of index.catalog ?? []) {
    const names = g.factories.map(f => (f.modules.length > 1 ? `${f.name}*` : f.name)).join(', ');
    lines.push(`- ${g.pkg}: ${names}`);
  }
  lines.push('- Lookup: `npx threedog how --card <id>` (add `--full` for all params) · `npx threedog how --browse`');

  const out = [];
  let chars = 0;
  for (const line of lines) {
    if (out.length >= INDEX_MAX_LINES) break;
    const add = codePointLength(line) + (out.length ? 1 : 0);
    if (chars + add > INDEX_MAX_CODEPOINTS) break;
    out.push(line);
    chars += add;
  }
  return out.join('\n');
}

/**
 * Render a task-agnostic brief directory grouped by public package (<= 900 Unicode code points).
 * Shared by summaries and optional adapters; never contains user input, game source, or device state.
 * @param {Array<Record<string, any>>} entries
 */
export function renderBrief(entries) {
  const grouped = groupFactories(entries);
  const lines = ['Threedog capabilities by package (* = dual data+draw factory, install once):'];
  for (const g of grouped) {
    const names = g.factories.map(f => (f.modules.length > 1 ? `${f.name}*` : f.name)).join(', ');
    lines.push(`${g.pkg}: ${names}`);
  }
  lines.push('Inspect exact options/limits: npx threedog how --card <id> (or --browse)');
  const text = lines.join('\n');
  if (codePointLength(text) <= BRIEF_MAX_CODEPOINTS) return text;
  // Fallback to compact categories + browse entry if the package directory ever exceeds 900 code points.
  return [
    `Threedog packages: ${grouped.map(g => g.pkg).join(', ')}`,
    'Inspect capabilities: npx threedog how --browse · npx threedog how --card <id>',
  ].join('\n');
}
