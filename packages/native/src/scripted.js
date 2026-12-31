// Scripted runs of a native engine: a fixed number of frames with keys pressed on a schedule (bin/run.mjs --frames / --press / --shot, the check scripts).
// The engine's own loop is core's (core/engine/loop.js); this only calls engine._step once per frame, so a scripted frame is exactly what a test's
// engine._step(1 / 60) is: one fixed step, one frame-hook cycle, one draw, present.
import { resolve } from 'node:path';
import { STEP } from '../../engine/core/time/time.js';
import { codedError } from '../../engine/core/base/errorHints.js';

// Group inclusive ranges by key. Overlapping entries describe one continuous hold.
function parsePressSchedule(spec) {
  const byKey = new Map();
  if (spec == null || spec === '') return byKey;
  for (const entry of Array.isArray(spec) ? spec : [spec]) {
    if (typeof entry !== 'string') throw new TypeError('runFrames press expects a string or string[]');
    for (const item of entry.split(',')) {
      if (!item.trim()) continue;
      const match = /^([^:\s,]+)(?:\s*:\s*(\d+)(?:\s*-\s*(\d+))?)?$/.exec(item.trim());
      const start = Number(match?.[2] ?? 0), end = Number(match?.[3] ?? start);
      if (!match || !Number.isSafeInteger(end) || end < start)
        throw new TypeError('Invalid runFrames press range ' + item + '. Use KeyD:0-60,Space:10');
      const code = match[1];
      if (!byKey.has(code)) byKey.set(code, []);
      byKey.get(code).push({ start, end });
    }
  }
  return byKey;
}

/**
 * Run `frames` frames of 1/60 s: `update` (if given) runs in every fixed step like an engine.onFixed callback, the keys of `press` are down in their frames,
 * and `shot` gives the last PNG path or a map of completed steps to PNG paths (a flat one-colour frame throws `picture-blank` unless `allowBlank`). The real-time loop of a windowed engine is halted for the run, so nothing steps beside the script.
 * Throws when a gameplay error was recorded (engine._runtime.error): a stepped run does not throw on its own, so a check that ignored it would pass on a broken game.
 * Throws at once, with the fault's code, when the faults stopped the game (engine.faults fatal: a lost device, draws failing in a row).
 * @param {any} engine @param {number} frames
 * @param {{ meter?: { take(i:number):void, beginStep?:()=>void, endStep?:()=>void }, sample?: (frame: number) => void, afterStep?: (step: number) => void | Promise<void>, update?: (dt: number) => void, press?: string | string[] | null, shot?: string | Record<number, string> | null, allowBlank?: boolean }} [opts]
 * @returns {Promise<void>}
 */
export async function runFrames(engine, frames, { meter = null, sample = null, afterStep = null, update = null, press = null, shot = null, allowBlank = false } = {}) {
  if (!Number.isSafeInteger(frames) || frames < 0) throw new RangeError('runFrames: frames must be a non-negative safe integer');
  // A string captures the last picture as before. A map indexes completed steps (1..frames).
  const captures = new Map();
  if (shot != null && typeof shot !== 'string') {
    if (typeof shot !== 'object' || Array.isArray(shot) || !Object.keys(shot).length)
      throw new TypeError('runFrames shot expects a path or a nonempty map of step numbers to paths');
    const paths = new Set();
    const keyOf = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
    for (const [key, file] of Object.entries(shot)) {
      const step = Number(key);
      if (!Number.isSafeInteger(step) || String(step) !== key || step < 1 || step > frames ||
          typeof file !== 'string' || !file.trim() || paths.has(keyOf(file)))
        throw new TypeError('runFrames shot expects unique paths at completed steps 1..' + frames);
      captures.set(step, file);
      paths.add(keyOf(file));
    }
  }
  const schedule = parsePressSchedule(press);
  const hook = update ? engine.onFixed(update) : null;
  let halt;
  const held = new Map();
  let started = 0;
  const closed = () => engine.phase === 'disposed' || !!engine._closing || !!engine._runtime?.closed;
  try {
    if (!engine._runtime.halted) halt = engine.mod.get('halt').take({ owner: 'scripted-run', value: true });
    if (shot && frames && engine._runtime.headless && !closed()) engine.ui?._prepareShot?.();
    for (let frame = 0; frame < frames && !closed(); frame++) {
      for (const [code, ranges] of schedule) {
        const active = ranges.some(r => frame >= r.start && frame <= r.end);
        if (active) {
          // A physical hold may have ended during this interval. Reacquire on the next sample.
          const release = engine.input._scriptPress(code);
          if (release) held.set(code, { frame, release });
        } else if (held.has(code)) {
          held.get(code).release?.();
          held.delete(code);
        }
      }
      meter?.take(frame);
      sample?.(frame);
      meter?.beginStep?.();
      try {
        const flight = engine._step(STEP, { describe: false });
        if (flight) await flight;
      } finally { meter?.endStep?.(); }
      started = frame + 1;
      // A synchronous renderer can otherwise starve worker messages for the entire capture.
      if (shot && frame + 1 < frames) await new Promise(resolve => setImmediate(resolve));
      // the faults' fatal exit (a lost device) halts the loop and disposes the engine a moment later: stop at this frame with its error, not at the
      // caller's next GPU call (a readPixels on a dead device or a disposed engine names something unrelated)
      const stop = engine.faults?.describe().stopped;
      if (stop) {
        // let the fatal exit finish first (its save and dispose run async, 5 s at most): the caller's throw usually ends the process, and one that ends with the
        // device half torn down crashes in the addon on the way out
        for (let t = 0; engine.phase !== 'disposed' && t < 100; t++) await new Promise(r => setTimeout(r, 50));
        throw codedError(engine.faults.describe().last.findLast(f => f.level === 'fatal')?.code ?? 'native-frame-failing', `scripted run stopped at frame ${frame}: ${stop.replace(/ \[[a-z0-9-]+\]$/, '')}`);
      }
      if (captures.has(started) && !closed()) {
        engine.writePng(captures.get(started), { allowBlank });
        captures.delete(started);
      }
      if (afterStep && !closed() && !engine._runtime.error) {
        await afterStep(started);
      }
    }
  } finally {
    for (const { frame, release } of held.values()) release?.(frame >= started);
    hook?.remove();
    halt?.remove();
  }
  // Close the last measured interval before CLI readback. In-game captures
  // and any intermediate shots remain part of the steps that requested them.
  if (started) meter?.take(started);
  if (captures.size || (typeof shot === 'string' && shot && (started < frames || closed())))
    throw Error('runFrames stopped before all requested shots');
  if (typeof shot === 'string' && shot) engine.writePng(shot, { allowBlank });
  const err = engine._runtime.error;
  if (err) throw new Error(`gameplay error during the scripted run: ${err.where}: ${err.message}`);
  if (started < frames) throw Error(`runFrames stopped after ${started} of ${frames} requested steps`);
}

/** Resolve when the engine is disposed (the window was closed, a signal handler called dispose): what a live run waits for. @param {any} engine @returns {Promise<void>} */
export async function untilDisposed(engine) {
  // Abort closes the shared scope. The Native device and audio can still be
  // closing, so join the already running disposal before allowing a restart.
  if (!engine.signal.aborted) await new Promise(resolve => {
    engine.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await engine.dispose();
}
