// quality.mjs --walk: one scene, the top preset, then the settings source is switched by hand through every preset (Quality.settingsSource). Per tier: draw frames, check the
// picture is not blank, write out/walk-<scene>-<tier>.png, print GPU ms, the light roads and the ReSTIR gate (describe().frame.culled).
// The whole walk must add no shader compile after prepare + warm-up: tiers are runtime switches. And no step may stall the frames after it: the wall time of the
// AFTER frames (including the synchronous switch in the first) following every single _move (and every resize, measured and printed only) is judged against the steady median: a frame over max(BUDGET x median,
// FLOOR_MS, NOISE x the largest frame seen while nothing was switching) is a hitch (an upscaler feature rebuilt mid-game costs 80-470 ms, render target re-creation ~20 ms). A resize needs a new DLSS feature (built
// synchronously by Streamline), so it is not judged. --profile prints the addon calls by name for each measured frame. Each tier also prints its GPU ms per pass (mean of the frames with timing data).
import { resolve, join } from 'node:path';
import { exposureToEv100 } from '../../engine/render/units.js';
import { pathToFileURL } from 'node:url';
import { writePng } from '../src/png.js';
import { lookNumbers } from '../../tools/picture/look.mjs';
import { native } from '../src/addon.js';

const BUDGET = 4;     // the frame itself, ~2 frames of switch cost, and headroom for other processes sharing the GPU
const FLOOR_MS = 50;  // below this a frame is not a hitch whatever the median
const NOISE = 2;      // a loaded machine spikes ordinary frames too: the line never sits below NOISE x the worst quiet frame seen so far
const AFTER = 6;      // frames watched after each step
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];

export async function walk({ name, warp, profile, frames, lights, exposure, out, quality: preset }) {
  const outDir = resolve(out);
  // Every addon export timed by name (before NativeRenderer loads): a frame's native time is split per call without touching the backend
  const calls = new Map();
  if (profile) for (const [k, fn] of Object.entries(native)) {
    if (typeof fn !== 'function') continue;
    native[k] = function (...a) {
      const t = performance.now();
      try { return fn.apply(this, a); } finally {
        const c = calls.get(k) || calls.set(k, { n: 0, ms: 0 }).get(k);
        c.n++; c.ms += performance.now() - t;
      }
    };
  }
  const top = () => [...calls].filter(([, c]) => c.ms >= 1).sort((a, b) => b[1].ms - a[1].ms).slice(0, 6).map(([k, c]) => `${k} ${c.ms.toFixed(1)}ms x${c.n}`).join(', ');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { Quality, presetSettings } = await import('../src/quality.js');
  const setPreset = (q, name) => { q.settingsSource = () => presetSettings(name); q._apply(); };
  const { build, SIZE } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene', `${name}.js`)));
  const renderer = await new NativeRenderer({ ...SIZE, warp, reversedDepthBuffer: true }).init();   // the shipped depth direction (src/engine.js)
  renderer.shadowMap.enabled = true;
  const built = build({ lights: lights || undefined });
  if (built.beforeRender) await built.beforeRender(renderer);
  const quality = new Quality(renderer, { settings: () => presetSettings(preset === 'auto' ? 'ultra' : preset), log: false, exposure: { ev100: exposureToEv100(exposure) } });
  await quality.prepare(built.scene, built.camera);
  console.log(`scene ${name}, ceiling ${quality.caps.ceiling}, restir ${quality.restirWhy}`);

  const bk = renderer.backend;
  let compiles = 0;
  const cp = bk.createProgram.bind(bk);
  bk.createProgram = p => { compiles++; return cp(p); };
  let fno = 0;
  const frame = () => {
    calls.clear();
    const t = performance.now();
    renderer.beginFrame();
    built.step?.(fno, 0, renderer);
    quality.render(built.scene, built.camera);
    fno++;
    return performance.now() - t;
  };
  const draw = n => { for (let f = 0; f < n; f++) frame(); };

  draw(90);   // warm-up: compiles, history, alias layout
  const steady = [];
  for (let i = 0; i < 30; i++) steady.push(frame());
  const base = median(steady);
  const baseCompiles = compiles;   // everything compiled up to here is prepare + warm-up
  console.log(`steady median ${base.toFixed(1)} ms, upscale ${quality.upscaleMode ?? 'none'} (another process may share the GPU)`);

  let hitches = 0;
  let quietMax = Math.max(...steady);   // worst frame with no switch pending (steady + settle), the machine's own jitter
  // act(), then the wall time of the next AFTER frames; judged unless measureOnly
  const measure = (label, act, measureOnly = false) => {
    for (let i = 0; i < 20; i++) quietMax = Math.max(quietMax, frame());   // settle
    const start = performance.now();
    act();
    const switchMs = performance.now() - start;
    const ms = [], prof = [];
    for (let i = 0; i < AFTER; i++) { ms.push(frame()); if (profile) prof.push(top()); }
    const peak = Math.max(ms[0] + switchMs, ...ms), extra = switchMs + ms.reduce((a, b) => a + b, 0) - AFTER * base;
    const over = !measureOnly && peak > Math.max(BUDGET * base, FLOOR_MS, NOISE * quietMax);
    if (over) hitches++;
    console.log(`  ${label.padEnd(30)} switch ${switchMs.toFixed(1)} ms, frames ${ms.map(v => v.toFixed(1)).join(' ')} ms; peak ${(peak / base).toFixed(1)}x median, extra over ${AFTER} frames ${extra.toFixed(1)} ms${measureOnly ? ' (measured only)' : over ? ' HITCH' : ''}`);
    prof.forEach((p, i) => p && console.log(`    frame +${i}: ${p}`));
  };
  const move = (name, why) => measure(why, () => setPreset(quality, name));

  const tiers = ['ultra', 'high', 'medium', 'low'];
  let bad = 0;
  for (const tier of tiers) {
    move(tier, `walk to ${tier}`);
    const t0 = performance.now();
    // per-pass GPU ms summed over the measured frames (one frame's table is noisy when another process shares the GPU)
    const sum = new Map(), samples = new Map(), current = new Map();
    for (let f = 0; f < frames; f++) {
      frame();
      // A repeated name in a frame contributes one combined sample.
      current.clear();
      for (const { name, gpuMs } of renderer.frame.describe().passes || []) {
        if (Number.isFinite(gpuMs)) current.set(name, (current.get(name) ?? 0) + gpuMs);
      }
      for (const [name, ms] of current) {
        sum.set(name, (sum.get(name) ?? 0) + ms);
        samples.set(name, (samples.get(name) ?? 0) + 1);
      }
    }
    const rgba = renderer.readPixels();
    const wall = (performance.now() - t0) / frames;
    const d = renderer.frame.describe(), q = quality.describe();
    const look = lookNumbers(rgba);   // the same blank rule as shot.mjs and engine.writePng
    const ok = !look.blank;
    if (!ok) bad++;
    writePng(join(outDir, `walk-${name}-${tier}.png`), rgba, SIZE.width, SIZE.height);
    const rs = (d.passes || d.nodes || []).filter(x => x.name?.startsWith('restir.'));
    const culled = (d.culled || []).map(c => `${c.name} (${c.why})`);
    console.log(`${tier.padEnd(6)} levels ${JSON.stringify(q.levels)}: GPU ${d.gpuMs ?? 'n/a'} ms (wall ${wall.toFixed(1)}), lum median ${look.lum.p50.toFixed(3)} ${ok ? 'ok' : 'BLANK'}; `
      + `roads ${q.levers.localLights}, lighting ${JSON.stringify(q.lighting)}, pool ${q.lightPool ? q.lightPool.mode + ' lit ' + q.lightPool.lit : '-'}; `
      + `restir passes ${rs.length ? rs.map(x => `${x.name.slice(7)} ${x.gpuMs}`).join(' ') + ' ms' : 'not run'}; culled ${culled.length ? culled.join('; ') : '-'}`);
    // every timed pass, dearest first: where a tier's GPU time goes (rc.update / rc.resolve are passes of their own; rtGI runs inside the scene pass)
    const timed = [...sum].map(([k, ms]) => [k, ms / samples.get(k)]).filter(([, ms]) => ms >= 0.05).sort((a, b) => b[1] - a[1]);
    console.log(`       passes (mean ms, measured frames): ${timed.map(([k, ms]) => `${k} ${ms.toFixed(2)} (${samples.get(k)}/${frames})`).join(', ') || 'n/a'}`);
  }
  // back up to the best tier: re-enabling the gate must work too
  move('ultra', 'walk up');
  const after = compiles - baseCompiles;
  console.log(`shader compiles after prepare: ${after}`);
  measure(`resize ${SIZE.width}x${SIZE.height} -> 1100x620`, () => renderer.setSize(1100, 620, false), true);
  measure('resize back', () => renderer.setSize(SIZE.width, SIZE.height, false), true);
  await renderer.dispose();
  if (after !== 0 || bad || hitches) { console.error(`walk failed: ${after} compiles, ${bad} blank tiers, ${hitches} step(s) stalled over max(${BUDGET}x median, ${FLOOR_MS} ms, ${NOISE}x quiet max)`); process.exit(1); }
  console.log('walk ok');
}
