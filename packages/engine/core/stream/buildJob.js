// The one build pipeline of the distance loaders (engine.stream entries, world models): every step of building a thing goes through engine.jobs, so the
// whole build counts in the one frame budget.
//   1. build() runs in a job step (nearest first by priority);
//   2. a returned Promise is awaited; its result is handled in a job step of its own (an async result attached in the callback ran outside every budget);
//   3. after start, an object bringing a material the renderer has not drawn is readied first (engine.gfx.prepareStep: textures uploaded, shaders compiled off the
//      frame), then attached in another job step, so the frame that first shows it does not hitch;
//   4. a result that arrives after engine.dispose (or whose attach step was still queued when dispose dropped the jobs) goes to dispose(obj, true) only.
// The caller owns what "wanted" means (a stream entry back in range, a world record still asking for this model) and what attaching is: buildJob only asks.
//   buildJob(engine, { build, priority, wanted, done, fail, dispose, arrived, prepare, now, haltedNow })
// Two caller choices. prepare: false attaches without waiting for readying: world models are gameplay (a near NPC's character, a prop's collider, what
// world.view and control answer), so when they exist must follow steps, never how fast the GPU compiles (an engine.dev.step that waits on no compile, a
// save read back to the same bits); their first draw compiles what is new. now: true runs the build step on the spot instead
// of queueing it (world.refresh(): the caller asked for the model now); an async result still comes back through a job step.
// Ends in exactly one of done(obj) / done(null) / fail(err), except after engine.dispose (dispose(obj, true) only: the caller's counts were cleared with the engine).
import { reportError } from '../base/errors.js';

/** engine → attach steps queued for results that arrived outside a frame: engine.dispose drops the jobs queue, and those objects still need their dispose */
const attaching = new WeakMap();

/**
 * @internal Queue one build. Options:
 *   build()           makes the object (or a Promise of it); called in a job step, only while wanted()
 *   priority          engine.jobs priority of every step (higher first)
 *   wanted()          still wanted? asked before build, before readying and before done; default always
 *   done(obj)         in a job step: obj is ready to attach (what build gave, null / undefined included); done(null) also ends a build that stopped being wanted.
 *                     A throw counts as a failure (fail); the caller frees what it made before throwing
 *   fail(err)         build threw or rejected, readying failed, or done threw
 *   dispose(obj, late) frees an object nobody will attach: no longer wanted, readying threw, or late (after engine.dispose: only the caller's own cleanup may run)
 *   arrived()         a result came back outside a frame and queued its job step (a halted engine runs no frame: whoever waits for the build drives engine.jobs)
 *   prepare           false: attach without engine.gfx.prepareStep (see the file header); default true
 *   now               true: the build step runs inside this call, not as a queued job; default false
 *   haltedNow         true: on a halted engine outside a step, an async result runs its next step as it arrives instead of queueing it; default false
 * @param {any} engine
 * @param {{ build: () => any, label?: string, priority?: number, wanted?: () => boolean, done: (obj: any) => void, fail: (err: any) => void, dispose: (obj: any, late: boolean) => void, arrived?: () => void, prepare?: boolean, now?: boolean, haltedNow?: boolean }} o
 */
export function buildJob(engine, o) {
  const wanted = o.wanted ?? (() => true), priority = o.priority ?? 0;
  const gone = () => engine.phase === 'disposed';
  const late = obj => { if (obj) try { o.dispose(obj, true); } catch (err) { reportError(engine, err, 'build after dispose', { soft: true }); } };
  // a result that arrived in a promise callback: its next step is a job of its own at the same priority
  const inJob = (obj, stage, fn) => {
    if (gone()) return late(obj);
    // halted, outside a step: no frame will run engine.jobs and there is no frame budget to keep, so a world model is attached as it arrives (what a halted
    // test or tool reads after its step and one await); a stream entry still waits for the next step's jobs phase
    if (o.haltedNow && engine._runtime.halted && !engine.time.stepping) { try { fn(); } catch (err) { o.fail(err); } o.arrived?.(); return; }
    let set = attaching.get(engine); if (!set) attaching.set(engine, set = new Set());
    const a = { obj, late };
    set.add(a);
    engine.jobs.add(() => {
      if (!set.delete(a)) return;   // dropBuildJobs already handed it to dispose
      if (gone()) late(obj); else fn();
    }, { priority, label: o.label ? o.label + ' ' + stage : stage }).catch(err => { set.delete(a); o.fail(err); });
    o.arrived?.();
  };
  const finish = obj => {
    if (!wanted()) { if (obj) o.dispose(obj, false); o.done(null); return; }
    o.done(obj);
  };
  const prepareFailed = (obj, err) => {
    if (gone()) return late(obj);
    try { o.dispose(obj, false); } catch (e2) { reportError(engine, e2, 'build', { soft: true }); }
    throw err;
  };
  // ready obj's textures and shaders first, then attach; an object nobody owns yet is freed if readying throws (a retry would build a second one beside it)
  const show = obj => {
    if (gone()) return late(obj);
    let wait = null;
    try { wait = o.prepare !== false && obj && !obj.parent && wanted() ? engine.gfx.prepareStep(obj) : null; }
    catch (err) { return prepareFailed(obj, err); }
    if (wait) wait.then(() => inJob(obj, 'attach', () => finish(obj)), err => prepareFailed(obj, err)).catch(o.fail);
    else finish(obj);
  };
  const step = () => {
    if (!wanted()) return o.done(null);
    const cost = engine._runtime.budget?.cost;
    const t0 = cost ? performance.now() : 0, r = o.build();   // measure: the streaming build step
    cost?.end('stream', t0);
    if (r && typeof r.then === 'function') return r.then(obj => inJob(obj, o.prepare === false ? 'attach' : 'prepare', () => show(obj)), o.fail);
    show(r);   // synchronous build: attached on the spot when nothing needs readying
  };
  if (!o.now) { engine.jobs.add(step, { priority, label: o.label }).catch(o.fail); return; }
  try { step(); } catch (err) { o.fail(err); }
}

/** @internal engine.dispose dropped the jobs queue: results whose attach step was still queued go to their caller's dispose (a lease, a body) */
export function dropBuildJobs(engine) {
  const set = attaching.get(engine); if (!set) return;
  const left = [...set]; set.clear();
  for (const a of left) a.late(a.obj);
}
