#!/usr/bin/env node
// Verifies system hot swap (<1s, data & entity count preserved),
// in-place schema changes through StateReplace, TSL shader/material hot swap (no pipeline leak),
// and PNG texture hot swap. Only private fixture files are edited.
import '../../src/register.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tempProject, isolateTestSession } from '../fixtures/tempProject.mjs';
import { writePng } from '../../src/png.js';

isolateTestSession();
const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');

const warp = process.argv.includes('--warp');
const gameDir = tempProject('cube-hot-');
for (const dir of ['systems', 'materials', 'assets']) mkdirSync(resolve(gameDir, dir));
const sysFile = resolve(gameDir, 'systems/movement.js');
const matFile = resolve(gameDir, 'materials/cubeMaterial.js');
const pngFile = resolve(gameDir, 'assets/cube.png');

function makeSolidPng(filePath, r, g, b, size = 16) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
  }
  writePng(filePath, rgba, size, size);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function waitForHotSwap(engine, kind, timeoutMs = 5000) {
  let ev = null;
  const sub = engine.hot.onSwap(e => { if (!kind || e.kind === kind) ev = e; });
  const deadline = performance.now() + timeoutMs;
  try {
    while (!ev) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting for hot swap (${kind})`);
      await engine.hot.flush();
      if (ev) break;
      await new Promise(r => setTimeout(r, 15));
    }
    return ev;
  } finally {
    sub.remove();
  }
}

function sampleCenterPixel(engine) {
  const px = engine.renderer.readPixels();
  const w = engine.width, h = engine.height;
  const idx = ((h >> 1) * w + (w >> 1)) * 4;
  return [px[idx], px[idx + 1], px[idx + 2], px[idx + 3]];
}

makeSolidPng(pngFile, 217, 75, 61);

const origSys = readFileSync(resolve(import.meta.dirname, 'systems/movement.js'), 'utf8');
const origMat = readFileSync(resolve(import.meta.dirname, 'materials/cubeMaterial.js'), 'utf8');
writeFileSync(sysFile, origSys);
writeFileSync(matFile, origMat);

const engine = createEngine({
  tools: true, data: true, state: true,
  devRoot: gameDir, saveDir: resolve(gameDir, 'saves'),
  lights: false,
  title: 'cube-game hot-test',
  name: 'cube-game-hot-test',
  width: 256,
  height: 256,
  headless: true,
  warp,
});
try {
  await engine.start();
  engine.scene.background = new THREE.Color(0x202020);
  engine.camera.position.set(0, 0.5, 3);
  engine.camera.lookAt(0, 0.5, 0);
  engine.camera.updateMatrixWorld();

  const sun = new THREE.DirectionalLight(0xffffff, 2.5);
  sun.position.set(2, 4, 5);
  engine.scene.add(sun);
  engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x888888, 1.2));

  engine.cubeTexture = await engine.hot.loadTexture(pngFile);
  const cubeMat = await engine.hot.loadMaterial(matFile);
  const cube = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), cubeMat);
  cube.position.set(0, 0.5, 0);
  engine.scene.add(cube);

  await engine.hot.loadModule(sysFile);

  // Spawn 10 entities so entity count preservation is non-trivial.
  const player = engine.data.spawn({ Position: { x: 0, y: 0.5, z: 0 }, Velocity: { x: 4.5, y: 0, z: 0 } });
  for (let i = 1; i < 10; i++) {
    engine.data.spawn({ Position: { x: i * 10, y: 0.5, z: 0 }, Velocity: { x: 1, y: 0, z: 0 } });
  }

  engine.hot.watch(resolve(gameDir, 'systems'));
  engine.hot.watch(resolve(gameDir, 'materials'));
  engine.hot.watch(resolve(gameDir, 'assets'));

  // ---- 1. System hot reload (speed x2, data columns & entity count preserved) ----
  const x0 = engine.data.columns.Position.x[player];
  const entitiesBefore = engine.data.describe().entities;
  for (let i = 0; i < 30; i++) await engine.dev.step(1 / 60);
  const x1 = engine.data.columns.Position.x[player];
  const dx1 = x1 - x0;

  writeFileSync(sysFile, origSys.replaceAll('* 1.0', '* 2.0'), 'utf8');
  const sysEv = await waitForHotSwap(engine, 'system');
  const xAfterSwap = engine.data.columns.Position.x[player];
  const entitiesAfter = engine.data.describe().entities;

  console.log(`[1/4 system] swapped in ${sysEv.ms} ms | entities ${entitiesBefore} -> ${entitiesAfter} | pos continuous=${x1.toFixed(4)} -> ${xAfterSwap.toFixed(4)}`);
  assert(sysEv.ms < 1000, `system hot swap too slow: ${sysEv.ms}ms`);
  assert(entitiesAfter === entitiesBefore, `entity count changed: ${entitiesBefore} -> ${entitiesAfter}`);
  assert(Math.abs(xAfterSwap - x1) < 1e-6, `position jumped across hot swap: ${x1} -> ${xAfterSwap}`);

  for (let i = 0; i < 30; i++) await engine.dev.step(1 / 60);
  const x2 = engine.data.columns.Position.x[player];
  const dx2 = x2 - xAfterSwap;
  console.log(`[1/4 system] speed check: dx1=${dx1.toFixed(4)}, dx2=${dx2.toFixed(4)}, ratio=${(dx2 / dx1).toFixed(3)}`);
  assert(Math.abs(dx2 / dx1 - 2.0) < 0.01, `expected speed x2, got ratio ${dx2 / dx1}`);

  writeFileSync(sysFile, origSys, 'utf8');
  await waitForHotSwap(engine, 'system');

  // ---- 2. In-place schema edit via StateReplace ----
  const xBeforeSchema = engine.data.columns.Position.x[player];
  writeFileSync(sysFile, origSys.replace("z: 'f32' }", "z: 'f32', w: 'f32' }"), 'utf8');
  const schemaEv = await waitForHotSwap(engine, 'schema');
  const xAfterSchema = engine.data.columns.Position.x[player];
  const entitiesSchema = engine.data.describe().entities;
  console.log(`[2/4 schema] fallback in ${schemaEv.ms} ms | entities=${entitiesSchema} | pos.x=${xBeforeSchema.toFixed(4)} -> ${xAfterSchema.toFixed(4)} | has w=${'w' in engine.data.columns.Position}`);
  assert(entitiesSchema === entitiesBefore, `schema fallback entity count changed: ${entitiesSchema}`);
  assert(Math.abs(xAfterSchema - xBeforeSchema) < 1e-6, `schema fallback lost Position.x`);
  assert('w' in engine.data.columns.Position, `schema fallback missing new field 'w'`);

  writeFileSync(sysFile, origSys, 'utf8');
  await waitForHotSwap(engine, 'schema');

  // ---- 3. TSL shader / material hot reload (old pipeline disposed, no leak) ----
  let destroyedPipelines = 0;
  const origDestroyPipeline = engine.renderer.backend.destroyPipeline.bind(engine.renderer.backend);
  engine.renderer.backend.destroyPipeline = p => { destroyedPipelines++; return origDestroyPipeline(p); };

  await engine.dev.step(1 / 60);
  const rgbBeforeMat = sampleCenterPixel(engine);
  writeFileSync(matFile, origMat.replace('texture(engine.cubeTexture).mul(color(0xffffff))', 'color(0x2080ff)'), 'utf8');
  const matEv = await waitForHotSwap(engine, 'material');
  await engine.dev.step(1 / 60);
  const rgbAfterMat = sampleCenterPixel(engine);
  console.log(`[3/4 shader] swapped in ${matEv.ms} ms | destroyedPipelines=${destroyedPipelines} | center rgb [${rgbBeforeMat.slice(0, 3)}] -> [${rgbAfterMat.slice(0, 3)}]`);
  assert(destroyedPipelines > 0, 'old pipeline was not destroyed on material hot swap');
  assert(rgbBeforeMat[0] > rgbBeforeMat[2] + 40, `expected initial reddish cube, got [${rgbBeforeMat}]`);
  assert(rgbAfterMat[2] > rgbAfterMat[0] + 40, `expected blue cube after TSL hot swap, got [${rgbAfterMat}]`);

  writeFileSync(matFile, origMat, 'utf8');
  await waitForHotSwap(engine, 'material');
  await engine.dev.step(1 / 60);

  // ---- 4. PNG texture hot reload ----
  const rgbBeforePng = sampleCenterPixel(engine);
  makeSolidPng(pngFile, 40, 230, 60);
  const texEv = await waitForHotSwap(engine, 'texture');
  await engine.dev.step(1 / 60);
  const rgbAfterPng = sampleCenterPixel(engine);
  console.log(`[4/4 texture] swapped in ${texEv.ms} ms | center rgb [${rgbBeforePng.slice(0, 3)}] -> [${rgbAfterPng.slice(0, 3)}]`);
  assert(rgbBeforePng[0] > rgbBeforePng[1] + 40, `expected reddish textured cube, got [${rgbBeforePng}]`);
  assert(rgbAfterPng[1] > rgbAfterPng[0] + 50, `expected green cube after PNG hot swap, got [${rgbAfterPng}]`);

  console.log(`PASS hot-test (${engine.renderer.backend.adapter})`);
} finally {
  await engine.dispose();
}
