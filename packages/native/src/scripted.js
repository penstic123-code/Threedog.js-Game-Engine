// Scripted runs of a native engine: a fixed number of frames with keys pressed on a schedule (bin/run.mjs --frames / --press / --shot, the check scripts).
// The engine's own loop is core's (core/engine/loop.js); this only calls engine.dev.step once per frame, so a scripted frame is exactly what a test's
// engine.dev.step(1 / 60) is: one fixed step, one frame-hook cycle, one draw, present.
import { STEP } from '../../engine/core/time/time.js';
import { codedError } from '../../engine/core/base/errorHints.js';

/** Parse "KeyD:0-60,Space:10-15" into [{ code, start, end }] (frame numbers, both ends included). */
function parsePressSchedule(spec) {
  if (!spec) return [];
  const items = Array.isArray(spec) ? spec : String(spec).split(',');
  return items.filter(Boolean).map(entry => {
    const [code, range] = entry.trim().split(':');
    const [a, b] = (range || '0-0').split('-').map(Number);
    return { code: code.trim(), start: a, end: Number.isFinite(b) ? b : a };
  });
}

/**
 * Run `frames` frames of 1/60 s: `update` (if given) runs in every fixed step like an engine.onFixed callback, the keys of `press` are down in their frames,
 * and `shot` (a path) gets the last picture as a PNG (a flat one-colour frame throws `picture-blank` unless `allowBlank`). The real-time loop of a windowed engine is halted for the run, so nothing steps beside the script.
 * Throws when a gameplay error was recorded (engine.dev.error): a stepped run does not throw on its own, so a check that ignored it would pass on a broken game.
 * Throws at once, with the fault's code, when the faults stopped the game (engine.faults fatal: a lost device, draws failing in a row).
 * @param {any} engine @param {number} frames
 * @param {{ sample?: (frame: number) => void, update?: (dt: number) => void, press?: string | string[] | null, shot?: string | null, allowBlank?: boolean }} [opts]
 * @returns {Promise<void>}
 */
export async function runFrames(engine, frames, { sample = null, update = null, press = null, shot = null, allowBlank = false } = {}) {
  const hook = update ? engine.onFixed(update) : null;
  const halt = engine.dev.halted ? null : engine.dev.halt('scripted-run');   // a headless engine is halted already
  const schedule = parsePressSchedule(press);
  const held = new Set();
  try {
    for (let frame = 0; frame < frames && engine.phase !== 'disposed'; frame++) {
      for (const item of schedule) {
        const active = frame >= item.start && frame <= item.end;
        if (active && !held.has(item.code)) { held.add(item.code); engine.input._keyDown(item.code, 'keyboard'); }
        else if (!active && held.has(item.code)) { held.delete(item.code); engine.input._keyUp(item.code); }
      }
      sample?.(frame);
      const flight = engine.dev.step(STEP, { describe: false });
      if (flight) await flight;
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
    }
  } finally {
    for (const code of held) engine.input._keyUp(code);
    hook?.remove();
    halt?.remove();
  }
  if (shot) engine.writePng(shot, { allowBlank });
  const err = engine.dev.error;
  if (err) throw new Error(`gameplay error during the scripted run: ${err.where}: ${err.message}`);
}

/** Resolve when the engine is disposed (the window was closed, a signal handler called dispose): what a live run waits for. @param {any} engine @returns {Promise<void>} */
export function untilDisposed(engine) {
  return new Promise(resolve => {
    if (engine.signal.aborted) resolve();
    else engine.signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
