// Parity page (tests/specs/owned.mjs): the same small scene drawn by plain three.js and by the engine with its picture shortcuts off
// (no sky, no engine lights, no post (ao: false: the default ambient occlusion is an effect), no style), on the same render baseline. Same pixels = the engine adds nothing hidden
// (no patch on game materials, no extra light, no hidden pass). The baseline itself (three.js's own tone mapping default, sRGB output, shadows; the engine's ambient map
// only with the engine's lights on, so not here: lights: false, and the scene has no environment on either side) is what the engine documents for every engine-owned renderer; the plain renderer is set up the same way by hand, as a game without the engine would.
// ?backend=webgpu: the same check on the WebGPU route, createEngine({ renderer: 'webgpu' }) against a plain WebGPURenderer on the backend the
// engine actually got (webgpu, or webgl2 where the browser has no WebGPU), so the comparison is never WebGPU against WebGL2 drivers.
import * as THREE from 'three';
import { createEngine } from '../../index.js';

const W = 160, H = 120;
const GPU = new URLSearchParams(location.search).get('backend') === 'webgpu';
// three/webgpu only on the WebGPU variant: the WebGL page stays a plain WebGL game (threedog/tsl is what a WebGPU game imports first)
const TG = GPU ? (await import('threedog/tsl'), await import('three/webgpu')) : null;

/** The game's scene content, built twice (once per renderer): plain three.js objects and materials only */
function build(scene) {
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x7a8a6a, roughness: 0.9 }));
  ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true;
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xc04030, roughness: 0.5, metalness: 0.2 }));
  box.position.set(-1.5, 1, 0); box.castShadow = true;
  const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshLambertMaterial({ color: 0x3060c0 }));
  ball.position.set(1.8, 1, 0.5); ball.castShadow = true;
  ball.userData.batch = false; box.userData.batch = false;   // parity is about the picture, not the batching optimization
  const sun = new THREE.DirectionalLight(0xffffff, 2.5); sun.position.set(5, 10, 4); sun.castShadow = true;
  sun.shadow.mapSize.set(512, 512); Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8 });
  scene.add(ground, box, ball, sun, new THREE.AmbientLight(0xffffff, 0.3));
}
const place = cam => { cam.fov = 50; cam.aspect = W / H; cam.near = 0.1; cam.far = 200; cam.position.set(0, 5, 10); cam.lookAt(0, 0.5, 0); cam.updateProjectionMatrix(); };

const engine = window.engine = createEngine({ canvas: document.getElementById('view'), lights: false, ao: false, autoExposure: false, pixelRatio: 1, adaptiveResolution: false,
  ui: { loading: false }, saveKey: 'test-parity', urlState: false, ...(GPU && { renderer: 'webgpu' }) });
build(engine.scene);
await engine.start();
engine.dev.halt();

/** RGBA bytes of a canvas just drawn (same task, before the browser presents it); the one read for both sides of the WebGPU variant */
function canvasPixels(c) {
  const g = /** @type {CanvasRenderingContext2D} */ (Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true }));
  g.drawImage(c, 0, 0, W, H);
  return new Uint8Array(g.getImageData(0, 0, W, H).data.buffer);
}

/** The plain renderer with the baseline a careful three.js setup would use, set by hand @param {HTMLCanvasElement} canvas @returns {Promise<any>} */
async function plainRenderer(canvas) {
  const R = engine.renderer;
  // the plain side asks for the samples the engine really draws with (none on the low preset, where FXAA needs a chain this page has no effect for), or every edge differs
  const antialias = engine.describe().render.antialias.samples > 0;
  // reversedDepthBuffer as the engine's renderer has it: three draws every renderer's output pass (tone mapping, sRGB) with one shared QuadMesh camera, and a
  // reversed-depth renderer marks that camera reversed for good, so a plain renderer without the flag on the same page clips its output quad and its canvas stays empty
  const r = GPU ? new TG.WebGPURenderer({ canvas, antialias, forceWebGL: engine.describe().renderer.backend === 'webgl2', reversedDepthBuffer: !!R.reversedDepthBuffer })
    : new THREE.WebGLRenderer({ canvas, antialias });
  if (GPU) await r.init();
  r.setPixelRatio(1); r.setSize(W, H, false);
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.toneMapping = R.toneMapping; r.toneMappingExposure = R.toneMappingExposure;   // the engine's default curve (Neutral): the same one the careful setup picks
  r.shadowMap.enabled = true; r.shadowMap.type = R.shadowMap.type;
  return r;
}

/** Render both, return { mean, max, lit } over RGBA bytes (lit: share of pixels brighter than black, so a blank canvas cannot pass) */
window.parity = async () => {
  const R = engine.renderer;
  place(engine.camera);
  engine.dev.step(1 / 60);
  let a;
  if (GPU) { engine.dev.step(1 / 60); a = canvasPixels(R.domElement); }
  else { a = new Uint8Array(W * H * 4); const gl = R.getContext(); engine.dev.step(1 / 60); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, a); }

  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  const r = await plainRenderer(canvas);
  // the engine tone-maps a Color background like any other pixel (render/PostFX.js _direct: drawn as a 1x1 linear texture, so effects on / off
  // agree); the documented baseline, done here by hand the same way (plain three would leave a clear color untone-mapped)
  const bgc = engine.scene.background, bgt = new THREE.DataTexture(new Float32Array([bgc.r, bgc.g, bgc.b, 1]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
  bgt.colorSpace = THREE.LinearSRGBColorSpace; bgt.needsUpdate = true;
  const scene = new THREE.Scene(); scene.background = bgt;
  build(scene);
  const cam = new THREE.PerspectiveCamera(); place(cam);
  r.render(scene, cam);
  let b;
  if (GPU) { r.render(scene, cam); b = canvasPixels(canvas); }   // read right after a render, in the same task, like the engine side
  else { b = new Uint8Array(W * H * 4); const g2 = r.getContext(); g2.readPixels(0, 0, W, H, g2.RGBA, g2.UNSIGNED_BYTE, b); }
  let sum = 0, max = 0, lit = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); sum += d; if (d > max) max = d; }
  for (let i = 0; i < a.length; i += 4) if (a[i] + a[i + 1] + a[i + 2] > 30) lit++;
  // where pixels differ (debug aid in the result): count over 8 and their box
  let bad = 0, box = [W, H, -1, -1];
  for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 8) {
    bad++; const x = (i / 4) % W, y = Math.floor(i / 4 / W); box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
  }
  r.dispose(); bgt.dispose();
  return { mean: +(sum / a.length).toFixed(3), max, lit: +(lit / (W * H)).toFixed(2), bad, box: bad ? box : null, backend: engine.describe().renderer.backend,
    engine: { tone: R.toneMapping, preset: engine.gfx.quality.preset, msaa: engine.gfx.post.antialias, env: !!engine.scene.environment, envI: engine.scene.environmentIntensity, size: [R.domElement.width, R.domElement.height] } };
};
