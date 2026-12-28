import { Audio } from '../audio/Audio.js';
import { safe, SOFT } from './loop.js';

export function installAudio(e, { audio }) {
  e.audio = new Audio(e, audio);
  e._runtime.sound = dt => safe(e, 'audio.tick', e.audio._tick, SOFT, e.audio, dt);
}
