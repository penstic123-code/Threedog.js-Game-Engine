#!/usr/bin/env node
// 首次编译尖峰的量法（真 GPU，无头）：画质管线第一次画帧、运行中第一次见到的新材质（每个 TSL 常数不同 = 每个着色器源码不同）各造成多大的最差帧。
//   node examples/compile-spike-bench.mjs [--quality low|medium|high] [--n 8] [--mode direct|prepare|both] [--cold] [--json] [--assert-prepared]
//   --assert-prepared：prepare 之后的帧里编译次数与节点图构建次数必须为 0（npm test 用，不看毫秒）
//   direct：scene.add 后下一帧才编译（同步 DXC + PSO，落在那一帧）；prepare：先 `await engine.gfx.prepare(obj)`（core 的 Prepare，网页同一个入口）再 add。
//   --cold: use a fresh private DXIL directory. PSO cache policy is unchanged.
//   内容（太阳、地面、盒子）先于 start() 建好，所以 firstFramesMs 是开局第一批帧（画质管线各 pass 与场景材质的首次编译）。
//   帧时间 = 一次 engine.dev.step 的墙钟（含提交与等 GPU），每个数字是该步后 FRAMES 帧里的最大值；基线 = 同场景不动。
import '../src/register.js';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { optionReader } from '../src/cliOpt.js';

const args = process.argv.slice(2), opt = optionReader(args);
const tier = opt('--quality') ?? 'medium', N = Number(opt('--n') ?? 8), mode = opt('--mode') ?? 'both';
const cold = args.includes('--cold'), asJson = args.includes('--json');
const FRAMES = 40;

// Never move or clean a shared cache, even if a previous process crashed.
const scratch = cold && mkdtempSync(join(tmpdir(), '3dog-dxil-'));
if (scratch) {
  process.env.THREEDOG_NATIVE_SHADER_DIR = scratch;
  process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
}

const THREE = await import('three/webgpu');
const { color, positionWorld, sin, float } = await import('three/tsl');
const { createEngine } = await import('../src/engine.js');
const { STEP } = await import('../../engine/core/time/time.js');

const engine = createEngine({ tools: true, title: 'spike', name: 'spike', width: 960, height: 540, headless: true, lights: false, quality: { preset: tier, log: false } });
const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(4, 8, 3); sun.castShadow = true;
const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x668866 }));
ground.receiveShadow = true;
const boxMat = new THREE.MeshStandardMaterial({ color: 0xcc6644 });
const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), boxMat); box.position.set(0, 0.5, 0); box.castShadow = true;
engine.scene.add(sun, ground, box);
engine.camera.position.set(3, 3, 6); engine.camera.lookAt(0, 0.5, 0);

const tStart = performance.now();
await engine.start();
const startMs = performance.now() - tStart;

// 编译的两段都是同步原生调用（NativeBackend.createProgram = DXC，createRenderPipeline = PSO）：包起来记次数和毫秒，看尖峰是谁
const be = engine.renderer.backend, cost = { programs: 0, programMs: 0, pipelines: 0, pipelineMs: 0, builders: 0 };
for (const [fn, n, ms] of [['createProgram', 'programs', 'programMs'], ['createRenderPipeline', 'pipelines', 'pipelineMs']]) {
  const orig = be[fn].bind(be);
  be[fn] = (...a) => { const t = performance.now(); try { return orig(...a); } finally { cost[n]++; cost[ms] += performance.now() - t; } };
}
// 节点图构建（HLSL 生成）：渲染对象缓存键里带着上下文节点的 id，预编和实画的键对不上就会在帧里整张图再走一遍（哪怕管线命中缓存）
const ob = be.createNodeBuilder.bind(be); be.createNodeBuilder = (...a) => { cost.builders++; return ob(...a); };
const takeCost = () => { const c = { builders: cost.builders, programs: cost.programs, programMs: Math.round(cost.programMs), pipelines: cost.pipelines, pipelineMs: Math.round(cost.pipelineMs) }; Object.keys(cost).forEach(x => cost[x] = 0); return c; };
const frame = async () => { const t = performance.now(); const f = engine.dev.step(STEP, { describe: false }); if (f) await f; return performance.now() - t; };
const run = async n => { const out = []; for (let i = 0; i < n; i++) out.push(await frame()); return out; };
const max = a => Math.max(...a), med = a => [...a].sort((x, y) => x - y)[a.length >> 1];

// 画质管线第一次画（prepare + 第一批 pass 的着色器与 PSO）
takeCost();
const first = await run(FRAMES);
const rows = { firstCost: takeCost(), tier, cold, startMs: +startMs.toFixed(0), firstFramesMs: first.slice(0, 5).map(x => +x.toFixed(1)), firstMax: +max(first).toFixed(1) };
const base = await run(FRAMES);
rows.baseMedian = +med(base).toFixed(1); rows.baseMax = +max(base).toFixed(1);

// k 从全局递增：同一进程里每批材质的着色器源码都没见过
let k = 1;
const batch = n => Array.from({ length: n }, () => {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.6 });
  m.colorNode = color(0.3 + 0.01 * (k % 50), 0.5, 0.7).mul(sin(positionWorld.x.mul(float(0.37 * k++))).mul(0.4).add(0.6));
  const o = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), m); o.position.set((k % 9) - 4, 0.3, -((k / 9) | 0) % 5); o.castShadow = true;
  return o;
});
async function newMaterials(how) {
  const objs = batch(N), g = new THREE.Group(); g.add(...objs);
  takeCost();
  const t0 = performance.now();
  if (how === 'prepare') { await engine.gfx.prepare(g); }
  const prepMs = performance.now() - t0;
  engine.scene.add(g);
  const prepCost = takeCost();
  const fr = await run(FRAMES);
  engine.scene.remove(g);
  return { prepCost, frameCost: takeCost(), prepMs: +prepMs.toFixed(0), worst: +max(fr).toFixed(1), worstAt: fr.indexOf(max(fr)), firstFrames: fr.slice(0, 4).map(x => +x.toFixed(1)), over33: fr.filter(x => x > 33.4).length };
}
if (mode === 'direct' || mode === 'both') rows.direct = await newMaterials('direct');
if (mode === 'prepare' || mode === 'both') rows.prepare = await newMaterials('prepare');

await engine.dispose();
if (scratch && !readdirSync(scratch).some(name => name.endsWith('.dxil'))) {
  throw new Error('No isolated DXIL output. Check the temp directory and rebuild the native addon.');
}
if (asJson) console.log(JSON.stringify(rows));
else console.log(rows);
// 判据不看毫秒（机器和负载不同）：prepare 之后的帧里不许再编任何着色器或管线 = prepare 编的和真正画的是同一批（同目标、MRT、上下文）
if (args.includes('--assert-prepared')) {
  const c = rows.prepare?.frameCost, p = rows.prepare?.prepCost;
  if (!c || !p.pipelines || c.programs || c.pipelines || c.builders) { console.error(`FAIL engine.gfx.prepare did not cover the frame's pipelines: prepare built ${p?.pipelines} pipelines, the frame after built ${c?.pipelines} more (programs ${c?.programs}) and walked ${c?.builders} node graphs again`); process.exit(1); }
  console.log(`ok   engine.gfx.prepare: ${p.pipelines} pipelines built up front, 0 in the frames after`);
}
process.exit(0);
