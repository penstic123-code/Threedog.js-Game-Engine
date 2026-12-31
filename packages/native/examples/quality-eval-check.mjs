#!/usr/bin/env node
// data world 的 auto 选目标期间（world.evaluating），core 的自适应控制器读的 GPU 计时器（NativeGpuTimer）不取这些帧的 GPU 时间；评估结束后照常取（WARP 上跑）。
// WARP 没有 GPU 时间戳，所以把 backend.gpuMs 换成一个常数：取样一旦发生，timer.ms 就有值。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
import { settle } from './data-auto.mjs';

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ title: 'quality-eval', name: 'quality-eval', width: 128, height: 128, headless: true, lights: false, warp: true, data: true, target: 'auto', quality: { preset: 'auto', log: false } });
await engine.start();
try {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  engine.scene.add(mesh, new THREE.DirectionalLight(0xffffff, 1));
  engine.camera.position.set(0, 1, 3);
  engine.camera.lookAt(0, 0, 0);
  await (await import('../src/scripted.js')).runFrames(engine,1);

  Object.defineProperty(engine.renderer.backend, 'gpuMs', { get: () => 1000, configurable: true });
  const timer = engine._gpu, sample = n => { for (let i = 0; i < n; i++) timer.end(); };

  // 一个还没试跑完的 auto 系统 = 世界在评估
  const w = engine.data;
  w.define.component('P', { x: 'f32' });
  w.spawn({ P: {} });
  w.system('s', { reads: [], writes: ['P'] }, p => { p.x += 1; });
  check(w.evaluating === true, 'world is evaluating before the auto system is pinned');
  sample(20);
  check(timer.ms === null, 'no GPU sample is taken while the world evaluates');

  await settle(w, { gpuAwait: true });
  check(w.evaluating === false, 'evaluation ends once the system is pinned');
  sample(20);
  check(timer.ms === 1000, 'sampling resumes after evaluation');
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
