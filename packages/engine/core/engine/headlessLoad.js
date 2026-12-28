// Headless loading after start: a headless engine (?threedog-headless, createEngine({ headless: true })) has no real-time loop, so after start()
// nothing runs frames unless someone calls step(). Anything that makes the world load again after start (a species added with
// vegetation.define, terrain.density, a teleport, a level swap) queued its work and waited for frames that never came: the page sat on
// "waiting for module terrain" forever, while the same page in a live browser loaded within a second.
//
// Why a load pump and not "step more" in the tools: step() is synchronous, and chunk results come back from workers between tasks, so no
// number of steps inside one call can finish a load. Only frames spread over real time can, which is what a live loop gives. So while the
// world is not settled, the headless engine runs the same loading frame start() runs (frame hooks, stream, jobs; game time does not move:
// dt 0, jobs drain deterministically), on a timer. A settled world runs nothing, so step()-driven tests keep their exact frame count.
//
// dev.state.applied waits for it too (Engine.js): screenshots, npm test and the dev bridge wait on dev.state.applied, so a load that began after
// start is finished before they capture. A load that never settles stops holding dev.state.applied at whenSettled's limit with one warning naming who is still waiting, so a stuck module cannot hang a tool.
import { DEV, warnOnce } from '../base/validate.js';
import { coded, codedError } from '../base/errorHints.js';

const TICK_MS = 16;   // one loading frame per ~60 Hz tick: the same pace a live loop gives the workers
const IDLE_MS = 100;  // slower poll once settled, so an idle headless engine burns minimal CPU

/** Modules whose isReady(e) is false or whose init is not finished. Failed / disabled / disposed / blocked ones are skipped, so a non-critical failure never stalls start or loading; one still
 *  initializing (installed after start) counts, or the page would read settled while its init runs @internal */
export function unreadyModules(e) {
  const out = [];
  for (const m of e._modules.values()) {
    const st = e._modState?.get(m.name);
    if (st === 'failed' || st === 'disabled' || st === 'disposed' || e._modBlocked?.has(m.name)) continue;
    if (st === 'registered' || st === 'initializing' || (m.isReady && !m.isReady(e))) out.push(m);   // init not run or not finished counts for a module with no isReady too (rigid's Rapier, a game module's own init)
  }
  return out;
}

/** Current readiness for startup, level transitions and the headless pump. Timing samples are historical only. */
export function readiness(e) {
  const waiting = unreadyModules(e);
  const streamReady = e._runtime.settled?.() !== false;
  const blockers = waiting.map(m => m.name);
  if (!streamReady) blockers.push('the stream (required nearby builds)');
  for (const task of e.loading.tasks.values()) {
    if (task.kind === 'step' && task.critical && task.state === 'build') blockers.push('step ' + task.name);
  }
  return { waiting, streamReady, blockers };
}

export function unsettled(e) { return readiness(e).blockers; }

/** The error of a settle that did not come, in the words unsettled() gives */
const stalled = e => codedError('module-not-ready', `Still waiting after ${Math.round(e.loading.timeoutMs / 1000)} s for: ${unsettled(e).join(', ')}. A module, critical step or required nearby build is still pending; fix that, or raise engine.loading.timeoutMs if the load is only slow`);

/**
 * @internal The one wait for "ready to play": true once nothing is unsettled, checked per engine frame so step() advances it too; false as soon as valid() stops holding. It rejects (module-not-ready,
 * naming who still waits) after engine.loading.timeoutMs. start(), flow's transition, level:playable and the headless pump all read this, so the question has one answer and one limit.
 */
export function whenSettled(e, valid = () => true, rearm = false) {
  const now = () => !valid() ? false : unsettled(e).length ? null : true;
  const first = now();
  if (first !== null) return Promise.resolve(first);
  // rearm: a load during play (a level, a flow transition) passes it, since its start-up cost is not play either: timing is cleared again once it settles
  // (loop.js startPlayTiming). The headless pump does not: chunks streaming in while walking are play, and their spikes must stay visible
  if (rearm) e._playTiming = false;
  const since = performance.now();   // measure: wall clock, so a wait with no frames to run on still ends
  let h;
  const settled = new Promise((res, rej) => {
    h = e.onFrame(() => {
      try { const r = now(); if (r !== null) { h.remove(); res(r); } } catch (err) { h.remove(); rej(err); }   // a throwing isReady ends the wait: this hook's error would reach no waiter
    });
  });
  return e.loading._limit(settled, () => now() === null ? since : null, () => { h.remove(); return stalled(e); });
}

/** @internal start(): begin pumping loading frames for a headless engine (no-op for a live one, its loop already runs frames) */
export function startHeadlessLoad(e) {
  if (!e._runtime.headless || e._headlessLoad) return;
  const s = e._headlessLoad = { watching: false, stalled: false };
  let timer;
  const stop = () => clearTimeout(timer);
  e.signal?.addEventListener('abort', stop, { once: true });
  const tick = () => {
    if (e.phase === 'disposed') return;
    const busy = unsettled(e).length > 0;
    // a game step still in engine.loading.track() may finish only through frames (a chunked world requests its next blocks in a frame hook): a live loop
    // gives it those frames, so the pump does too. Without this the headless page sat at "still loading" until a tool stepped it, one reply round per call
    const tracked = !busy && e.loading.list({ kind: 'step', phase: 'build' }).length > 0;
    if (!busy) s.stalled = false;
    if (tracked) e._frameHooks(0, true);
    else if (busy) {
      if (!s.watching && !s.stalled) {
        s.watching = true;
        whenSettled(e).catch(err => { s.stalled = true; if (DEV) warnOnce(coded('module-not-ready', `headless load after start: ${err.message}; dev.state.applied no longer waits for it`)); }).finally(() => { s.watching = false; });
      }
      // the same loading frame start() runs while it waits (startup.js _waitReady): frame hooks, stream, jobs; game time stays put
      // (no input.endFrame: a key a test pressed before its next step() must still read as just pressed there)
      e._frameHooks(0, true);
    }
    timer = setTimeout(tick, busy || tracked ? TICK_MS : IDLE_MS);   // main-loop: a headless engine's stand-in for the live frame loop while something is loading
  };
  tick();
}

/** @internal dev.state.applied: true when the world is settled (or its post-start load gave up after timeoutMs); always true for a live engine */
export function headlessSettled(e) {
  const s = e._headlessLoad;
  return !s || s.stalled || !unsettled(e).length;
}
