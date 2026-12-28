// Construction order is shared by all hosts. Optional installers own their frame hooks.
import { Events } from '../base/Events.js';
import { I18n } from '../base/I18n.js';
import { Input } from '../input/Input.js';
import { Assets } from '../assets/Assets.js';
import { Random } from '../base/Random.js';
import { UrlState } from '../inspect/UrlState.js';
import { Commits } from '../threads/Commits.js';
import { codedError } from '../base/errorHints.js';
import { reportError } from '../base/errors.js';
import { Batching } from '../stream/Batching.js';
import { defineHoldStacks } from '../ops/holds.js';
import { StepPoses } from '../scene/stepPoses.js';
import { Time } from '../time/time.js';
import { describeApi } from '../inspect/Describe.js';
import { reportListenerError } from '../base/errors.js';
import { DEV } from '../base/validate.js';
import { watchGameLights } from '../scene/gameLights.js';

export function createServices(engine, options) {
  const { canvas, validate, locale, strings, joystick, blockBrowserKeys, bindings, decoders, seed, headless, urlState, batching } = options;
  const services = engine._services;
  engine.events = new Events({ check: DEV && validate !== false,
    onError: (name, err) => reportListenerError(engine, name, err), now: () => engine.time.tick });
  engine.i18n = new I18n(engine, { locale, strings });
  // Settings and saves share the game namespace even when save slots are disabled.
  engine._storagePrefix = options.saveKey + '-';
  services?.state?.(engine, options);
  engine.mod._hook?.();
  engine.input = new Input(engine, canvas, { joystick, bindings, blockBrowserKeys, devices: engine.host.devices.bind, pads: engine.host.devices.pads });
  engine.events.on('ui:open', id => engine._openWindows.add(id));
  engine.events.on('ui:close', id => engine._openWindows.delete(id));
  services?.audio?.(engine, options);
  engine._decoders = decoders;
  Object.assign(engine, describeApi(engine));
  engine.assets = engine.host.createAssets?.(engine) ?? new Assets(engine);
  engine.time = new Time(engine);
  engine._poses = new StepPoses(engine);
  services?.connectTools?.(engine, options);
  engine.random = new Random(seed ?? (headless ? 1 : Date.now()));   // wall-clock: non-scripted game seed
  engine._urlState = new UrlState(engine, { fromUrl: urlState });
  defineHoldStacks(engine);
  engine._commits = new Commits(engine, {
    report: reportError,
    noFallback: () => codedError('commit-fallback', 'commits.request() needs a fallback: it is computed on the main thread when due and the result is not ready (so the outcome never depends on machine speed); pass fallback: () => ...'),
  });         // background results that affect gameplay take effect on a fixed tick (see Commits.js)
  if (services?.rays) engine.rays = new services.rays(engine);
  services?.actions?.(engine);
  services?.gameplay?.(engine, options);
  services?.cameras?.(engine);
  engine.saves?.define('random', { scope: 'local', atomic: true, save: () => engine.random.toJSON(), load: d => engine.random.fromJSON(d) });
  watchGameLights(engine);
  services?.tasks?.(engine, options);
  services?.streaming?.(engine, options);
  engine.gfx.batching = new Batching(engine, batching);
}
