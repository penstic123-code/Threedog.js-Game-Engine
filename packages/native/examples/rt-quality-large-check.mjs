#!/usr/bin/env node
import { raySkipReason } from './ray-path.mjs';
// A big scene (180 m of ground, meshes 40 m apart) on the Quality pipeline's ray path: a box moved every frame must carry its ray-traced shadow with it (the shadow's
// centroid on the ground has to follow the box), and the per-pixel GI has no volume to leave: after the camera moves 70 m the frame is still lit (not black).
// Skipped where ray tracing is unavailable.
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Quality, presetSettings } = await import('../src/quality.js');

const W = 256, H = 256;
const renderer = await new NativeRenderer({ width: W, height: H, headless: true, streamline: true }).init();
let quality;
try {
  const reason = raySkipReason(renderer);
  if (reason) console.log('skip: ' + reason);
  else await run();
} finally { quality?.dispose(); await renderer.dispose(); }

async function run() {
  renderer.shadowMap.enabled = true;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(180, 80).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9 }));
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xcc4444, roughness: 0.6, colorWrite: false, depthWrite: false }));   // invisible to the camera: only its ray-traced shadow is seen
  box.position.y = 1.5;
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(0.3, 10, 0.3); sun.castShadow = true; box.castShadow = true; ground.receiveShadow = true;
  for (const x of [-20, 20]) { const far = box.clone(); far.position.set(x, 0.5, -15); scene.add(far); }   // spread the meshes far past the grid
  scene.add(ground, box, sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.3));
  const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
  camera.position.set(0, 9, 0.01); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

  quality = new Quality(renderer, { rt: true, settings: () => presetSettings('medium'), log: false, exposure: { ev100: exposureToEv100(1) } });
  await quality.prepare(scene, camera);
  if (quality.caps.path !== 'rays' || !renderer.engineGI?.perPixel) throw new Error('a scene of any size gets the per-pixel GI on the ray path');

  // dark pixel (shadow) centroid x in screen space, among the ground pixels
  async function shadowX(boxX) {
    for (let f = 0; f < 8; f++) {
      box.position.x = boxX + (f % 2) * 0.001;   // moves every frame
      renderer.beginFrame(); quality.render(scene, camera);
    }
    const px = renderer.readPixels();
    let lo = 765, hi = 0;
    const lum = i => px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2];
    for (let i = 0; i < W * H; i++) { const l = lum(i); if (l < lo) lo = l; if (l > hi) hi = l; }
    const thr = (lo + hi) / 2;
    let sx = 0, n = 0;
    for (let i = 0; i < W * H; i++) if (lum(i) < thr) { sx += i % W; n++; }
    return n ? sx / n : NaN;
  }
  const a = await shadowX(-2), b = await shadowX(2);
  console.log(`shadow centroid x: box at -2 m -> ${a.toFixed(1)} px, box at +2 m -> ${b.toFixed(1)} px`);
  if (!(b - a > 20)) throw new Error('ray-traced shadow did not follow the moving box');
  // far from where it was prepared: per-pixel GI and ray shadows light whatever the camera sees
  camera.position.set(70, 9, 10.01); camera.lookAt(70, 0, 10); camera.updateMatrixWorld();
  for (let f = 0; f < 6; f++) { renderer.beginFrame(); quality.render(scene, camera); }
  const far = renderer.readPixels();
  let sum = 0;
  for (let i = 0; i < W * H; i++) sum += far[i * 4] + far[i * 4 + 1] + far[i * 4 + 2];
  const mean = sum / (W * H * 3);
  console.log(`70 m away: mean ${mean.toFixed(1)} / 255`);
  if (!(mean > 20)) throw new Error('the frame 70 m from the start is dark');
  console.log('ok');
}
