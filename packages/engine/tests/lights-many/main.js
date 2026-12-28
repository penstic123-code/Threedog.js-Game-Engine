// Maintainer measurement page (not in npm test): the same N point lights lit three ways, on real WebGPU (packages/tools/real-webgpu.mjs --urls=...&--eval=...).
//   ?mode=plain      N real PointLights, three's default LightsNode (every pixel loops over all N)
//   ?mode=cluster    N real PointLights, renderer.lighting = new ClusteredLighting (three/addons, Forward+)
//   ?mode=pool       N sources on engine.gfx.lightPool({ point: 8 }): 8 real lights, handed to the best-scored sources
//   n = number of lights (default 64). window.bench() -> { gpuMs (median), wallMs (median rAF delta), programs, lit } and window.hitch() -> wall ms of the frames after one more light is added.
import * as THREE from 'three/webgpu';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { createEngine, lightPool } from '../../index.js';

const q = new URLSearchParams(location.search), mode = q.get('mode') || 'cluster', N = +(q.get('n') || 64);
const renderer = new THREE.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false });
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, lights: false, ui: { loading: false }, saveKey: 'test-lights-many', urlState: false });
if (mode === 'cluster') engine.renderer.lighting = new ClusteredLighting(1024);   // the one-line switch the recipe teaches: after createEngine, three reads it on every render
if (mode === 'pool') engine.use(lightPool({ point: 8, every: 0.1 }));

// floor + 200 boxes on one lit material; lights on a square grid 1.5 m up, camera overhead sees all of them
const mat = new THREE.MeshStandardNodeMaterial({ color: 0xbbbbbb, roughness: 0.8 });
const floor = new THREE.Mesh(new THREE.PlaneGeometry(80, 80).rotateX(-Math.PI / 2), mat);
engine.scene.add(floor);
for (let i = 0; i < 200; i++) {
  const b = new THREE.Mesh(new THREE.BoxGeometry(1, 1 + (i % 5) * 0.4, 1), mat);
  b.position.set(((i * 37) % 71) - 35, 0.5, ((i * 53) % 67) - 33); engine.scene.add(b);
}
const side = Math.ceil(Math.sqrt(N)), step = 60 / side;
const at = i => [(i % side - side / 2 + 0.5) * step, 1.5, (Math.floor(i / side) - side / 2 + 0.5) * step];
const spec = { color: 0xffa040, intensity: 30, distance: step * 2.2, decay: 2 };
let extra = 0;
function addLight(i) {
  const [x, y, z] = at(i);
  if (mode === 'pool') {
    const m = new THREE.Object3D(); m.position.set(x, y, z); engine.scene.add(m);
    engine.gfx.lightPool.add(m, { color: spec.color, intensity: spec.intensity, distance: spec.distance });
  } else {
    const L = new THREE.PointLight(spec.color, spec.intensity, spec.distance, spec.decay); L.position.set(x, y, z); engine.scene.add(L);
  }
}
for (let i = 0; i < N; i++) addLight(i);
engine.camera.position.set(0, 45, 28); engine.camera.lookAt(0, 0, 0);

await engine.start();
engine.dev.halt();
const frame = () => new Promise(r => requestAnimationFrame(r));
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
async function tick() {
  const timer = new THREE.GPUTimer(renderer); timer.begin();
  const t0 = performance.now();
  engine.dev.step(1 / 60);
  const cpu = performance.now() - t0;
  return { gpu: (await timer.end())?.delta, cpu };
}
window.bench = async (frames = 90) => {
  for (let i = 0; i < 30; i++) { await tick(); await frame(); }   // warm-up: compile, pool assignment, fades
  const gpu = [], cpu = [], wall = []; let last = performance.now();
  for (let i = 0; i < frames; i++) {
    const r = await tick(); if (r.gpu != null) gpu.push(r.gpu); cpu.push(r.cpu); await frame();
    const n = performance.now(); wall.push(n - last); last = n;
  }
  const lit = mode === 'pool' ? engine.gfx.lightPool.stats.lit : N;
  return { mode, n: N, gpuMs: gpu.length ? +median(gpu).toFixed(3) : null, cpuMs: +median(cpu).toFixed(2), wallMs: +median(wall).toFixed(2), programs: renderer.info.programs?.length ?? null, lit, size: [renderer.domElement.width, renderer.domElement.height] };
};
// one light added during play: the longest frame in the next 20
window.hitch = async () => {
  addLight(N + extra++);
  const w = []; let last = performance.now();
  for (let i = 0; i < 20; i++) { engine.dev.step(1 / 60); await frame(); const n = performance.now(); w.push(n - last); last = n; }
  return { mode, n: N, maxWallMs: +Math.max(...w).toFixed(1), programs: renderer.info.programs?.length ?? null };
};
window.threedogReady = true;
