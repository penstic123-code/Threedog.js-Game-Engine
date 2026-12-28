// Rule check: npm run check
// Runs the rules in packages/tools/rules/R*.mjs one by one (each described at the top of its file, with its criteria and allowlist), output
//   grouped by rule: errors (✗) must be fixed; warnings (!) need a picture and can always be cleared (fixed, or confirmed the way the rule says).
//   The engine's hard rules are rules like the rest: R25 module boundaries, R14 no material made directly in engine code,
//   R15 no hard-coded Chinese text, R39 neutral fallback colors, R3 every module has a
//   display name. Then the generator checks (types, content, generated docs up to date) run in parallel.
// In a game installed from npm (paths.mjs MODE 'game') only the game-side checks run: the rules marked game: true (doc references, doc sizes,
//   file sizes), GAMEMAP up to date, content validation and types. The engine's own checks run in the monorepo.
//   npm run check -- --rule R4,R8   run only these rules (R04 / r4 work too, and so does --rule R4 --rule R8; the generator checks below are skipped; an id that names no rule
//                                   is an error that lists them all)
//   npm run check                   errors in full, warnings as one count line per rule; the reminders (R40) list their first 5 and the last line
//                                   says "check passed, N reminders" (--rule R40 lists them all, as the MCP check does)
//   npm run check -- --verbose      list the warnings (the first 15 per rule) and extra rule info (for example which checkOptions R6 skipped)
//   npm run check -- --all          list every warning
//   (baseline)                      in a game, a plain check compares the warnings with this machine's .threedog/check-baseline.json (lib/check-baseline.mjs) and lists
//                                   only the new ones; the first plain check saves it; npm run check -- --save-baseline saves it again. Errors never use it.
//                                   The engine repo has none: its warnings are kept at zero, so a plain check at the root lists every one (the first 15 per rule)
//   npm run check -- --json         the same run as one JSON result on stdout (lib/result.mjs: { ok, summary, items }); the text goes to stderr
//   npm run check -- --only types   only the type check (types.mjs, which takes -w, --json, --strict-dom and --verbose as check does)
//   npm run check -- -w <game>      scoped to one game (also when run from inside a game folder): only its problems are printed and set the exit
//                                   code; other games and the engine are one count line each
import os from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import * as P from './paths.mjs';
import { nearest } from './lib/text.mjs';
import { checkScope } from './lib/scope.mjs';
import { item, result, parseResult, startJson } from './lib/result.mjs';
import { loadCheckBaseline, saveCheckBaseline, CHECK_BASELINE } from './lib/check-baseline.mjs';

const MONO = P.MODE === 'monorepo';
// Scoped check (lib/scope.mjs): -w <game>, or run from inside a game folder. Only the rules for a game run, tsc and R18 read that game alone, and only its errors and warnings are
// printed and decide the exit code; other games and the engine are one count line each. Plain check at the repo root stays repo-wide.
// --r10-anon: read by R10 itself (duplicates with renamed variables)
const { dir: scopeDir, opt } = P.cli(process.argv.slice(2), { workspace: 'scope', flags: ['verbose', 'all', 'r10-anon', 'json', 'save-baseline', 'strict-dom'], values: ['rule', 'only'], lists: ['rule'] });
// A source checkout is the fallback when no project marker is found. Its checks
// say nothing about an unrelated caller directory unless a workspace was named.
if (MONO && !scopeDir && !P.within(process.cwd(), P.ROOT)) {
  const message = `Not checked: ${process.cwd()} is outside the resolved repository ${P.ROOT}.`;
  const fix = 'Run check from a recognized project with its package.json and launcher, or select a repository workspace with -w.';
  if (opt.json) startJson(() => result([item({ code: 'scope', message, fix })], message));
  console.error(message + ' ' + fix);
  process.exit(1);
}
// --only types: just the type check, in this folder with the same options (it was `threedog check --only types`; the other parts of a check have no use alone)
if (opt.only !== undefined) {
  if (opt.only !== 'types') { console.error(`✗ --only takes types (got "${opt.only}"); the rule runs are --rule R4,R8`); process.exit(1); }
  const argv = [], raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i++) { if (raw[i] === '--only') { i++; continue; } if (!raw[i].startsWith('--only=')) argv.push(raw[i]); }
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [join(P.TOOLS, 'types.mjs'), ...argv], { stdio: 'inherit' }).status ?? 1);
}
const scope = checkScope(scopeDir);
// --json: the items collect here and the one result is written at exit (also for the early exit of an unknown rule id)
const jsonItems = [];
if (opt.json) startJson(code => result(jsonItems, `check ${code ? 'FAILED' : 'passed'}: ${jsonItems.filter(i => i.level === 'error').length} errors, ${jsonItems.filter(i => i.level === 'warn').length} warnings`, code === 0));
const { runRules, loadRules, normRuleId } = await import('./rules/index.mjs');
// --rule ids: R04 / r4 / R4 name rule R4. An id that names nothing is an error listing every id, never a run of nothing that reports "0 errors"
let onlyRules = null;
if (opt.rule) {
  // Validate against the same rule set the runner will actually execute for this project.
  const ids = (await loadRules()).filter(({ rule }) => (MONO && !scope) || rule.game).map(r => r.rule.id);
  const wanted = opt.rule.split(',').map(s => s.trim()).filter(Boolean).map(normRuleId);
  const unknown = wanted.filter(s => !ids.includes(s));
  if (!wanted.length || unknown.length) {
    const badIds = unknown.length ? unknown : [opt.rule];
    const reason = !MONO || scope ? 'unknown rule for this project' : 'unknown rule';
    const close = unknown.length ? [...new Set(unknown.flatMap(s => nearest(s, ids, 2)))] : [];
    jsonItems.push(item({ code: 'rule', message: `${reason} ${badIds.join(', ')}`, fix: `Rules: ${ids.join(' ')}` }));
    console.log(`✗ ${reason} ${badIds.map(s => `"${s}"`).join(', ')}${close.length ? ` (close: ${close.join(', ')})` : ''}\n  Rules: ${ids.join(' ')}`);
    process.exit(1);
  }
  onlyRules = wanted;
}
// a line per stage as it happens: a check that prints nothing for two minutes reads as hung, and the part results below are only printed once all are done
const t0 = Date.now(), stage = s => opt.json || console.log(`… ${s} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
// scoped: only the rules that apply to a game. The others read the engine and its docs (R18 alone takes 14 s) and their results were dropped anyway
// Generated docs and game maps up to date; game content validation; types. Run in parallel, printed in a fixed order.
// Scoped: that game's GAMEMAP, content and types only; the engine's generated docs are the root check's business. They run at the root: a repo-wide check stays
// repo-wide wherever it was started. They start before the rules: an AI runs check constantly, and rules-then-the-rest cost the sum of both
const w = scope ? ['-w', scope.rel] : [];
const NAMES = { 'gentypes.mjs': 'generated declarations', 'codemap.mjs': 'code map', 'gamemap.mjs': 'GAMEMAP', 'content-check.mjs': 'content',
  'types.mjs': 'type check', 'apidoc.mjs': 'API docs', 'metadata.mjs': 'metadata' };
const typesFlags = [...(opt.verbose ? ['--verbose'] : []), ...(opt['strict-dom'] ? ['--strict-dom'] : [])];
const SUB = onlyRules ? [] : MONO && !scope ? [['gentypes.mjs', '--check'], ['codemap.mjs', '--check'], ['gamemap.mjs', '--check'], ['content-check.mjs'], ['types.mjs', ...typesFlags], ['apidoc.mjs', '--check'], ['metadata.mjs', '--check']]
  : [['gamemap.mjs', '--check', ...w], ['content-check.mjs', ...w], ['types.mjs', ...w, ...typesFlags, ...(scope && !opt.json ? ['--tally-json'] : [])]];
const JSON_SUB = new Set(['types.mjs', 'content-check.mjs']);   // these two print the result shape themselves
const runSub = ([file, ...args]) => new Promise(res => {
  const c = spawn(process.execPath, [join(P.TOOLS, file), ...args, ...(opt.json && JSON_SUB.has(file) ? ['--json'] : [])], { cwd: P.ROOT, env: { ...process.env, THREEDOG_CHECK_SUB: '1' } });
  let out = '';
  c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');   // a character split over two chunks stays whole
  c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
  // code is null for a killed process: that part checked nothing, so it must not read as a pass
  c.on('close', code => { stage(`${NAMES[file]} finished`); res({ out, code: code ?? 1 }); });
});
async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}
if (SUB.length) stage(`running beside the rules: ${SUB.map(([f]) => NAMES[f]).join(', ')}`);
const limit = Math.max(2, Math.min(4, os.availableParallelism?.() ?? 4));
const subs = SUB.length ? runPool(SUB, limit, runSub) : Promise.resolve([]);
// the baseline is for the plain short run only: a listing someone asked for (--all, --verbose, --rule) or --json shows everything, as before
// The engine repo (the monorepo root) uses none: a new worktree's first check saved the agent's own new warnings into it, so they were never listed again
const engineRoot = MONO && !scope;
const baseDir = scopeDir ?? P.ROOT, useBase = !engineRoot && !opt.json && !opt.all && !opt.verbose && !onlyRules;
if (engineRoot && opt['save-baseline']) console.log('The engine repo keeps no check baseline: every warning is listed on every check (a game folder keeps one)');
const known = useBase && !opt['save-baseline'] ? loadCheckBaseline(baseDir) : null;
const { errors: ruleErrors, reminders, keys } = await runRules({ only: onlyRules, all: !!opt.all, verbose: !!opt.verbose, game: !MONO || !!scope, scope, items: jsonItems, known, list: engineRoot });
if (useBase && !known) {
  saveCheckBaseline(baseDir, keys);
  console.log(`Baseline saved: ${keys.length} warnings in ${CHECK_BASELINE}; from now on a plain check lists only warnings not in it (--all lists every one, --save-baseline saves again)`);
}
const tail = reminders ? `, ${reminders} reminder${reminders > 1 ? 's' : ''}` : '';   // "passed" says nothing about whether engine systems were used; the `!` lines above say what the tool noticed
let bad = ruleErrors;
stage('rules finished');
const mine = await subs;
// The last line names every part that failed: "Rule checks: 0 errors" above is only the rules, and a failed type check printed far up the
// output read as a pass
const failed = ruleErrors ? [`rules ${ruleErrors} error${ruleErrors > 1 ? 's' : ''}`] : [];
mine.forEach((r, i) => {
  if (opt.json) {
    // a part with its own result adds its items; the others (generated files out of date) give their own text as one item
    const own = JSON_SUB.has(SUB[i][0]) ? parseResult(r.out) : null;
    if (own) jsonItems.push(...own.items);
    else if (r.code) jsonItems.push(item({ code: NAMES[SUB[i][0]], message: r.out.trim().slice(-500) || `exit ${r.code}`, fix: 'run npm run map to regenerate declarations and maps' }));
  } else process.stdout.write(scope ? scope.absorb(r.out) : r.out);
  if (!r.code) return;
  bad++;
  const n = [...r.out.matchAll(/^(\d+) errors?\b/gm)].at(-1)?.[1];
  failed.push(NAMES[SUB[i][0]] + (n ? ` ${n} error${n === '1' ? '' : 's'}` : ''));
});
if (opt.json) process.exit(bad ? 1 : 0);   // the result is written at exit
if (scope) {
  console.log(`\ncheck ${scope.rel}: ${bad ? 'FAILED' : 'passed'}${tail} (only this workspace's problems count; run plain npm run check at the root before committing engine changes)`);
  for (const line of scope.summary()) console.log(line);
} else console.log(bad ? `\n✗ check FAILED: ${failed.join(', ')}` : `\n✓ check passed${tail}`);
process.exit(bad ? 1 : 0);
