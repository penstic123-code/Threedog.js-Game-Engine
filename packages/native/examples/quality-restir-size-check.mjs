#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// ReSTIR 的缓冲按 prepare 时的窗口定：窗口长大超出后，局部灯交回分簇（describe 看得见），缩回去再开。需要 DLSS-RR 的真 GPU，没有就跳过。
import '../src/register.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const { createEngine } = await import('../src/engine.js');
const { build } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene/manylights.js')));

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ headless: true, lights: false, width: 640, height: 360, quality: { preset: 'high', rt: true, log: false, restir: 'on' } });
try {
  if (await startRays(engine)) await checkSize();
} finally { await engine.dispose(); }
process.exitCode = failed ? 1 : 0;

async function checkSize() {
  const m = build({ lights: 40 });
  await m.beforeRender?.(engine.renderer);
  engine.scene = m.scene; engine.camera = m.camera;
  const q = engine.quality;
  await q.prepare(engine.scene, engine.camera);
  const frame = () => q.render(engine.scene, engine.camera);
  engine.renderer.beginFrame(); frame();
  check(q.describe().restir.active === true && q.describe().restir.fits, 'ReSTIR active at the prepare size');
  // At 1000x540 balanced fits the original 640x360 buffers, quality does not.
  engine.view.adaptive.on = true;
  check(engine.host.resolutionStep().down(), 'can temporarily lower the host resolution');
  engine.renderer.setSize(1000, 540, false);
  engine.renderer.beginFrame(); frame();
  check(q.res === 'balanced' && q.describe().restir.active, 'balanced fits the prepared buffers');
  engine.view.adaptive.on = false;
  engine.renderer.beginFrame(); frame();
  check(q.res === 'quality' && !q.describe().restir.fits && !q.describe().restir.active,
    'restoring quality switches to clustered lighting on the first larger draw');
  engine.renderer.setSize(640, 360, false);
  engine.renderer.beginFrame(); frame();
  check(q.describe().restir.active, 'back at the prepare size before the portrait resize');
  engine.renderer.setSize(360, 640, false);
  engine.renderer.beginFrame(); frame();
  check(!q.describe().restir.fits && !q.describe().restir.active, 'a portrait frame with equal area exceeds the prepared height');
  engine.renderer.setSize(2560, 1440, false);
  engine.renderer.beginFrame(); frame();
  const d = q.describe();
  check(d.restir.fits === false && d.restir.active === false && d.levers.localLights === 'clustered', `grown window: lights go clustered (localLights=${d.levers.localLights}, fits=${d.restir.fits})`);
  engine.renderer.setSize(640, 360, false);
  engine.renderer.beginFrame(); frame();
  check(q.describe().restir.active === true, 'back at the small size ReSTIR is on again');
}
