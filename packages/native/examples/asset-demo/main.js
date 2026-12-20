#!/usr/bin/env node
// Asset import demo (asset1b): loads the private bedroom glb through engine.assets, so you can see the raw -> baked swap and the texture streaming.
//   node examples/asset-demo/main.js --headless --frames 240 --stats --shot out/asset-demo.png
//     --stats       parent mode: runs three children (cold = empty cache, hot = cache present, raw = no bake) and prints first frame time, swap / stream frames and texture memory
//     --model <file> shows that .glb/.gltf/.fbx/.obj instead of the bedroom (camera framed on its bounds)
//     --run <mode>  child mode (cold | hot | raw): one engine, prints one `STATS {json}` line; the shot is the end of the run
//   The glb is private: THREEDOG_BEDROOM, else assets/bedroom.glb here (git-ignored; tools/pack.mjs bakes whatever is in assets/), else scene/bedroom.js's default path.
//   The baked cache lives under out/, never in the repo. A packed copy (node tools/pack.mjs examples/asset-demo/main.js --out out/pack-demo) has baked/ instead of the glb.
import '../../src/register.js';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { optionReader } from '../../src/cliOpt.js';

const args = process.argv.slice(2), opt = optionReader(args);
const frames = Number(opt('--frames') ?? 240), shot = opt('--shot'), mode = opt('--run');
const HERE = import.meta.dirname, OUT = resolve(HERE, '../../out'), CACHE = resolve(OUT, 'asset-demo-cache');
const LOCAL = resolve(HERE, 'assets/bedroom.glb');
const GLB = opt('--model') ? resolve(opt('--model')) : process.env.THREEDOG_BEDROOM || (existsSync(LOCAL) || existsSync(resolve(HERE, 'baked/index.json')) ? LOCAL : 'Z:/Lucent/scenes/imported/nc_bedroom_day/nc_bedroom_day.glb');

if (args.includes('--stats')) {
  mkdirSync(OUT, { recursive: true });
  const child = (m, png) => {
    if (m === 'cold') rmSync(CACHE, { recursive: true, force: true });
    const r = spawnSync(process.execPath, [import.meta.filename, '--headless', '--run', m, '--frames', String(frames), '--shot', png], { encoding: 'utf8', env: process.env });
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('STATS '));
    if (!line) { console.error(r.stdout, r.stderr); throw new Error(`child ${m} failed`); }
    return JSON.parse(line.slice(6));
  };
  const png = m => shot ? shot.replace(/(\.png)?$/, `-${m}.png`) : resolve(OUT, `asset-demo-${m}.png`);
  const res = {};
  for (const m of ['cold', 'hot', 'raw']) res[m] = child(m, png(m));
  const mb = n => (n / 1048576).toFixed(2) + ' MB';
  console.log('mode  first frame   baked swap at      streaming complete   texture memory first frame -> end   asset resident');
  for (const m of ['cold', 'hot', 'raw']) { const r = res[m];
    console.log(`${m.padEnd(5)} ${(r.firstFrameMs + ' ms').padEnd(13)} ${(r.swapFrame === null ? '-' : `frame ${r.swapFrame} (${r.swapMs} ms)`).padEnd(18)} ${(r.streamFrame === null ? '-' : `frame ${r.streamFrame}`).padEnd(20)} ${mb(r.bytesFirst)} -> ${mb(r.bytesEnd)}   ${r.describe.vram.resident} (original ${r.describe.vram.before}, baked ${r.describe.vram.after})`); }
  console.log('describe().assets (hot):', JSON.stringify(res.hot.describe, null, 1));
  if (shot || true) { console.log('compare raw vs baked (hot):'); spawnSync(process.execPath, [resolve(HERE, '../../bin/compare.mjs'), png('raw'), png('hot')], { stdio: 'inherit' }); }
  if (shot) { const { copyFileSync } = await import('node:fs'); copyFileSync(png('hot'), shot); }
  process.exit(0);
}

const THREE = await import('three');
const { ceilingLight, roomShadows } = await import('../../scene/bedroomLight.js');
const { createEngine } = await import('../../src/engine.js');
if (!existsSync(GLB) && !existsSync(resolve(HERE, 'baked/index.json'))) throw new Error(`bedroom asset not found: ${GLB} (set THREEDOG_BEDROOM)`);
const engine = createEngine({ title: 'asset-demo', name: 'asset-demo', width: 1280, height: 720, headless: true, lights: false, ...(process.env.DEMO_QUALITY === 'off' ? { draw: (s, c) => engine.renderer.render(s, c) } : { quality: 'low' }), assets: { root: HERE, cacheDir: CACHE } });
await engine.start();
engine.scene.background = new THREE.Color(0x9bc4e8);
// camera and sun as in scene/bedroom.js
engine.camera.fov = 1.0821041362364843 * 180 / Math.PI; engine.camera.near = 0.05; engine.camera.far = 500; engine.camera.updateProjectionMatrix();
engine.camera.position.set(1.55, 1.55, 1.5);
engine.camera.quaternion.set(-0.09280850123259497, 0.3554190571384904, 0.03549120963361762, 0.9294107003690503);
const bedroom = !opt('--model');
const sun = new THREE.DirectionalLight(0xfff2da, bedroom ? 14 : 3);
sun.position.set(-0.84, 0.54, 0.04).normalize().multiplyScalar(12);
if (bedroom) {
  engine.scene.add(ceilingLight());
  sun.target.position.set(0, 0.6, 0);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { near: 2, far: 22, left: -3.2, right: 3.2, top: 3.2, bottom: -3.2 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.015;
}
engine.scene.add(sun, sun.target, new THREE.HemisphereLight(0xbcd6ff, 0x806040, 1.5));
if (bedroom) roomShadows(engine);

const t0 = performance.now();
const model = await engine.assets.model(GLB, { raw: mode === 'raw' });
if (bedroom) model.traverse(mesh => {
  if (!mesh.isMesh) return;
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  mesh.castShadow = materials.some(m => !(m.transmission > 0) && (!m.transparent || m.alphaTest > 0));
  mesh.receiveShadow = true;
});
engine.scene.add(model);
if (opt('--model')) {   // not the bedroom: look at the model from a front-right-above corner, far enough to fit it
  const b = new THREE.Box3().setFromObject(model), c = b.getCenter(new THREE.Vector3()), r = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 0.01);
  engine.camera.near = r / 100; engine.camera.far = r * 100; engine.camera.fov = 40; engine.camera.updateProjectionMatrix();
  engine.camera.position.copy(c).add(new THREE.Vector3(0.6, 0.45, 1).normalize().multiplyScalar(r / Math.sin(0.35)));
  engine.camera.lookAt(c); engine.camera.updateMatrixWorld();
}
await engine.dev.step(1 / 60);
engine.renderer.readPixels();   // waits for the GPU: the first frame is really done
const firstFrameMs = Math.round(performance.now() - t0), bytesFirst = engine.renderer.info.memory.textureBytes;
let swapFrame = null, swapMs = null, streamFrame = null;
const rec = () => Object.values(engine.assets.describe())[0];
if (rec().state === 'baked') swapFrame = 0;
// cold: a bake takes seconds, so the run goes on (up to 3000 frames) until the baked copy is in and streamed
for (let f = 1; f < frames || (mode === 'cold' && streamFrame === null && f < 3000); f++) {
  await engine.dev.step(1 / 60);
  await new Promise(r => setTimeout(r, 4));   // lets worker messages and file reads (libuv) complete
  if (swapFrame === null && rec().state === 'baked') { swapFrame = f; swapMs = Math.round(performance.now() - t0); }
  if (streamFrame === null && rec().state === 'baked' && engine.assets.streamer.stats().lowOnly === 0 && engine.assets.streamer.stats().pending === 0 && f > (swapFrame ?? 0) + 2) streamFrame = f;
}
const describe = rec();
if (shot) engine.writePng(shot);
console.log('STATS ' + JSON.stringify({ firstFrameMs, swapFrame, swapMs, streamFrame, bytesFirst, bytesEnd: engine.renderer.info.memory.textureBytes, describe, stream: engine.assets.streamer.stats() }));
await engine.dispose();
process.exit(0);
