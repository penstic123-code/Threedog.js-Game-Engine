// Smallest packed program that needs node-web-audio-api: a tone through a none-sink context, measured on an AnalyserNode.
// examples/audio-pack-check.mjs packs this and runs the packed exe; exit 0 only when the native audio loaded from the package folder and made sound.
import { AudioContext } from 'node-web-audio-api';

const ctx = new AudioContext({ sinkId: { type: 'none' } });
const osc = ctx.createOscillator(), analyser = ctx.createAnalyser();
osc.connect(analyser); osc.start();
await new Promise(r => setTimeout(r, 300));
const b = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(b);
const rms = Math.sqrt(b.reduce((s, v) => s + v * v, 0) / b.length);
await ctx.close();
console.log(`audio-pack-game: rms ${rms.toFixed(3)}`);
process.exit(rms > 0.5 ? 0 : 1);
