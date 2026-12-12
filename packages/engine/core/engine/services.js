// Engine services: the objects every engine owns besides rendering (events, i18n, saves, input, audio, assets, clock, ops, jobs, streaming...).
// Split out of the Engine constructor so it stays readable.
// The true order. At run time services call each other in a cycle (commits, ui, session, input, i18n, saves, clock, stacks, time), always through engine.x when a call
// happens, and nothing runs until createEngine returns. So the only order that counts is what a constructor reads itself:
//   i18n -> saves (its strings); events + saves -> stacks._hook; stacks + events -> input; stacks + saves -> time -> _poses; saves -> vars; ops -> defineSkipOp; events -> control.
//   saves.define calls set the order parts save and load: stacks, time, vars, random, scene, then the modules.
//   Made in Engine.js: stacks before this function (drawing parts define points); post, ui and page after it, so a constructor here must not touch those three.
//   Input binds keys before time exists, so an entry taken then is stamped 0 (Stacks._nowOf), which is what the calendar reads at that moment anyway.
// A new service goes below everything its constructor reads, and its line is added here; tests/specs/services-order.mjs fails when a constructor reads a service made after it.
// Splitting this into "construct all, then connect" would give some ten constructors a second method and the connect step would still keep the save order, so it stays one list.
import { Events } from '../base/Events.js';
import { Wraps } from '../ops/wrap.js';
import { I18n } from '../base/I18n.js';
import { Saves } from '../saves/Saves.js';
import { Session } from '../saves/session.js';
import { Input } from '../input/Input.js';
import { Audio } from '../audio/Audio.js';
import { Assets } from '../assets/Assets.js';
import { Vars } from '../base/Vars.js';
import { Budget } from '../inspect/Budget.js';
import { Rays } from '../scene/Rays.js';
import { Random } from '../base/Random.js';
import { UrlState } from '../inspect/UrlState.js';
import { Jobs } from '../threads/Jobs.js';
import { Threads } from '../threads/Threads.js';
import { Commits } from '../threads/Commits.js';
import { codedError } from '../base/errorHints.js';
import { reportError } from '../base/errors.js';
import { Ops } from '../ops/Ops.js';
import { Pose } from '../scene/pose.js';
import { Cameras } from '../scene/cameras.js';
import { Stream } from '../stream/Stream.js';
import { Batching } from '../stream/Batching.js';
import { defineHoldStacks } from '../ops/holds.js';
import { Control } from '../ops/control.js';
import { Players } from '../ops/players.js';
import { StepPoses } from '../scene/stepPoses.js';
import { Time } from '../time/time.js';
import { describeApi } from '../inspect/Describe.js';
import { reportListenerError } from '../base/errors.js';
import { DEV } from '../base/validate.js';
import { defineSkipOp } from '../time/skip.js';
import { installThings } from '../scene/thingOps.js';
import { watchGameLights } from '../scene/gameLights.js';

/**
 * Create the engine services on `engine` (called once from the Engine constructor, after the renderer, scene and uniforms exist).
 * @param engine  the engine under construction
 * @param o  the createEngine options these services read, already defaulted by the constructor
 */
export function createServices(engine, { canvas, validate, locale, strings, saveKey, joystick, blockBrowserKeys, bindings, audio, decoders, budget, seed, headless, urlState, threads, batching, movement }) {
  // DEV, not import.meta.env.DEV: the npm test bundle is a production build that sets THREEDOG_TEST, and the spelling check must run there too
  engine.events = new Events({ check: DEV && validate !== false,
    onError: (name, err) => reportListenerError(engine, name, err), now: () => engine.time.tick });   // listener errors are handled by severity (errors.js)
  engine.i18n = new I18n(engine, { locale, strings });
  engine.saves = new Saves(engine, { prefix: saveKey + '-' });
  engine.session = new Session(engine);          // new game / continue / back to title from a clean slate (session.js)
  // shared quantities (stacks.js): engine.mod(name, { owner, mul | add | set | clamp, for }) is the one way several systems change one
  engine.mod._hook();   // one registry, made early by Engine.js (drawing parts register points); saves and events hook in now
  engine.input = new Input(engine, canvas, { joystick, bindings, blockBrowserKeys, devices: engine.host.devices.bind, pads: engine.host.devices.pads });
  engine.events.on('ui:open', id => engine._openWindows.add(id));
  engine.events.on('ui:close', id => engine._openWindows.delete(id));
  engine.audio = new Audio(engine, audio);
  engine._decoders = decoders;
  engine.assets = new Assets(engine);
  engine.control = new Control(engine, movement);          // who decides where each character goes (control.js): one holder in charge per character
  engine.players = new Players(engine);                    // the people playing: input, body, bag (players.js)
  // module methods (wrap.js): engine.wrap(engine.inventory.Container.prototype, 'change', (next, ...a) => ...) is the one way to change what a public method does
  engine._wraps = new Wraps(engine);
  engine.wrap = (target, method, fn, o) => engine._wraps.wrap(target, method, fn, o);
  engine.time = new Time(engine);                // time channels: world, player, the game's own (time.js)
  engine._poses = new StepPoses(engine);         // characters and rigid bodies drawn between fixed steps (stepPoses.js)
  engine.vars = new Vars(engine);                // story flags and counters
  engine.dev.budget = new Budget(engine);        // performance budget (default off)
  if (budget) engine.dev.budget.enable(budget);
  engine.rays = new Rays(engine);        // ray registry: engine.rays.cast / pick
  Object.assign(engine, describeApi(engine));     // describe (and describe.text) / explain, see Describe.js
  engine.random = new Random(seed ?? (headless ? 1 : Date.now()));   // wall-clock: differs per run when no seed is given
  engine.saves.define('random', { scope: 'local', atomic: true, save: () => engine.random.toJSON(), load: d => engine.random.fromJSON(d) });
  engine._urlState = new UrlState(engine, { fromUrl: urlState });
  // who holds the engine still: three named stacks (stacks.js: same owner rules as every shared quantity, holders in describe); freeze in holds.js (halt is engine.dev.halt)
  defineHoldStacks(engine);
  engine._commits = new Commits(engine, {
    report: reportError,
    noFallback: () => codedError('commit-fallback', 'commits.request() needs a fallback: it is computed on the main thread when due and the result is not ready (so the outcome never depends on machine speed); pass fallback: () => ...'),
  });         // background results that affect gameplay take effect on a fixed tick (see Commits.js)
  engine.ops = new Ops(engine);                  // one entry point for actions (define / run / can / list / recent), see Ops.js
  engine.cameras = new Cameras(engine);          // virtual cameras with priority (cameras.js); inert until a camera is added
  engine._pose = new Pose(engine);               // engine.dev.pose: a camera pose for a picture (pose.js)
  defineSkipOp(engine);                        // 'time.skip', behind engine.time.skip (skip.js)
  installThings(engine);                       // engine.add registry, thing.set / remove, 'scene' save part
  watchGameLights(engine);                     // plain PointLight / SpotLight: light budget, shadow switch (gameLights.js)
  engine.dev.wire();                             // engine.dev (made in Engine.js): its override chain follows loads from here on (dev.js)
  engine.jobs = new Jobs(engine);                // frame-spread job scheduler
  engine.threads = new Threads(threads, engine.host.cores());       // worker pool (see Threads.js); workers start only when a lane is used
  // spatial stream-in and the stream sources (where the world is loaded: stream, models, terrain, colliders read them)
  engine.stream = new Stream(engine);
  engine.cameras._startSources();                // the local player's live camera is a stream source (display centre): it needs the stream
  engine.gfx.batching = new Batching(engine, batching);   // repeated static models drawn as InstancedMesh batches (Batching.js)
}
