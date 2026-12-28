#!/usr/bin/env node
// asset1c acceptance: replace a glb on disk while the game runs. Expected log:
//   raw version swapped in under 1 s (stage 1), baked version swapped in after it (stage 2), the number of copies and the wrapper objects unchanged,
//   a corrupt file reports asset-load-failed and leaves the old model on screen, an image beside a .gltf reloads the model that shows it.
// The models are made here (a box with a noise texture), so the test needs no private file.
import '../../src/register.js';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tempProject } from '../fixtures/tempProject.mjs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { writePng } from '../../src/png.js';
import { lookupBaked } from '../../src/assets/bake.mjs';
import { assert, vertexCount } from './import-fixtures.mjs';

const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const req = createRequire(import.meta.url);
const { Document, NodeIO } = req('@gltf-transform/core');

const warp = process.argv.includes('--warp');
const OUT = tempProject('hot-test-'), CACHE = resolve(OUT, 'cache'), DIR = resolve(OUT, 'models');
mkdirSync(DIR, { recursive: true });

/** A box of `half` meters with a 512 x 512 noise texture (`seed`); `external` writes a .gltf with the png beside it, else one .glb */
async function makeModel(file, { half, seed, external = false }) {
  const doc = new Document(), buf = doc.createBuffer();
  const P = [], N = [], I = [];
  for (const [axis, sign] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {   // 6 faces, 4 vertices each
    const u = (axis + 1) % 3, v = (axis + 2) % 3, base = P.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const p = [0, 0, 0]; p[axis] = sign * half; p[u] = a * half; p[v] = b * half; P.push(...p); const n = [0, 0, 0]; n[axis] = sign; N.push(...n); }
    I.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const uv = []; for (let f = 0; f < 6; f++) uv.push(0, 0, 1, 0, 1, 1, 0, 1);
  const acc = (type, arr, A) => doc.createAccessor().setType(type).setArray(arr).setBuffer(buf);
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', acc('VEC3', new Float32Array(P))).setAttribute('NORMAL', acc('VEC3', new Float32Array(N))).setAttribute('TEXCOORD_0', acc('VEC2', new Float32Array(uv)))
    .setIndices(acc('SCALAR', new Uint16Array(I)));
  const px = Buffer.alloc(512 * 512 * 4);
  for (let i = 0; i < 512 * 512; i++) { const h = Math.imul(i ^ seed, 2654435761) >>> 24; px[i * 4] = h; px[i * 4 + 1] = (h * 3 + seed) & 255; px[i * 4 + 2] = 255 - h; px[i * 4 + 3] = 255; }
  const pngPath = resolve(OUT, `tex${seed}.png`); writePng(pngPath, px, 512, 512);
  const tex = doc.createTexture('noise').setImage(readFileSync(pngPath)).setMimeType('image/png');
  if (external) tex.setURI('noise.png');
  prim.setMaterial(doc.createMaterial('m').setBaseColorTexture(tex));
  const mesh = doc.createMesh('box').addPrimitive(prim);
  doc.createScene().addChild(doc.createNode('box').setMesh(mesh));
  const io = new NodeIO();
  await io.write(file, doc);
  return pngPath;
}
const meshCount = root => { let n = 0; root.traverse(o => { if (o.isMesh) n++; }); return n; };
async function until(engine, pred, what, ms = 20000) {
  const end = performance.now() + ms;
  while (!pred()) { if (performance.now() > end) throw new Error(`timed out waiting for ${what}`); await engine.hot.flush(); await new Promise(r => setTimeout(r, 10)); }
}

const engine = createEngine({ tools: true, title: 'asset hot-test', name: 'asset-hot-test', saveDir: OUT, width: 256, height: 256, headless: true, lights: false, warp, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false }, assets: { root: OUT, cacheDir: CACHE } });
await engine.start();
const events = [];
engine.hot.onSwap(e => { if (e.kind === 'model') events.push({ ...e, at: performance.now() }); });
const t = () => `${(performance.now() - T0).toFixed(0)} ms`;
let T0 = performance.now();
try {
  engine.scene.background = new THREE.Color(0x202020);
  // Large enough on this 256 px screen to require a mip beyond the 128 px starting level.
  engine.camera.fov = 50; engine.camera.updateProjectionMatrix();
  engine.camera.position.set(0, 0.5, 2.6); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
  engine.scene.add(new THREE.DirectionalLight(0xffffff, 2.5), new THREE.HemisphereLight(0xffffff, 0x888888, 1.2));

  const glb = resolve(DIR, 'crate.glb');
  await makeModel(glb, { half: 0.5, seed: 1 });
  engine.hot.watch(DIR);
  // Use the managed renderer. A project-owned draw deliberately bypasses prepare.
  const q = engine.quality, changed = q.contentChanged.bind(q);
  let swaps = 0;
  q.contentChanged = (...args) => { swaps++; return changed(...args); };
  const reading = engine.assets.model(glb);
  await engine.dev.step(1 / 60);
  assert(!q.prepared, 'quality not prepared while a model is being read');
  engine.assets.release(await reading);
  await engine.dev.step(1 / 60);
  assert(q.prepared, 'quality prepared once nothing is being read');
  const a = await engine.assets.model(glb), b = await engine.assets.model(glb);   // two live copies of one asset
  a.position.x = -1.2; b.position.x = 1.2; engine.scene.add(a, b);
  await engine.dev.step(1 / 60);
  await engine.assets.settle();
  for (let i = 0; i < 20; i++) { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 20)); }
  const rec0 = Object.values(engine.assets.describe())[0];
  assert(rec0.state === 'baked', `first version baked (state ${rec0.state})`);
  function checkDetail(file, copies) {
    const tex = [...engine.assets.recordOf(file).textures][0];
    const entry = engine.assets.streamer.entries.get(tex);
    console.log('streamed detail', { copies: entry?.meshes.size, width: tex?.image.width, first: entry?.first, top: entry?.top, want: entry?.want });
    assert(entry?.meshes.size === copies && entry.top < entry.first, 'the visible copies drive texture detail after a cold bake');
  }
  checkDetail(glb, 2);
  const before = { copies: engine.assets.recordOf(glb).copies.size, meshes: meshCount(a) + meshCount(b), verts: vertexCount(a), wrapper: [a, b] };
  console.log(`version A: baked, ${before.copies} copies, ${before.meshes} meshes, ${before.verts} vertices per copy`);

  // --- replace the glb: a bigger box with another texture ---
  events.length = 0; T0 = performance.now();
  const tWrite = performance.now();
  await makeModel(glb, { half: 0.8, seed: 2 });
  await until(engine, () => events.some(e => e.stage === 'raw'), 'raw swap');
  const raw = events.find(e => e.stage === 'raw');
  const rawMs = raw.at - tWrite;
  assert(engine.assets.describe()[Object.keys(engine.assets.describe())[0]].state === 'raw', 'after stage 1 the record is raw');
  console.log(`replace glb: raw version swapped in ${rawMs.toFixed(0)} ms after the write (event ms ${raw.ms}, copies ${raw.copies})`);
  assert(rawMs < 1000, `raw swap under 1 s (${rawMs.toFixed(0)} ms)`);
  await engine.dev.step(1 / 60);   // renders the raw version
  await until(engine, () => events.some(e => e.stage === 'baked'), 'baked swap');
  const baked = events.find(e => e.stage === 'baked');
  console.log(`replace glb: baked version swapped in ${(baked.at - tWrite).toFixed(0)} ms after the write (${(baked.at - raw.at).toFixed(0)} ms after the raw one, copies ${baked.copies})`);
  assert(baked.at > raw.at, 'baked comes after raw');
  await engine.dev.step(1 / 60);
  for (let i = 0; i < 12; i++) { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 10)); }
  checkDetail(glb, 2);
  const after = { copies: engine.assets.recordOf(glb).copies.size, meshes: meshCount(a) + meshCount(b) };
  assert(after.copies === before.copies && after.meshes === before.meshes, `copies ${before.copies}->${after.copies}, meshes ${before.meshes}->${after.meshes}`);
  assert(engine.scene.children.includes(a) && engine.scene.children.includes(b) && a.position.x === -1.2, 'the game\'s wrapper objects are the same and still placed');
  assert(vertexCount(a) === before.verts, 'same box topology');
  const bb = new THREE.Box3().setFromObject(a).getSize(new THREE.Vector3());
  assert(Math.abs(bb.x - 1.6) < 0.01, `new size is in the scene (box width ${bb.x.toFixed(3)} m, expected 1.6)`);
  console.log(`copy count unchanged: ${after.copies} copies, ${after.meshes} meshes; new box width ${bb.x.toFixed(2)} m (was 1.0); describe state ${Object.values(engine.assets.describe())[0].state}`);

  // --- a corrupt file: named error, old model stays ---
  writeFileSync(glb, Buffer.from('this is not a glb'));
  await until(engine, () => engine.dev.error?.code === 'asset-load-failed', 'asset-load-failed');
  console.log(`corrupt glb: ${engine.dev.error.message.slice(0, 110)}`);
  assert(engine.scene.children.includes(a) && meshCount(a) === 1 && Math.abs(new THREE.Box3().setFromObject(a).getSize(new THREE.Vector3()).x - 1.6) < 0.01, 'old model still shown');
  engine.dev.error = null;

  // --- an image beside a .gltf ---
  const gltf = resolve(DIR, 'crate2.gltf');
  await makeModel(gltf, { half: 0.5, seed: 3, external: true });
  const g = await engine.assets.model(gltf); engine.scene.add(g);
  await engine.assets.settle();
  assert(existsSync(resolve(DIR, 'noise.png')), 'gltf wrote its png beside it');
  assert(engine.assets.modelsUsingImage(resolve(DIR, 'noise.png')).length === 1, 'the image is found as used by the gltf');
  const cached = () => lookupBaked(gltf, { root: OUT, outDir: CACHE });
  const first = cached();
  assert(first, 'warm model found');
  events.length = 0; const tImg = performance.now();
  writeFileSync(resolve(DIR, 'noise.png'), readFileSync(resolve(OUT, 'tex1.png')));
  assert(!cached(), 'an external image invalidates the cache without touching the model');
  await until(engine, () => events.some(e => e.stage === 'raw'), 'image raw swap');
  console.log(`replace image: model reloaded raw ${(events.find(e => e.stage === 'raw').at - tImg).toFixed(0)} ms after the write`);
  await until(engine, () => events.some(e => e.stage === 'baked'), 'image baked swap');
  for (let i = 0; i < 12; i++) { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 10)); }
  checkDetail(gltf, 1);
  console.log(`replace image: rebaked and swapped ${(events.find(e => e.stage === 'baked').at - tImg).toFixed(0)} ms after the write`);
  const second = cached();
  assert(second && second.hash !== first.hash && existsSync(resolve(first.dir, 'model.glb')), 'old generations remain readable');
  const json = JSON.parse(readFileSync(gltf, 'utf8'));
  const bin = resolve(DIR, json.buffers[0].uri), bytes = readFileSync(bin);
  const pos = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
  const view = json.bufferViews[pos.bufferView];
  for (let i = 0; i < pos.count; i++) {
    const at = (view.byteOffset ?? 0) + (pos.byteOffset ?? 0) + i * (view.byteStride ?? 12);
    bytes.writeFloatLE(bytes.readFloatLE(at) * 1.5, at);
  }
  events.length = 0;
  writeFileSync(bin, bytes);
  assert(!cached(), 'external buffer invalidates the cache');
  await until(engine, () => events.some(e => e.file === gltf && e.stage === 'baked'), 'buffer baked swap');
  const width = new THREE.Box3().setFromObject(g, true).getSize(new THREE.Vector3()).x;
  assert(Math.abs(width - 1.5) < 0.01 && cached() && cached().hash !== second.hash, 'buffer edit changes the actual geometry and cache');
  console.log('buffer reload width', width);
  assert(swaps > 0, `in-place swaps reach quality.contentChanged (${swaps})`);
  q.contentChanged = changed;
  console.log('OK');
} finally {
  await engine.dispose();
}
process.exit(0);
