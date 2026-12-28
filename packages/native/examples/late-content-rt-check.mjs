#!/usr/bin/env node
// Content a game adds after engine.start() reaches the ray path's indirect light. Games load models and place objects long after the first frame; the ray path's
// per-pixel GI (wheels/rtGI.js) must light them as it lights content that was there at start.
// Scene: the engine started on an empty scene (no engine lights, no sky: a missed ray sees black), then a white ground, a white box and a sun from behind the
// box are added. The box's face towards the camera gets no sun and no ambient: whatever light it has is bounce light from the sunlit ground.
// Measure: the frame as it goes into tone mapping (quality.linearView, fixed exposure 1), the shaded face's middle against the sunlit ground in front of it.
// Pass: within FRAMES frames of the add the per-pixel GI is on and the shaded face carries bounce light: above MIN_RATIO of the sunlit ground (RTX 5060 Laptop:
// 0.59, the same as with the content added before start, --early; a face without indirect light reads 0.007); after the box is removed the ground in its
// place is back in the sun (the removal reached the ray scene too).
// Usage: node examples/late-content-rt-check.mjs [--early]   (skips without hardware ray queries)
import '../src/register.js';
import { startRays } from './ray-path.mjs';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const W = 320, H = 180, FRAMES = 30, MIN_RATIO = 0.3;
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
const fails = [];

const e = createEngine({ tools: true, headless: true, width: W, height: H, lights: false, autoExposure: false, urlState: false,
  quality: { preset: 'high', rt: true, log: false, exposure: { ev100: exposureToEv100(1) } } });
const early = process.argv.includes('--early');   // control: the same content added before start()
const white = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), white);
const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), white);
box.position.set(0, 0.5, 0);
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.position.set(0, 4, -3);   // behind the box: its face towards the camera (+z) is turned away from the sun
if (early) e.scene.add(ground, box, sun);
try {
  if (await startRays(e)) await measure();
  else process.exitCode = 77;
} finally { await e.dispose(); }

async function measure() {
  const cam = e.camera = new THREE.PerspectiveCamera(40, W / H, 0.1, 100);
  cam.position.set(0, 1.2, 4); cam.lookAt(0, 0.5, 0); cam.updateMatrixWorld();
  for (let i = 0; i < 4; i++) await e.dev.step(1 / 60);   // frames of the empty scene: the pipeline is prepared on nothing

  if (!early) e.scene.add(ground, box, sun);

  // Mean linear luminance of a pixel rectangle of the frame
  async function measure(rects) {
    e.quality.linearView(true);
    await e.dev.step(1 / 60); await e.dev.step(1 / 60);
    const L = await e.quality.readLinear();
    e.quality.linearView(false);
    return rects.map(([x0, y0, x1, y1]) => {
      let s = 0, k = 0;
      for (let y = Math.round(y0 * L.height); y < Math.round(y1 * L.height); y++) for (let x = Math.round(x0 * L.width); x < Math.round(x1 * L.width); x++) { s += lum(L.data, (y * L.width + x) * 4); k++; }
      return s / k;
    });
  }
  const project = p => { const v = p.clone().project(cam); return [(v.x + 1) / 2, (1 - v.y) / 2]; };
  const [fx, fy] = project(new THREE.Vector3(0, 0.5, 0.5));       // the shaded face's middle
  const [gx, gy] = project(new THREE.Vector3(0, 0, 1.6));         // sunlit ground in front of the box, past its shadow (0.5-1.25 m)
  const [ux, uy] = project(new THREE.Vector3(0, 0, -0.25));       // the ground under the box (seen through it once it is gone)
  const FACE = [fx - 0.03, fy - 0.04, fx + 0.03, fy + 0.04], GROUND = [gx - 0.05, gy - 0.02, gx + 0.05, gy + 0.02];

  for (let i = 0; i < FRAMES; i++) await e.dev.step(1 / 60);
  const gi = !!e.renderer.engineGI?.perPixel;
  const [face, lit] = await measure([FACE, GROUND]);
  const ratio = face / Math.max(lit, 1e-9);
  console.log(`after the add: per-pixel GI ${gi ? 'on' : 'off'}, shaded face ${face.toFixed(4)}, sunlit ground ${lit.toFixed(4)}, face / ground ${ratio.toFixed(3)}`);
  if (!gi) fails.push(`no per-pixel GI ${FRAMES} frames after content came in`);
  if (!(lit > 0.05)) fails.push(`the sunlit ground reads ${lit.toFixed(4)}: the late sun or ground is not drawn`);
  if (!(ratio > MIN_RATIO)) fails.push(`shaded face / sunlit ground ${ratio.toFixed(3)} <= ${MIN_RATIO}: no bounce light on late content`);

  // A removal reaches the ray scene: the ground the box shadowed is in the sun again
  const [shadowed] = await measure([[ux - 0.03, uy - 0.01, ux + 0.03, uy + 0.01]]);
  box.removeFromParent();
  for (let i = 0; i < FRAMES; i++) await e.dev.step(1 / 60);
  const [freed] = await measure([[ux - 0.03, uy - 0.01, ux + 0.03, uy + 0.01]]);
  console.log(`ground behind the box: ${shadowed.toFixed(4)} (box face in front of it), after removal ${freed.toFixed(4)} (sunlit ground ${lit.toFixed(4)})`);
  if (!(Math.abs(freed - lit) <= 0.25 * lit)) fails.push(`after the box is removed the ground behind it reads ${freed.toFixed(4)}, not the sunlit ground's ${lit.toFixed(4)}`);
}
if (process.exitCode === 77) process.exit(77);
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'late-content-rt-check: ok');
process.exit(fails.length ? 1 : 0);
