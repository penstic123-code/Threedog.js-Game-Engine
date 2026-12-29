// Unified Native D3D12 runner for `threedog dev --native` and `threedog shot --native`.
// Runs the exact same game entry (main.js) on packages/native/bin/run.mjs, supporting both monorepo workspaces and external game folders.
import { existsSync, mkdirSync, readFileSync, statSync, watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { findNativeDir, ENGINE, findWorkspace, workspaceFor, workspaces, rel } from '../paths.mjs';
import { parseOptions, intOption } from './cli-args.mjs';
import { camPose, shotFile, viewSize } from './shot-name.mjs';
import { findPoint, joined } from '../hub/points.mjs';

const PRESET_NAMES = ['low', 'medium', 'high', 'ultra'];
const NATIVE_FLAG_ONLY = ['native'];
const NATIVE_SHOT_FLAGS = [
  'keep', 'no-picture', 'json', 'describe-only', 'no-build', 'keep-cutscene',
  'gpu', 'software', 'allow-blank', 'play', 'save-baseline', 'hdr',
  'native', 'no-rt', 'warp', 'live',
];
const NATIVE_SHOT_VALUES = [
  'time', 'weather', 'pos', 'at', 'cam', 'wait', 'load-timeout',
  'size', 'compare', 'out', 'ref', 'preset', 'image', 'point', 'frames',
];
const BROWSER_ONLY_SHOT_OPTS = ['describe-only', 'hdr', 'image', 'save-baseline', 'gpu', 'software', 'no-build', 'load-timeout', 'live'];
export function nativeShotHelp() {
  const allowed = names => names.filter(k => k !== 'native' && !BROWSER_ONLY_SHOT_OPTS.includes(k)).map(k => '--' + k).join(' ');
  return [
    'Usage: threedog shot --native [entry | folder | -w game] [options]   Windows D3D12',
    'Example: threedog shot --native ./my-game --size 960x540 --frames 12 --out view.png',
    'Use --frames N or --wait seconds (60 Hz). The default is 12 frames.',
    'Use --preset ' + PRESET_NAMES.join('|') + ', --no-rt for raster, or --warp for software rendering.',
    'Switches: ' + allowed(NATIVE_SHOT_FLAGS),
    'Options taking a value: ' + allowed(NATIVE_SHOT_VALUES),
    'For a Native starter, use its own launcher in the project folder: npm run shot -- view.png',
  ].join('\n');
}
const NATIVE_SHOT_CONFLICTS = [
  ['ref', 'no-picture', 'the reference is compared inside the picture check'],
  ...['time', 'weather', 'pos', 'cam', 'at', 'play', 'wait'].map(k => [k, 'point', 'the point sets the view: edit shots.json to change it']),
  ...BROWSER_ONLY_SHOT_OPTS.map(k => [k, 'native', `--${k} is a browser-only shot option and is not supported with --native`]),
];

export { findNativeDir };

// Both front ends accept a workspace or an explicit entry. "/" is the default page placeholder.
export function nativeTargetArg(workspace, entry) {
  if (workspace && entry && entry !== '/') throw new Error(`one target only: choose -w "${workspace}" or "${entry}"`);
  return workspace ?? entry;
}

/**
 * Forward directly to packages/native/bin/threedog-native.mjs (zero GPU for --schema/--handoff/--compare/--init).
 * @param {string[]} [args]
 * @returns {number}
 */
export function runNativeCli(args = []) {
  const nativeDir = findNativeDir();
  if (!nativeDir) {
    console.error('✗ Native CLI not found (missing packages/native/bin/threedog-native.mjs). Set THREEDOG_NATIVE_DIR or run from the monorepo.');
    return 1;
  }
  const r = spawnSync(process.execPath, [join(nativeDir, 'bin', 'threedog-native.mjs'), ...args], { stdio: 'inherit', shell: false });
  return r.status ?? 1;
}

/**
 * Forward directly to packages/native/tools/pack.mjs.
 * @param {string[]} [args]
 * @returns {number}
 */
export function runNativePack(args = []) {
  const nativeDir = findNativeDir();
  const packScript = nativeDir ? join(nativeDir, 'tools', 'pack.mjs') : null;
  if (!packScript || !existsSync(packScript)) {
    console.error('✗ Native packer not found (missing packages/native/tools/pack.mjs). Set THREEDOG_NATIVE_DIR or run from the monorepo.');
    return 1;
  }
  const r = spawnSync(process.execPath, [packScript, ...args], { stdio: 'inherit', shell: false });
  return r.status ?? 1;
}

/**
 * Locate packages/native/bin/run.mjs via THREEDOG_NATIVE_DIR, monorepo ROOT, or sibling of @threedog/tools.
 * Works even when invoked from an external game folder where MODE === 'game'.
 * @returns {string | null}
 */
export function findNativeRun() {
  const dir = findNativeDir('run.mjs');
  return dir && join(dir, 'bin', 'run.mjs');
}

/**
 * Verify that the native runtime script and compiled D3D12 addon exist.
 * Returns null when ready, or an actionable error message naming packages/native and `npm run build`.
 * @param {string | null} runScript
 * @returns {string | null}
 */
export function nativeRuntimeError(runScript) {
  if (!runScript) {
    return 'Native runtime not found (missing packages/native/bin/run.mjs). Build packages/native with `npm run build` inside packages/native, or set THREEDOG_NATIVE_DIR.';
  }
  const addon = join(resolve(dirname(runScript), '..'), 'build', 'threedog_native.node');
  if (!existsSync(addon)) {
    return `Native addon is not built (${addon} missing). Run \`npm run build\` inside packages/native first.`;
  }
  return null;
}

/**
 * Whether raw CLI arguments request `--native` mode, parsed via the shared option parser.
 * @param {string[]} args
 * @returns {boolean}
 */
export function isNativeInvocation(args) {
  try {
    return !!parseOptions(args, { flags: NATIVE_FLAG_ONLY, positional: true, passthrough: true }).opt.native;
  } catch {
    return false;
  }
}

/**
 * Resolve a workspace name OR an external folder/entry path for native commands.
 * @param {string | undefined} target
 * @param {{ fallback?: string }} [opts]
 * @returns {string | null}
 */
export function resolveNativeTarget(target, { fallback = workspaces()[0] ?? ENGINE } = {}) {
  if (target && target !== '/') {
    const absPath = resolve(target);
    if (existsSync(absPath)) return absPath;
    const ws = findWorkspace(target);
    if (ws) return ws;
    return null;
  }
  if (existsSync(join(process.cwd(), 'main.js')) || existsSync(join(process.cwd(), 'main.mjs'))) return process.cwd();
  return workspaceFor(undefined, { fallback });
}

function resolveNativeEntry(target) {
  if (!target || !existsSync(target)) return null;
  if (!statSync(target).isDirectory()) return target;
  for (const name of ['main.js', 'main.mjs']) {
    const candidate = join(target, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function checkEntry(target) {
  if (!target || !existsSync(target)) return `Target not found: ${target}`;
  if (resolveNativeEntry(target)) return null;
  return `Entry file not found: ${join(target, 'main.js')} (or main.mjs)`;
}

/**
 * Launch a game on the Windows D3D12 native runtime (`threedog dev --native`).
 * @param {string} dir
 * @param {string[]} [passthroughArgs]
 * @returns {Promise<number>}
 */
export async function runNativeDev(dir, passthroughArgs = []) {
  const runScript = findNativeRun();
  const rtErr = nativeRuntimeError(runScript);
  if (rtErr) {
    console.error(`✗ ${rtErr}`);
    return 1;
  }
  const entryErr = checkEntry(dir);
  if (entryErr) {
    console.error(`✗ ${entryErr}`);
    return 1;
  }
  console.log(`dev --native: ${rel(dir) || dir}`);
  let watcher = null;
  const gameDir = statSync(dir).isDirectory() ? dir : dirname(dir);
  if (process.env.THREEDOG_DEV_HINTS === '1' && process.stderr.isTTY !== false) {
    try {
      const { createDevHintSession } = await import('./dev-hints.mjs');
      const session = createDevHintSession({ projectDir: gameDir, interactive: true });
      const entry = resolveNativeEntry(dir);
      if (entry && existsSync(entry)) session.inspectFile(entry, readFileSync(entry, 'utf8'));
      watcher = watch(gameDir, { recursive: true }, (_ev, filename) => {
        if (!filename || !/\.(?:m?js)$/.test(filename) || /(^|[\\/])(node_modules|\.threedog|out|dist)([\\/]|$)/.test(filename)) return;
        const abs = join(gameDir, filename);
        try { if (existsSync(abs) && statSync(abs).isFile()) session.inspectFile(abs, readFileSync(abs, 'utf8')); } catch { /* ignore transient editor lock */ }
      });
    } catch (err) { console.error('Dev hints unavailable:', err.message); }
  }
  // The parent owns the edit watcher. Synchronous waits starve its callbacks
  // until after the session has ended, missing edits restored before exit.
  try {
    return await new Promise((done, reject) => {
      const child = spawn(process.execPath, [runScript, dir, ...passthroughArgs], { stdio: 'inherit', shell: false });
      child.once('error', reject);
      child.once('close', code => done(code ?? 1));
    });
  } catch (err) {
    console.error('Native launch failed:', err.message);
    return 1;
  } finally {
    try { watcher?.close(); } catch { /* ignore */ }
  }
}

/**
 * Capture a headless D3D12 native screenshot (`threedog shot --native`) and run the pixel picture check.
 * @param {string} dir
 * @param {Record<string, any>} opt
 * @returns {Promise<number>}
 */
export async function runNativeShot(dir, opt = {}) {
  return shotResult(!!opt.json, t0 => captureNativeShot(dir, opt, t0));
}

async function shotResult(json, run) {
  const t0 = Date.now();
  try {
    return await run(t0);
  } catch (e) {
    const error = e.message ?? String(e);
    if (json) console.log(JSON.stringify({ ok: false, error, seconds: +((Date.now() - t0) / 1000).toFixed(1) }, null, 1));
    else console.error('✗ ' + error);
    return 1;
  }
}

async function captureNativeShot(dir, opt, t0) {
  const json = !!opt.json;
  const say = json ? () => {} : (...a) => console.log(...a);
  const badOpt = BROWSER_ONLY_SHOT_OPTS.find(k => opt[k] !== undefined);
  if (badOpt) throw new Error(`--${badOpt} is a browser-only shot option and is not supported with --native`);

  const runScript = findNativeRun();
  const rtErr = nativeRuntimeError(runScript);
  if (rtErr) throw new Error(rtErr);
  const entryErr = checkEntry(dir);
  if (entryErr) throw new Error(entryErr);

  const gameDir = statSync(dir).isDirectory() ? dir : dirname(dir);
  const opts = { ...opt };
  if (opts.point !== undefined) {
    if (opts.point === true) throw new Error('--point needs a name from shots.json');
    const p = findPoint(gameDir, opts.point);
    for (const k of ['time', 'weather', 'pos', 'at', 'cam', 'wait', 'play']) {
      if (p[k] !== undefined) opts[k] = k === 'pos' || k === 'cam' ? joined(p[k]) : p[k];
    }
    opts.size ??= p.size;
  }

  const [W, H] = viewSize(opts.size);
  if (opts.cam !== undefined) camPose(opts.cam);
  let preset = null;
  if (opts.preset !== undefined) {
    preset = String(opts.preset);
    if (!PRESET_NAMES.includes(preset)) throw new Error(`--preset ${opts.preset}: use ${PRESET_NAMES.join(', ')}`);
  }

  let frames;
  if (opts.frames !== undefined) {
    frames = intOption(opts, 'frames', 1);
  } else if (opts.wait !== undefined) {
    const w = Number(opts.wait);
    if (!Number.isFinite(w) || w < 0) throw new Error(`--wait ${opts.wait}: give a non-negative number of seconds`);
    frames = Math.max(1, Math.round(w * 60));
  } else {
    frames = 12;
  }

  const stamp = opts.keep && (!opts.out || opts.out === true)
    ? '_' + new Date().toISOString().replace(/\D/g, '').slice(4, 14) + String(Date.now() % 1000).padStart(3, '0')
    : '';
  const outFile = shotFile(gameDir, opts.out === true ? undefined : opts.out, 'native-shot', stamp);
  if (opts.compare && opts.compare !== true && resolve(opts.compare) === resolve(outFile)) {
    throw new Error(`--compare ${opts.compare} is the file this shot writes: copy it first, or use --keep or --out`);
  }
  mkdirSync(dirname(outFile), { recursive: true });

  const query = new URLSearchParams();
  for (const k of ['time', 'weather', 'at']) {
    if (opts[k] !== undefined && opts[k] !== '') query.set(k, String(opts[k]));
  }
  if (opts.pos !== undefined && opts.pos !== '') query.set('pos', joined(opts.pos));
  if (opts.cam !== undefined) query.set('cam', joined(opts.cam));
  if (opts.play) query.set('play', '');
  if (opts['keep-cutscene']) query.set('cutscene', 'keep');

  const nativeArgs = [
    runScript, dir,
    '--headless',
    '--shot', outFile,
    '--width', String(W),
    '--height', String(H),
    '--frames', String(frames),
  ];
  if (preset) nativeArgs.push('--quality', preset);
  if (opts.play) nativeArgs.push('--play');
  if (opts['no-rt']) nativeArgs.push('--no-rt');
  if (opts.warp) nativeArgs.push('--warp');
  if (opts['allow-blank']) nativeArgs.push('--allow-blank');
  const qs = query.toString();
  if (qs) nativeArgs.push('--query', qs);

  const r = spawnSync(process.execPath, nativeArgs, {
    stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    shell: false,
  });
  if ((r.status ?? 1) !== 0) {
    const detail = json ? (r.stderr || r.stdout || '').trim() : '';
    throw new Error(`native shot failed with exit code ${r.status ?? 1}${detail ? `: ${detail}` : ''}`);
  }
  if (!existsSync(outFile)) throw new Error(`native shot did not produce ${outFile}`);

  const result = {
    file: resolve(outFile),
    size: [W, H],
    backend: 'd3d12-native',
    renderer: opts.warp ? 'warp' : 'gpu',
    preset: preset ?? 'auto',
    frames,
  };
  say(`Screenshot: ${rel(outFile) || outFile} (${W}×${H}, d3d12-native, ${result.renderer}, ${frames} frames)`);

  if (opts.compare && opts.compare !== true) {
    const { compareImages, formatCompare, pixelDiff } = await import('../picture/compare.mjs');
    const diff = await pixelDiff(opts.compare, outFile);
    const cmp = await compareImages(opts.compare, outFile);
    result.compare = { before: opts.compare, pixelDiff: diff, ...cmp };
    say(`Before: ${opts.compare}\nAfter:  ${outFile}\nPixel diff: ${diff} (0 = identical, 1 = black vs white)`);
    say(formatCompare(cmp));
  }

  const errors = [];
  if (!opts['no-picture']) {
    // Loading picture analysis also imports the browser driver. Offline schema
    // lookups, project initialization and ordinary dev sessions do not use it.
    const { formatPicture, imagePicture, NO_PAGE } = await import('../picture/check.mjs');
    const { assertNotBlank } = await import('../picture/look.mjs');
    let ref = null;
    if (opts.ref && opts.ref !== true) {
      const { compareImages } = await import('../picture/compare.mjs');
      ref = await compareImages(opts.ref, outFile);
    }
    const pic = await imagePicture(outFile, { dir: gameDir, ref });
    Object.assign(result, {
      picture: pic.numbers,
      intent: pic.intent,
      hints: pic.hints,
      ...(ref && { ref: { file: ref.reference.file, diff: ref.diff, summary: ref.summary } }),
    });
    say(formatPicture(pic.numbers, null, pic.hints, null).join('\n'));
    say(NO_PAGE);
    try {
      assertNotBlank(pic.numbers.look, 'the shot', { allowBlank: !!opts['allow-blank'] });
    } catch (e) {
      errors.push(e.message);
    }
  }

  const seconds = +((Date.now() - t0) / 1000).toFixed(1);
  if (errors.length) say('\nErrors:\n  ' + errors.join('\n  '));
  say(`\nTook ${seconds.toFixed(1)} s`);
  say(`File: ${resolve(outFile)}`);
  result.status = {
    ok: errors.length === 0,
    errors: errors.length,
    hints: result.hints?.length ?? 0,
    backend: result.backend,
    renderer: result.renderer,
  };
  if (json) console.log(JSON.stringify({ ...result, errors, seconds }, null, 1));
  return errors.length ? 1 : 0;
}

/**
 * Parse raw `threedog shot ... --native` arguments (supporting both workspace names and external paths) and run `runNativeShot`.
 * @param {string[]} rawArgs
 * @returns {Promise<number>}
 */
export async function runNativeShotCli(rawArgs) {
  const end = rawArgs.indexOf('--');
  return shotResult(rawArgs.slice(0, end < 0 ? undefined : end).includes('--json'), t0 => {
    const parsed = parseOptions(rawArgs, {
      flags: NATIVE_SHOT_FLAGS,
      values: NATIVE_SHOT_VALUES,
      conflicts: NATIVE_SHOT_CONFLICTS,
      positional: true,
      workspace: true,
    });
    if (parsed.rest.length > 1) throw new Error(`one game directory or entry only: got "${parsed.rest[0]}" and "${parsed.rest[1]}"`);
    const targetArg = nativeTargetArg(parsed.workspace, parsed.rest[0]);
    const dir = resolveNativeTarget(targetArg);
    if (!dir) throw new Error(`"${targetArg}" not found (pass a workspace name or an existing game folder / main.js / main.mjs)`);
    return captureNativeShot(dir, parsed.opt, t0);
  });
}
