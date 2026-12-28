#!/usr/bin/env node
// Auto GI on an empty scene builds no brick pool (render/giLayout.js _needsPool: auto bricks go only under static casters), on native as in the browser (tests/specs/gi-volume.mjs):
//   at start: no pool, no pool light; gi.autoReady has resolved and loading holds no gi:* task; describe().render.gi.noPool says why
//   a roofed hut added after start is the first static caster: the next frames build the pool and its light, the auto bricks under the roof bake,
//   and nothing is reported on the console meanwhile (a pool built late must not touch a destroyed or released GPU handle).
// Raster path (rt off): the path where auto GI lays bricks; on the ray path auto GI is off anyway (gi-auto-path-check --path rays).
import '../src/register.js';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
isolateTestSession();
const root = tempProject('gi-nopool-');
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// every console error / warning while the pool is built late is a failure: collect them instead of printing
const reported = [];
for (const k of ['error', 'warn']) { const was = console[k]; console[k] = (...a) => { reported.push(a.map(String).join(' ')); was.apply(console, a); }; }
process.on('unhandledRejection', err => reported.push(`unhandled rejection: ${err?.stack ?? err}`));

const engine = createEngine({ tools: true, dev: false, saveDir: root, devRoot: root, title: 'gi-nopool', name: 'gi-nopool-check', width: 320, height: 180, headless: true, lights: true, quality: { preset: 'low', log: false, rt: false } });
engine.camera.position.set(0, 1.6, 9); engine.camera.lookAt(0, 1.2, 0); engine.camera.updateMatrixWorld(true);
const gi = engine.gfx.gi;
try {
  check(gi.windowSync()?.synced && gi.pool === null, 'the inactive GI window needs no synchronization or pool');
  gi.set({ auto: true });
  const real = engine.gfx.gi;
  gi.set({ auto: false });
  check(!real.autoOn && !gi.autoOn, 'the original handle can disable auto GI after activation');
  gi.set({ auto: true });
  check(real === engine.gfx.gi && real.autoReady === gi.autoReady, 'the original handle reuses one pool owner and readiness promise');
  await engine.start();
  const resolved = await Promise.race([gi.autoReady.then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]);
  const pending = engine.loading.view().pending.map(t => t.name);
  const noPool = engine.describe().render.gi.noPool ?? null;
  check(gi.pool === null && gi.lights().length === 0, 'empty scene with auto GI on: start() built no pool and no pool light');
  check(resolved && !pending.some(n => /^gi:/.test(n)), `gi:auto resolved at start and loading holds no gi task (pending ${JSON.stringify(pending)})`);
  check(/first static caster/.test(noPool ?? ''), `describe().render.gi.noPool says why: ${JSON.stringify(noPool)}`);
  for (let i = 0; i < 10; i++) await engine.dev.step(1 / 60);
  check(gi.pool === null, '10 frames later still no pool');

  // the first caster: ground and a roofed hut, as in gi-auto-path-check
  const mat = new THREE.MeshStandardMaterial({ color: 0xb0a890, roughness: 1 });
  const box = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; engine.scene.add(m); };
  box(40, 0.2, 40, 0, -0.1, 0); box(6, 0.2, 6, 0, 3, 0);
  box(0.2, 3, 6, -3, 1.5, 0); box(0.2, 3, 6, 3, 1.5, 0); box(6, 3, 0.2, 0, 1.5, -3);
  reported.length = 0;
  let frames = 0;
  for (; frames < 900 && !(gi.pool && gi.poolInfo()?.auto?.baked > 0); frames++) await engine.dev.step(1 / 60);
  for (let i = 0; i < 10; i++) await engine.dev.step(1 / 60);   // a few frames past the first bake: a stale handle shows on the frames that read the new pool
  const d = engine.describe().render.gi, a = d.pool?.auto;
  check(!!gi.pool && gi.light?.parent === engine.scene && !d.noPool, `the caster after start built the pool (${d.pool?.memoryMB} MB) and its light`);
  check(!!a?.on && a.baked > 0, `the auto bricks under the roof bake (${a?.baked}/${a?.bricks} after ${frames} frames)`);
  check(reported.length === 0, `nothing reported while the pool was built late${reported.length ? `: ${reported.slice(0, 5).join(' | ')}` : ''}`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
