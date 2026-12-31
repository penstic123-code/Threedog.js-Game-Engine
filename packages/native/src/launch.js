import './register.js';
import { optimizationPolicy } from './scene/optimizationPolicy.js';
import { managedScene, launchPolicy, settleDaylight } from './picturePolicy.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_STEPS = 64;
const VALUE_FLAGS = new Set(['--optimizations', '--quality', '--width', '--height', '--save-dir', '--dev-root', '--frames', '--shot', '--press', '--query', '--observe', '--observe-steps', '--watch', '--pixel']);
export const USAGE = '[--headless] [--no-loading-ui] [--bench] [--optimizations auto|off|no-<path>,...] [--no-upscale] [--no-ddgi] [--warp] [--dev] [--play] [--fresh] [--quality tier] [--no-rt | --rt-quality] [--width n] [--height n] [--save-dir dir] [--dev-root dir] [--frames n | --frames n,m --shot name.png] [--press spec] [--shot [out.png]] [--observe file.json [--observe-steps a,b,c]] [--query "a=1&b=2"] [--allow-blank]';

// Both diagnostics and PNGs index completed steps. Keep observation's explicit final frame.
function parseSteps(spec, option, end = null) {
  if (option === '--observe-steps' && !(end > 0)) throw Error('--observe-steps requires an explicit positive --frames <n>');
  const parts = String(spec).split(',').map(s => s.trim());
  if (parts.length > MAX_STEPS) throw Error(`${option} supports at most ${MAX_STEPS} steps (got ${parts.length})`);
  const steps = parts.map(Number);
  for (const [i, n] of steps.entries()) {
    if (!/^[1-9]\d*$/.test(parts[i]) || !Number.isSafeInteger(n) || n <= (steps[i-1] ?? 0) || (end !== null && n > end)) {
      throw Error(`Invalid ${option} "${spec}": expected strictly increasing positive integers${end ? ' in 1..' + end : ''}`);
    }
  }
  if (end !== null && steps.at(-1) !== end) {
    throw Error(`Invalid ${option} "${spec}": last step (${steps.at(-1)}) must equal --frames (${end})`);
  }
  return steps;
}

/** Split a command line into flags, flag values (the flags of VALUE_FLAGS take the next argument, or `--flag=value`) and positionals @param {string[]} rawArgs */
export function parseArgs(rawArgs) {
  const flags = new Set(), values = new Map(), positional = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--shot' && (!rawArgs[i + 1] || rawArgs[i + 1].startsWith('--'))) {
      values.set(arg, 'frame.png');
      continue;
    }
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

// A packed launcher imports the entry inside its own run. Direct Node entries
// need the same flag parser and loop, without recursively importing themselves.
const entryFactory = new AsyncLocalStorage();
let activeEntries = 0;
let restoreEntryHooks;

// Imports may overlap and finish in either order. Install a single dispatcher
// for the group and keep factory/query ownership local to each async chain.
function installEntryHooks(Engine) {
  const prevFactory = Engine._entryFactory;
  const prevParams = Engine._entryParams;
  Engine._entryFactory = opts => {
    const f = entryFactory.getStore()?.create;
    return f ? f(opts) : (prevFactory ? prevFactory(opts) : new Engine(opts));
  };
  Engine._entryParams = () => {
    const s = entryFactory.getStore()?.search;
    return s !== undefined && s !== null ? new URLSearchParams(s) : (prevParams ? prevParams() : new URLSearchParams());
  };
  return () => {
    Engine._entryFactory = prevFactory;
    Engine._entryParams = prevParams;
  };
}

export async function importEntry(path, create, search = null) {
  const { Engine } = await import('../../engine/core/engine/Engine.js');
  if (!activeEntries) restoreEntryHooks = installEntryHooks(Engine);
  activeEntries++;
  const scope = { create, search };
  try {
    return await entryFactory.run(scope, () => import(pathToFileURL(path).href));
  } finally {
    // Timers and promise continuations may outlive evaluation of their entry.
    scope.create = scope.search = null;
    if (--activeEntries === 0) {
      restoreEntryHooks();
      restoreEntryHooks = null;
    }
  }
}

export async function runGame(options, setup) {
  if (options?.draw != null) throw new Error('runGame uses the native frame. Custom draw callbacks require a standalone renderer.');
  const start = async create => {
    const managed = !options?.scene && !options?.draw && options?.picture !== false;
    const engine = create(managed ? { ...options, [managedScene]: true } : options);
    try {
      await setup(engine);
      if (managed && options?.lights === undefined) settleDaylight(engine);
      await engine.start();
    } catch (error) {
      await engine.dispose();
      throw error;
    }
  };
  const factory = entryFactory.getStore()?.create;
  if (factory) return start(factory);
  return launch(resolve(process.argv[1] ?? 'main.mjs'), process.argv.slice(2), start);
}

/**
 * Host-level simulation-failure recovery loop (ADR-004 Trade-off 2 / M1 P0-5):
 * When a running instance triggers a corrupted-simulation fatal stop, awaits full disposal of the
 * damaged instance, creates a fresh instance, and tries saves newest first. Only an empty
 * index starts clean. A failed recovery rejects waitForRecovery() without announcing a restore.
 */
export async function runWithRecovery(createFn, setupFn, { maxRecoveries = 1, onRecovered = null } = {}) {
  let recoveries = 0;
  let pendingRecovery = null;
  let active = null;
  const spawnOne = async isRecovery => {
    let current = null;
    const engine = current = active = createFn(entry => {
      if (entry?.saveSkipped === 'corrupted-simulation' && recoveries < maxRecoveries) {
        recoveries++;
        pendingRecovery = (async () => {
          await current.dispose();
          const rebuilt = await spawnOne(true);
          await onRecovered?.(rebuilt, entry, recoveries);
          return rebuilt;
        })();
        // The host may first await this from a later event. Observe failures immediately,
        // keeping the original rejection available to waitForRecovery().
        pendingRecovery.catch(err => console.error('[native] automatic recovery failed:', err));
        return;
      }
      return current?.dispose();
    });
    try {
      await setupFn(engine, { isRecovery, recoveries });
      await engine.start();
      if (isRecovery && engine.saves?.files) {
        // autoSlot is the next write destination. A schema check alone does not prove the data was applied.
        const saves = engine.saves;
        await saves.whenReady;
        const entries = await saves.list();
        for (const item of entries) {
          const slot = typeof item === 'string' ? item : item.slot;
          if (!slot || (saves.check && await saves.check(slot) !== null)) continue;
          if (await saves.load(slot)) return engine;
          if (engine._runtime?.error || engine._runtime?.failure) break;
        }
        if (entries.length) throw new Error('Native recovery could not load any available save. The original slots were kept.');
      }
      return engine;
    } catch (err) {
      await engine.dispose();
      throw err;
    }
  };
  await spawnOne(false);
  return {
    get engine() { return active; },
    get recoveries() { return recoveries; },
    waitForRecovery: () => pendingRecovery,
  };
}

/**
 * Run a game entry on the native runtime: the engine the game creates through createEngine() is a native one, configured by the flags of USAGE.
 * Then a scripted run (--frames n; one frame for a plain --headless run) or until the window closes. Resolves once the engine is disposed; the caller exits.
 * @param {string} entryAbs absolute path of the game's entry module
 * @param {string[]} rawArgs the command line; the engine gets it as opts.argv, positionals are ignored here
 * @param {((create: Function) => Promise<void>) | null} [start] direct entry callback
 * @returns {Promise<void>}
 */
export async function launch(entryAbs, rawArgs, start = null) {
  const args = parseArgs(rawArgs);
  const { values } = args;
  // Only an implicit observation store belongs to this launch. Its lifetime
  // includes import/setup failures and asynchronous shutdown, not just frames.
  const temp = values.get('--observe') && !values.has('--save-dir')
    ? mkdtempSync(resolve(tmpdir(), '3dog-observe-')) : null;
  try {
    const saveDir = temp ?? (values.has('--save-dir') ? resolve(values.get('--save-dir')) : null);
    await launchEntry(entryAbs, rawArgs, start, args, saveDir);
  } finally {
    if (temp) {
      try { rmSync(temp, { recursive: true, force: true, maxRetries: 4 }); }
      catch (err) { console.warn('Could not remove temporary observation saves:', err.message); }
    }
  }
}

async function launchEntry(entryAbs, rawArgs, start, { flags, values }, saveDir) {
  const intOpt = k => (values.has(k) ? Number(values.get(k)) : null);
  // Keep the launcher's existing windowed --frames capture. Direct starter shots
  // and unbounded shots default to headless so neither waits for a window.
  const observation = values.get('--observe'), surface = flags.has('--surface'), pixelArg = values.get('--pixel');
  const observeStepsArg = values.get('--observe-steps') ?? null;
  if ((values.has('--observe') || values.has('--observe-steps') || surface || values.has('--watch') || values.has('--pixel')) && !observation)
    throw Error('Diagnostic options require --observe <new-file.json>');
  if (observation && process.env.THREEDOG_PACKED === '1') throw Error('--observe is a development tool');
  if (surface && !pixelArg) throw Error('--surface requires --pixel x,y');
  if (pixelArg !== undefined && !/^\d+,\d+$/.test(pixelArg)) throw Error('Expected --pixel x,y');
  if (observeStepsArg !== null && (pixelArg !== undefined || surface)) {
    throw Error('--observe-steps cannot be combined with --pixel or --surface');
  }
  const observeFile = observation ? resolve(observation) : null;
  if (observeFile && existsSync(observeFile)) {
    throw Error(`Observation output file already exists: ${observation}`);
  }
  const headless = !!observation || flags.has('--headless') || (values.has('--shot') && (start !== null || !values.has('--frames')));
  const warp = flags.has('--warp');
  const dev = flags.has('--dev');
  const quality = values.get('--quality') ?? null;
  const noRt = flags.has('--no-rt');
  const forceRt = flags.has('--rt-quality');
  if (noRt && forceRt) throw Error('Cannot combine --no-rt and --rt-quality');
  const noUpscale = flags.has('--no-upscale');
  const noDdgi = flags.has('--no-ddgi');
  const width = intOpt('--width');
  const height = intOpt('--height');
  const devRoot = values.has('--dev-root') ? resolve(values.get('--dev-root')) : null;
  const spec = values.get('--frames');
  const steps = spec?.includes(',') ? parseSteps(spec, '--frames') : null;
  const frames = steps?.at(-1) ?? intOpt('--frames');
  const output = values.has('--shot') ? resolve(values.get('--shot')) : null;
  const bench = flags.has('--bench');
  const optimizations = optimizationPolicy(values.get('--optimizations'));
  const press = values.get('--press') ?? null;
  const search = values.get('--query') ?? '';   // the page's URL query, what a browser page reads from its address (host.params())

  if (width !== null && (!Number.isFinite(width) || width <= 0)) throw new Error(`Invalid --width: ${values.get('--width')}`);
  if (height !== null && (!Number.isFinite(height) || height <= 0)) throw new Error(`Invalid --height: ${values.get('--height')}`);
  if (frames !== null && (!Number.isSafeInteger(frames) || frames < 0)) throw new Error(`Invalid --frames: ${values.get('--frames')}`);
  if (steps && (!output || !/\.png$/i.test(output) || observation || bench))
    throw Error('Use --frames 2,6 with --shot view.png for view.2.png and view.6.png. Use a single frame count for --bench or --observe.');
  const shot = steps ? Object.fromEntries(steps.map(n => [n, output.replace(/\.png$/i, '.' + n + '.png')])) : output;
  const observeSteps = observeStepsArg !== null ? parseSteps(observeStepsArg, '--observe-steps', frames) : null;
  if (observation && (frames === 0 || bench)) throw Error('--observe requires a non-benchmark run of at least one frame');
  if (bench && (!output || frames === null || frames < 60)) throw Error('--bench needs --shot, --frames >= 60 and Quality');

  const { createEngine: createNativeEngine } = await import('./engine.js');
  const { runFrames, untilDisposed } = await import('./scripted.js');
  const diagnostic = observation ? await import('./control/observe.js') : null;
  const initialSave = diagnostic ? diagnostic.fingerprintSaveDir(saveDir) : null;

  let createdEngine = null, projectSections;
  const create = opts => {
    const baseQuality = typeof opts?.quality === 'string'
      ? { preset: opts.quality }
      : (opts?.quality && typeof opts.quality === 'object' ? opts.quality : {});
    const projectPreset = typeof opts?.quality === 'string'
      ? opts.quality
      : (opts?.quality && typeof opts.quality === 'object' ? opts.quality.preset : undefined);
    createdEngine = createNativeEngine({
      devRoot: dirname(entryAbs),
      ...opts,
      [launchPolicy]: {
        entry: entryAbs,
        projectQuality: opts?.quality,
        projectPreset,
        cliPreset: quality,
        optimizations,
        cliNoRt: noRt,
        cliNoDdgi: noDdgi,
        cliNoUpscale: noUpscale,
        cliDev: dev,
        observing: !!observation,
      },
      ...(headless && flags.has('--no-loading-ui') ? { ui: { ...opts?.ui, loading: false } } : {}),
      search,
      argv: opts?.argv ?? rawArgs,
      ...(headless ? { headless: true } : {}),
      ...(warp ? { warp: true } : {}),
      ...(dev ? { dev: true } : {}),
      // Per-pixel RT and raster probe GI are independent. --no-rt alone keeps the latter.
      ...(quality !== null || noRt || forceRt || noUpscale || noDdgi ? { quality: { ...baseQuality, ...(quality !== null ? { preset: quality } : {}), ...(noRt || forceRt ? { rt: forceRt } : {}), ...(noUpscale ? { upscaler: 'off' } : {}), ...(noDdgi ? { ddgi: false } : {}) } } : {}),
      ...(width !== null ? { width } : {}),
      ...(height !== null ? { height } : {}),
      ...(saveDir !== null ? { saveDir } : {}),
      ...(observation ? { storeOpts: { ...opts?.storeOpts, dir:saveDir } } : {}),
      ...(devRoot !== null ? { devRoot } : {}),
    });
    projectSections = diagnostic?.beginObservation(createdEngine, surface);
    return createdEngine;
  };
  try {
    if (start) await start(create);
    else {
      await importEntry(entryAbs, create, search);
    }
  } catch (error) {
    await createdEngine?.dispose();
    throw error;
  }

  const engine = createdEngine ?? globalThis.engine;
  if (!engine || engine.phase === 'disposed') {
    await engine?.dispose();
    if (diagnostic) throw Error('Engine disposed before scripted observation completed');
    if (shot) throw Error('Cannot capture --shot without a running engine. Check the entry point and startup.');
    return;
  }
  // a signal ends the engine like a closed window does; the loop and the run below are core's (core/engine/loop.js)
  const stop = () => { engine.dispose(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let pendingObservation = null;
  let runSucceeded = false;
  try {
    // A game or environment can enable the same bridge as --dev. Do not close
    // that session before the controller connects. Explicit runs still end.
    // A legacy entry may start asynchronously. The bridge exists only after startup.
    if (engine._runtime.headless || frames !== null || shot) await engine.start();
    const runCount = frames ?? (shot || observation ? 8 : (engine._runtime.headless && !engine.devBridge ? 1 : null));
    if (runCount !== null) {
      if (bench && !engine.quality) throw Error('--bench needs active Quality');
      const meter = bench ? (await import('./frameMeter.js')).meter(engine, Math.floor(runCount / 2)) : null;
      const initialCamera = diagnostic ? diagnostic.snapshotCamera(engine.camera) : null;
      // Capture the bridge and the expanded URL requests once, after startup.
      // A request is evidence of the input, not proof that a save was erased.
      const startup = diagnostic ? {
        devBridge: !!engine.devBridge,
        urlStateDev: !!engine._urlState?.dev,
        freshRequested: engine._urlState?.pending?.fresh ?? null,
        playRequested: engine._urlState?.pending?.play != null,
      } : null;
      let observeRevision = process.env.THREEDOG_OBSERVE_REVISION ?? null;
      if (diagnostic && !observeRevision && entryAbs && existsSync(entryAbs)) {
        try {
          const { handoff } = await import('../bin/handoff.mjs');
          observeRevision = handoff(entryAbs).revision;
        } catch { observeRevision = null; }
      }
      const buildConditions = () => ({
        frames: runCount,
        press,
        search,
        ...startup,
        surface,
        quality,
        selectedQuality: {
          preset: engine.gfx?.quality?.preset ?? null,
          rt: engine._backend?.method?.running?.rt ?? null,
          ddgiRequested: engine.quality?.ddgiOpt ?? null,
          ddgiSource: engine.quality?.ddgiSource ?? null,
          upscaler: engine._backend?.method?.running?.upscaler ?? null,
        },
        devicePath: engine.quality?.describe?.()?.path?.path ?? (engine.draw ? 'game-owned' : 'unknown'),
        aliasMode: engine.renderer?.frame?.describe?.().memory?.aliasMode ?? (process.env.THREEDOG_NATIVE_ALIAS || 'unknown'),
        initialSave,
        initialCamera,
        noRt,
        noDdgi,
        warp,
        noUpscale,
        shot: !!shot,
      });
      const watchSections = diagnostic ? projectSections(values.get('--watch'), pixelArg) : null;
      const samples = observeSteps ? [] : null;
      const stepSet = observeSteps ? new Set(observeSteps) : null;
      let completedSteps = 0;

      await runFrames(engine, runCount, {
        press,
        shot,
        meter,
        allowBlank: flags.has('--allow-blank'),
        afterStep: async step => {
          completedSteps = step;
          if (stepSet?.has(step)) {
            const rec = await diagnostic.collectObservation(engine, {
              watch: watchSections,
              point: null,
              revision: observeRevision,
              conditions: buildConditions(),
            });
            samples.push({ step, record: rec });
          }
        },
      });

      // Drain any last-frame shader or GPU pipeline faults before certifying the run.
      if (engine.phase !== 'disposed' && !engine._closing) engine.faults?.drain?.();

      if (diagnostic && (completedSteps < runCount || engine.phase === 'disposed' || engine._closing || engine._runtime?.closed)) {
        throw Error(`Scripted run ended early at step ${completedSteps} of ${runCount}`);
      }

      // Check cumulative faults across the entire run (not only the 20-entry truncated `last` ring buffer).
      const faultSummary = engine.faults?.describe();
      const blockingLevels = diagnostic
        ? ['fatal', 'render', 'frame', 'material', 'pass']
        : ['fatal', 'render'];
      const hitLevel = faultSummary?.byLevel
        ? blockingLevels.find(lv => (faultSummary.byLevel[lv] ?? 0) > 0)
        : null;
      const failure = (hitLevel && faultSummary.firstByLevel?.[hitLevel])
        ?? faultSummary?.last.find(f => blockingLevels.includes(f.level));
      if (failure) throw Object.assign(Error(`Scripted draw failed at ${failure.where}: ${failure.message}`), { code: failure.code });

      if (diagnostic) {
        if (observeSteps) {
          if (samples.length !== observeSteps.length) {
            throw Error(`Incomplete multi-step observation: collected ${samples.length} of ${observeSteps.length} steps`);
          }
          pendingObservation = {
            version: 2,
            revision: observeRevision,
            frames: runCount,
            steps: observeSteps,
            samples,
          };
        } else {
          const [x, y] = pixelArg?.split(',').map(Number) ?? [];
          pendingObservation = await diagnostic.collectObservation(engine, {
            watch: watchSections,
            point: pixelArg ? { x, y } : null,
            revision: observeRevision,
            conditions: buildConditions(),
          });
        }
      }
      meter?.save(output + '.bench.json');
      runSucceeded = true;
    }
    else await untilDisposed(engine);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    // The abort signal precedes async renderer teardown. Join the same disposal.
    await engine.dispose();
  }

  // Publish only after full clean disposal so failed teardown never leaves a trusted observation file.
  if (diagnostic && runSucceeded && pendingObservation) {
    if (engine._disposeErrors?.length) {
      const firstErr = engine._disposeErrors[0];
      throw Error(`Engine disposal recorded ${engine._disposeErrors.length} error(s): ${String(firstErr?.message ?? firstErr)}`);
    }
    diagnostic.publishObservation(observeFile, pendingObservation);
  }
}
