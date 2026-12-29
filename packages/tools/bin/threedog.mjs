#!/usr/bin/env node
// The threedog command line. The `threedog` bin belongs to the threedog package (engine bin/threedog.mjs), which runs this file; the root npm scripts and each game's package.json scripts forward here.
// Works in this monorepo and in a game installed from npm (paths.mjs project(): MODE 'monorepo' or 'game'). Usage text is built from the tables below.
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ROOT, TOOLS, MODE, command, browserTargetProblem, findWorkspace, workspaces, rel, ENGINE, ownViteConfig, VITE_DEFAULT_CONFIG } from '../paths.mjs';
import { nativeCommands } from '../project.mjs';
import { parseOptions, pagePath, isEntry } from '../lib/cli-args.mjs';
import { nodeProblem, pathProblem, NODE_FIX } from '../lib/node-version.mjs';
import { COMMANDS, EXTRA } from '../threedog/command-table.mjs';
import { reapOrphanBrowsers } from '../lib/reap.mjs';
import { runNativeDev, resolveNativeTarget, isNativeInvocation, runNativeCli, runNativePack, nativeShotHelp, nativeTargetArg, runNativeShotCli } from '../lib/native-runner.mjs';

/** Commands that run one script of this package (with the remaining arguments) */
export const SCRIPTS = { test: 'run.mjs', check: 'check.mjs', shot: 'shot.mjs', perf: 'perf.mjs', bake: 'bake.mjs', assets: 'assets.mjs',
  doctor: 'doctor.mjs', init: 'init.mjs', picture: 'picture.mjs', content: 'content-ids.mjs', expect: 'expect.mjs', gallery: 'gallery.mjs', hub: 'hub.mjs', how: 'how-answer.mjs', relay: 'net-relay.mjs', lib: 'lib.mjs', mcp: 'threedog/mcp.mjs', 'api-count': 'api-count.mjs' };
/** Dev bridge commands: drive the page running under `npm run dev` (recipes/28-dev-tools.md). shot is both: `shot --live` is the bridge's, plain `shot` renders the game headless (isBridge) */
export const BRIDGE = [...Object.keys(COMMANDS), ...Object.keys(EXTRA).filter(c => !c.startsWith('picture-'))];   // picture-* are the MCP's spelling of `threedog picture`
const NATIVE_FORWARDS = {
  observe: 'observe <entry.mjs> --out file.json [--steps 2,4,6 --frames 6] | threedog observe handoff <entry> [focus] [--record file.json] | threedog observe compare <before.json> <after.json> <predictions.json>',
  pack: 'pack <game-entry.js> --out <dir> [--name <Game>]',
};
export const CLI_COMMANDS = () => new Set([...VITE, 'map', ...Object.keys(SCRIPTS), ...BRIDGE, ...Object.keys(NATIVE_FORWARDS)]);
// R55 and R78 predate the two existing Native forwards. Future commands still count.
export const TOOL_COMMANDS = () => new Set([...CLI_COMMANDS()].filter(c => c !== 'observe' && c !== 'pack'));
export const isBridge = (cmd, rest) => BRIDGE.includes(cmd) && (cmd !== 'shot' || (rest.includes('--live') && !isNativeInvocation(rest))) && !(cmd === 'inspect' && rest.some(a => a === '--schema' || a.startsWith('--schema=')));
/** vite commands on one workspace */
export const VITE = ['dev', 'build', 'preview'];
/** Commands that start vite (or a page under it): they check the Node version first, since vite's own failure on an old Node names neither */
const NEEDS_NODE = [...VITE, 'test', 'shot', 'perf', 'gallery', 'bake', 'hub'];
const nativeMode = (cmd, args) => (cmd === 'shot' || cmd === 'dev') && isNativeInvocation(args);
/** Doc generators: the engine generators only run in the monorepo; a game regenerates its GAMEMAP */
// order: gentypes writes the d.ts that metadata and apidoc read; codemap and apidoc read metadata's output, so metadata runs once, before them
const MAP = MODE === 'monorepo' ? ['gentypes.mjs', 'metadata.mjs', 'codemap.mjs', 'apidoc.mjs', 'gamemap.mjs'] : ['gamemap.mjs'];
export const USAGE = `Usage: threedog ${VITE.join('|')} [game | -w game] [--native (dev)] · threedog test [-w game] [test name…] · threedog check [--only types] [--rule R4,…] · threedog map · ` +
  `threedog shot|perf|bake|assets [-w game] … [--gpu|--software] · shot [--native] · shot|perf [--size WxH] · threedog perf [--frame [page] [--top N] | --stress [--only axis,…]] · ` +
  `threedog init [folder | games/<name>] [--native | --web | --2d | --blank | --example side2d|oblique2d] · threedog picture palette|compare … · threedog content ids [-w game] [--write] · threedog content set|add|remove|stamp|capture … · ` +
  `threedog expect <value> --min|--max|--is v --why "…" [--point p] · threedog expect drop|list · threedog gallery [-w game] [--shots | --all [--out file.html] [--json] [--live]] · threedog hub [--shortcut] · threedog how "task" · ` +
  `threedog lib add|list|status|check|pull|page … (your own art and systems library, ~/.threedog/library; list|pull also take --from <game or folder> and --examples) · threedog doctor · ` +
  Object.values(NATIVE_FORWARDS).map(route => `threedog ${route} · `).join('') +
  `threedog api-count [--unused] [--json] [--games dirA,dirB] (engine repo) · threedog relay [port] · threedog mcp [-w game] [--allow-js] · dev bridge: threedog ${BRIDGE.join('|')} (shot --live)`;

const node = (script, args, cwd = process.cwd()) => spawnSync(process.execPath, [join(TOOLS, script), ...args], { stdio: 'inherit', cwd }).status ?? 1;
/** --help / -h: print the script's header comment instead of running it (`threedog test --help` used to start the whole suite) */
const wantsHelp = args => args.includes('--help') || args.includes('-h');
/** The text --help prints for these scripts (their header comments); exported so the CLI test checks each declared option against what --help says */
export const helpText = scripts => scripts.map(s => {
  const out = [];
  for (const l of readFileSync(join(TOOLS, s), 'utf8').split('\n')) { if (l.startsWith('#!')) continue; if (!l.startsWith('//')) break; out.push(l.replace(/^\/\/ ?/, '')); }
  return out.join('\n');
}).filter(Boolean).join('\n\n');
function help(scripts) {
  console.log(helpText(scripts) || USAGE);
  return 0;
}

/** Return the exit code, or a promise for commands that run asynchronously. */
export function main([cmd, ...rest]) {
  const nodeBad = NEEDS_NODE.includes(cmd) && !wantsHelp(rest) && nodeProblem();
  if (nodeBad) { console.error(`✗ ${nodeBad}\n  → ${NODE_FIX}`); return 1; }
  const pathBad = NEEDS_NODE.includes(cmd) && !wantsHelp(rest) && !nativeMode(cmd, rest) && pathProblem(ROOT);
  if (pathBad) { console.error(`✗ ${pathBad}`); return 1; }
  if (VITE.includes(cmd)) {
    if (cmd === 'dev' && isNativeInvocation(rest)) {
      if (wantsHelp(rest)) {
        console.log('Usage: threedog dev [game | folder | -w game] --native [--quality low|medium|high|ultra] [--no-rt] [--warp] [--play] [--width N] [--height N] [--query "a=1"]');
        return 0;
      }
      const NATIVE_DEV_FLAGS = ['native'];
      let p, dir, targetArg, passthrough;
      try {
        p = parseOptions(rest.filter(a => a !== '--'), { flags: NATIVE_DEV_FLAGS, workspace: true, positional: true, passthrough: true });
        targetArg = p.workspace;
        passthrough = p.rest;
        if (passthrough[0] && !passthrough[0].startsWith('-')) {
          targetArg = nativeTargetArg(targetArg, passthrough[0]);
          passthrough = passthrough.slice(1);
        }
        dir = resolveNativeTarget(targetArg);
      } catch (e) { console.error(e.message); return 1; }
      if (!dir) { console.error(`"${targetArg}" not found. Available: ${workspaces().map(rel).join(', ')} (or pass an existing game folder)`); return 1; }
      return runNativeDev(dir, passthrough);
    }
    // The workspace: -w / --workspace like every other command (taken out here: to vite, -w is --watch, so `build -w game` sat in watch mode on
    // the wrong root and never exited), or a game name as the first argument (the 5000 in a later --port 5000 is not a game name); with neither,
    // the workspace of the current directory, otherwise the engine package. Drop the extra --: vite treats everything after -- as positional
    // arguments, which would disable --port. Every other option is vite's (passthrough), so vite reads and checks it
    let dir, name, args;
    try {
      const picked = command(rest.filter(a => a !== '--'), { fallback: workspaces()[0] ?? ENGINE, positional: true, passthrough: true });
      args = picked.rest;
      name = !picked.named && args[0] && !args[0].startsWith('-') ? args[0] : undefined;
      if (name) { dir = findWorkspace(name); args = args.slice(1); } else dir = picked.dir;
      // --base /my-game/ (deploying under a sub-path): Git Bash rewrote it into "C:/Program Files/Git/my-game/", which vite then wrote into
      // every asset URL of the build; it is a URL path like a page path, so the same undo applies (recipes/31-deploy.md)
      args = args.map((a, i) => args[i - 1] === '--base' ? pagePath(a) : a.startsWith('--base=') ? '--base=' + pagePath(a.slice(7)) : a);
    } catch (e) { console.error(e.message); return 1; }
    if (!dir) { console.error(`"${name}" not found. Available: ${workspaces().map(rel).join(', ')}`); return 1; }
    const issue = !wantsHelp(rest) && browserTargetProblem(dir, 'live');
    if (issue) { console.error('✗ ' + issue); return 1; }
    if (cmd === 'dev' && !wantsHelp(rest)) reapOrphanBrowsers();
    // vite's exports do not expose bin/vite.js, so find its package.json and read the bin field
    // Look from the game, then from this tools package (npm may install vite nested under packages/tools instead of the root), then the root
    const pkg = [dir, TOOLS, ROOT].map(from => { try { return createRequire(join(from, 'package.json')).resolve('vite/package.json'); } catch { return null; } }).find(Boolean);
    if (!pkg) { console.error('vite is not installed: run npm install (it comes with @threedog/tools)'); return 1; }
    const vite = join(dirname(pkg), JSON.parse(readFileSync(pkg, 'utf8')).bin.vite);
    console.log(`${cmd}: ${rel(dir) || '.'}`);
    // a game without its own vite config gets the threedog preset (Workers as ES modules, multi-page input, dev bridge), not vite's bare defaults
    const own = ownViteConfig(dir) || args.some(a => a === '--config' || a === '-c' || a.startsWith('--config='));
    const cfg = own ? [] : ['--config', VITE_DEFAULT_CONFIG];
    return spawnSync(process.execPath, [vite, ...(cmd === 'dev' ? [] : [cmd]), ...cfg, ...args], { stdio: 'inherit', cwd: dir }).status ?? 1;
  }
  // map -w <game>: only that game's GAMEMAP (the engine docs and declarations do not depend on one game)
  if (cmd === 'map' && wantsHelp(rest)) return help(MAP);
  const script = Object.hasOwn(SCRIPTS, cmd) ? SCRIPTS[cmd] : null;
  if (script && wantsHelp(rest) && !isBridge(cmd, rest)) {
    if (cmd === 'shot' && isNativeInvocation(rest)) { console.log(nativeShotHelp()); return 0; }
    return help([script]);
  }
  // Native validates its own shot options. Only image analysis needs the browser driver.
  if (cmd === 'shot' && isNativeInvocation(rest)) return runNativeShotCli(rest);
  // perf --frame / --stress: two more kinds of measurement, each its own script that gets the other arguments (perf.mjs header)
  if (cmd === 'perf') {
    const mode = ['frame', 'stress'].filter(m => rest.includes('--' + m));
    if (mode.length > 1) { console.error('✗ perf takes --frame or --stress, not both'); return 1; }
    if (mode.length) return node(mode[0] === 'frame' ? 'capture.mjs' : 'stress.mjs', rest.filter(a => a !== '--' + mode[0]));
  }
  if (cmd === 'map') {
    // one parse for the whole map, then each generator gets only the options it reads (they parse strictly too)
    let m;
    try { m = parseOptions(rest, { workspace: true, flags: ['check', 'report'] }); } catch (e) { console.error('✗ ' + e.message); return 1; }
    const check = m.opt.check ? ['--check'] : [];
    const argsOf = { 'gamemap.mjs': [...check, ...(m.workspace !== undefined ? ['-w', m.workspace] : [])], 'apidoc.mjs': [...check, ...(m.opt.report ? ['--report'] : [])] };
    for (const s of m.workspace !== undefined ? ['gamemap.mjs'] : MAP) { const c = node(s, argsOf[s] ?? check); if (c) return c; }
    return 0;
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(USAGE); return 0; }   // asked for: not a failure, a script reading the exit code must see that
  if (Object.hasOwn(NATIVE_FORWARDS, cmd) && wantsHelp(rest)) { console.log('Usage: threedog ' + NATIVE_FORWARDS[cmd]); return 0; }
  if (cmd === 'inspect' && rest.some(a => a === '--schema' || a.startsWith('--schema='))) {
    if (wantsHelp(rest)) {
      console.log('Usage: threedog inspect --schema [topic]   Native offline lookup, e.g. threedog inspect --schema services');
      return 0;
    }
    const schemaIdx = rest.findIndex(a => a === '--schema' || a.startsWith('--schema='));
    if (schemaIdx !== 0 || rest[0] === '--schema=') {
      console.error('Usage: threedog inspect --schema [topic] or threedog inspect --schema=topic');
      return 1;
    }
    // Leave all trailing arguments for Native's single-topic validation.
    return runNativeCli(rest[0] === '--schema' ? rest : ['--schema', rest[0].slice('--schema='.length), ...rest.slice(1)]);
  }
  if (cmd === 'observe') {
    if (!rest.length) { console.log('Usage: threedog ' + NATIVE_FORWARDS.observe); return 1; }
    if (rest[0] === 'handoff') return runNativeCli(['--handoff', ...rest.slice(1)]);
    if (rest[0] === 'compare') return runNativeCli(['--compare', ...rest.slice(1)]);
    const mapped = rest.map(a =>
      a === '--out' ? '--observe'
      : a.startsWith('--out=') ? '--observe=' + a.slice('--out='.length)
      : a === '--steps' ? '--observe-steps'
      : a.startsWith('--steps=') ? '--observe-steps=' + a.slice('--steps='.length)
      : a
    );
    return runNativeCli(mapped);
  }
  if (cmd === 'pack') {
    return runNativePack(rest);
  }
  if (isBridge(cmd, rest)) return node('threedog/cli.mjs', [cmd, ...rest]);
  if (cmd === 'how') return import('../how-answer.mjs').then(how => how.main(rest));
  if (script) return node(script, rest);
  if (cmd) {
    // "schema" is an npm script in a Native starter. Suggest the corresponding
    // offline lookup, never forward arbitrary arguments to the Native launcher.
    const topic = /^[\w.-]+$/.test(rest[0] ?? '') ? rest[0] : 'live';
    const next = cmd === 'schema' ? nativeCommands(ROOT).schema + topic : 'threedog --help';
    console.error(`Unknown command "${cmd}". Run ${next}`);
    return 1;
  }
  console.log(USAGE);
  return 0;
}

// Dev validates its final Vite target first. A headless shot sweeps in launchBrowser.
const REAP_CMDS = new Set(['bake', 'hub']);

// Run directly, or forwarded by the threedog package's bin (it sets argv[1] to this file); a test that imports the tables must not run it.
if (isEntry(import.meta.url)) {
  const cmd = process.argv[2];
  const sweepNeeded = REAP_CMDS.has(cmd) && !wantsHelp(process.argv.slice(3)) && !nativeMode(cmd, process.argv.slice(3));
  if (cmd === 'mcp' && wantsHelp(process.argv.slice(3))) process.exit(help([SCRIPTS.mcp]));   // mcp skips main(), so --help is answered here
  if (cmd === 'mcp') {
    process.argv.splice(1, 2, join(TOOLS, 'threedog', 'mcp.mjs'));
    await import('../threedog/mcp.mjs');
  } else if (isBridge(cmd, process.argv.slice(3))) {
    // Bridge commands run IN this process (cli.mjs exits by itself): spawning a second node for them costs ~0.25 s per command on Windows
    process.argv.splice(1, 1, join(TOOLS, 'threedog', 'cli.mjs'));
    await import('../threedog/cli.mjs');
  } else {
    // Browser commands sweep up orphaned headless browsers in parallel with running the command
    const sweep = sweepNeeded ? reapOrphanBrowsers() : null;
    const code = await main(process.argv.slice(2));
    if (sweep) await sweep;
    process.exit(code);
  }
}
