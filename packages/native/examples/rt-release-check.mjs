#!/usr/bin/env node
// 光追场景从不放原生句柄就会漏显存：同一个模型反复加进场景、画一帧、拿走并 dispose（热重载、LOD 换级、删物体都是这条路），
// 它的 BLAS、光追用的打包顶点副本（交错 / 量化属性）和顺序索引（无索引几何）必须随 geometry.dispose() 一起放掉。
// 判据：describe().frame.memory.handles（活着的原生句柄数）在头几轮之后不再增长。不支持光追的适配器上跳过。
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { updateRaytracingScene, describeRaytracingScene } = await import('../src/raytracing.js');

const renderer = await new NativeRenderer({ width: 64, height: 64, headless: true }).init();
if (!renderer.backend.raytracingSupported) { console.log('skipped (ray tracing unavailable)'); await renderer.dispose(); process.exit(0); }
renderer.raytracing = { shadows: true, reflections: false };

const scene = new THREE.Scene();
scene.add(new THREE.DirectionalLight(0xffffff, 2));
const ground = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial());
scene.add(ground);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
camera.position.set(0, 3, 6); camera.lookAt(0, 0, 0);

// 一个"模型"：交错属性（要打包副本）+ 无索引（要顺序索引）+ 一张贴图的材质（要 uv 流），覆盖光追自己建的三类缓冲
function loadModel() {
  const box = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  const n = box.attributes.position.count, inter = new Float32Array(n * 8);
  for (let i = 0; i < n; i++) {
    inter.set([box.attributes.position.getX(i), box.attributes.position.getY(i), box.attributes.position.getZ(i)], i * 8);
    inter.set([box.attributes.normal.getX(i), box.attributes.normal.getY(i), box.attributes.normal.getZ(i)], i * 8 + 3);
    inter.set([box.attributes.uv.getX(i), box.attributes.uv.getY(i)], i * 8 + 6);
  }
  const ib = new THREE.InterleavedBuffer(inter, 8);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
  geom.setAttribute('normal', new THREE.InterleavedBufferAttribute(ib, 3, 3));
  geom.setAttribute('uv', new THREE.InterleavedBufferAttribute(ib, 2, 6));
  box.dispose();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  return new THREE.Mesh(geom, new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.5 }));
}

const frame = () => { renderer.beginFrame(); updateRaytracingScene(renderer, scene); renderer.render(scene, camera); };
const handles = () => { renderer.readPixels(); return renderer.frame.describe().memory.handles; };

const N = 30, counts = [];
for (let k = 0; k < N; k++) {
  const m = loadModel();
  scene.add(m);
  frame();
  scene.remove(m);
  m.geometry.dispose(); m.material.map.dispose(); m.material.dispose();
  frame();   // 删掉后的一帧：TLAS 不再引用它，延迟释放的句柄在这几帧里落地
  frame();
  counts.push(handles());
}
const rt = describeRaytracingScene(renderer.backend);
console.log(`native handles after load/unload rounds 5, 15, ${N}: ${counts[4]}, ${counts[14]}, ${counts[N - 1]}; BLAS alive: ${rt?.blas ?? '?'}`);
await renderer.dispose();
if (counts[N - 1] > counts[4]) { console.error(`FAIL: native handles grow by ${((counts[N - 1] - counts[4]) / (N - 5)).toFixed(1)} per load/unload round`); process.exit(1); }
console.log('ok');
