// Test scene for the audio system (tests/specs/audio.mjs): buses, sounds by name (variants, cooldown, voice limit, 3D), the ambience
// rule table, music rules and stems, ducking, the settings sliders. No real listening: the spec reads gains and counters.
import { createEngine, world, music, flow, followRig, topDownRig, shotRig, THREE } from '../../index.js';
import { triggers, content } from '@threedog/kits/rpg';
import { calendar, sky, weather, ambience, settings } from '@threedog/kits/open-world';
import { runParityScenario } from './parity-scenario.js';

// sound files made in the page (a built test page has no static files to fetch): a mono 16-bit sine WAV as a blob: URL
function wav(freq, seconds = 1) {
  const rate = 8000, n = rate * seconds, buf = new DataView(new ArrayBuffer(44 + n * 2)), str = (o, t) => [...t].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); buf.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, 1, true);
  buf.setUint32(24, rate, true); buf.setUint32(28, rate * 2, true); buf.setUint16(32, 2, true); buf.setUint16(34, 16, true); str(36, 'data'); buf.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) buf.setInt16(44 + i * 2, Math.sin(i / rate * freq * 2 * Math.PI) * 8000, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
const [a, b, c] = [wav(220), wav(330), wav(440)];
// a tiny synth the spec can count: a 0.2 s tone, or a loop object when asked to loop
const ping = (a, p, out) => {
  if (p.loop) { const o = a.ctx.createOscillator(); o.frequency.value = 220; o.connect(out); o.start(); return { stop: t => o.stop(t) }; }
  a.playTone({ freq: 660 * p.pitch, dur: 0.2, out }); return 0.2;
};
const engine = createEngine({ canvas: document.getElementById('view'), saveKey: 'threedog-audio-test', audio: {
  levels: { voice: 0.9 },   // a game bus of its own
  sounds: {
    hit: [a, b, c],
    ping: {},
    slow: { src: 'ping', cooldown: 0.5 },
    buzz: { src: 'ping', voices: 2 },
    hum: { src: 'ping', loop: true },
  },
  ambience: [{ sound: 'hum', when: { state: 'combat' }, volume: 0.5, fade: 0.1 }],
  music: { tracks: { calm: a, fight: { url: a, stems: [{ url: b, at: [0.5, 1] }] } },
    rules: [{ track: 'fight', when: { state: 'combat' }, priority: 5 }, { track: 'calm' }], hold: 0, interval: 0.1 },
} });
engine.assets.manifest({ name: 'audio-test', sounds: { ping } });   // the synth is a sound asset; the rules above only say how it plays
engine.use(world(), calendar({ time: 0.5 }), sky(), weather({ start: 'clear' }), triggers(), ambience({ interval: 0.1 }), music(), settings(), flow(), content());
engine.cameras.add(followRig());
const ground = new THREE.Mesh(new THREE.PlaneGeometry(50, 50).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x8a9a7a }));
engine.add(ground);
window.runParity = runParityScenario;   // tools in the native package play the same scenario on the other runtime (native/examples/audio-parity-check.mjs)
window.engine = engine; window.__flow = flow; window.THREE = THREE;   // the spec makes an Object3D for a positional sound to follow
Object.assign(window, { followRig, topDownRig, shotRig });   // and adds cameras of its own (the listener specs)
// what a positional voice is heard at: the panner's own distance model on its position in the listener's frame (the Web Audio listener stays at the origin)
window.pannerGain = h => { const n = h.panner, d = Math.hypot(n.positionX.value, n.positionY.value, n.positionZ.value), c = Math.min(Math.max(d, n.refDistance), n.maxDistance);
  return { dist: d, gain: 1 - n.rolloffFactor * (c - n.refDistance) / (n.maxDistance - n.refDistance) }; };
// the panner's values are AudioParams: .value shows a placement only after the audio thread rendered past it, and in a headless browser the clock can stand
// still for frames after resume() ('running' already), so a fixed number of frames is not enough. Resolves once the clock moved two blocks past now
window.audioHeard = () => new Promise((res, rej) => { const ctx = engine.audio.ctx, t = ctx.currentTime + 256 / ctx.sampleRate, t0 = performance.now();
  const look = () => (ctx.currentTime > t ? res() : performance.now() - t0 > 5000 ? rej(new Error('the audio clock did not move in 5 s')) : setTimeout(look, 10)); look(); });
window.toneUrl = a;   // the content-audio spec registers it as an asset pack sound
window.wav = wav;     // the memory spec makes long sounds
// a headless engine for the flow-music specs (flow x music install order, with or without track rules): boots into a 'title' state with its own track, 'field' comes from the rules
window.flowMusic = async ({ flowFirst, rules = true, key }) => {
  const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'audio-flow-' + key,
    audio: { music: { tracks: { title: a, field: b, boss: c }, ...(rules ? { rules: [{ track: 'field' }] } : {}), hold: 0, interval: 0.1 } } });
  E.use(...(flowFirst ? [flow({ start: 'title' }), music()] : [music(), flow({ start: 'title' })]));
  E.flow.define('title', { music: 'title' });
  await E.start();
  return E;
};
engine.start();
