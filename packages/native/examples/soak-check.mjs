#!/usr/bin/env node
// native 浸泡测试：同一个引擎里反复做「建一批内容 -> 画几帧 -> 全部释放」和改窗口尺寸（重建渲染目标与帧缓冲缓存），每轮结束同一时刻读数，
// 断言这些读数不随时间单调增长；并断言进程退出后没有 nvngx_update 残留（tools/nvngx.mjs）。
//   npm test 用的短版：  node examples/soak-check.mjs                 （默认 1.5 分钟）
//   手动长版：            node examples/soak-check.mjs --minutes 60 [--quality high] [--csv out/soak.csv]
//   每 5 轮改一次窗口尺寸（重建渲染目标与超分视口；--no-resize 关掉）。改尺寸会让 DLSS 重建 feature，Streamline 只在它的 Present 钩子里回收旧 feature 的显存，
//     无头没有 Present 时由 addon 替它 Present（d3d12_ext.cpp d3d12SlPresentPump）；这一项盯的就是它（vramMB）
//   --frames N：不看墙钟，跑 N 轮（每轮 24 帧；无头下帧不等显示器，一分钟约 N=200 轮量级），给可复现的快速版
// 读数（每轮结束，强制 GC 之后）：
//   handles / resSlots / sampSlots / framebuffers  addon 的存活句柄与持久描述符槽占用（native.resourceStats）；scratch2d / dlssViewports / fsr3Contexts（native.frameStats().memory）：个数，必须不再增长
//   （uniforms 读出来但不判：它按 GC 节奏锯齿起伏，不是泄漏信号）
//   rtMB / bufMB（frameStats().memory：存活渲染目标与缓冲的字节数）也判，和 vramMB 的区别是：这两个只算句柄表里有的，vramMB 是驱动实占
//   three 的 geometries / textures / programs（renderer.info）：个数，必须不再增长
//   vramMB（DXGI 本进程当前显存）、rssMB、heapMB：容量，不许持续上涨（容差见 GROW_*）
//   nvngxChildren：本进程名下的 nvngx_update 个数，不许越积越多
// 判法：样本分三段；个数类读数「最后一段的最大值 <= 中间一段的最大值」（第一段是预热：管线、缓存、对象池都在长）；容量类读数
//   最后一段中位数比中间一段中位数多出 max(GROW_MB, GROW_PCT) 就算增长。读数每轮是同一个相位，所以个数应该是常数，不靠容差蒙混。
//   每轮末尾还做一次存档再读档（engine.saves，约 60 KB 的部分；--no-saves 关掉），盯堆与句柄。
//   局限：内容是合成的（网格 / 贴图 / 渲染目标 / 灯），不含游戏逻辑；热重载的循环另测；native 没有运行时换画质档（Quality.tier 只读），所以没有换档循环。
import '../src/register.js';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { optionReader } from '../src/cliOpt.js';
import { childrenOf, reportLeaked } from '../tools/nvngx.mjs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const args = process.argv.slice(2), opt = optionReader(args);
const COUNTS = ['handles', 'resSlots', 'sampSlots', 'framebuffers', 'scratch2d', 'dlssViewports', 'fsr3Contexts', 'geometries', 'textures', 'programs', 'nvngxChildren'];
const SIZES = ['vramMB', 'rtMB', 'bufMB', 'rssMB', 'heapMB'];
const GROW_MB = 64, GROW_PCT = 0.08;

const minutes = opt('--minutes') === null ? 1.5 : Number(opt('--minutes'));
const rounds = opt('--frames') === null ? null : Number(opt('--frames'));
if (!Number.isFinite(minutes * 60000) || minutes <= 0) throw new Error('--minutes requires a positive finite duration');
if (rounds !== null && (!Number.isSafeInteger(rounds) || rounds <= 0)) throw new Error('--frames requires a positive safe integer');

if (!args.includes('--child')) {
  // 外层：起子进程跑，子进程死了再数 nvngx_update。Job Object 保证它死时驱动的助手进程一起死；这里数的是这一次的孤儿（别人在跑的 native 不算）
  const since = Date.now();
  const child = spawn(process.execPath, ['--expose-gc', import.meta.filename, '--child', ...args], { stdio: 'inherit' });
  const code = await new Promise(r => child.on('exit', c => r(c ?? 1)));
  const left = await reportLeaked(since, `soak: nvngx_update after the native process exited (child pid ${child.pid})`);
  process.exit(code || left ? 1 : 0);
}

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');
const { STEP } = await import('../../engine/core/time/time.js');

const saveDir = tempProject('native-soak-saves-');
const saves = !args.includes('--no-saves');
const engine = createEngine({ tools: true, state: saves, title: 'soak', name: 'soak', width: 640, height: 360, headless: true, lights: false, quality: opt('--quality') ?? 'medium', saveDir });
if (saves) {
  let bag = Array.from({ length: 2000 }, (_, i) => ({ id: i, hp: 10 }));   // 约 60 KB 的存档部分：每轮 save 再 load，读回后的对象换掉旧的，泄漏会表现为堆与 rss 上涨
  engine.saves.define('soak-bag', { save: () => ({ bag }), load: d => { bag = d.bag; } });
}
const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(4, 8, 3); sun.castShadow = true;
const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x668866 }));
ground.receiveShadow = true;
engine.scene.add(sun, ground);
engine.camera.position.set(3, 3, 6); engine.camera.lookAt(0, 0.5, 0);
await engine.start();

const frames = async n => { for (let i = 0; i < n; i++) { const f = engine.dev.step(STEP, { describe: false }); if (f) await f; } };
const sharedMat = new THREE.MeshStandardMaterial({ color: 0xcc6644 });   // 共用材质：管线只编一次，循环里变的是几何、贴图、目标，不是着色器

/** 一轮：建 -> 画 -> 放。每轮新的几何与贴图（句柄 id 不复用，泄漏会表现为存活句柄数涨）；偶数轮多一个渲染目标；每第 5 轮改一次窗口尺寸（--no-resize 不改） */
async function cycle(n) {
  const group = new THREE.Group(), textures = [];
  for (let i = 0; i < 24; i++) {
    const tex = new THREE.DataTexture(new Uint8Array(32 * 32 * 4).fill((n * 7 + i) & 255), 32, 32); tex.needsUpdate = true; textures.push(tex);
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.25, 12, 8), i % 4 === 0 ? new THREE.MeshStandardMaterial({ map: tex }) : sharedMat);
    m.position.set((i % 6) - 2.5, 0.3, -((i / 6) | 0)); m.castShadow = true; group.add(m);
  }
  engine.scene.add(group);
  let rt = null;
  if (n % 2 === 0 && !args.includes('--no-rt')) { rt = new THREE.RenderTarget(256, 256); engine.renderer.initRenderTarget(rt); }
  await frames(12);
  engine.scene.remove(group);
  for (const m of group.children) { m.geometry.dispose(); if (m.material !== sharedMat) m.material.dispose(); }
  for (const t of textures) t.dispose();
  rt?.dispose();
  if (n % 5 === 4 && !args.includes('--no-resize')) { engine.renderer.setSize(n % 10 === 4 ? 512 : 640, n % 10 === 4 ? 288 : 360, false); }
  await frames(12);
  if (saves && !(await engine.saves.save('soak') && await engine.saves.load('soak'))) throw new Error('soak: save/load round trip failed');
}

function sample(n, previous) {
  globalThis.gc?.();
  const s = native.resourceStats(), fm = native.frameStats().memory, info = engine.renderer.info.memory, mu = process.memoryUsage();
  return {
    handles: s.handles, uniforms: s.uniforms, scratch2d: fm.scratch2d, dlssViewports: fm.dlssViewports, fsr3Contexts: fm.fsr3Contexts, rtMB: fm.renderTargetMB, bufMB: fm.bufferMB, resSlots: s.resSlotsUsed, sampSlots: s.sampSlotsUsed, framebuffers: s.framebuffers,
    geometries: info.geometries, textures: info.textures, programs: engine.renderer.info.programs?.length ?? 0,
    // nvngx_update 的个数要读进程表（几百毫秒）：每 10 轮读一次，其余沿用上一次
    nvngxChildren: n % 10 === 0 ? childrenOf(process.pid) : previous.nvngxChildren,
    vramMB: native.queryVideoMemory().usageMB, rssMB: Math.round(mu.rss / 2 ** 20), heapMB: Math.round(mu.heapUsed / 2 ** 20),
  };
}

const t0 = performance.now(), samples = [];
for (let n = 0; rounds !== null ? n < rounds : performance.now() - t0 < minutes * 60000; n++) {
  await cycle(n);
  samples.push(sample(n, samples.at(-1)));
}
const elapsedMin = (performance.now() - t0) / 60000;
const fault = engine.faults?.describe().stopped;
await engine.dispose();

const csv = opt('--csv');
if (csv && samples.length) { mkdirSync(dirname(resolve(csv)), { recursive: true }); writeFileSync(csv, [Object.keys(samples[0]).join(','), ...samples.map(s => Object.values(s).join(','))].join('\n')); }

const third = Math.floor(samples.length / 3);
if (third < 3) { console.error(`FAIL soak: only ${samples.length} rounds, too few to judge (run longer)`); process.exit(1); }
const mid = samples.slice(third, 2 * third), last = samples.slice(2 * third);
const med = a => [...a].sort((x, y) => x - y)[a.length >> 1];
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
check(!fault, `no fault stopped the game${fault ? ` (${fault})` : ''}`);
console.log(`soak: ${samples.length} rounds in ${elapsedMin.toFixed(2)} min`);
for (const k of COUNTS) {
  const a = Math.max(...mid.map(s => s[k])), b = Math.max(...last.map(s => s[k]));
  check(b <= a, `${k}: last third max ${b} <= middle third max ${a} (first ${samples[0][k]}, final ${samples.at(-1)[k]})`);
}
for (const k of SIZES) {
  const a = med(mid.map(s => s[k])), b = med(last.map(s => s[k])), limit = Math.max(GROW_MB, GROW_PCT * a);
  check(b - a <= limit, `${k}: last third median ${b} - middle third median ${a} = ${b - a} <= ${limit.toFixed(0)}`);
}
process.exit(failed ? 1 : 0);
