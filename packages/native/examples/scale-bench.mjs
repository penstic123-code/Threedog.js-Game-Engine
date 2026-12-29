#!/usr/bin/env node
// Compare separate, tracked multi-material and instanced boxes. CPU includes beginFrame, render excludes it.
// Usage: node examples/scale-bench.mjs [--warmup 20] [--frames 60] [--warp]
import '../src/register.js';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

const argv = process.argv.slice(2);
const flag = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? Number(argv[i + 1]) : d; };
const warmup = flag('--warmup', 15), frames = flag('--frames', 60);
if (!Number.isSafeInteger(warmup) || warmup < 0 || !Number.isSafeInteger(frames) || frames < 1)
  throw new RangeError('Expected integer --warmup >= 0 and --frames >= 1');
function percentiles(samples) {
  if (!samples.length) return '- | -';
  const sorted = samples.slice().sort((a, b) => a - b);
  return [0.5, 0.95].map(p => sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)).join(' | ');
}
const warp = argv.includes('--warp');
const W = 960, H = 540;
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function buildScene(kind, count) {
  const scene = new T.Scene();
  scene.background = new T.Color(0x223042);
  const cam = new T.PerspectiveCamera(50, W / H, 0.5, 500);
  cam.position.set(0, 35, 65);
  cam.lookAt(0, 0, 0);
  const sun = new T.DirectionalLight(0xffffff, 2.5);
  sun.position.set(20, 40, 20);
  scene.add(sun, new T.HemisphereLight(0xaaccff, 0x334455, 0.8));

  const geo = new T.BoxGeometry(0.6, 0.6, 0.6);
  const mat = new T.MeshStandardMaterial({ color: 0x66aa88, roughness: 0.6 });
  // Also exercise the shared engine path. A single InstancedMesh doesn't
  // visit game objects or switch between material groups.
  const materials = [mat];
  const side = Math.ceil(Math.sqrt(count));
  let visitor;
  if (kind === 'tracked') {
    const { sceneVisitor } = await import('../../engine/core/scene/sceneDelta.js');
    visitor = sceneVisitor(scene, { enter() {} });
    for (let i = 1; i < 128; i++) {
      const copy = mat.clone();
      copy.color.setHSL(i / 128, .5, .6);
      materials.push(copy);
    }
  }
  if (kind === 'instanced') {
    const im = new T.InstancedMesh(geo, mat, count);
    const m = new T.Matrix4();
    for (let i = 0; i < count; i++) {
      const x = (i % side) - side / 2, z = Math.floor(i / side) - side / 2;
      m.makeTranslation(x * 0.9, 0, z * 0.9);
      im.setMatrixAt(i, m);
    }
    im.instanceMatrix.needsUpdate = true;
    scene.add(im);
  } else {
    for (let i = 0; i < count; i++) {
      const mesh = new T.Mesh(geo, materials[i % materials.length]);
      const x = (i % side) - side / 2, z = Math.floor(i / side) - side / 2;
      mesh.position.set(x * 0.9, 0, z * 0.9);
      mesh.matrixAutoUpdate = kind === 'tracked';
      mesh.updateMatrix();
      scene.add(mesh);
    }
  }
  visitor?.sync();
  return { scene, cam, geo, materials, visitor };
}

const cases = [
  { label: '100 static meshes', kind: 'static', count: 100 },
  { label: '1000 static meshes', kind: 'static', count: 1000 },
  { label: '10000 static meshes', kind: 'static', count: 10000 },
  { label: '10000 instanced', kind: 'instanced', count: 10000 },
  { label: '50000 instanced', kind: 'instanced', count: 50000 },
  { label: '10000 tracked meshes, 128 materials', kind: 'tracked', count: 10000 },
];

const renderer = await new NativeRenderer({ width: W, height: H, warp }).init();
console.log(`scale-bench on ${renderer.backend.adapter} (${W}x${H}, warmup=${warmup}, frames=${frames})`);
console.log('case | render p50 ms | render p95 ms | CPU p50 ms | CPU p95 ms | GPU p50 ms | GPU p95 ms | gpu n | draws | fast/js | vram MB');
console.log('---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:');

try {
  for (const c of cases) {
    const { scene, cam, geo, materials, visitor } = await buildScene(c.kind, c.count);
    for (let f = 0; f < warmup; f++) { renderer.beginFrame(); renderer.render(scene, cam); }
    const times = [], cpu = [], gpu = [];
    for (let f = 0; f < frames; f++) {
      const start = now();
      renderer.beginFrame();
      const t = now();
      renderer.render(scene, cam);
      const end = now();
      times.push(end - t);
      cpu.push(end - start);
      const gpuVal = renderer.backend.gpuMs;
      if (Number.isFinite(gpuVal) && gpuVal > 0) gpu.push(gpuVal);
    }
    const fs = renderer.frame.describe();
    const draws = (fs.passes || []).reduce((a, p) => a + (p.draws || 0), 0);
    const sc = fs.scene || { fast: 0, js: 0 };
    const vram = native.queryVideoMemory?.();
    console.log(`${c.label} | ${percentiles(times)} | ${percentiles(cpu)} | ${percentiles(gpu)} | ${gpu.length} | ${draws} | ${sc.fast}/${sc.js} | ${vram ? Math.round(vram.usageMB) : '-'}`);
    for (const object of scene.children) if (object.isInstancedMesh) object.dispose();
    geo.dispose();
    for (const material of materials) material.dispose();
    visitor?.remove();
  }
} finally {
  await renderer.dispose();
}
process.exit(0);
