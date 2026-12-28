// engine._tools: the one door packages/tools has into the engine's internals, for what no game needs: draw a frame while halted, run the frame hooks, hand a halt back, read
// the light watch. Why a door and not the private names: about twenty sites in tools called them directly, so renaming one in core broke a tool with no error until it ran. Now core can
// rename freely behind these words, and rule R68 fails any other reach from packages/tools. Internal: on no public page, not in the types.
import { fixedSteps, STEP } from '../time/time.js';

/** @param {any} e @returns {any} */
export const toolDoor = e => ({
  /** Draw one frame; hooks false leaves the frame hooks out @param {number} dt @param {boolean} [hooks] */
  render: (dt, hooks) => e._render(dt, hooks),
  /** Run the frame hooks with no draw, the way a halted frame does @param {number} dt @param {boolean} [halted] */
  frameHooks: (dt, halted) => e._frameHooks(dt, halted),
  /** Hand back the halt this owner took @param {string} owner */
  resume: owner => e.dev._unhalt(owner),
  /** The installed modules by name (the Map engine._modules): which modules a page has */
  get modules() { return e._modules; },
  /** The queue of background results (core/ops/commits.js): pending says whether a worker reply is still due */
  get commits() { return e._commits; },
  /** What the light watch saw (lightWatch.js) */
  get lightWatch() { return e._lightWatch; },
  /** The picture check is rendering: what it changes and puts back is not the game's */
  get probing() { return e._probing; },
  set probing(on) { e._probing = on; },
  /**
   * engine.dev.step(seconds, opts) for the tools, with worker replies: the same fixed steps and frame hooks, run one frame (frameEvery fixed steps) at a time, and
   * after a frame that left lane tasks open, the replies get the rest of that frame's real time (k / 60 s, at least one yield) to land before the next.
   * Why: step() is synchronous, so a reply (a Worker message, or a local answer on a microtask) could only land between two step() calls; a pipeline
   * driven by replies (request -> reply -> jobs -> next request) moved one round per tool call (living planet: step 80 built 18 chunks). Here workers
   * get the time a live loop would give them, never more: a lane that is always busy (a simulation asked every frame) costs at most real time, where
   * waiting for every reply made a 10 s step take 34 s. With no task open nothing waits, so the frames are those of one step() call.
   * Like step(seconds, { render: false, describe: false }): the caller draws.
   * @param {number} seconds @param {{ frameEvery?: number }} [opts]
   */
  step: async (seconds, { frameEvery = 2 } = {}) => {
    const n = fixedSteps(seconds);
    if (!(n > 0) || !Number.isFinite(seconds)) { e.dev.step(seconds, { render: false, describe: false }); return; }   // 0, or a bad value step() reports
    // _step closes a frame on ++since >= frameEvery or the last step. Even a zero interval consumes one step.
    const every = Math.max(1, Math.ceil(frameEvery)) || n;
    for (let done = 0; done < n && e.phase !== 'disposed';) {
      const k = Math.min(every, n - done), t0 = performance.now();   // wall-clock: the frame's real time is what replies may use
      const flight = e.dev.step(k * STEP, { render: false, frameEvery, describe: false });
      if (flight) await flight;   // only an async data step makes it a Promise: no await (no microtask yield) otherwise
      done += k;
      if (e.threads?.open) await e.threads.idle(k * STEP * 1000 - (performance.now() - t0));   // wall-clock
    }
  },
  /** Whether a material is a debug view's stand-in, not one of the game's @param {any} m */
  standIn: m => !!m?.userData?._dbgOf,
});
