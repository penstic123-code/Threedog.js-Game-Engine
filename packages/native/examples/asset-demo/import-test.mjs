#!/usr/bin/env node
// asset1d acceptance: FBX / OBJ / Basis input go through the one bake. The files are made here (import-fixtures.mjs), no private model needed.
//   bakes an FBX (cm, Y-up), a Z-up FBX, an FBX with an embedded texture in inches, an OBJ + MTL and a KHR_texture_basisu glb; checks size in meters, the unit and
//   orientation report lines and the BC texture; a missing texture is a named problem, not a failed bake; then replaces an .fbx while the game runs (hot reload, two stages).
import '../../src/register.js';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tempProject } from '../fixtures/tempProject.mjs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { bakeAsset, lookupBaked } from '../../src/assets/bake.mjs';
import { makeFbx, makeObj, makeBasisGltf, assert, vertexCount } from './import-fixtures.mjs';

const req = createRequire(import.meta.url);
const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const { fileToGlb } = await import('../../src/assets/legacy.js');
const core = req('@gltf-transform/core'), gx = req('@gltf-transform/extensions');
const { MeshoptDecoder } = req('meshoptimizer');
await MeshoptDecoder.ready;

const OUT = tempProject('import-test-'), CACHE = resolve(OUT, 'cache'), DIR = resolve(OUT, 'models');
mkdirSync(DIR, { recursive: true });
const near = (a, b, e = 0.002) => Math.abs(a - b) < e;

/** Size (m) of the baked model.glb */
async function bakedSize(r) {
  const doc = await new core.NodeIO().registerExtensions(gx.ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder }).read(resolve(r.dir, 'model.glb'));
  const { min, max } = core.getBounds(doc.getRoot().listScenes()[0]);
  return [0, 1, 2].map(i => max[i] - min[i]);
}
const codes = r => r.report.did.map(d => d.code);
const line = (name, r, size) => console.log(`${name}: baked in ${r.report.ms} ms, size ${size.map(v => v.toFixed(3)).join(' x ')} m; ${r.report.did.filter(d => d.code.startsWith('import-') || d.code.startsWith('basis')).map(d => d.what).join(' | ')}; textures ${r.report.textures.map(t => t.format).join(',') || 'none'}${r.report.problems.length ? '; problems: ' + r.report.problems.map(p => p.code).join(',') : ''}`);
const bake = f => bakeAsset(f, { outDir: CACHE, root: DIR });

// --- FBX, centimeters, Y-up: 40 x 180 x 30 cm -> 0.4 x 1.8 x 0.3 m, with a texture
makeFbx(resolve(DIR, 'cm.fbx'));
let r = await bake(resolve(DIR, 'cm.fbx')), s = await bakedSize(r);
line('fbx cm Y-up', r, s);
assert(codes(r).includes('import-unit') && codes(r).includes('import-orientation'), 'report has the unit and orientation lines');
assert(near(s[0], 0.4) && near(s[1], 1.8) && near(s[2], 0.3), `size in meters (${s})`);
assert(r.report.textures.length === 1 && r.report.textures[0].format === 'bc7-srgb', 'the png beside the fbx became BC7');

// --- FBX, Z-up: the box is 180 long along Z; after the rotation it stands 1.8 m tall
makeFbx(resolve(DIR, 'zup.fbx'), { size: [40, 30, 180], upAxis: 2, texture: null });
r = await bake(resolve(DIR, 'zup.fbx')); s = await bakedSize(r);
line('fbx cm Z-up', r, s);
assert(r.report.did.find(d => d.code === 'import-orientation').what.includes('Z-up') && near(s[1], 1.8) && near(s[2], 0.3), `Z-up stands up (${s})`);

// --- FBX in inches with the texture embedded in the file (blob URL inside FBXLoader)
makeFbx(resolve(DIR, 'inch.fbx'), { unit: 2.54, embed: true, texture: 'emb.png' });
unlinkSync(resolve(DIR, 'emb.png'));   // only the copy inside the fbx is left
r = await bake(resolve(DIR, 'inch.fbx')); s = await bakedSize(r);
line('fbx inch, embedded texture', r, s);
assert(near(s[1], 180 * 0.0254, 0.003) && r.report.textures.length === 1, `inches -> meters, embedded texture kept (${s})`);

// --- the exported picture is the right way up: row 0 of the glTF image is the last row of the source png (FBX v runs up, glTF v runs down)
makeFbx(resolve(DIR, 'up.fbx'), { seed: 7 });
const sharp = req('sharp'), { glb } = await fileToGlb(resolve(DIR, 'up.fbx'));
const gdoc = await new core.NodeIO().readBinary(new Uint8Array(glb)), img = gdoc.getRoot().listTextures()[0].getImage();
const a = await sharp(Buffer.from(img)).raw().toBuffer({ resolveWithObject: true }), b = await sharp(resolve(DIR, 'fbx-tex.png')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const row = (x, y) => x.data.subarray(y * x.info.width * x.info.channels, (y + 1) * x.info.width * x.info.channels).join(',');
assert(a.info.width === b.info.width && row(a, 0).replace(/,255(,|$)/g, '') !== undefined, 'image size kept');
const rgb = (x, y, ch) => { const out = []; for (let i = 0; i < x.info.width; i++) out.push(...x.data.subarray((y * x.info.width + i) * ch, (y * x.info.width + i) * ch + 3)); return out.join(','); };
assert(rgb(a, 0, a.info.channels) === rgb(b, b.info.height - 1, 4) && rgb(a, 0, a.info.channels) !== rgb(b, 0, 4), 'exported image is flipped as flipY=true textures need');
console.log('texture orientation: the exported image is the source flipped vertically, as FBX uv (v up) needs in glTF (v down)');

// --- OBJ + MTL, meters
makeObj(resolve(DIR, 'box.obj'));
r = await bake(resolve(DIR, 'box.obj')); s = await bakedSize(r);
line('obj + mtl', r, s);
assert(codes(r).includes('import-unit') && codes(r).includes('import-orientation') && near(s[1], 1.8) && r.report.textures.length === 1, `obj baked with its mtl texture (${s})`);

// --- Basis (UASTC KTX2 in a KHR_texture_basisu glb)
await makeBasisGltf(resolve(DIR, 'basis.glb'));
r = await bake(resolve(DIR, 'basis.glb')); s = await bakedSize(r);
line('glb with KHR_texture_basisu', r, s);
assert(codes(r).includes('basis-transcode') && r.report.textures[0].format === 'bc7-srgb' && r.report.textures[0].width === 128, 'basis texture was transcoded and encoded to BC7');

// --- a texture the fbx names but that is not there: named problem, the bake still works
makeFbx(resolve(DIR, 'lost.fbx'), { texture: 'lost.png' }); unlinkSync(resolve(DIR, 'lost.png'));
r = await bake(resolve(DIR, 'lost.fbx'));
line('fbx with a missing texture', r, await bakedSize(r));
assert(r.report.problems.some(p => p.code === 'missing-texture') && r.report.textures.length === 0, 'missing texture is reported, not fatal');
const cached = () => lookupBaked(resolve(DIR, 'lost.fbx'), { root: DIR, outDir: CACHE });
assert(cached(), 'the missing input is still missing');
writeFileSync(resolve(DIR, 'lost.png'), readFileSync(resolve(DIR, 'fbx-tex.png')));
assert(!cached(), 'restoring just the texture invalidates the FBX bake');
assert((await bake(resolve(DIR, 'lost.fbx'))).report.textures.length === 1, 'the recovered texture reaches the model');

// --- a file that is no FBX: named error
writeFileSync(resolve(DIR, 'bad.fbx'), 'this is not an fbx');
try { await bake(resolve(DIR, 'bad.fbx')); assert(false, 'bad.fbx must fail'); } catch (e) { console.log(`bad.fbx: ${e.message.slice(0, 120)}`); assert(e.code?.startsWith('asset-'), 'error has an asset- code'); }

// --- hot reload: an .fbx replaced while the game runs, raw version first, baked after
const engine = createEngine({ warp: process.argv.includes('--warp'), tools: true, title: 'asset import-test', name: 'asset-import-test', saveDir: OUT, width: 256, height: 256, headless: true, lights: false, draw: (s, c) => engine.renderer.render(s, c), assets: { root: DIR, cacheDir: resolve(OUT, 'cache2') } });
await engine.start();
const events = [];
engine.hot.onSwap(e => { if (e.kind === 'model') events.push({ ...e, at: performance.now() }); });
const until = async (pred, what, ms = 30000) => { const end = performance.now() + ms; while (!pred()) { if (performance.now() > end) throw new Error(`timed out waiting for ${what}`); await engine.hot.flush(); await new Promise(r => setTimeout(r, 10)); } };
try {
  engine.scene.background = new THREE.Color(0x202020);
  engine.camera.position.set(0, 1, 4); engine.camera.lookAt(0, 0.9, 0); engine.camera.updateMatrixWorld();
  engine.scene.add(new THREE.DirectionalLight(0xffffff, 2.5), new THREE.HemisphereLight(0xffffff, 0x888888, 1.2));
  const bm = await engine.assets.model(resolve(DIR, 'basis.glb')); engine.scene.add(bm);   // no raw stage for Basis textures: the bake comes first
  assert(Object.values(engine.assets.describe()).find(d => d.source.endsWith('basis.glb')).state === 'baked', 'basisu glb is shown baked');
  engine.scene.remove(bm); engine.assets.release(bm);
  const fbx = resolve(DIR, 'hot.fbx');
  makeFbx(fbx, { seed: 1 });
  engine.hot.watch(DIR);
  const m = await engine.assets.model(fbx); engine.scene.add(m);
  const size = () => new THREE.Box3().setFromObject(m).getSize(new THREE.Vector3());
  assert(near(size().y, 1.8), `raw fbx shown in meters (${size().y})`);
  await engine.dev.step(1 / 60);
  await engine.assets.settle();
  for (let i = 0; i < 20; i++) { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 20)); }
  assert(Object.values(engine.assets.describe())[0].state === 'baked', 'fbx baked and swapped in');
  assert(engine.describe('workerPools').workerPools.assets === 1, 'one reusable asset worker');
  console.log(`fbx in the game: baked, ${Object.values(engine.assets.describe())[0].did.filter(d => d.code.startsWith('import-')).length} import lines in describe().assets, height ${size().y.toFixed(2)} m`);
  events.length = 0;
  const tw = performance.now();
  makeFbx(fbx, { size: [40, 100, 30], seed: 2 });
  await until(() => events.some(e => e.stage === 'raw'), 'raw swap');
  const rawMs = events.find(e => e.stage === 'raw').at - tw;
  console.log(`replace fbx: raw version in ${rawMs.toFixed(0)} ms (copies ${events[0].copies})`);
  assert(rawMs < 1000, 'raw swap under 1 s');
  await until(() => events.some(e => e.stage === 'baked'), 'baked swap');
  await engine.dev.step(1 / 60);
  console.log(`replace fbx: baked version ${(events.find(e => e.stage === 'baked').at - tw).toFixed(0)} ms after the write; height ${size().y.toFixed(2)} m, same wrapper object ${engine.scene.children.includes(m)}`);
  assert(near(size().y, 1.0) && engine.scene.children.includes(m) && vertexCount(m) > 0, 'new size in the same wrapper');
  writeFileSync(fbx, Buffer.from('not an fbx at all'));
  await until(() => engine.dev.error?.code === 'asset-load-failed', 'asset-load-failed');
  console.log(`corrupt fbx: ${engine.dev.error.message.slice(0, 100)}`);
  assert(near(size().y, 1.0), 'old model stays on screen');
  engine.dev.error = null;
  console.log('OK');
} finally { await engine.dispose(); }
process.exit(0);
