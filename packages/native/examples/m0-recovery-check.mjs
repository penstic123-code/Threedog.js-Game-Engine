// Streaming -> pause -> save -> unload -> restore -> abandon old work and restart.
// Short by default. --minutes 120 --log <file> for the wall-clock run, with --expose-gc.
import { appendFileSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';
isolateTestSession();
const { native } = await import('../src/addon.js');
const flag = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const log = flag('--log'), minutes = Number(flag('--minutes'));
assert.ok(Number.isFinite(minutes) && minutes >= 0);
const saveDir = tempProject('native-recovery-');
const e = createEngine({ state: true, gameplay: true, streaming: true, tools: true, headless: true, width: 320, height: 180, saveDir,
  quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false, log: false } });
const samples = [], frames = [];
let stale = 0, collected = 0, peak = 0;
e.saves.define('bridge', { save: () => ({ collected }), load: data => { collected = data.collected; } });
e.input.bind({ collect: ['KeyN'] });
e.onFixed(() => { if (e.input.pressed('collect')) collected++; });
e.camera.position.set(0, 1, 4);
e.camera.lookAt(0, 0, 0);
e.stream.radius = 12;
const step = async () => {
  const t = performance.now();
  await e.dev.step(1 / 60, { describe: false });
  frames.push(performance.now() - t);
  peak = Math.max(peak, e._commits.pending, e.stream.stats.queued);
};
async function until(test) {
  for (let i = 0; i < 120; i++) {
    await step();
    if (test()) return i + 1;
    // A render tick only drains microtasks. Give the async pipeline compiler an event-loop turn.
    await wait(2);
  }
  throw new Error('stream deadline ' + JSON.stringify(e.stream.stats));
}
async function round(count) {
  const registrations = e._things.byId.size;
  const entries = [];
  const x = 1000;
  let acquired = 0, released = 0;
  for (let i = 0; i < count; i++) {
    entries.push(e.stream.add({ position: [x, 0, 0], radius: 1,
      build() {
        acquired++;
        const m = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ color: 0x4499ff }));
        m.position.set(x + i % 8 - (Math.min(count, 8) - 1) / 2, 0, -Math.floor(i / 8)); return m;
      },
      dispose(m) { released++; m.removeFromParent(); m.geometry.dispose(); m.material.dispose(); },
    }));
  }
  const source = e.stream.addSource([x, 0, 0], { radius: 12 });
  await until(() => entries.every(h => h.built));
  await until(() => source.ready);
  await source.whenReady;
  assert.equal(acquired, count);
  e.camera.position.x = x;
  e.camera.updateMatrixWorld();
  collected = 0;
  await runFrames(e, 3, { press: 'KeyN:0-0' });
  assert.equal(collected, 1);
  const pause = e.session.track(e.time.freeze('pause'));
  const tick = e.time.tick;
  await step();
  assert.equal(e.time.tick, tick);
  assert.ok(await e.saves.save('crossing'));
  pause.remove();
  e.camera.position.x = 0;
  e.camera.updateMatrixWorld();
  source.remove();
  const t = performance.now();
  const recoverySteps = await until(() => released === count && !e.stream.stats.queued);
  const recoveryMs = performance.now() - t;
  for (const h of entries) h.remove();
  // A custom disposer owns geometry, but it cannot return a private engine.add registration.
  assert.equal(e._things.byId.size, registrations, 'stream identity index must return to its idle size');
  collected = 99;
  assert.ok(await e.saves.load('crossing'));
  assert.equal(collected, 1);
  // A bounded client submits at most 32 jobs. A refused job cannot write across a restart.
  let rejected = 0;
  for (let i = 0; i <= count; i++) {
    if (e._commits.pending >= 32) { rejected++; continue; }
    e._commits.request({ lag: 1, apply: () => stale++, fallback: () => 1 });
  }
  peak = Math.max(peak, e._commits.pending);
  assert.equal(rejected, Number(count === 32));
  assert.equal(await e.session.newGame(), true);
  await step(); await step();
  assert.equal(stale, 0);
  assert.equal(e._commits.pending, 0);
  assert.equal(e.stream.stats.entries, 0);
  assert.equal(e.time.frozen, false);
  assert.equal(e.faults.describe().stopped, null);
  return { count, acquired, released, rejected, recoverySteps, recoveryMs };
}
function sample(start, rounds, details) {
  globalThis.gc?.();
  const stats = native.resourceStats(), memory = native.frameStats().memory;
  frames.sort((a,b) => a - b);
  const row = { seconds: (performance.now() - start) / 1000, rounds, ...details, peak,
    p99ms: frames[Math.ceil(frames.length * .99) - 1], frames: frames.length,
    handles: stats.handles, slots: stats.resSlotsUsed, framebuffers: stats.framebuffers, ids: e._things.byId.size,
    queued: e._commits.pending + e.stream.stats.queued, geometries: e.renderer.info.memory.geometries,
    textures: e.renderer.info.memory.textures, rtMB: memory.renderTargetMB, bufMB: memory.bufferMB,
    rssMB: process.memoryUsage().rss / 1048576, heapMB: process.memoryUsage().heapUsed / 1048576,
    vramMB: native.queryVideoMemory().usageMB };
  frames.length = peak = 0;
  samples.push(row);
  if (log) appendFileSync(log, JSON.stringify(row) + '\n');
  console.log(JSON.stringify(row));
}
try {
  await e.start();
  // A project can lend a named object to the stream, then take it back.
  const borrowed = e.add(new T.Group(), { id: 'platform' });
  const handle = e.stream.add({ position: [0, 0, 0], build: () => borrowed,
    dispose: obj => obj.removeFromParent() });
  await until(() => handle.built);
  handle.remove();
  assert.equal(e.thing('platform').object, borrowed);
  e.remove(borrowed);
  const shared = new T.Group();
  const main = e.stream.add({ position: [0, 0, 0], build: () => shared, dispose: o => o.removeFromParent() });
  await until(() => main.built);
  const id = e.thing(shared).id;
  const other = e.stream.add({ position: [0, 0, 0], build: () => shared, dispose() {} });
  await until(() => other.built);
  other.remove();
  assert.equal(e.thing(id).object, shared);
  main.remove();
  assert.equal(e._things.byId.has(id), false);
  const start = performance.now(), end = start + minutes * 60000;
  let next = start + 60000, n = 0;
  do {
    const details = await round([1, 8, 32][n++ % 3]);
    if (!minutes || performance.now() >= next || performance.now() >= end) {
      sample(start, n, details); next += 60000;
    }
    if (minutes && performance.now() < end) await wait(Math.min(500, end - performance.now()));
  } while (n < 3 || performance.now() < end || frames.length || (minutes && samples.at(-1)?.seconds < minutes * 60));
  if (minutes >= 120) {
    assert.ok(samples.length >= 120);
    const third = Math.floor(samples.length / 3);
    const mid = samples.slice(third, 2 * third), last = samples.slice(2 * third);
    const median = a => a.sort((x,y) => x - y)[Math.floor(a.length / 2)];
    for (const key of ['handles', 'slots', 'framebuffers', 'geometries', 'textures', 'queued']) {
      assert.ok(Math.max(...last.map(s => s[key])) <= Math.max(...mid.map(s => s[key])), key);
    }
    for (const key of ['rssMB', 'heapMB', 'vramMB', 'rtMB', 'bufMB']) {
      const base = median(mid.map(s => s[key]));
      assert.ok(median(last.map(s => s[key])) <= base + Math.max(64, .08 * base), key);
    }
  }
} finally { await e.dispose(); }
