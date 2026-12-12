#!/usr/bin/env node
// 别墅（villa-day，带透射玻璃）在 low 档无光追下：每个材质都编译过、装载时的网格烘焙不溢出动态描述符环（R3 设计 §4 的两个 1b 问题）。
// 为什么：旧的烘焙网格节点在透射材质里被 HLSL 构建器错绑（DXC "scalar, vector, or matrix expected"），材质退回替身；去掉玻璃后烘焙又因一帧里几千个
// pass 把描述符环填满而报错。12-09 还出过第三种：两份 TSL（打包版与 src）让 515 个材质编译失败、整张黑（examples/single-three-check.mjs 守着来源）。
// 一个 lucent-view 进程（kitchen_island 机位，4 帧，--glass-report）。日志里不许有编译失败、TSL 报错、[native] error / fatal、环溢出；
// 玻璃报告里至少一种 transmission > 0 的材质（确实带着玻璃编译）；出图。私有资产（THREEDOG_LUCENT），没有时报 skip。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HERE = import.meta.dirname, OUT = resolve(HERE, '../out/baked-glass-compile');
const { lucentModelPath } = await import('./lucent-view/lucentScene.js');
if (!existsSync(lucentModelPath('villa-day'))) { console.log('skip  baked-glass-compile: villa-day not found (THREEDOG_LUCENT)'); process.exit(0); }
mkdirSync(OUT, { recursive: true });
const run = spawnSync(process.execPath, [resolve(HERE, 'lucent-view/main.js'), '--model', 'villa-day', '--headless', '--cams', 'kitchen_island', '--out', OUT,
  '--quality', 'low', '--no-rt', '--frames', '4', '--no-timing', '--glass-report'], { encoding: 'utf8', maxBuffer: 256 << 20 });
const log = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
const BAD = { 'node build failed': /node build failed/g, 'THREE.TSL error': /THREE\.TSL:/g, 'DXC': /scalar, vector, or matrix expected/g,
  '[native] error/fatal': /\[native\] (error|fatal)/g, 'descriptor ring overflow': /descriptor ring overflow/g };
let fail = 0;
const report = (ok, line) => { if (!ok) fail++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${line}`); };
report(run.status === 0, `lucent-view exit ${run.status}`);
for (const [name, re] of Object.entries(BAD)) { const n = log.match(re)?.length ?? 0; report(n === 0, `${name}: ${n}`); }
const glassFile = resolve(OUT, 'villa_mid_day-glass.json');
const glass = existsSync(glassFile) ? JSON.parse(readFileSync(glassFile, 'utf8')) : null;
const list = Array.isArray(glass) ? glass : glass?.materials ?? [];
report(list.some(m => m.transmission > 0), `transmissive materials in the scene: ${list.filter(m => m.transmission > 0).length}`);
report(existsSync(resolve(OUT, 'villa_mid_day-kitchen_island.png')), 'picture written');
if (fail) console.log(log.split('\n').filter(l => Object.values(BAD).some(re => l.match(new RegExp(re.source)))).slice(0, 5).join('\n'));
console.log(fail ? `FAIL  baked-glass-compile: ${fail} failed` : 'ok  baked-glass-compile');
process.exit(fail ? 1 : 0);
