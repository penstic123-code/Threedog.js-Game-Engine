// The "Already here" table of a new game's AGENTS.md is not written twice: its rows are cut from the same rows as AI.md (apidoc/tables.mjs, from the @task / @recipe tags of the
// engine types), and `npm run map` writes the table into templates/game/AGENTS.md. KEYS picks the rows by the start of their task: the systems blind tests and field runs wrote by
// hand although the engine had them (2026-11-04 island run: dialogue, quests, interaction, terrain, water), plus the start every game takes. A key that matches no row (a task was
// reworded) is a `check` error (R22).
// Why each key names hint kinds: `check` warns about hand-rolled systems from each module's `export const handRolled` (R40). The table read before writing and the
// warning read after must point at the same engine API, or the AI is told two names for one system. hintProblems (run by R22) holds both directions:
// every hint kind sits under one key or in OFF_TABLE with the reason, and a row under a kind names an API that the kind's hint names.
const KEYS = [
  { key: 'Third-person start' }, { key: 'Camera: third person', hints: ['follow'] }, { key: 'Keys, gamepad', hints: ['keys', 'lock'] },
  { key: 'Events, random, each frame' }, { key: 'Save game', hints: ['save'] }, { key: 'Player actions' }, { key: 'A value several systems change' }, { key: 'NPC conversation', hints: ['dialogue'] },
  { key: 'Items, pickups', hints: ['inventory', 'quests', 'hud'] }, { key: 'Prompts, trigger zones', hints: ['reach'] }, { key: 'UI, menus', hints: ['pause', 'settings', 'quality', 'language'] },
  { key: 'Sound, music', hints: ['audio', 'sounds', 'audiochain'] }, { key: 'Physics, collision', hints: ['collision', 'physics'] }, { key: 'Rays, mouse', hints: ['picking'] },
  { key: 'Pathfinding' }, { key: 'Ground height', hints: ['plants', 'impostor'] }, { key: 'Time of day' },
  { key: 'Picture wheels', hints: ['post', 'particles'] }, { key: 'Many bullets', hints: ['pool'] }, { key: 'Slow or low fps', hints: ['meshloop'] }, { key: 'State and why' },
];
/** Hint kinds left out of the table on purpose: the table is read every session, so it holds what a game builds as a system; these are found by `threedog how` or `check` */
export const OFF_TABLE = {
  random: 'a correctness rule (AI.md "Common mistakes"), not a system to look for', timers: 'a correctness rule (AI.md "Common mistakes")', loop: 'a correctness rule (AI.md "Common mistakes")',
  loading: 'wired already: createEngine({ ui: { loading } }) in main.js', animation: 'per model, found by how (recipe 08)', grid: 'a helper function, found by how (recipe 16)',
  ready: 'a wait on the way into a shot, found by check and by how (a module isReady)', tween: 'found by how (recipe 08)', bump: 'a shader call, found by how (recipe 22)',
  vertexao: 'a helper function (bakeVertexAO), found by how (recipe 17 "Parts you can use alone", THREE.md)',
  synthSfx: 'optional add-on @threedog/synth, found by how (recipe 12 §11)',
  floraTree: 'optional add-on @threedog/flora, found by how (recipe 17 §14)',
  shaderNoise: 'optional add-on @threedog/shaders, found by how (recipe 22 §2)',
};

/** The install calls of the modules (followCamera, settings...), aliases too: what a hint names besides engine.<name>. @param {Record<string, { call?: string, aliases?: { call: string }[] }>} modules */
export const installCalls = modules => Object.values(modules).flatMap(m => [m.call, ...(m.aliases ?? []).map(a => a.call)]).filter(Boolean);

/** The words a row says about itself: its task, its members and its recipe pointers */
const rowText = r => [r.task, ...r.use, ...r.recipes].join(' ');

/** { table, missing, rows }: the markdown table for AGENTS.md, the keys no row starts with, and each found row with its key. rs = apidoc/tables.mjs rows(items) */
export function defaultLayer(rs) {
  const missing = [], rows = [], out = ['| Needs | Use | Recipe |', '|---|---|---|'];
  for (const k of KEYS) {
    const r = rs.find(x => x.task.startsWith(k.key));
    if (r) { out.push(`| ${r.task} | ${r.use.map(u => `\`${u}\``).join(', ')} | ${r.recipes.join(', ')} |`); rows.push({ ...k, row: r }); } else missing.push(k.key);
  }
  return { table: out.join('\n'), missing, rows };
}

/**
 * Where the table and the `check` hints disagree: [message]. hints = metadata.hints ({ kind: { use } }), calls = the module install calls (followCamera, settings...).
 * The API a hint names: every `engine.<name>` and every install call in its `use` text. A row agrees when its text has one of those names as a word.
 * @param {object[]} rs @param {Record<string, { use: string }>} hints @param {string[]} calls
 */
export function hintProblems(rs, hints, calls) {
  const { rows } = defaultLayer(rs), out = [], placed = new Map();
  for (const r of rows) for (const k of r.hints ?? []) placed.set(k, r);
  for (const kind of Object.keys(hints)) if (!placed.has(kind) && !OFF_TABLE[kind]) out.push(`hint kind "${kind}" is neither under a key of the Already-here table nor in OFF_TABLE`);
  for (const [kind, r] of placed) {
    const h = hints[kind];
    if (!h) { out.push(`key "${r.key}" lists hint kind "${kind}", and no module declares it`); continue; }
    const names = [...new Set([...h.use.matchAll(/\bengine\.(\w+)/g)].map(m => m[1]).concat(calls.filter(c => new RegExp(`\\b${c}\\(`).test(h.use))))];
    if (!names.length) out.push(`hint "${kind}" names no engine API in its use text ("${h.use.slice(0, 60)}..."): write engine.<name> or the install call`);
    else if (!names.some(n => new RegExp(`\\b${n}\\b`).test(rowText(r.row)))) out.push(`hint "${kind}" points at ${names.join(', ')}, the row "${r.key}" names none of them`);
  }
  return out;
}
