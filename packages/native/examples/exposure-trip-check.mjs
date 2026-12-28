// Raster exposure round trip. Run from packages/native with node examples/exposure-trip-check.mjs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEngine, THREE as T } from 'threedog-native/core';
import { checkExposure, digest, reviewTrip, tripCases, tripDirectory, tripX } from './exposure-trip-report.mjs';

const root = tripDirectory(process.argv);
const run = { id: randomUUID(), status: 'running', cases: {} };
const dir = join(root, run.id);
const save = () => writeFileSync(join(root, 'run.json'), JSON.stringify(run, null, 2));
mkdirSync(root, { recursive: true });
mkdirSync(dir);
const max = a => Math.max(...a);
const p95 = a => +a.toSorted((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1].toFixed(3);
async function trip(task) {
  const { name, preset, sky, fixed } = task;
  const info = run.cases[name] = { task, runId: run.id };
  const e = createEngine({ tools: true, headless: true, width: 320, height: 180, saveDir: dir, autoExposure: !fixed,
    quality: { preset, rt: false, ddgi: false, upscaler: 'off', log: false,
      ...(fixed ? { exposure: { ev100: 10 } } : {}) } });
  // Open-sided shelter. Constant linear patches isolate metering from moving shadow maps.
  const blocks = [];
  function box(x, y, z, w, h, d, level) {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d),
      new T.MeshBasicMaterial({ color: new T.Color().setScalar(level) }));
    mesh.position.set(x, y, z);
    e.scene.add(mesh);
    blocks.push(mesh);
  }
  box(0, 0, -3, 10, 5, 0.1, 0.025);
  box(0, 2.5, 0, 10, 0.1, 6, 0.04);
  box(0, -2.5, 0, 10, 0.1, 6, 0.015);
  box(12, -2.6, -10, 14, 0.1, 26, 0.4);
  e.scene.background = new T.Color().setScalar(sky);
  e.camera.position.set(0, 0, 0);
  e.camera.lookAt(0, 0, -1);
  const rows = [];
  try {
    await e.start();
    const observed = gain => {
      const { exposure, path, levers, levels } = e.quality.describe();
      return { exposure, path, gain, upscale: levers.upscaleMode, levels };
    };
    const clock = { time: 0 };
    e.quality.clock = clock;
    const step = async () => { clock.time += 1 / 60; await e.dev.step(1 / 60); };
    await step();
    info.first = observed(await e.quality.readExposure());
    checkExposure(info.first, fixed ? 'fixed' : 'auto', info.first.gain);
    for (let i = 1; i < 240; i++) await step();
    const baseline = [];
    for (let i = 0; i < 90; i++) {
      const start = performance.now();
      await step();
      baseline.push(performance.now() - start);
    }
    for (let f = 0; f < 570; f++) {
      e.camera.position.x = tripX(f);
      const start = performance.now();
      await step();
      const drawn = performance.now();
      const exp = await e.quality.readExposure();
      const read = performance.now();
      const pixels = e.renderer.readPixels();
      const end = performance.now();
      let mean = 0, white = 0, black = 0;
      const n = pixels.length / 4;
      for (let i = 0; i < pixels.length; i += 4) {
        const v = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        mean += v;
        if (v >= 254) white++;
        if (v <= 1) black++;
      }
      rows.push({ f, x: e.camera.position.x, exp, mean: mean / n, white: white / n,
        black: black / n, stepMs: drawn - start, exposureMs: read - drawn, pixelsMs: end - read });
    }
    info.last = observed(rows.at(-1).exp);
    const csv = [Object.keys(rows[0]), ...rows.map(Object.values)].join('\n') + '\n';
    writeFileSync(join(dir, name + '.csv'), csv, { flag: 'wx' });
    info.sha256 = digest(csv);
    const stats = a => {
      const target = a.at(-1).exp;
      const tail = a.slice(-30).map(r => r.mean);
      const last = a.findLastIndex(r => Math.abs(r.exp / target - 1) > 0.05);
      return [target, last + 1, max(tail) - Math.min(...tail), tail.at(-1)].map(v => +v.toFixed(4));
    };
    const inside = stats(rows.slice(0, 30)), outside = stats(rows.slice(41, 223)), back = stats(rows.slice(234));
    console.log(name, JSON.stringify({ inside, outside, back, peak: ['white', 'black'].map(k => max(rows.map(r => r[k]))),
      p95: [p95(baseline), ...['stepMs', 'exposureMs', 'pixelsMs'].map(k => p95(rows.map(r => r[k])))] }));
  } finally {
    for (const b of blocks) { b.geometry.dispose(); b.material.dispose(); }
    await e.dispose();
  }
}
save();
try {
  for (const task of tripCases) await trip(task);
  // Never publish a completed receipt until the same offline checks pass.
  reviewTrip(root, { ...run, status: 'complete' });
  run.status = 'complete';
} catch (error) {
  run.status = 'failed';
  run.error = error.message;
  throw error;
} finally {
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2));
  save();
}
