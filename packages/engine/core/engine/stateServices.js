import { Saves } from '../saves/Saves.js';
import { Session } from '../saves/session.js';

export function installState(e, _options, { files = true, restart = true } = {}) {
  e.saves = new Saves(e, { prefix: e.storageKey(''), files });
  e.session = new Session(e, { restart });
  e._runtime.isSetup = () => e.session.booting;
  e._runtime.streamState = {
    get generation() { return e.saves.generation; },
    get replacing() { return e.saves.replacing; },
    settled: () => e.saves.settled(),
  };
  if (files) e._runtime.prepareState = () => e.saves.summariesReady();
  if (files) e._runtime.drain = () => { e.saves._endLive(false); return e.saves.flush(); };
  e._runtime.capture = () => e.session._capture();
}
