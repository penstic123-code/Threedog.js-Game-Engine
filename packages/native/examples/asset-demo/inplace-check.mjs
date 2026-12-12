// Fixed-point check for asset1b: one BC7 texture is raised from its small levels to the full chain IN PLACE (same Texture object, same material),
// and the picture must change while no new render pipeline is built (and the bind group must follow the new GPU texture).
//   node examples/asset-demo/inplace-check.mjs [file.ktx2]      (default: the biggest texture the asset-demo cache holds; run main.js --stats first)
import '../../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../../src/NativeRenderer.js');
const { BakedTextures, readKtx2Header, readLevels } = await import('../../src/assets/bakedLoader.js');

import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
const cache = resolve(import.meta.dirname, '../../out/asset-demo-cache');
const biggest = readdirSync(cache, { recursive: true }).filter(f => f.endsWith('.ktx2')).map(f => join(cache, f)).sort((a, b) => statSync(b).size - statSync(a).size)[0];
const file = process.argv[2] ?? biggest;
const renderer = await new NativeRenderer({ width: 512, height: 256 }).init();
let pipelines = 0;
const orig = renderer.backend.createRenderPipeline.bind(renderer.backend);
renderer.backend.createRenderPipeline = ro => { pipelines++; return orig(ro); };

const plugin = new BakedTextures({ json: {} });
const tex = await plugin._read(file);
const mat = new THREE.MeshBasicMaterial({ map: tex });
const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
cam.position.z = 2;
scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
const draw = () => { renderer.beginFrame(); renderer.render(scene, cam); return Buffer.from(renderer.readPixels()); };

draw(); const a = draw(), p1 = pipelines, b1 = renderer.info.memory.textureBytes;
const info = await readKtx2Header(file);
tex.mipmaps = await readLevels(file, info, 0);
tex.image.width = tex.mipmaps[0].width; tex.image.height = tex.mipmaps[0].height;
tex.needsUpdate = true;
const b = draw(), p2 = pipelines, b2 = renderer.info.memory.textureBytes;
let diff = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
console.log(JSON.stringify({ sizeBefore: `${info.levels[0].width >> (info.levels.length - tex.mipmaps.length) }`, topNow: `${tex.mipmaps[0].width}x${tex.mipmaps[0].height}`, pipelinesBefore: p1, pipelinesAfter: p2, textureBytes: [b1, b2], bytesDifferent: diff, of: a.length }));
const ok = diff > 0 && p1 === p2 && b2 > b1;
console.log(ok ? 'OK: picture changed, no new pipeline, same Texture object' : 'FAIL');

// --- a native file model leaves by assets.handOut like a core one: onModel runs exactly once, a setup that throws leaves no record behind ---
const { createEngine } = await import('../../src/engine.js');
const { makeObj } = await import('./import-fixtures.mjs');
const modelDir = resolve(import.meta.dirname, '../../out/inplace-check-models');
mkdirSync(modelDir, { recursive: true });
const objFile = resolve(modelDir, 'box.obj'); makeObj(objFile);
const engine = createEngine({ title: 'handout check', name: 'handout-check', width: 64, height: 64, headless: true, draw: (s, c) => engine.renderer.render(s, c), assets: { root: modelDir, cacheDir: resolve(modelDir, 'cache') } });
await engine.start();
let setups = 0, modelOk = true;
const h = engine.assets.onModel(() => { setups++; });
const m = await engine.assets.model(objFile);
if (setups !== 1) { console.log(`FAIL onModel ran ${setups} times for one model`); modelOk = false; }
engine.assets.release(m); h.remove();
engine.assets.onModel(() => { throw new Error('setup boom'); });
const threw = await engine.assets.model(objFile).then(() => false, () => true);
if (!threw || engine.assets.recordOf(objFile)) { console.log(`FAIL a throwing setup must reject and leave no record (threw ${threw}, record ${!!engine.assets.recordOf(objFile)})`); modelOk = false; }
console.log(modelOk ? 'OK: onModel once per model, a throwing setup leaves no record' : 'FAIL');
await engine.dispose?.();
await renderer.dispose(); process.exit(ok && modelOk ? 0 : 1);
