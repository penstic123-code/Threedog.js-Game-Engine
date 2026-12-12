// The one sound scenario both runtimes play (browser: Chrome's WebAudio; native: node-web-audio-api behind host.audioContext()). It uses only the public
// engine.audio API plus an AnalyserNode the scenario puts on the sfx bus with addNode, so a difference between the two ends is a difference of the audio
// engines, not of the test. Only STEADY segments are compared: both ends run in real time on their own audio threads, so a ramp or a window that
// straddles one differs by timing alone. A fade is asserted per end (its end value), never by sample.
//   precondition: engine.audio.running (the browser needs a click first; native a first load)
//   wait(ms): the host's wait (browser: a timer; native: steps frames for that long)
//   returns { sampleRate, before: { rmsDb, centroid }, after: { rmsDb, centroid }, fadedDb } as plain numbers (it crosses page.evaluate)

const LOW = 300, HIGH = 3000, CUTOFF = 1000;   // a sine at LOW and one at HIGH; the low-pass between them removes HIGH

/** the loudness (RMS, dBFS) and the spectral centroid (Hz) of the bus over `ms`, from many analyser windows: energy-averaged, not a single window */
async function measure(read, wait, ms) {
  const { rmsOf, powerOf, binHz } = read;
  let e = 0, n = 0, num = 0, den = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    e += rmsOf(); n++;
    const p = powerOf();
    for (let i = 1; i < p.length; i++) { num += i * binHz * p[i]; den += p[i]; }
    await wait(60);
  }
  return { rmsDb: 10 * Math.log10(Math.max(e / n, 1e-18)), centroid: num / Math.max(den, 1e-18) };
}

export async function runParityScenario(engine, wait) {
  const audio = engine.audio;
  let a = null, td = null, fd = null;
  audio.addNode('sfx', ctx => {
    a = ctx.createAnalyser(); a.fftSize = 4096; a.smoothingTimeConstant = 0;   // no smoothing: every window is its own sample of the steady signal
    td = new Float32Array(a.fftSize); fd = new Float32Array(a.frequencyBinCount);
    return a;
  });
  const sr = audio.ctx.sampleRate;
  const read = {
    binHz: sr / a.fftSize,
    rmsOf() { a.getFloatTimeDomainData(td); let s = 0; for (const v of td) s += v * v; return s / td.length; },
    powerOf() { a.getFloatFrequencyData(fd); return fd.map(db => 10 ** (db / 10)); },   // dB of magnitude^2 -> power per bin
  };
  engine.assets.manifest({ name: 'parity', sounds: { parityTone: (au, p, out) => {
    const g = au.ctx.createGain(); g.gain.value = 0.3; g.connect(out);
    const os = [LOW, HIGH].map(f => { const o = au.ctx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); return o; });
    return { stop: t => os.forEach(o => o.stop(t)) };
  } } });
  const h = audio.playSfx('parityTone', { loop: true });
  await wait(1500);   // the start and the first windows settle
  const before = await measure(read, wait, 1500);
  const f = audio.addFilter({ sfx: CUTOFF });
  await wait(1500);   // the filter ramps in over a fraction of a second
  const after = await measure(read, wait, 1500);
  f.remove?.();
  h.fade({ to: 0, seconds: 0.2 });
  await wait(1200);
  const fadedDb = 10 * Math.log10(Math.max(read.rmsOf(), 1e-18));
  h.stop({ fade: 0 });
  return { sampleRate: sr, before, after, fadedDb };
}

/** What both ends must show, and how far apart the two ends may be. Returns [[label, ok, detail]] */
export function parityChecks(web, nat) {
  const out = [], rel = (x, y) => Math.abs(x - y) / Math.max(x, y);
  const one = (name, r) => {
    out.push([`${name}: the low-pass at ${CUTOFF} Hz moves the centroid far down (${r.before.centroid.toFixed(0)} -> ${r.after.centroid.toFixed(0)} Hz)`, r.after.centroid < r.before.centroid * 0.5]);
    out.push([`${name}: fade() ends silent (${r.fadedDb.toFixed(1)} dBFS)`, r.fadedDb < -60]);
  };
  one('browser', web); one('native', nat);
  for (const k of ['before', 'after']) {
    const d = Math.abs(web[k].rmsDb - nat[k].rmsDb);
    out.push([`${k} the filter: steady RMS differs ${d.toFixed(2)} dB (browser ${web[k].rmsDb.toFixed(1)}, native ${nat[k].rmsDb.toFixed(1)}), limit 1.5`, d < 1.5]);
    const c = rel(web[k].centroid, nat[k].centroid);
    out.push([`${k} the filter: spectral centroid differs ${(c * 100).toFixed(1)}% (browser ${web[k].centroid.toFixed(0)} Hz, native ${nat[k].centroid.toFixed(0)} Hz), limit 10%`, c < 0.1]);
  }
  return out;
}
