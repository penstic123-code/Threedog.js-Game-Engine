#!/usr/bin/env node
// Reference render: the shared scene on real WebGPU (system Chrome) with three's own WebGPURenderer.
//   node bin/reference.mjs <scene> <out.png>      e.g. basic out/ref-basic.png
// Reuses the repo's real-WebGPU launcher (tools/browser.mjs); a page that did not get a real WebGPU backend fails, it never passes on the WebGL2 fallback.
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { launchRealGPU } from '../../tools/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const threeDir = dirname(dirname(createRequire(import.meta.url).resolve('three')));
const argv = process.argv.slice(2);
const noGi = argv.includes('--no-gi');
const [name, out] = argv.filter(a => !a.startsWith('--'));
if (!name || !out) { console.error('usage: reference.mjs <scene> <out.png> [--no-gi]'); process.exit(1); }

const page = `<!doctype html><meta charset=utf-8><body style="margin:0">
<script type=importmap>{"imports":{"three":"/three/build/three.webgpu.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js","three/addons/":"/three/examples/jsm/"}}</script>
<script type=module>
import * as THREE from 'three/webgpu';
import { build, SIZE } from '/scene/${name}.js';
const renderer = new THREE.WebGPURenderer();
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.NeutralToneMapping;   // the same default curve as NativeRenderer (src/NativeRenderer.js), so the two backends are compared on equal settings
renderer.setPixelRatio(1);
renderer.setSize(SIZE.width, SIZE.height);
document.body.appendChild(renderer.domElement);
console.log('init...');await renderer.init();console.log('init ok', renderer.backend.isWebGPUBackend);
if (!renderer.backend.isWebGPUBackend) throw new Error('not on real WebGPU');
const { scene, camera, beforeRender, createPipeline } = build({ gi: ${!noGi} });
if (beforeRender) await beforeRender(renderer);
let renderFrame = () => renderer.render(scene, camera);
if (createPipeline) {
  const { pass } = await import('three/tsl');
  const pipeline = new THREE.RenderPipeline(renderer);
  const scenePass = pass(scene, camera);
  pipeline.outputNode = scenePass;
  createPipeline(pipeline, scenePass, renderer);
  renderFrame = () => pipeline.render();
}
for (let i = 0; i < 10; i++) { renderFrame(); await new Promise(r => setTimeout(r, 100)); }
renderFrame();
window.__done = 'webgpu'; console.log('done');
</script>`;
const MIME = { '.js': 'text/javascript', '.html': 'text/html', '.glb': 'model/gltf-binary' };
const bedroomGlb = process.env.THREEDOG_BEDROOM || 'Z:/Lucent/scenes/imported/nc_bedroom_day/nc_bedroom_day.glb';
const server = createServer((req, res) => {
  const url = req.url.split('?')[0];
  try {
    const file = url === '/' ? null
      : url === '/assets/nc_bedroom_day.glb' ? bedroomGlb
      : url.startsWith('/three/') ? join(threeDir, url.slice(7))
      : url.startsWith('/scene/') ? join(root, 'scene', url.slice(7))
      : url.startsWith('/src/') ? join(root, 'src', url.slice(5))
      : null;
    if (!file) { res.writeHead(200, { 'content-type': 'text/html' }).end(page); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  } catch { res.writeHead(404).end(); }
}).listen(0);
await new Promise(r => server.once('listening', r));

const browser = await launchRealGPU();
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  p.on('console', m => { console.error('[page]', m.text()); });
  p.on('pageerror', e => console.error('[pageerror]', e.message));
  await p.goto(`http://localhost:${server.address().port}/`);
  await p.waitForFunction('window.__done', null, { timeout: 60000 });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  await p.locator('canvas').screenshot({ path: resolve(out) });
  console.log('reference written:', out, 'adapter:', await p.evaluate('window.__done'));
} finally { await browser.close(); server.close(); }
