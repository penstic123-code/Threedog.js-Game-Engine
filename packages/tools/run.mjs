// One-shot test: npm test
// For each Web workspace (engine package + Web games): build, open the pages and test pages in a headless browser, and
//   check item by item. Run it after changing code to see whether anything else broke.
//   Native projects are excluded. In a Native starter use node .threedog/run.mjs native --schema verify for its own checks.
//   Test items: every <workspace>/tests/specs/*.mjs (engine: packages/engine/tests/specs/), each exporting `specs`, an array of
//     { name, url, run({ page, check, ev, frames, wait }) }: open url, wait for the engine, then run() records check(label, ok, detail on failure).
//     ev(fn, arg) runs fn in the page (window.engine is there); frames(n) waits n engine frames; wait(ms) waits (software rendering is slow, game
//     time runs behind real time); page is the Playwright page (page.keyboard.press('KeyE')). Files are found by the runner: a new file needs no
//     registration anywhere. A file that exports no runnable items, an item without name / url / run, or a name used twice is an error.
//     check(label, ok) given a Promise fails ("add await"); an item whose run() records no check fails ("no checks recorded").
//   A workspace without tests/specs/: a smoke test (every page opens, the engine is ready, no console errors)
//   Tests written as data: <workspace>/tests/scenarios/*.json (scenario.mjs).
//
// Install the browser once before first use: npx playwright install chromium
//   npm test                          all workspaces; prints failures (with detail), a progress line and the summary
//   npm test -- city settings         only test items with a word starting with these, any case (searched across all workspaces); no match fails
//   npm test -- -w my-farm            one workspace only (also npm test -w games/my-farm, or run npm test inside the game directory)
//   npm test -- --verbose             also print every passing item and check
//   npm test -- --json                the run as one JSON result on stdout (lib/result.mjs: { ok, summary, items }, one item per failed check); the text goes to stderr
// Rendering: every page draws WebGL2 on the real GPU (several times faster than SwiftShader, and light on the CPU). --software draws everything
//   on SwiftShader instead (same pixels on every machine: CI-like runs); a GPU launch that fails or lands on a software renderer falls back to it
//   with one line saying why. THREEDOG_RENDER=gpu|software does the same as the flags.
//   spec.software: true draws that one spec on SwiftShader on every run: its expectations are SwiftShader pixels (FLIP references made there), and
//   regenerating them on one GPU would only move the comparison to that GPU.
// Parallel: --jobs N / -j N (default half the cores, 1-6; 1 = one after the other). spec.serial: true runs a spec alone.
//   A spec that fails beside others is retried alone at the end of its workspace: one that never got ready (load) always (up to 5% of the items),
//   others for the first 5 failures of a run only (more = a real break). A serial item that judges a measured time and fails runs once more after a
//   cool-down. The summary tags every red item load / timing / logic and lists the timing ones apart.
//   Every item that passes only on a retry is named in the summary as "passed on retry", also without --verbose.
// GPU device loss (a Windows TDR: DXGI_ERROR_DEVICE_HUNG) takes every page of the shared GPU browser with it, and Chromium then keeps 3D off for the
//   test origin. A sign of it on any page (console or page error naming a lost device or context, a crashed page) is checked with a probe page; a GPU
//   that no longer draws gets a new browser (at most 3 times a run, RELAUNCH_LIMIT), and each item that failed in the lost one after the sign runs once
//   more in the new one, outside the retry-alone budget. The summary says so in one line.
// Options are checked: an unknown one fails with the list (--update-snapshots, --gpu, --software, --verbose / -v, --jobs / -j, -w / --workspace).
// A spec may set timeout (ms, default 120000); one stuck spec fails with "timed out" instead of stalling the suite. Every item has a deadline: a page
//   item gets 3 more minutes for opening and closing its page, a tools test 10 minutes (`export const timeout` in its file sets another), a pack test 15.
// Page helpers every spec can use inside ev(): __t.warns(fn) → { value, warns } (console.warn lines during fn, sync or async, ops-guard
//   reminders about test setup left out), __t.frames(n), __t.until(cond, ms), __t.interact(at, opts, engine?) (a world record with the interact part, for specs).
process.env.THREEDOG_TEST = '1';
import { readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { packTest } from './pack-test.mjs';
import { item, result, startJson } from './lib/result.mjs';
import { waitEngine } from './wait-engine.mjs';
import { scenarioSpecs } from './scenario.mjs';
import { expectationSpecs } from './expect/spec.mjs';
import { launchBrowser, SOFTWARE_RENDERER, forcedRender, newGamePage, buildAndPreview, withTimeout, collect, specContext, installTestHelpers } from './browser.mjs';
import { cpus } from 'node:os';
import { nearest } from './lib/text.mjs';
import { workspaceSpecs, toolTests as findToolTests, noDuplicateNames, timingVerdict } from './lib/specs.mjs';
import { intOption } from './lib/cli-args.mjs';
import { audioEnvLine } from './lib/audio-env.mjs';
import { ENGINE, TOOLS, ROOT, MODE, rel, posix, cli, engineMismatch } from './paths.mjs';
import { nativeCommands, nativeProject } from './project.mjs';

const SPEC_TIMEOUT = 120000;
/** On top of a spec's own timeout: page open (60 s), engine start (60 s) and the end-of-item reads and close, which a hung GPU page can stall */
const PAGE_MARGIN = 180000;
/** Deadlines of the items that have no spec timeout: a tools test (its file may export timeout) and a game's pack test. A hung tool build once
 *  stalled a whole run at its last items with no output */
const TOOL_TIMEOUT = 600000, PACK_TIMEOUT = 900000;
/** Words a page prints when its GPU device or context is gone (Dawn's DXGI reason, three's "Device Lost", WebGL's CONTEXT_LOST_WEBGL) */
const LOST_SIGN = /DXGI_ERROR|DEVICE_HUNG|DEVICE_REMOVED|device (?:was |is )?lost|context (?:was )?lost|CONTEXT_LOST/i;
/** New GPU browsers per run, at most: a GPU that hangs again and again is a real break, not something a relaunch hides */
const RELAUNCH_LIMIT = 3;
const tSuite = Date.now();
// ops guard reminders (gameplay state written outside fixed steps and ops), unique per tested game: game dir -> (first line -> test name).
// Listed in <game>/.threedog/ops-guard.log, the folder the game's author works in
const guardSeen = new Map();

/** Page-side test helpers (installed before any page script runs) */
function pageHelpers(waits) {
  const GUARD = /outside a fixed step or an op/;
  window.__t = {
    async warns(fn) {
      const warns = [], orig = console.warn;
      console.warn = (...a) => { const m = a.map(String).join(' '); if (!GUARD.test(m)) warns.push(m); };
      try { return { value: await fn(), warns }; } finally { console.warn = orig; }
    },
    /**
     * A world record that carries the interact part, for specs that only need "something to press E at": one kind per call (the functions are the kind's), the plain settings on
     * the record. at: [x, y, z] / { x, y, z } / an object with .position. opts: id, label, enabled, onUse, radius (Infinity = 'any'), hold, approach, once, action, height.
     * Returns the world handle; remove() also takes the kind back.
     */
    interact(at, { id, label, enabled, onUse, radius, hold, approach, once, action, height } = {}, e = window.engine) {
      const rid = id ?? `ti-${++window.__t.seq}`, kind = `ti-${rid}`;
      const def = e.world.define(kind, { parts: { interact: { label, enabled, onUse } } });
      const data = Object.fromEntries(Object.entries({ radius: radius === Infinity ? 'any' : radius, hold, approach, once, action, height }).filter(([, v]) => v !== undefined));
      const h = e.ops.allow(() => e.world.add({ id: rid, kind, position: at.position ?? at, interact: data }));
      return { ...h, remove: () => { e.ops.allow(() => h.remove()); def.remove(); } };
    },
    seq: 0,
    ...waits,
    /** The facts printed under a failed spec: who holds the input, the open dialogue, what the player tried and the engine refused */
    state() {
      const e = window.engine, out = [];
      if (!e?.describe) return out;
      const ui = e.describe().ui, dl = ui?.dialogue;
      if (ui?.inputLocked) out.push(`game input locked by ${e.input.holders.filter(h => !h.pass).map(h => h.context).join(', ')}`);
      if (dl) out.push(`dialogue open, ${dl.speaker}: "${dl.text.slice(0, 50)}"${dl.typing ? ' (still typing)' : ''}; it advances with ${dl.advance}`);
      const refused = e.ops.recent().filter(r => !r.ok && r.source === 'player').slice(-3);
      if (refused.length) out.push(`refused presses: ${refused.map(r => `${r.name} ${r.code}${r.args?.by ? ` by ${r.args.by}` : ''}${r.count > 1 ? ` x${r.count}` : ''}`).join(', ')}`);
      return out;
    },
  };
}

// Which workspaces to test: -w > the workspace of the current directory > all
// named: -w was given or the current folder chose the workspace; only a run over everything adds the tools' own tests (counting the targets
// against workspaces() could not tell `test -w engine` from a full run in a repo without games)
const { dirs: selected, named, opt, rest: only } = cli(process.argv.slice(2), { workspace: 'targets', positional: true,
  flags: ['update-snapshots', 'gpu', 'software', 'verbose', 'json'], values: ['jobs'], short: { j: 'jobs', v: 'verbose' }, conflicts: [['gpu', 'software', 'they pick opposite renderers']] });
// --json: a failed check is one item (code 'test', message "<item name>: <check> → <detail>"); the result is written at exit, so the early exits report too
const jsonItems = [];
let totals = '';
/** --json: a failure before any check ran is one item with its message (it used to reach stderr only, leaving items: []) */
const noteFail = message => { if (opt.json) jsonItems.push(item({ code: 'test', message })); };
if (opt.json) startJson(code => result(jsonItems, totals || (code ? 'test run failed before any check ran' : 'no checks ran'), code === 0));
// Filter before Web dependency checks, spec imports and the production build plan.
const targets = [], native = [];
for (const dir of selected) (nativeProject(dir) ? native : targets).push(dir);
if (native.length && !targets.length) {
  const message = `threedog test runs Web projects. For Native checks in ${rel(native[0]) || native[0]}, run ${nativeCommands(native[0]).schema}verify`;
  noteFail(message); console.error('✗ ' + message); process.exit(1);
}
if (native.length) {
  const message = `Web tests skipped Native projects: ${native.map(rel).join(', ')}`;
  console.warn(message);
  if (opt.json) jsonItems.push(item({ level: 'warn', code: 'test-skipped', message }));
}
if (!targets.length) { noteFail(`no workspace to test under ${ROOT}`); console.error(`✗ no workspace to test under ${ROOT} (a game needs package.json and main.js)`); process.exit(1); }
// The engine the games import must be the one this checkout reads: in a worktree without its own node_modules the build would test another copy
const mismatch = engineMismatch();
if (mismatch) { noteFail(mismatch); console.error('✗ ' + mismatch); process.exit(1); }
// --update-snapshots: tests that use expectDescribe (describe-snapshot.mjs) write their baselines instead of comparing
if (opt['update-snapshots']) process.env.THREEDOG_UPDATE_SNAPSHOTS = '1';

// --jobs N / -j N (or THREEDOG_JOBS): test pages open at the same time. Default: half the cores, 1 to 6. 1 = one page at a time.
//   Snapshot writing is always serial (one baseline file at a time). Without --jobs, at most 2 software-rendered pages run at once:
//   SwiftShader spreads one page over every core, so more of them side by side only slow each other (and the machine) down.
let jobs = Math.max(1, Math.min(6, Math.floor(cpus().length / 2)));
const jobsGiven = opt.jobs !== undefined || !!process.env.THREEDOG_JOBS;
try { jobs = intOption({ jobs: opt.jobs ?? process.env.THREEDOG_JOBS }, 'jobs') ?? jobs; } catch (e) { console.error(`✗ ${e.message} (1 = one page at a time)`); process.exit(1); }
if (opt['update-snapshots']) jobs = 1;
const verbose = !!opt.verbose;
// Name filters ignore case (`hlod` finds "HLOD ...") and match at a word start: "how" picked "show" and "showcase" too, 43 pages for one tools test.
// A word starts where no letter or digit comes before it, so a Chinese filter still finds its words inside a Chinese name
const startsWord = (name, word) => { const n = name.toLowerCase(), w = word.toLowerCase(); for (let i = n.indexOf(w); i >= 0; i = n.indexOf(w, i + 1)) if (!i || !/[a-z0-9]/i.test(n[i - 1])) return true; return false; };
const nameHas = name => only.some(o => startsWord(name, o));
const match = name => !only.length || nameHas(name);

/** Smoke test when a game has no specs: one item per page */
const smokeSpecs = dir => readdirSync(dir).filter(f => f.endsWith('.html')).sort().map(f => ({
  name: `smoke: ${basename(dir)} ${f === 'index.html' ? '/' : '/' + f}`,
  url: f === 'index.html' ? '/' : '/' + f,
  async run({ check, ev, frames }) {
    check('engine started, URL parameters applied, modules installed', await ev(() => !!window.engine.dev.state.applied && window.engine._tools.modules.size > 0));
    await frames(2);   // the running frames, where a module's own key check fires (it then counts under "no console errors" too)
    // a console warning is not a failure here, and a page that loads proves nothing about keys: without this a game whose E does nothing passed
    const unbound = await ev(() => window.engine.describe().input.unbound);
    check('every action a module needs has a key', !unbound.length, `no key for ${unbound.join(', ')}. Add to createEngine({ bindings }) the matching presets.bindings.* map, or bindings: { ${unbound[0]}: ['KeyX'] }`);
  },
}));
/** A workspace's items: its tests/specs/*.mjs (lib/specs.mjs; none: the smoke test), then its scenarios (tests/scenarios/*.json, scenario.mjs) */
const loadProblems = new Set();   // spec files that could not be loaded (a Set: the engine's list is read twice); printed after the plan, they fail the round
async function specsOf(dir) {
  const found = [];
  const own = (await workspaceSpecs(dir, found)).map(x => x.spec);
  for (const p of found) loadProblems.add(p);
  const all = [...(own.length ? own : smokeSpecs(dir)), ...scenarioSpecs(dir), ...expectationSpecs(dir)];
  // A repeated name means one filter picks two items and the results cannot be told apart. Stop here, before any browser.
  noDuplicateNames(all, () => 'tests/specs or tests/scenarios', `${rel(dir) || basename(dir)}: test item`);
  return all;
}

let pass = 0, fail = 0, ran = 0;
/** Parallel failures retried alone per run, at most (see runSpecs); parallelFails counts them, retriesSkipped the ones past the limit */
const RETRY_LIMIT = 5;
let parallelFails = 0, retriesSkipped = 0, loadRetries = 0;
/** What a red item failed on, which decides its retry and its tag in the summary:
 *    load    the page or the engine never got ready (no window.engine, never applied, the spec ran out of time): a busy machine does that, so it is
 *            always retried alone, outside RETRY_LIMIT (a full run under -j6 had 10 of them, all passing alone, behind 5 slots spent on real failures)
 *    timing  an item that runs alone (serial) and judges a measured time: other programs on the machine slow it, so it gets one more run after a cool-down
 *    logic   anything else: retried alone within RETRY_LIMIT (beside other pages only) */
const LOAD_FAIL = /timed out waiting for the engine|no window\.engine|spec timed out|page\.goto: Timeout|Navigation timeout/i;
const failKind = (results, spec) => !results.some(r => !r.ok) ? null
  : results.some(r => !r.ok && LOAD_FAIL.test(`${r.label} ${r.detail ?? ''}`)) ? 'load'
  : spec?.serial && timingVerdict(String(spec.run)) ? 'timing' : 'logic';
/** Load retries per run, at most: past it so many pages failed to load that the build or the engine is broken, not the machine busy */
const loadRetryLimit = () => Math.max(10, Math.ceil(expected * 0.05));
/** The pause before a timing item's second run: lets the GPU and CPU settle after the pages before it */
const COOL_DOWN_MS = 5000;
const failKinds = new Map();   // failed item -> load / timing / logic, for the summary
const retried = new Map(), notRun = [];   // item -> how it failed before it passed on a retry
const seenNames = [];
/** Items expected this run (for the progress line); set once the plan is made */
let expected = 0;
const failedItems = [];
const tty = !!process.stdout.isTTY && !opt.json;
let progressShown = false;
/** Progress: on a terminal one line rewritten in place, otherwise a line every 50 items (logs stay short) */
function progress() {
  if (verbose || !expected) return;
  const text = `   ${ran}/${expected} items done, ${failedItems.length} failed`;
  if (tty) { process.stdout.write(`\r${text}`); progressShown = true; } else if (ran % 50 === 0 && ran < expected) { console.log(text); lastLine = Date.now(); }
}
// Off a terminal (an agent's pipe) the line comes every 50 items only: a run of 40 items, a build or one long GPU item printed nothing for many minutes and
// read as hung. A heartbeat line each minute without one says the run is alive and how far it is
let lastLine = Date.now();
if (!tty && !verbose) setInterval(() => { if (expected && Date.now() - lastLine >= 60000) { console.log(`   ${ran}/${expected} items done, ${failedItems.length} failed (${((Date.now() - tSuite) / 1000).toFixed(0)} s, still running)`); lastLine = Date.now(); } }, 10000).unref();
/** Before printing anything else on a terminal: end the progress line so the text does not land on it */
const endProgress = () => { if (progressShown) { process.stdout.write('\n'); progressShown = false; } };
/** Add one item's results to the totals and print them: every check with --verbose, otherwise only a failed item and its failed checks */
function report(name, results, t0, extra = '', state = [], kind = failKind(results, null)) {
  const bad = results.filter(r => !r.ok);
  // a check labelled 'skipped: why' says nothing was compared (no fast-check, no baseline for this renderer): told apart from a pass
  const skipped = results.filter(r => r.ok && /\bskipped:/i.test(r.label));
  notRun.push(...skipped.map(r => `${name}: ${r.label}`));
  pass += results.length - bad.length - skipped.length; fail += bad.length; ran++;
  if (bad.length) { failedItems.push(name); failKinds.set(name, kind); }
  if (bad.length && state.length) jsonItems.push(item({ level: 'warn', code: 'test-state', message: `${name}: when it ended: ${state.join('; ')}` }));
  for (const r of bad) jsonItems.push(item({ code: 'test', message: `${name}: ${r.label}${r.detail ? ' → ' + r.detail : ''}` }));
  if (verbose || bad.length) {
    endProgress();
    console.log(`\n${bad.length ? '✗' : '✓'} ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s${extra})`);
    for (const r of verbose ? results : bad) console.log(`   ${r.ok ? '✓' : '✗'} ${r.label}${r.detail && !r.ok ? '  → ' + r.detail : ''}`);
    if (!verbose && results.length > bad.length) console.log(`   (${results.length - bad.length} other check(s) passed)`);
    if (bad.length) for (const line of state) console.log(`   when it ended: ${line}`);
  }
  progress();
}
/** An item whose own run() recorded no check tested nothing (an early return, a loop over an empty list): one failed check says so */
const noChecks = (results, check) => { if (!results.length) check('no checks recorded', false, 'run() returned without calling check(): it tested nothing'); };

// Plan first (no browser yet), so a filter that matches nothing fails at once with the closest names
const plan = [];   // [dir, specs to run]
// The tools' own tests (need a dev server and the like, not part of any workspace): every packages/tools/tests/*.mjs, exporting { name,
//   async run({ check, browser }), optIn? }. Only in the monorepo, and not with -w or inside a game directory. optIn: slow tests that run only
//   when named. Found by the runner like the specs; a file without name / run, or a name used twice (also by an engine page spec), is an error.
const toolTests = [];
try {
  for (const dir of targets) { const all = await specsOf(dir); seenNames.push(...all.map(s => s.name)); plan.push([dir, all.filter(s => match(s.name))]); }
  if (MODE === 'monorepo' && !named) {
    const tools = await findToolTests(join(TOOLS, 'tests'));
    for (const { test: t } of tools) {
      seenNames.push(t.name);
      if (match(t.name) && (!t.optIn || nameHas(t.name))) toolTests.push(t);
    }
    // a tools test named like an engine page spec: one name, two items whose results cannot be told apart (each list was only checked on its own)
    const engineSpecs = (await specsOf(ENGINE)).map(s => ({ name: s.name, where: 'packages/engine tests' }));
    noDuplicateNames([...engineSpecs, ...tools.map(({ test, file }) => ({ name: test.name, where: `tools test ${file}` }))], s => s.where, 'engine page spec / tools test');
  }
} catch (e) { noteFail(e.message); console.error(`\n✗ ${e.message}`); process.exit(1); }
// A spec file that did not load is one failed check; the other files still run (the round ends failed, never silently passing)
for (const p of loadProblems) { noteFail(p); console.log(`\n✗ ${p}`); }
fail += loadProblems.size;
const packs = targets.filter(d => d !== ENGINE).map(d => [d, `pack: ${rel(d) || basename(d)}`]);
seenNames.push(...packs.map(p => p[1]));
// Every filter word must find something: a misspelled word next to a good one would otherwise just quietly run less
const unmatched = only.filter(o => !seenNames.some(n => startsWord(n, o)));
expected = plan.reduce((n, [, l]) => n + l.length, 0) + toolTests.length + packs.filter(p => match(p[1])).length;
if (only.length && (unmatched.length || !expected)) {
  const words = unmatched.length ? unmatched : only;
  noteFail(`NOTHING MATCHED: ${words.join(", ")} names no test`);
  console.log(`\n✗✗ NOTHING MATCHED: no test name contains ${words.map(o => `"${o}"`).join(' or ')} (case is ignored). Close: ${words.flatMap(o => nearest(o, seenNames, 3)).map(n => `"${n}"`).join(', ') || '(none)'}`);
  console.log(`\nTotal: ${expected ? `${unmatched.length} filter word(s) matched nothing` : '0 items matched'} — FAILED, nothing was tested (${((Date.now() - tSuite) / 1000).toFixed(1)} s)`);
  process.exit(1);
}

// Two browsers, started on first use. Default: every page on the hardware GPU; --software (or THREEDOG_RENDER=software) puts every page on SwiftShader.
//   A GPU launch that fails or lands on a software renderer falls back to the software browser (launchBrowser prints one line why).
const forced = forcedRender();
let softP = null, gpuP = null, rendererSaid = false;
/** Which GPU browser is current (bumped on a relaunch); generation -> time the device loss was first seen; the probe in flight; first item it showed in */
let gpuGen = 0, probing = null, lostFirst = null, relaunches = 0;
const lostAt = new Map(), lostReruns = new Map();   // item -> 'passed' | 'failed again'
const softBrowser = () => (softP ??= launchBrowser({ softwareOnly: true }));
const gpuBrowser = () => (gpuP ??= launchBrowser({ prefer: 'gpu' }).then(async b => {
  if (b.render.kind === 'gpu') return b;
  if (!softP) softP = Promise.resolve(b);
  else await b.close().catch(() => {});
  return softP;
}));
/** The browser every spec runs in: the GPU one unless --software */
const browserFor = () => (forced === 'software' ? softBrowser() : gpuBrowser());
const toolBrowser = () => forced === 'gpu' ? gpuBrowser() : softBrowser();

/**
 * Whether the GPU browser still draws, asked from a fresh page on the test origin (Chromium blocks 3D per origin after a GPU reset, so about:blank
 * could pass while every test page fails): a live hardware WebGL2 context and, where the browser has WebGPU, an adapter that gives a device. 30 s cap.
 */
async function gpuDraws(browser, base) {
  const page = await browser.newPage();
  try {
    await page.route(base + '/__gpu-probe', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>probe</title>' }));
    await page.goto(base + '/__gpu-probe', { timeout: 30000 });
    return await withTimeout(page.evaluate(async soft => {
      const g = document.createElement('canvas').getContext('webgl2');
      const dbg = g?.getExtension('WEBGL_debug_renderer_info');
      if (!g || g.isContextLost() || new RegExp(soft, 'i').test(dbg ? g.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '')) return false;
      if (!navigator.gpu) return true;
      const device = await (await navigator.gpu.requestAdapter())?.requestDevice();
      device?.destroy();
      return !!device;
    }, SOFTWARE_RENDERER.source), 30000, 'GPU probe');
  } catch { return false; } finally { await page.close().catch(() => {}); }
}
/**
 * A page of GPU browser generation gen showed a sign of a lost device: probe once (one probe at a time); a GPU that no longer draws marks gen lost
 * from the time of the sign and closes that browser (its open pages fail at once instead of running into their timeouts; they are rerun),
 * so the next page launches a new one. Deliberate losses in specs (a hook called by hand) leave the GPU drawing and change nothing.
 */
function suspectLost(gen, name, base) {
  const seen = Date.now();
  if (gen !== gpuGen || lostAt.has(gen) || probing || relaunches >= RELAUNCH_LIMIT) return;
  probing = (async () => {
    if (await gpuDraws(await gpuP, base) || gen !== gpuGen) return;
    lostAt.set(gen, seen); lostFirst ??= name; relaunches++;
    endProgress(); console.log(`\n! GPU device lost (first sign in "${name}"): relaunching the GPU browser${relaunches >= RELAUNCH_LIMIT ? ` (the last of ${RELAUNCH_LIMIT} relaunches this run)` : ''}`);
    const old = gpuP;
    gpuP = null; gpuGen++;
    old.then(b => b.close()).catch(() => {});
  })().catch(() => {}).finally(() => { probing = null; });
}

/** A failed item for an error that escaped a spec's own try (the browser crashed, the page could not open): the scheduler below only handles
 *  fulfilled results, so one rejection used to stop the whole run with no summary and leave the later items and workspaces untested */
const crashed = (name, e, t0 = Date.now()) => ({ name, t0, extra: '',
  results: [{ label: 'run error (outside the test body: browser or page setup)', ok: false, detail: String(e?.message ?? e).split('\n')[0] }] });

/** Run one spec in its own page; returns what report() needs, never rejects. Output is not printed here (specs run in parallel and print in order) */
//   gen: the GPU browser generation it ran in, end: when it ended (device-loss reruns read both)
const runSpec = (spec, dir, server) => {
  const t0 = Date.now(), gen = gpuGen;
  return withTimeout(runSpecPage(spec, dir, server, gen), (spec.timeout ?? SPEC_TIMEOUT) + PAGE_MARGIN, 'item').catch(e => crashed(spec.name, e, t0)).then(d => ({ ...d, gen, end: Date.now() }));
};
async function runSpecPage(spec, dir, server, gen) {
  const errors = [];
  const browser = await (spec.software ? softBrowser() : browserFor());
  // tests assert zh-CN strings; the engine default 'auto' follows this locale
  const page = await newGamePage(browser, { errors, locale: 'zh-CN' });
  // live, not at the end: the pages beside it keep failing (or hanging to their timeouts) until the browser is replaced
  const sign = text => { if (browser.render.kind === 'gpu' && LOST_SIGN.test(text)) suspectLost(gen, spec.name, server.base); };
  page.on('console', m => sign(m.text()));
  page.on('pageerror', e => sign(String(e)));
  page.on('crash', () => sign('page crashed (device lost?)'));
  await installTestHelpers(page, pageHelpers);
  page.on('console', m => {
    if (m.type() !== 'warning' || !m.text().includes('outside a fixed step or an op')) return;
    const k = m.text().split('\n')[0];
    // test scripts setting up state are not game code
    if (k.includes('eval at evaluate')) return;
    const seen = guardSeen.get(dir);
    (seen.get(k) ?? seen.set(k, new Set()).get(k)).add(spec.name);
  });
  const { results, check } = collect();
  const t0 = Date.now();
  let startup = null;
  try {
    // The spec's clock starts once the engine is up: opening the page used to count against it, so a slow start (cold cache, busy machine) failed
    // a spec that was fast. The start has its own 60 s inside waitEngine.
    await page.goto(server.base + spec.url, { waitUntil: 'domcontentloaded', timeout: 60000 });   // not Playwright's 30 s "load": a busy machine passed it before the engine was even asked
    await waitEngine(page, { timeout: 60000, errors });
    startup = await page.evaluate(() => window.engine.dev.startup);
    await withTimeout(spec.run(specContext(page, check)), spec.timeout ?? SPEC_TIMEOUT, 'spec');
  } catch (e) {
    check('run error', false, String(e).split('\n')[0]);
  }
  noChecks(results, check);   // before the console check below, which every page gets
  // spec.expectErrors (regex): errors this test deliberately provokes (such as the error-level test); matches do not count
  const unexpected = spec.expectErrors ? errors.filter(m => !spec.expectErrors.test(m)) : errors;
  check('no console errors', unexpected.length === 0, unexpected.slice(0, 3).join(' | '));
  // what a failed check cannot see: "have 0" alone sent an agent hunting through pickups while an open dialogue held the input
  const failed = results.some(r => !r.ok);
  const state = failed ? await page.evaluate(() => window.__t?.state() ?? []).catch(() => []) : [];
  const audioEnv = failed ? await page.evaluate(audioEnvLine).catch(() => null) : null;   // a headless browser without an audio device fails every sound check
  if (audioEnv) state.push(audioEnv);
  await page.close().catch(() => {});
  // Startup timing: open to playable / start() to playable, slowest modules
  const slow = startup && Object.entries(startup.modules).map(([n, t]) => [n,
    (t.init ?? 0) + (t.ready ?? 0)]).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([n, t]) => `${n} ${t}`).join(', ');
  return { name: spec.name, results, t0, state, extra: startup ? `; startup ${startup.totalMs}/${startup.startMs} ms, slowest ${slow || '-'}` : '' };
}

/** How the lists at the end of the run name an item: two workspaces can hold the same test name */
const itemName = (spec, dir) => `${rel(dir) || basename(dir)} · ${spec.name}`;

/**
 * Run a workspace's specs: up to `jobs` pages at once, results printed in test order (never interleaved).
 *   spec.serial: runs alone (waits for the running ones, nothing starts beside it): timing assertions, files written
 *   A spec that fails while others run beside it is run once more alone: heavy parallel load slows every page, and a timing or timeout failure
 *   caused by that is not a bug. It prints as passed with a note and is listed in the summary; failing again alone is a real failure.
 */
async function runSpecs(list, dir, server) {
  const done = new Array(list.length).fill(null), running = new Set(), retry = [], retryKind = new Map();
  const b = await browserFor();   // launched (or fallen back) before the first page, so the page limit below knows which renderer it is
  if (!rendererSaid) { rendererSaid = true; console.log(`Renderer: ${b.render.kind} (${b.render.renderer ?? 'SwiftShader'})`); }
  guardSeen.set(dir, new Map());
  const cap = b.render.kind === 'software' && !jobsGiven ? Math.min(jobs, 2) : jobs;   // SwiftShader pages are heavy: two at a time unless --jobs says otherwise
  let next = 0;   // next index to print
  const flush = () => { while (next < list.length && done[next]) { const k = next++, d = done[k]; report(d.name, d.results, d.t0, d.extra + (d.note ?? ''), d.state, failKind(d.results, list[k])); } };
  const idle = async () => { while (running.size) await Promise.race(running); };
  /** A failed item that ran in a GPU browser found lost at or before its end runs once more (in the new browser); others come back as they are */
  const afterLoss = async (i, d) => {
    if (probing) await probing;
    const at = lostAt.get(d.gen), key = itemName(list[i], dir);
    if (at === undefined || d.end < at || lostReruns.has(key) || !d.results.some(r => !r.ok)) return d;
    const again = await runSpec(list[i], dir, server);
    const ok = !again.results.some(r => !r.ok);
    lostReruns.set(key, ok ? 'passed' : 'failed again');
    if (ok) again.note = '; the GPU device was lost while it ran, passed on a rerun in a new browser';
    return again;
  };
  const alone = async i => {
    let d = await afterLoss(i, await runSpec(list[i], dir, server));
    if (failKind(d.results, list[i]) === 'timing') {
      await new Promise(res => setTimeout(res, COOL_DOWN_MS));
      const again = await afterLoss(i, await runSpec(list[i], dir, server)), ok = !again.results.some(r => !r.ok);
      again.note = ok ? '; failed on a measured time, passed after a cool-down' : '; failed on a measured time again after a cool-down';
      if (ok) retried.set(itemName(list[i], dir), 'failed on a measured time, passed after a cool-down');
      d = again;
    }
    done[i] = d; flush(); return d;
  };
  const retryAll = async () => {
    for (const r of retry.splice(0)) {
      const d = await afterLoss(r, await runSpec(list[r], dir, server));
      if (!d.results.some(x => !x.ok)) { d.note = '; failed beside other pages, passed on a serial retry'; retried.set(itemName(list[r], dir), `failed beside other pages (${retryKind.get(r)}), passed alone`); }
      done[r] = d;
    }
    flush();
  };
  const start = i => {
    const p = runSpec(list[i], dir, server).then(d => afterLoss(i, d)).then(d => {
      running.delete(p);
      // Many failures in one run mean a real break (a build or an engine bug), not load: past RETRY_LIMIT a failure is kept as it is, so a
      // broken build costs one parallel pass instead of one pass plus every failed page again one at a time
      const kind = jobs > 1 ? failKind(d.results, list[i]) : null;
      if (kind === 'load' && ++loadRetries <= loadRetryLimit()) { retry.push(i); retryKind.set(i, kind); }
      else if (kind && kind !== 'load' && ++parallelFails <= RETRY_LIMIT) { retry.push(i); retryKind.set(i, kind); }
      else { if (kind) { d.note = `; not retried alone (more than ${kind === 'load' ? loadRetryLimit() + ' load' : RETRY_LIMIT} failures this run)`; retriesSkipped++; } done[i] = d; }
      flush();
    });
    running.add(p);
  };
  for (let i = 0; i < list.length; i++) {
    // Retries wait for a serial spec or the end of the workspace: retrying as soon as one failed drained the parallel pipeline each time
    if (list[i].serial) { await idle(); await retryAll(); await alone(i); continue; }
    while (running.size >= cap) await Promise.race(running);
    start(i);
  }
  await idle();
  await retryAll();
}

try {
  const total = plan.reduce((n, [, l]) => n + l.length, 0);
  if (total) console.log(`Running ${total} test pages, up to ${jobs} at a time${forced ? ` (${forced} requested)` : ' (on the GPU; --software draws with SwiftShader)'}${toolTests.length ? `; then ${toolTests.length} tools tests` : ''}${verbose ? '' : ' (only failures are printed; --verbose prints every check)'}`);
  for (const [dir, list] of plan) {
    if (!list.length) continue;
    process.env.THREEDOG_SNAP_DIR = join(dir, 'tests', 'snapshots');   // where this workspace's describe baselines live
    endProgress(); console.log(`\n━━ ${rel(dir) || basename(dir)}: building…`);
    // a workspace that does not build is one failed item; the other workspaces are still tested and the summary still prints
    const t0 = Date.now();
    let server;
    try { server = await buildAndPreview(dir); } catch (e) { const d = crashed(`build: ${rel(dir) || basename(dir)}`, e, t0); report(d.name, d.results, t0); continue; }
    try { await runSpecs(list, dir, server); } finally { await server.close(); }
  }
  for (const { name, run, timeout } of toolTests) {
    const { results, check } = collect(), t0 = Date.now();
    // the tools' own tests keep the software browser (render-paths and pixel tests assume it)
    try { await withTimeout((async () => run({ check, browser: await toolBrowser() }))(), timeout ?? TOOL_TIMEOUT, 'tools test'); } catch (e) { check('run error', false, String(e).split('\n')[0]); }
    noChecks(results, check);
    report(name, results, t0);
  }
  // Works after packaging: each game is built for production once and started from dist only (see pack-test.mjs); the name contains "pack"
  for (const [dir, label] of packs) {
    if (!match(label)) continue;
    endProgress(); console.log(`\n━━ ${rel(dir) || basename(dir)}: production build + serving dist…`);
    const t0 = Date.now();
    const { name, results } = await withTimeout((async () => packTest(dir, await toolBrowser()))(), PACK_TIMEOUT, 'pack test').catch(e => crashed(label, e, t0));
    report(name, results, t0);
  }
} finally {
  const browsers = await Promise.all([softP, gpuP].map(p => p?.catch(() => null)));
  for (const b of new Set(browsers)) await b?.close().catch(() => {});
}

endProgress();
// Written for every tested game on every run, empty when clean: written only on a hit, a clean run left the previous run's list behind as if it were current.
// The first place is printed here, so a single hit needs no file at all
// only the games whose specs ran: a filtered run must not empty the list of a game it skipped
for (const [dir, seen] of guardSeen) {
  const log = join(dir, '.threedog', 'ops-guard.log');
  mkdirSync(join(dir, '.threedog'), { recursive: true });
  writeFileSync(log, [...seen].map(([k, vs]) => `${k}\n${[...vs].map(v => `    in ${v}\n`).join('')}`).join(''));
  if (!seen.size) continue;
  const [k, vs] = seen.entries().next().value, [first] = vs, more = vs.size > 1 ? ` (+${vs.size - 1} more)` : '', shown = posix(relative(process.cwd(), log)) || log;
  console.log(`\nops guard (${rel(dir) || basename(dir)}): ${seen.size} place(s) change gameplay state outside fixed steps and ops:\n   ${k}\n      in ${first}${more}`
    + `\n   ${seen.size > 1 || vs.size > 1 ? 'all of them' : 'listed'} in ${shown}`);
}
if (lostAt.size) {
  const passed = [...lostReruns.values()].filter(v => v === 'passed').length;
  const line = `GPU device lost ${lostAt.size} time(s) (first sign in "${lostFirst}"): the GPU browser was relaunched and ${lostReruns.size} item(s) that failed in the lost one were rerun once, ${passed} passed`;
  jsonItems.push(item({ level: 'warn', code: 'test-device-lost', message: line }));
  console.log('\n' + line);
}
if (retriesSkipped) console.log(`\n${retriesSkipped} failed item(s) were not retried alone: more failed this run than load explains (${RETRY_LIMIT} logic, ${loadRetryLimit()} load)`);
// Named on every run, with or without --verbose: a pass on a retry is a first failure, and one nobody saw hid a real test defect for a long time
for (const [n, why] of retried) jsonItems.push(item({ level: 'warn', code: 'test-retried', message: `${n}: passed on retry (${why})` }));
if (retried.size) console.log(`\n${retried.size} item(s) passed on retry (each failed first: load, or a defect in the test; \`--jobs 1\` runs one at a time, spec.serial: true keeps one alone):\n${[...retried].map(([n, why]) => `   ${n}: ${why}`).join('\n')}`);
for (const n of notRun) jsonItems.push(item({ level: 'warn', code: 'test-skipped', message: n }));
if (notRun.length) console.log(`\n${notRun.length} check(s) did not run, so they are not counted as passed:\n${notRun.map(n => '   ' + n).join('\n')}`);
const took = (Date.now() - tSuite) / 1000;
const time = took >= 90 ? `${(took / 60).toFixed(1)} min` : `${took.toFixed(1)} s`;
// timing reds apart: a measured time over its bound twice, after a cool-down, says the machine or the code is slow, not that a rule broke
const timingReds = failedItems.filter(n => failKinds.get(n) === 'timing');
if (timingReds.length) console.log(`\n${timingReds.length} item(s) failed on a measured time, also after a cool-down (a busy machine or slower code; judged apart from logic):\n${timingReds.map(n => '   ✗ ' + n).join('\n')}`);
if (failedItems.length) console.log(`\n${failedItems.length} item(s) failed (details above; load = never got ready, timing = a measured time, logic = a check):\n${failedItems.map(n => `   ✗ [${failKinds.get(n)}] ${n}`).join('\n')}`);
// Nothing ran at all (every workspace empty, say) is never a pass
if (!ran) { console.log(`\n✗✗ NOTHING RAN — FAILED, nothing was tested (${time})`); process.exit(1); }
totals = `${pass + fail} checks in ${ran} items, ${pass} passed, ${fail} failed${notRun.length ? `, ${notRun.length} not run` : ''} (${time})`;
console.log(`\nTotal: ${totals}`);
process.exit(fail ? 1 : 0);
