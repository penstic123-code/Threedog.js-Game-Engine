// Worst-1% frame bench for docs/plans/2026-12-08-robustness-review.md #6 (first compile in a running page, quality switch) and #8 (save deep copy).
// Run: node packages/tools/spike-bench.mjs   (real WebGPU in system Chrome; one page per scenario so no scenario warms another's pipelines)
// URL ?s= cold | prepared | quality | save&n=<entities>. Frame numbers are the engine's own: the dt and _cpuMs that engine.dev.budget.sample() gets each frame
// (the numbers behind low1 / cpuMs); this page only keeps the per-frame list so a spike can be tied to the step that caused it. Nothing here changes engine behaviour.
import * as THREE from 'three';
import { MeshStandardNodeMaterial, MeshPhysicalNodeMaterial, MeshLambertNodeMaterial, MeshToonNodeMaterial, MeshBasicNodeMaterial } from 'three/webgpu';
import { createEngine, mergeColored } from '../../index.js';
import { terrain, vegetation, water, sky, settings } from '@threedog/kits/open-world';
import { bloom } from '@threedog/post-effects';
import { Prepare } from '../../render/prepare.js';

const q = new URLSearchParams(location.search), scenario = q.get('s') || 'cold';
const canvas = document.getElementById('view');
const e = window.engine = createEngine({ canvas, renderer: 'webgpu', pixelRatio: 1, adaptiveResolution: false, antialias: false, ui: { loading: false }, urlState: false, saveKey: 'spike-bench-' + scenario });
e.gfx.post.add(bloom({ strength: 0.4, threshold: 0.9 }));
e.use(terrain({ height: (x, z) => Math.sin(x * 0.15) * 1.5 + Math.cos(z * 0.12) * 1.2, viewDistance: 40 }), vegetation(), water({ sea: true, level: -0.4 }), sky({ time: 0.4 }), settings());
const cone = new THREE.ConeGeometry(0.8, 3, 6).translate(0, 1.5, 0);
e.vegetation.define('tree', { geometry: mergeColored([[cone, 0x3c7a34]]), wind: 0.08, rule: { perChunk: 60 } });
// every frame the engine samples: [dt ms, main-thread ms]
const frames = [];
const sample = e.dev.budget.sample.bind(e.dev.budget);
e.dev.budget.sample = dt => { frames.push([dt * 1000, e._cpuMs ?? 0]); sample(dt); };
await e.start();
e.camera.position.set(0, 9, 16); e.camera.lookAt(0, 0, 0);

const nextFrames = n => new Promise(r => { const t = frames.length + n, w = () => frames.length >= t ? r() : requestAnimationFrame(w); w(); });
const r1 = v => +v.toFixed(1);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
/** summary of frames[from..]: median, p99, worst, count over 33 ms, for the main-thread ms (cpu) and the frame interval (dt) */
const summ = from => {
  const f = frames.slice(from), cpu = f.map(x => x[1]), dt = f.map(x => x[0]);
  return { n: f.length, cpuMed: r1(pct(cpu, 0.5)), cpuP99: r1(pct(cpu, 0.99)), cpuMax: r1(Math.max(...cpu)), dtMed: r1(pct(dt, 0.5)), dtP99: r1(pct(dt, 0.99)), dtMax: r1(Math.max(...dt)), over33: dt.filter(x => x > 33.4).length };
};
const gpu = () => e.describe().renderer;

// ---- #6: unseen materials. 5 node material classes x 4 flags = 80 distinct pipelines (color alone would not make a new one)
const CLASSES = [MeshStandardNodeMaterial, MeshLambertNodeMaterial, MeshToonNodeMaterial, MeshPhysicalNodeMaterial, MeshBasicNodeMaterial];
let variant = 0;
function newMesh(i) {
  const C = CLASSES[i % 5], k = (i / 5 | 0) % 16;
  const m = new C({ flatShading: !!(k & 1), transparent: !!(k & 2), side: k & 4 ? THREE.DoubleSide : THREE.FrontSide, vertexColors: !!(k & 8), color: 0x88aacc });
  const g = new THREE.BoxGeometry(1, 1, 1);
  if (k & 8) g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(24 * 3).fill(0.8), 3));
  const o = new THREE.Mesh(g, m);
  o.position.set((i % 10 - 5) * 1.5, 1, 4 + (i / 10 | 0) * 1.5);
  return o;
}
const batch = n => { const g = new THREE.Group(); for (let j = 0; j < n; j++) g.add(newMesh(variant++)); return g; };

async function addBatches(sizes, viaPrepare) {
  const prep = viaPrepare ? new Prepare(e) : null, out = [];
  for (const n of sizes) {
    await nextFrames(60);
    const g = batch(n), from = frames.length, t0 = performance.now();
    let wait = 0;
    if (prep) { const p = prep.run(g); if (p) { await p; wait = r1(performance.now() - t0); } }   // content is shown only once ready, as engine.stream does
    const syncMs = r1(performance.now() - t0);
    e.scene.add(g);
    await nextFrames(40);
    out.push({ newMaterials: n, prepareWaitMs: wait, ...summ(from) });
    void syncMs;
  }
  return out;
}

// ---- #6: quality switch (first visit of each preset, then a second round that hits the pipeline cache)
async function qualitySwitch() {
  const out = [];
  for (const [round, name] of ['low', 'high', 'medium', 'low', 'high', 'medium'].map((n, i) => [i < 3 ? 'first' : 'again', n])) {
    await nextFrames(60);
    const from = frames.length, before = e.settings.get('quality');
    e.settings.applyPreset(name);
    await nextFrames(60);
    out.push({ round, preset: name, qualityBefore: before, qualityAfter: e.settings.get('quality'), ...summ(from) });
  }
  return out;
}

// ---- #8: a save part with n entities (each ~ a rule-layer record: ids, position, stats, tags, a small inventory)
function bigState(n) {
  const a = new Array(n);
  for (let i = 0; i < n; i++) a[i] = { id: 'e' + i, kind: 'animal', x: i * 0.37, y: 0, z: i * 0.11, hp: 10 + (i % 7), age: i % 90, name: 'creature-' + i, tags: ['a', 'b', 'c' + (i % 5)], inv: [{ item: 'meat', n: i % 4 }, { item: 'hide', n: 1 }], seed: [i * 7 % 1000, i * 13 % 1000] };
  return a;
}
async function saveBench(n) {
  const state = bigState(n);
  e.saves.define('big', { version: 1, save: () => state, load: () => {} });
  await e.saves.whenReady;
  await nextFrames(60);
  const bytes = JSON.stringify(state).length;
  const collectMs = [], saveSyncMs = [], saveTotalMs = [], per = [];
  for (let i = 0; i < 5; i++) {
    await nextFrames(30);
    let t = performance.now(); e.saves.collect(); collectMs.push(r1(performance.now() - t));
    const from = frames.length;
    t = performance.now(); const p = e.saves.save('auto'); saveSyncMs.push(r1(performance.now() - t));   // the synchronous part: everything the frame thread pays before the write is queued
    await p; saveTotalMs.push(r1(performance.now() - t));
    await nextFrames(20);
    per.push(summ(from));
  }
  const slotBytes = (await e.saves._text('auto')).length;
  const med = a => pct(a, 0.5);
  return { entities: n, stateJsonBytes: bytes, slotJsonBytes: slotBytes, collectMs, saveSyncMs, saveTotalMs, medianSaveSyncMs: med(saveSyncMs), worstFrameDtMsAfterSave: r1(Math.max(...per.map(s => s.dtMax))), worstFrameCpuMsAfterSave: r1(Math.max(...per.map(s => s.cpuMax))) };
}

// ---- sky peak: the sun moving on (a 40 s day, 60 s) and a jump of 6 h; the frame's cost split into the sky-view table slice, the environment rebuild and the rest
async function skyBench(jump) {
  const sk = e.gfx.sky, ph = { slice: 0, env: 0 }, rows = [];
  const wrap = (o, k, key) => { const f = o[k].bind(o); o[k] = (...a) => { const t = performance.now(); try { return f(...a); } finally { ph[key] += performance.now() - t; } }; };
  const cu = THREE.CubeCamera.prototype.update; window.cubeMs = []; THREE.CubeCamera.prototype.update = function (...a) { const t = performance.now(); try { return cu.apply(this, a); } finally { window.cubeMs.push(performance.now() - t); } };
  window.pubMs = []; { const f = sk.light._publish.bind(sk.light); sk.light._publish = v => { const t = performance.now(); f(v); window.pubMs.push(performance.now() - t); }; }
  wrap(sk.light.atm, 'buildSkyView', 'slice');   // one call = a third of a row in a job step, or the whole table in settle() wrap(sk, '_envBuild', 'env');
  const per = e.dev.budget.sample.bind(e.dev.budget);
  e.dev.budget.sample = dt => { rows.push([dt * 1000, e._cpuMs ?? 0, ph.slice, ph.env]); ph.slice = ph.env = 0; per(dt); };
  sk.fixedTime = 0.2; await nextFrames(150);   // settle the start: the first table and the first environment build are loading, not the sun moving
  const from = rows.length, T = 900;
  for (let i = 0; i < T; i++) { sk.fixedTime = (0.2 + i / 60 / 40) % 1; if (jump && i === 300) sk.fixedTime = (sk.fixedTime + 0.25) % 1; await nextFrames(1); }
  const f = rows.slice(from), col = k => f.map(r => r[k]), sky = f.map(r => r[2] + r[3]);
  return { frames: f.length, skyMs: { med: r1(pct(sky, 0.5)), p99: r1(pct(sky, 0.99)), max: r1(Math.max(...sky)) }, sliceMax: r1(Math.max(...col(2))), envMax: r1(Math.max(...col(3))), pubMax: r1(Math.max(...window.pubMs)), pubMed: r1(pct(window.pubMs, 0.5)), envBuilds: f.filter(r => r[3] > 0).length,
    cpu: { med: r1(pct(col(1), 0.5)), p99: r1(pct(col(1), 0.99)), max: r1(Math.max(...col(1))) }, dt: { med: r1(pct(col(0), 0.5)), p99: r1(pct(col(0), 0.99)), max: r1(Math.max(...col(0))) },
    worst: f.map((r, i) => [i, ...r.map(r1)]).sort((a, b) => b[2] - a[2]).slice(0, 5) };
}

window.bench = {
  async run() {
    await nextFrames(120);
    const base = summ(Math.max(0, frames.length - 120));
    const meta = { scenario, renderer: gpu().backend, reason: gpu().reason, base };
    if (scenario === 'cold') return { ...meta, batches: await addBatches([1, 8, 40], false) };
    if (scenario === 'prepared') return { ...meta, batches: await addBatches([1, 8, 40], true) };
    if (scenario === 'quality') return { ...meta, switches: await qualitySwitch() };
    if (scenario === 'save') return { ...meta, save: await saveBench(+q.get('n') || 1000) };
    if (scenario === 'sky') return { ...meta, sky: await skyBench(false) };
    if (scenario === 'skyjump') return { ...meta, sky: await skyBench(true) };
    throw new Error('unknown scenario ' + scenario);
  },
};
