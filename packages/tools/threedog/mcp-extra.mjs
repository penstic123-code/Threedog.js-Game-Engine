// MCP tool definitions that sit next to the per-command ones in mcp.mjs: play, status, verify, the static how / check / impact / lib_list, and the "does it move time" label put in front of every tool
// description (the first words are what a client shows when it lists tools, so the rule that matters most goes first).
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { killTree } from '../lib/proc.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TIME } from './runtime.mjs';
import { item, result, parseResult } from '../lib/result.mjs';
import { remind, BUDGET } from '../lib/remind.mjs';

export const str = description => ({ type: 'string', description });

const LABEL = [
  [TIME.advances, 'ADVANCES GAME TIME.'],
  [['state'], 'No game time unless wait is supplied; wait advances N real seconds.'],
  [TIME.frozenTimeSafe, 'No game time.'],
  [TIME.observes, 'Observes only.'],
];
/** Tool name (underscore form) → label for the front of its description */
export const label = name => LABEL.find(([cmds]) => cmds.includes(name.replace('_', '-')))?.[1] ?? '';

/** engine.dev.runState.state values, copied from core/ops/holds.js (tests/run-state-enum.mjs keeps the two equal) */
export const RUN_STATES = ['loading', 'title-frozen', 'halted', 'frozen', 'running'];
/**
 * The shape every tool result has (structuredContent), explained once at the front of the server instructions. The time sentence is generated
 * from TIME. Why here and not in each tool's outputSchema: the tool list is loaded into every session, and the full schema repeated on all 29
 * tools was 72% of it (35.7 of 49.6 KB)
 */
export const RESULT_SHAPE = 'Every result has text plus structuredContent { ok, code, summary, text (the same text, for clients that show only structuredContent), runtime: { ready, mode: running|halted|frozen|null, tick, headless, ' +
  `blockedBy[], run: { state: ${RUN_STATES.join('|')}, owners[], blockedBy[] } }, data (short, command-specific; a large one keeps its small fields and names the CLI --json call for the rest) }. ` +
  'code: ok; blocked = ran and was refused or found a problem; not-ready = page not ready; no-server|starting|busy|page-error|unreachable|no-bridge = cannot reach the game; ' +
  'command-error = bad arguments or a page exception. runtime.blockedBy: input contexts (win-<id>, ui-<part>, dialogue, cutscene...), error, loading. ' +
  'The text ends with one line on the game state and how to get back to normal play. ' +
  `${TIME.advances.join(' / ')} advance game time; ${TIME.frozenTimeSafe.join(', ')} do not (state only with wait=); everything else only observes.`;

/** Bytes of structuredContent.data a tool result carries as is; a larger payload is shortened by shortData */
export const DATA_MAX = 3000;
/**
 * A large data payload in an MCP result → its small fields kept, each large one replaced by a size note, plus where the whole payload is.
 * Why: a client may hand structuredContent to the model next to the text, every call; scene / catalog data was 6–45 KB repeating what the text
 * already summarized. The text stays complete for its purpose; the whole payload is one CLI call away (threedog <cmd> --json).
 */
export function shortData(data, cmd) {
  if (data == null || Buffer.byteLength(JSON.stringify(data)) <= DATA_MAX) return data;
  const note = v => Array.isArray(v) ? `[${v.length} items]` : `{${Object.keys(v).length} keys}`;
  const out = Array.isArray(data) ? { count: data.length } : Object.fromEntries(Object.entries(data).map(([k, v]) =>
    [k, v && typeof v === 'object' && JSON.stringify(v).length > 300 ? note(v) : v]));
  return { ...out, omitted: `shortened for the tool result; the whole data: threedog ${cmd} --json` };
}

/** Declared on every tool, kept minimal (the protocol only needs an object schema; the fields are described once in RESULT_SHAPE) */
export const OUTPUT_SCHEMA = { type: 'object', required: ['ok', 'code', 'summary', 'text', 'runtime'] };

// Descriptions stay short (they are sent every turn): what it does and when to use it; the details live in the schema field descriptions.
/** The CLI's --freeze-reload as a tool input (scenario, verify): dispatch.mjs parses the flag and holds the dev server's reloads for the run, so the MCP path is the CLI path */
export const FREEZE = { type: 'boolean', description: 'Saves do not reload the page during the run (for at most 10 minutes), so editing files while it runs cannot wipe its state' };
export const freezeArg = a => a.freezeReload ? ['--freeze-reload'] : [];
export const EXTRA_TOOLS = {
  play: {
    description: 'Start the dev server if none runs, wait for the engine, connect. Call first when nothing runs.',
    schema: { type: 'object', properties: { stop: { type: 'boolean', description: 'Stop the dev server that play started' },
      page: { type: 'string', description: 'Page path with URL parameters, e.g. "/?cam=20,35,6"; later tools keep that page' } }, required: [] },
    args: a => a.stop ? ['--stop'] : [],
  },
  status: {
    description: 'Is the engine ready, loading done, any page errors, running / halted / frozen? While loading waits or an asset failed: what and which. If the bridge cannot answer, names the cause and next step.',
    schema: { type: 'object', properties: { task: str('Optional: one loading task by asset, module or track() name, with its manifest and path') }, required: [] },
    args: a => a.task ? ['--task', String(a.task)] : [],
  },
  verify: {
    description: 'Run a scenario file on the running page and report pass or fail plus what it tested and never touched, related tests, and the re-run command. A page error fails it.',
    schema: { type: 'object', properties: { name: str('Scenario file name without .json (tests/scenarios/<name>.json)'), freezeReload: FREEZE,
      saveBaseline: { type: 'boolean', description: 'Store the draw calls, triangles and module ms in .threedog/perf-baseline.json (this machine); later runs from the same spot say when they are slower' } }, required: ['name'] },
    args: a => [a.name, ...(a.saveBaseline ? ['--save-baseline'] : []), ...freezeArg(a)],
  },
};

// Static tools: answered from the files alone (no dev server, no page). run(dir, input) → { ok, text, data }; mcp.mjs wraps it in the result shape.
const HERE = dirname(fileURLToPath(import.meta.url));
/** op arguments object → key=value strings; the page converts them back by the op's args shape. Numbers stay x,y,z for a position; other lists go as JSON, joined they read as one string */
export const pairs = args => Object.entries(args
  || {}).map(([k, v]) => `${k}=${Array.isArray(v) && v.length >= 2 && v.every(x => typeof x === 'number') ? v.join(',') : v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`);

const isHint = i => i.code === 'R40' && i.level === 'warn';
const place = i => `${i.code ? i.code + ' ' : ''}${i.file ? i.file + (i.line ? ':' + i.line : '') + '  ' : ''}`;
/** A `check --json` result (lib/result.mjs) as lines: every error with its fix, the first `hints` reminders as `check` prints them (lib/remind.mjs), then the summary. Capped, and the
 *  summary survives the cap (the full run is `npm run check` in a terminal). A hint never changes the verdict: ok is the exit code */
export const checkDigest = (r, max, hints = BUDGET.check) => {
  const all = r.items.filter(isHint);
  const body = [...r.items.filter(i => i.level === 'error').map(i => `✗ ${place(i)}${i.message}${i.fix ? `\n    Fix: ${i.fix}` : ''}`),
    ...remind(all, { max: hints, rest: `ask with hints: ${all.length}` }).lines].join('\n');
  const room = max - r.summary.length - 1;
  return [...(!body ? [] : [body.length > room ? body.slice(0, room - 40) + `\n… (${body.length - room + 40} more characters)` : body]), r.summary].join('\n');
};
const CHECK_MS = 10 * 60000;
export const STATIC_TOOLS = {
  how: {
    description: 'Check existing capabilities before building. Translate the task to English first. For Native start with data.native when present. Browse by category or request a card by id. No game needed.',
    schema: { type: 'object', properties: { task: str('Search: the task in English words, e.g. "tone mapping", "save game", "rain"'), browse: str('"categories" for the first screen, or a category id for its capabilities'), card: str('A capability id from browse: install, dependencies, time, saves, example'),
      read: str('One piece by where it is: a docs pointer (recipes/01-start.md#10-talk-press-e-a-counter) or an API name (interactions.add.once)'),
      full: { type: 'boolean', description: 'task: also the other routes; card: also the example code; read: the whole section' } }, required: [] },
    // the answers of `threedog how` (how-answer.mjs): one field each, the same as its flags
    run: async (dir, a) => {
      const modes = ['task', 'browse', 'card', 'read'].filter(k => String(a[k] ?? '').trim());
      if (modes.length > 1) return { ok: false, text: 'Pick one how mode: ' + modes.join(' or ') + '.', data: null };
      const how = await import('../how-answer.mjs'), full = !!a.full;
      const input = String(a[modes[0]] ?? '').trim();
      if (modes[0] === 'read') return how.readDoc(input, { dir, full });
      if (modes[0] === 'card') return how.card(dir, input, { full });
      if (modes[0] === 'browse') return how.browse(input === 'categories' ? '' : input, dir);
      return how.answer(dir, input, { full, reuseWorker: true });
    },
  },
  // read-only on purpose: adding and pulling write files and stay commands (threedog lib add / pull)
  lib_list: {
    description: 'What can be taken into this game before writing an effect: your art library (~/.threedog/library); from = another game, folder or package; examples = the engine examples. No game needed.',
    schema: { type: 'object', properties: { query: str('Words that must all match (optional; library only)'), from: str('List the art code another game folder, local path or package offers (path relative to the game folder, e.g. "../my-earlier-game"): modules, exported generator functions with their first JSDoc line, asset files'),
      examples: { type: 'boolean', description: 'List the engine\'s copyable examples (name and first README line)' }, full: { type: 'boolean', description: 'from: every module and asset (default: the first few)' } }, required: [] },
    run: async (dir, a) => {
      return (await import('../lib.mjs')).listText({ query: String(a.query ?? '').split(/\s+/).filter(Boolean), from: a.from && String(a.from), examples: !!a.examples, full: !!a.full }, dir);
    },
  },
  impact: {
    description: 'Before renaming or changing an id, field, op or capability, list every place it touches (content, calls, saved parts, templates, tests, engine facts) from files alone.',
    schema: { type: 'object', properties: { target: str('Id, field, op name or capability (e.g. "coin", "shop.buy", "colliders")'), full: { type: 'boolean', description: 'List every matching line instead of the first 3 per group' } }, required: ['target'] },
    run: async (dir, a) => {
      const { impact } = await import('../impact.mjs');
      return impact(dir, String(a.target ?? '').trim(), { full: !!a.full });
    },
  },
  check: {
    description: 'Run npm run check on this game (rules R*, content, types, GAMEMAP) from the files alone (no game needed): errors, counts, the first reminders (reminders never fail it).',
    schema: { type: 'object', properties: { rule: str('Optional: only these rules, e.g. "R33,R18"'), max: { type: 'number', description: 'Output cap in characters (default 2000)' }, hints: { type: 'number', description: `Reminders to list (default ${BUDGET.check}; every one when rule names R40)` } }, required: [] },
    run: (dir, a) => new Promise(res => {
      const args = [join(HERE, '..', 'check.mjs'), '--json', ...(a.rule ? ['--rule', String(a.rule)] : [])];
      // a check that hangs would hold every tool call queued behind it; its whole tree goes (spawn's own timeout ends check.mjs only, and tsc it started ran on)
      const c = spawn(process.execPath, args, { cwd: dir, detached: process.platform !== 'win32' }); let timedOut = false;   // detached elsewhere: its own process group, which killTree ends
      const timer = setTimeout(() => { timedOut = true; killTree(c.pid); }, CHECK_MS);
      c.on('error', e => res({ ok: false, text: `✗ check could not run: ${e.message}`, data: { exit: null, errors: [] } }));
      let out = '';
      c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');   // a Chinese character split over two chunks stays whole
      c.stdout.on('data', d => out += d); c.stderr.resume();   // stdout is only the JSON result; the text goes to stderr
      c.on('close', (code, signal) => {
        clearTimeout(timer); if (timedOut) signal ??= 'SIGTERM';
        const r = parseResult(out) ?? result([item({ code: 'check', message: signal ? `check stopped after ${CHECK_MS / 60000} minutes` : 'check did not print a result' })], 'check failed', false);
        const hints = a.hints >= 0 ? a.hints : /\bR40\b/.test(String(a.rule ?? '')) ? Infinity : BUDGET.check;   // what check --rule R40 prints
        res({ ok: code === 0, text: (code === 0 ? '✓ check passed\n' : '✗ check failed\n') + checkDigest(r, a.max > 0 ? a.max : 2000, hints), data: { exit: code, errors: r.items.filter(i => i.level === 'error'), hints: r.items.filter(isHint).slice(0, hints) } });
      });
    }),
  },
};

/** The "When something happens: which tool" section of recipe 28 as one compact line (backticks dropped): the server instructions carry it, so the list
 *  has one source (the test compares the two). '' when the recipe is not found (a project without the engine docs). */
export function situationGuide(recipePath) {
  let text;
  try { text = readFileSync(recipePath, 'utf8'); } catch { return ''; }
  const sec = text.split(/^## /m).find(s => /^(\d+\.\s*)?When something happens/.test(s));
  if (!sec) return '';
  const rows = sec.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).replaceAll('`', '').replace(/\.$/, '').trim());
  return rows.length ? 'When something happens -> which tool: ' + rows.join('; ') + '.' : '';
}
