// Command execution layer: shared by the dev bridge command line (threedog describe|step|press…) and scenario tests (scenario.mjs).
// It depends on a single driver: { evaluate(src, arg), screenshot(), reload?() }
//   evaluate(src, arg)  run function source src (a string) in the page with arg, returning its JSON result (it may be async)
//   screenshot()        returns a PNG Buffer
//   reload()            optional: reload the page and wait for the engine to be ready (without it, location.reload inside evaluate)
// The dev bridge's driver forwards these three to the dev server; a scenario test implements the same three with Playwright's page.
//
// run(driver, command, args array, { dir }) → { ok, text }. text is English, at most 3 lines, read directly by the AI.
// Functions executed in the page must be self-contained (sent via toString()); the 3rd argument brief is injected by page().
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, extname, isAbsolute, resolve } from 'node:path';
import { ev, evAttached, KEY, TITLE_COVERS } from './pageFns.mjs';
import { readRuntime, trailer } from './runtime.mjs';
import { saveSnapshot, compareSnapshot, changeLine } from '../describe-snapshot.mjs';
import { hintFor } from 'threedog/error-hints';
import { errorsCommand, markReload } from './errorlog.mjs';
import { catalogCommand, offeredEffects } from './catalog.mjs';
import { isStepsScript, stepsReport } from './steps.mjs';
import { waitLoaded } from '../wait-engine.mjs';
import { parseOptions, intOption } from '../lib/cli-args.mjs';
import { drawnBy } from '../lib/page-url.mjs';
const num = (s, name, { allowZero = false } = {}) => {
  const n = String(s).trim() ? Number(s) : NaN;
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) throw new Error(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} number, e.g. threedog ${name === 'seconds' ? 'step 2' : '…'}`);
  return n;
};
/** The first n lines; dropped lines are said, an answer that just stops reads as the whole answer */
const lines = (s, n = 3) => { const l = String(s).split('\n'); return l.length <= n ? l.join('\n') : [...l.slice(0, n), `… ${l.length - n} more line${l.length - n > 1 ? 's' : ''}`].join('\n'); };
const MAX = 500;   // default output cap (characters); add --max N for more
/** The one way output is shortened: JSON cut mid-word looked complete but broken, so every cut names its size and the way to the rest */
const cut = (s, max) => { const t = String(s); return t.length <= max ? t : `${t.slice(0, max)}\n… cut at ${max} of ${t.length} characters (--max ${t.length} shows it all)`; };
const SCENE_ROWS = 6;   // objects threedog inspect scene lists by default (counts and the reasons line still cover all)

/** key=value arguments of op / explain op / skip / state → [[key, value]]; a word without = is an error, not a silent { "": value } */
function opPairs(args, what = 'op arguments', e_g = 'n=2') {
  return args.map(kv => {
    const i = kv.indexOf('=');
    if (i < 1) throw new Error(`${what} are key=value, e.g. ${e_g} (got "${kv}"); in PowerShell quote commas: "position=3,0,-2"`);
    return [kv.slice(0, i), kv.slice(i + 1)];
  });
}

/**
 * Where shot --live writes: a bare name → <dir>/.threedog/shots/<name>.png; a path (absolute, or containing a folder) → that path, relative ones from dir.
 * .png is added only when there is no extension. → { file (absolute), shown (as printed) }
 */
function snapPath(dir, arg) {
  const given = arg || 'snap', withExt = extname(given) ? given : given + '.png';
  if (isAbsolute(given) || /[\\/]/.test(given)) return { file: resolve(dir, withExt), shown: withExt };
  const name = withExt.replace(/[^\w一-龥.-]+/g, '-');
  return { file: join(dir, '.threedog/shots', name), shown: `.threedog/shots/${name}` };
}

/** The options each command reads (lib/cli-args.mjs parseOptions spec); a command not listed takes none, so a typo fails instead of doing nothing */
const SCRIPT = { flags: ['verbose'], values: ['max', 'file', 'wait'], passthrough: true };   // passthrough: an expression may start with a dash (js "-x")
export const OPTIONS = {
  // hint: said after an unknown-option error for the commands whose MCP field name (path, seconds, latest) agents also try as a --flag
  describe: { flags: ['full', 'all'], values: ['max', 'save', 'diff', 'only', 'ignore', 'tolerance'], hint: 'the path is positional, e.g. threedog describe player.position; a baseline is --save name / --diff name' },
  state: { hint: 'state takes key=value, e.g. threedog state time=18:30 weather=rain' },
  step: { hint: 'step takes seconds as a number, e.g. threedog step 2' },
  press: { values: ['for'], hint: 'to hold a key for N seconds: threedog press moveForward --for 1.5' },
  js: SCRIPT,
  shot: { flags: ['live', 'play', 'no-picture', 'help'], values: ['width'], short: { h: 'help' }, hint: 'to scale the returned image use --width N (for offline WxH renders leave out --live: threedog shot --size WxH)' },
  errors: { values: ['since'], hint: 'to see the last N errors: threedog errors latest 3' },
  catalog: { flags: ['full'], values: ['max', 'find'] },
  inspect: { flags: ['hidden', 'full'], values: ['max', 'limit'] },
  explain: { flags: ['full'], values: ['max'] },
};
/** One command's arguments → { rest, opt }, the numbers and lists already converted */
export function options(cmd, args) {
  const { hint, ...spec } = OPTIONS[cmd] ?? {};
  let parsed;
  try { parsed = parseOptions(args, { positional: true, ...spec }); } catch (e) { throw hint && /^unknown option/.test(e.message) ? new Error(`${e.message}: ${hint}`) : e; }
  const { rest, opt } = parsed;
  for (const k of ['max', 'width', 'limit']) if (k in opt) opt[k] = intOption(opt, k);
  for (const k of ['wait', 'tolerance']) if (k in opt) opt[k] = +opt[k];
  if ('tolerance' in opt && !(Number.isFinite(opt.tolerance) && opt.tolerance >= 0)) throw new Error('--tolerance must be a number of 0 or more, e.g. --tolerance 0.5');
  for (const k of ['only', 'ignore']) if (k in opt) opt[k] = opt[k].split(',').filter(Boolean);
  return { rest, opt };
}

const WAIT_S = 120;   // eval: seconds a script may wait on a page that looks stopped before the command gives up (--wait)

/** catalog --find covers the library too: an entry pulled later is something the game can do. An unreadable library is said, never a silent "no hits" */
async function libraryHits(words) {
  if (!words) return null;
  const { listEntries, libraryDir } = await import('../lib.mjs');
  try { return listEntries(libraryDir(), [words]); } catch (e) { return { error: String(e?.message ?? e) }; }
}

/** Why a live screenshot failed: the browser's "Timeout 30000ms" says nothing, so ask the page what it is doing. No answer in time means its main thread is stuck */
async function snapFailed(driver, err) {
  const { raw, runtime } = await readRuntime(driver, 3000), first = String(err?.message ?? err).split('\n')[0];
  return `shot --live failed: ${first}\nThe page: ${raw ? trailer(runtime) : 'did not answer within 3 s, so its main thread is busy: a long loop in game code, or shaders compiling on the software renderer. threedog status and threedog errors may still say what it was doing; threedog reload starts it again.'}`;
}

/** What loading waits for, as `threedog status` adds it when something is pending or failed: line 1 status, line 2 the failures, line 3 the hint for the first failure */
export function loadingText({ view: v, ready }) {
  const c = v.counts, head = v.done
    ? `${v.ok ? '✓' : '✗'} Loading finished${ready ? '' : ' (start() not finished)'}, ${c.done - v.warnings.length}/${c.total} ok${v.warnings.length ? `, ${v.warnings.length} partial (missing files)` : ''}${c.failed ? `, ${c.failed} failed` : ''}`
    : `… ${v.blocked ? 'BLOCKED, ' : ''}waiting: ${v.waiting} (${c.pending} pending, ${c.done}/${c.total} done)`;
  const fail = v.failed.map(f => `${f.critical ? '✗ critical' : '! fell back'} ${f.kind} "${f.name}" ${f.error.url ?? ''} ${f.error.message}`
    + (f.fallback ? ` -> ${f.fallback}` : ''));
  const warn = v.warnings.map(w => `! "${w.name}" missing ${w.missing.join(', ')}`);
  const h = v.failed.length ? hintFor(v.blocked ? '[asset-critical]' : '[asset-load]') : v.warnings.length
    ? hintFor('[asset-missing-ref]') : null;
  const lines3 = [head, [...fail, ...warn].join(' · ').slice(0, 300), h && `-> Possible cause: ${h.cause.slice(0, 160)} Read: ${h.docs.join(', ')}`];
  return { ok: v.ok && !v.blocked, text: lines3.filter(Boolean).join('\n') };
}

/** status --task <name>: one loading task in detail (manifest asset, module or track() name) */
export async function loadingTask(driver, name, max = MAX) {
  const { task } = await evAttached(driver, 'loading', { name });
  if (!task) throw new Error(`No loading task named "${name}"; `
    + 'threedog status lists pending and failed ones while loading (manifest asset names, module names, track() names)');
  return { ok: task.phase !== 'failed', text: cut(JSON.stringify(task, null, 1), max) };
}

/** Run one command. On failure throws an Error (message is English, for the AI to read) */
export async function run(driver, cmd, args = [], { dir = process.cwd() } = {}) {
  const { rest, opt } = options(cmd, args), max = opt.max || MAX;
  switch (cmd) {
    case 'describe': {
      if (opt.save !== undefined || opt.diff !== undefined) {
        // a baseline of the gameplay part of describe(): --save name stores it, --diff name lists what changed since (tests: describe-snapshot.mjs)
        const mode = opt.save !== undefined ? 'save' : 'diff', name = opt.save ?? opt.diff, snapDir = join(dir, 'tests', 'snapshots');
        if (opt.save !== undefined && opt.diff !== undefined) throw new Error('describe takes --save name or --diff name, not both');
        if (!name || name === true || rest.length || opt.full || opt.all) throw new Error('Usage: threedog describe --save|--diff name [--only a,b] [--ignore x.y] [--tolerance 0.5], e.g. describe --save market-noon --only player,quests');
        const d = await ev(driver, 'raw', {}), o = { only: opt.only, ignore: opt.ignore, tolerance: opt.tolerance };
        if (mode === 'save') { saveSnapshot(snapDir, name, d, o); return { ok: true, text: `✓ Baseline saved: tests/snapshots/${name}.describe.json` }; }
        const r = compareSnapshot(snapDir, name, d, o);
        return { ok: r.ok, text: r.ok ? `✓ describe "${name}" matches the baseline (${r.values} values compared)` : '✗ ' + r.text };
      }
      if (opt.only || opt.ignore || 'tolerance' in opt) throw new Error('--only, --ignore and --tolerance go with --save / --diff');
      const res = await ev(driver, 'describe', { full: opt.full, all: opt.all, path: rest[0], withRuntime: true });
      const text = typeof res === 'string' ? res : res.text, runtime = typeof res === 'object' ? res?.runtime : undefined;
      if (opt.full || opt.all) return { ok: true, text: cut(text, opt.max || (opt.all ? 8000 : 4000)), runtime };
      if (rest[0]) {
        let data = null;
        try { data = JSON.parse(text); } catch { data = null; }
        return { ok: true, text: cut(text, max), data, runtime };
      }
      return { ok: true, text: lines(text), runtime };
    }
    case 'step': {
      const seconds = num(rest[0] ?? 1, 'seconds'), r = await ev(driver, 'step', { seconds });
      const ch = r.before && r.after ? changeLine(r.before, r.after) : null;
      const changed = ch && ch !== 'Changed: nothing describe() shows' ? ch : null;
      const body = lines(r.text, 3) + (changed ? '\n' + changed : '');
      const data = { moved: r.moved, short: !!r.short, state: r.state, ...(changed ? { changed } : {}) };
      // the verdict is the seconds that passed, not the seconds asked for
      return r.short ? { ok: false, text: `✗ Stepped ${r.moved} of ${seconds} s: ${r.why} · ` + body, data, runtime: r.runtime }
        : { ok: true, text: `✓ Stepped ${seconds} s · ` + body, data, runtime: r.runtime };
    }
    case 'skip': {
      // same key=value shape as op: skip to=06:00 | skip seconds=600 (fade= and save= pass through to engine.time.skip)
      const o = Object.fromEntries(opPairs(rest)), opts = {}, usage = 'Usage: threedog skip to=06:00 or skip seconds=600 (optional fade=0.6 save=auto)';
      if ((o.to === undefined) === (o.seconds === undefined)) throw new Error(usage);
      for (const k of Object.keys(o)) if (!['to', 'seconds', 'fade', 'save'].includes(k)) throw new Error(`Unknown skip argument "${k}". ` + usage);
      if (o.to !== undefined) opts.to = o.to; else opts.seconds = num(o.seconds, 'seconds');
      if (o.fade !== undefined) opts.fade = num(o.fade, 'fade', { allowZero: true });
      if (o.save !== undefined) opts.save = o.save;
      const res = await ev(driver, 'skip', { opts, desc: o.to !== undefined ? 'to ' + o.to : o.seconds + ' s', withRuntime: true });
      const text = typeof res === 'string' ? res : res.text, runtime = typeof res === 'object' ? res?.runtime : undefined;
      return { ok: true, text: '✓ ' + lines(text, 3), runtime };
    }
    case 'press': {
      if (!rest[0]) throw new Error('Usage: threedog press action-or-key [--for seconds], e.g. threedog press interact; threedog press moveForward --for 1.5 walks');
      const seconds = opt.for !== undefined ? num(opt.for, '--for seconds') : 0.1;
      const r = await ev(driver, 'pressStep', { key: rest[0], seconds, valid: KEY.source });
      r.text = lines(r.text, 3) + (r.before && r.after ? '\n' + changeLine(r.before, r.after) : '');
      // a press on a frozen page is normal when the open context handles it (a title's Start, a dialogue choice); when input is blocked by another context it did nothing and is reported as blocked
      const held = opt.for !== undefined && r.short, blocked = !!r.blocked?.length;
      if (r.stopped || held) return { ok: false, text: `✗ ${held ? `Only ${r.moved} of ${seconds} s passed: ${r.why} · ` : ''}` + r.text, runtime: r.runtime };
      if (blocked) return { ok: false, kind: 'blocked', blocked: r.blocked, text: '✗ ' + r.text, runtime: r.runtime };
      return { ok: true, blocked: r.blocked, text: '✓ ' + r.text, runtime: r.runtime };
    }
    case 'state': {
      const stray = rest.find(kv => !kv.includes('='));
      if (stray && /^-?[\d.]+$/.test(stray)) throw new Error(`"${stray}" is a stray number: in PowerShell a comma splits the argument, `
        + 'so quote coordinates, e.g. "pos=1,-8"');
      const params = Object.fromEntries(opPairs(rest, 'state arguments', 'time=18:30'));
      if (params.pos !== undefined && !/^-?[\d.]+,-?[\d.]+$/.test(params.pos)) throw new Error(`pos must be two numbers x,z (got "${params.pos}"). `
        + 'In PowerShell quote the comma: threedog state "pos=1,-8"');
      if (!Object.keys(params).length) throw new Error('Usage: threedog state time=18:30 weather=rain pos=40,-20 (also wait= cutscene=skip state=name fresh=1)');
      const r = await ev(driver, 'state', { params });
      if (!r.refused.length) return { ok: true, text: '✓ Set · ' + lines(r.text, 3), runtime: r.runtime };
      const took = Object.keys(params).filter(k => !r.refused.some(x => x.key === k));
      return { ok: false, text: `✗ Not applied: ${r.refused.map(x => `${x.key}=${x.value} (${x.reason})`).join('; ')}${took.length ? `. Applied: ${took.join(', ')}` : ''}\n` + lines(r.text, 2), runtime: r.runtime };
    }
    case 'js': {
      // --file: keep the script in a file, avoiding PowerShell / Bash quoting and multi-line problems
      if (opt.file && !existsSync(opt.file)) throw new Error(`Script file not found: "${opt.file}"`);
      const dd = rest.indexOf('--'), codeParts = dd < 0 ? rest : [...rest.slice(0, dd), ...rest.slice(dd + 1)];
      const expr = opt.file ? readFileSync(opt.file, 'utf8') : codeParts.join(' ');
      if (!expr.trim()) throw new Error('Usage: threedog js "engine.calendar.timeOfDay" or threedog js --file script.js');
      // a script with assert( / expect( is a checks script: one call, short report, ok false (exit 1) on any failure (steps.mjs)
      const wait = opt.wait ?? WAIT_S;
      if (!(wait > 0)) throw new Error('--wait takes seconds above 0, e.g. js --wait 300 "await longJob()"');
      if (isStepsScript(expr)) return stepsReport(await ev(driver, 'steps', { src: expr, wait }), opt.verbose);
      // no checks: prints the return value as before (same globals; log lines come first)
      const r = await ev(driver, 'steps', { src: expr, plain: true, wait }), logs = r.logs.map(l => '· ' + l);
      // a script that threw keeps its log lines: they are what says how far it got
      if (r.threw) return { ok: false, kind: 'command-error', text: [...logs, '✗ ' + r.threw].join('\n') };
      return { ok: true, text: [...logs, '✓ ' + cut(r.text, max)].join('\n') };
    }
    case 'shot': {
      const usage = 'Usage: threedog shot --live [name | path] [--play] [--width N] [--no-picture]. A bare name saves .threedog/shots/<name>.png; a path (absolute, or with a folder) '
        + 'is used as given; .png is added only when it has no extension. --width N scales the returned image, the file stays full size. '
        + 'The picture check (as in threedog shot) runs on the page after the picture; --no-picture skips it. '
        + '--play first leaves the title screen the way its Start does, as in threedog shot --play';
      if (opt.help) return { ok: true, text: usage };
      if (!opt.live) throw new Error('shot through the bridge is shot --live [name]: threedog shot without --live builds the game and renders it headless (shot.mjs)');
      const noPicture = opt['no-picture'], play = opt.play;
      if (rest.length > 1) throw new Error(`shot --live takes one name or path (got ${rest.length}: ${rest.join(' ')}). ` + usage);
      const out = snapPath(dir, rest[0]);
      if (play) await ev(driver, 'play', {});
      // like threedog shot: never capture a half-built world (waitLoaded, through the page's evaluate) or the loading screen mid-fade
      await waitLoaded({ evaluate: (fn, arg) => driver.evaluate(String(fn), arg) });
      await ev(driver, 'settled', {});
      const png = await driver.screenshot().catch(async e => { throw new Error(await snapFailed(driver, e)); });
      mkdirSync(dirname(out.file), { recursive: true });
      writeFileSync(out.file, png);
      // the same lines as under a threedog shot (pageFns PICTURE): what bears on the picture, the rest via threedog describe
      const brief = await ev(driver, 'picture', {});
      // --width N: the file keeps the full size (picture compare reads it); the picture returned to the caller (MCP image) is scaled down to N px wide
      let image = png;
      if (opt.width) {
        const b64 = await driver.evaluate(`async ([src, w]) => { if (typeof Image === 'undefined' || typeof document === 'undefined') return null;
          const i = new Image(); i.src = 'data:image/png;base64,' + src; await i.decode();
          if (i.naturalWidth <= w) return null; const c = document.createElement('canvas'); c.width = w; c.height = Math.max(1, Math.round(i.naturalHeight * w / i.naturalWidth));
          const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(i, 0, 0, c.width, c.height); return c.toDataURL('image/png').split(',')[1]; }`,
        [png.toString('base64'), opt.width]).catch(() => null);
        if (b64) image = Buffer.from(b64, 'base64');
        else if (driver.screenshot) {
          const scaled = await driver.screenshot({ width: opt.width, cached: true }).catch(() => null);
          if (scaled && scaled.length > 0 && scaled.length < png.length) image = scaled;
        }
      }
      // the picture check on this same live page: a picture taken through the bridge must not skip what `threedog shot` reports (glare with its
      // source, shadows, noon / midnight). The probe renders and restores within one call, so the running game is left as it was
      let picture = '';
      if (!noPicture) {
        const { pagePicture, formatPicture } = await import('../picture/check.mjs');   // lazy: it pulls in the picture reader, which other commands never need
        const lk = await pagePicture((src, arg) => driver.evaluate(src, arg), { dir }).catch(e => ({ error: String(e?.message ?? e) }));
        picture = '\n' + (lk.error ? `Picture: skipped (${lk.error})` : formatPicture(lk.numbers, lk.probe, lk.hints).join('\n'));
      }
      const covered = !play && await ev(driver, 'title', {}) ? '\n  ' + TITLE_COVERS : '';
      return { ok: true, image, text: `✓ Screenshot ${out.shown} (${(png.length / 1024).toFixed(0)} KB, drawn by ${drawnBy(await ev(driver, 'backend', {}))})${image !== png ? `, image shown ${opt.width} px wide` : ''}${covered}\n` + brief + picture };
    }
    case 'errors': return errorsCommand(dir, rest, opt);
    case 'reload':
      markReload(dir);
      if (driver.reload) await driver.reload(); else await driver.evaluate('() => { setTimeout(() => location.reload(), 0); return 1; }');
      return { ok: true, text: '✓ Page reloaded' };
    case 'resume':
      return { ok: true, text: '✓ ' + await ev(driver, 'resume', {}) };
    case 'catalog': return catalogCommand(await ev(driver, 'catalog', { id: rest[0], find: opt.find, offered: /^(capability:)?picture$/.test(rest[0] ?? '') ? await offeredEffects(dir) : undefined }),
      rest[0], opt, dir, await libraryHits(opt.find));
    case 'op': {
      // no name: what can be done now, each offer checked with can() (what the old `ops` command printed)
      if (!rest[0]) return { ok: true, text: lines(await ev(driver, 'ops', {}), 3) };
      const r = await ev(driver, 'opStep', { name: rest[0], pairs: opPairs(rest.slice(1)) });
      return { ok: r.ok, text: lines(r.text, 3) + (r.ok && r.before && r.after ? '\n' + changeLine(r.before, r.after) : ''), runtime: r.runtime };
    }
    case 'inspect': {
      // inspect scene = the mesh exists but is not drawn; inspect seen <target> = picture facts of one object; inspect pixel x,y = what is at a screen pixel; inspect materials | perf | an actor id | x,z = the rest
      if (rest[0] === 'scene') {
        const limit = opt.limit;
        // answer first: the counts, the reasons line and the first few undrawn objects (the surprising ones sort before plain culling).
        // Why: listing 40 objects with their materials was ~15 KB of text and ~45 KB of MCP data on the world example, for one bug
        const r = await ev(driver, 'scene', { hidden: !!opt.hidden, limit: limit ?? (opt.full ? undefined : SCENE_ROWS) });
        const more = limit || opt.full ? '' : `\nMore: threedog inspect scene --limit N (or --full for 40), --hidden for undrawn only, threedog explain thing <name> for one object`;
        return { ok: r.ok, text: r.text + more, data: r.data };
      }
      if (rest[0] === 'seen') {
        if (!rest[1]) throw new Error('Usage: threedog inspect seen <target> (an object name or thing id): drawn, in view, screen share, visible share, lights, shadow, each with its reason');
        const r = await ev(driver, 'seen', { target: rest[1] });
        return { ok: r.ok, text: r.text + `\nKeep one: threedog expect seen.${rest[1]}.visible --min 0.5 --why "<reason>"`, data: r.data };
      }
      if (rest[0] === 'gi') {
        const r = await ev(driver, 'gi', {});
        return { ok: r.ok, text: r.text, data: r.data };
      }
      if (rest[0] === 'pixel') {
        const m = /^(-?[\d.]+),(-?[\d.]+)$/.exec(rest[1] ?? '');
        if (!m) throw new Error('Usage: threedog inspect pixel x,y (screen pixels from the canvas top-left), e.g. threedog inspect pixel 480,270 (in PowerShell quote it: ' +
          '"480,270")');
        const r = await ev(driver, 'pick', { x: Number(m[1]), y: Number(m[2]) });
        return { ok: r.ok, text: lines(r.text, 3), data: r.thing ?? null };
      }
      if (opt.hidden || opt.full || opt.limit !== undefined) throw new Error('--hidden, --full and --limit go with inspect scene');
      const at = rest[0] && /^-?[\d.]+,-?[\d.]+$/.test(rest[0]) ? rest[0].split(',').map(Number) : rest[0];
      const text = await ev(driver, 'inspect', { at });
      // ✗ means a problem only in these two reports: around the player it marks an op that cannot run now, which is the answer asked for
      if (at !== 'materials' && at !== 'perf') return { ok: true, text: cut(lines(text, 3), max) };
      return { ok: !/^✗/m.test(text), text: cut(text, opt.max || 2000) };
    }
    case 'explain': {
      if (!rest[1]) throw new Error('Usage: threedog explain op shop.buy key=value … / threedog explain quest first-light / threedog explain value fog.far / threedog explain thing chest-home / threedog explain module quests');
      const r = rest[0] === 'op' ? await ev(driver, 'op', { name: rest[1], explain: true, pairs: opPairs(rest.slice(2)) })
        : await ev(driver, 'explain', { key: rest[0], value: rest[1] });
      // --full adds the detail (an op's last attempt, a value's history, a thing's whole JSON, which averages ~1.2 KB)
      const cap = opt.max || (opt.full ? 2500 : MAX);
      return { ok: r.ok, data: r.detail ?? null, text: (r.ok ? '✓ ' : '✗ ') + lines(r.text, 3) + (opt.full && r.detail ? '\n' + cut(typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail, null, 1), cap) : '') };
    }
  }
}
