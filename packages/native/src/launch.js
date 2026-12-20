// The native startup of a game entry, shared by bin/run.mjs (dev) and a packed exe (the tools/pack.mjs launcher): install the resolve hook (register.js),
// register the native engine factory, then import the entry. An unmodified 3.x game (`import { createEngine } from 'threedog'`) so boots on nativeHost both ways;
// a game that builds its native engine itself (examples/cube-game) runs unchanged, the factory is simply not called.
import './register.js';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const VALUE_FLAGS = new Set(['--quality', '--width', '--height', '--save-dir', '--dev-root', '--frames', '--shot', '--press', '--query']);
export const USAGE = '[--headless] [--no-loading-ui] [--bench] [--no-upscale] [--warp] [--dev] [--play] [--fresh] [--quality tier] [--no-rt] [--width n] [--height n] [--save-dir dir] [--dev-root dir] [--frames n] [--press spec] [--shot out.png] [--query "a=1&b=2"] [--allow-blank]';

/** Split a command line into flags, flag values (the flags of VALUE_FLAGS take the next argument, or `--flag=value`) and positionals @param {string[]} rawArgs */
export function parseArgs(rawArgs) {
  const flags = new Set(), values = new Map(), positional = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= rawArgs.length) {
        console.error(`Missing value for ${arg}`);
        process.exit(1);
      }
      values.set(arg, rawArgs[++i]);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0 && VALUE_FLAGS.has(arg.slice(0, eq))) {
      values.set(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    if (arg.startsWith('--')) flags.add(arg);
    else positional.push(arg);
  }
  return { flags, values, positional };
}

/**
 * Run a game entry on the native runtime: the engine the game creates through createEngine() is a native one, configured by the flags of USAGE.
 * Then a scripted run (--frames n; one frame for a plain --headless run) or until the window closes. Resolves once the engine is disposed; the caller exits.
 * @param {string} entryAbs absolute path of the game's entry module
 * @param {string[]} rawArgs the command line; the engine gets it as opts.argv, positionals are ignored here
 * @returns {Promise<void>}
 */
export async function launch(entryAbs, rawArgs) {
  const { flags, values } = parseArgs(rawArgs);
  const intOpt = k => (values.has(k) ? Number(values.get(k)) : null);
  const headless = flags.has('--headless');
  const warp = flags.has('--warp');
  const dev = flags.has('--dev');
  const quality = values.get('--quality') ?? null;
  const noRt = flags.has('--no-rt');
  const width = intOpt('--width');
  const height = intOpt('--height');
  const saveDir = values.has('--save-dir') ? resolve(values.get('--save-dir')) : null;
  const devRoot = values.has('--dev-root') ? resolve(values.get('--dev-root')) : null;
  const frames = intOpt('--frames');
  const shot = values.has('--shot') ? resolve(values.get('--shot')) : null;
  const press = values.get('--press') ?? null;
  const search = values.get('--query') ?? '';   // the page's URL query, what a browser page reads from its address (host.params())

  if (width !== null && (!Number.isFinite(width) || width <= 0)) throw new Error(`Invalid --width: ${values.get('--width')}`);
  if (height !== null && (!Number.isFinite(height) || height <= 0)) throw new Error(`Invalid --height: ${values.get('--height')}`);
  if (frames !== null && (!Number.isFinite(frames) || frames < 0)) throw new Error(`Invalid --frames: ${values.get('--frames')}`);

  const { createEngine: createNativeEngine } = await import('./engine.js');
  const { setDefaultEngineFactory } = await import('../../engine/core/engine/Engine.js');
  const { runFrames, untilDisposed } = await import('./scripted.js');

  let createdEngine = null;
  // Register the native factory before importing the entry so createEngine() in unmodified 3.x games boots on nativeHost.
  setDefaultEngineFactory(opts => {
    createdEngine = createNativeEngine({
      devRoot: dirname(entryAbs),
      ...opts,
      ...(headless && flags.has('--no-loading-ui') ? { ui: { ...opts?.ui, loading: false } } : {}),
      search,
      argv: opts?.argv ?? rawArgs,
      ...(headless ? { headless: true } : {}),
      ...(warp ? { warp: true } : {}),
      ...(dev ? { dev: true } : {}),
      // --no-rt: ray tracing off (Quality's rt: false), the picture a GPU without ray tracing gets; the same flag as examples/lucent-view
      ...(quality !== null || noRt || flags.has('--no-upscale') ? { quality: { ...(typeof opts?.quality === 'object' ? opts.quality : {}), ...(quality !== null ? { preset: quality } : {}), ...(noRt ? { rt: false } : {}), ...(flags.has('--no-upscale') ? {upscaler:'off'} : {}) } } : {}),
      ...(width !== null ? { width } : {}),
      ...(height !== null ? { height } : {}),
      ...(saveDir !== null ? { saveDir } : {}),
      ...(devRoot !== null ? { devRoot } : {}),
    });
    return createdEngine;
  }, () => new URLSearchParams(search));

  await import(pathToFileURL(entryAbs).href);

  const engine = createdEngine ?? globalThis.engine;
  if (!engine || engine.phase === 'disposed') return;
  // a signal ends the engine like a closed window does; the loop and the run below are core's (core/engine/loop.js)
  const stop = () => { engine.dispose(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    // In headless mode without --dev or explicit --frames, render one frame so shot/probe runs exit cleanly.
    const runCount = frames !== null ? frames : (headless && !dev ? 1 : null);
    // a game may call engine.start() without awaiting it (a browser page does not need to): a scripted run begins its frames when the start is done (start() is once, a second call answers the same promise)
    if (runCount !== null) {
      await engine.start();
      const bench = flags.has('--bench');
      if (bench && (!shot || runCount < 60 || !engine.quality)) throw Error('--bench needs --shot, --frames >= 60 and Quality');
      const meter = bench ? (await import('./frameMeter.js')).meter(engine, Math.floor(runCount / 2)) : null;
      await runFrames(engine, runCount, { press, shot, sample: meter?.take, allowBlank: flags.has('--allow-blank') });
      meter?.save(shot + '.bench.json');
    }
    else await untilDisposed(engine);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (engine.phase !== 'disposed') await engine.dispose();
  }
}
