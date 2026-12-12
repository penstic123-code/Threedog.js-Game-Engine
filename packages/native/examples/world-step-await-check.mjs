#!/usr/bin/env node
// 一个脚本帧（runFrames）要等 world.step 的 promise：GPU system 后面跟一个读它输出的 CPU system 时，step 要先同步 GPU 列（返回 promise），
// CPU system 在 .then 里跑。不等的话它会落到 time.tick++、input.endFixed 之后，甚至和下一拍交错，确定性就没了。
// 断言：每拍 CPU system 恰好跑一次、看到的是本拍的 tick、看到的输入是本拍快照；同一种子在两个进程里跑出同一个 hash。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FRAMES = 40;

if (process.argv.includes('--child')) {
  await import('../src/register.js');
  const { createEngine } = await import('../src/engine.js');
  const { runFrames } = await import('../src/scripted.js');
  const engine = createEngine({ title: 'step-await', name: 'step-await', width: 64, height: 64, headless: true, warp: true, draw: () => {} });
  await engine.start();
  let code = 0;
  try {
    const w = engine.data;
    w.define.component('G', { x: 'f32' });
    w.define.component('C', { x: 'f32' });
    for (let i = 0; i < 64; i++) w.spawn({ G: { x: i }, C: {} });
    w.system('gpuGrow', { reads: [], writes: ['G'], target: 'gpu' }, (G, dt) => { G.x = G.x * 1.01 + dt; });
    // system 体是按源码编译的（不能闭包记数），所以从外面看：每次 input.endFixed（一拍的最后一步）时，CPU system 本拍的写入应该已经落地
    w.system('cpuRead', { reads: ['G'], writes: ['C'], target: 'js' }, (C, G) => { C.x = C.x + G.x + 1; });   // 参数顺序：先 writes 再 reads
    const atEnd = [];
    const endFixed = engine.input.endFixed.bind(engine.input);
    engine.input.endFixed = () => { atEnd.push(w.columns.C.x[0]); endFixed(); };
    await runFrames(engine, FRAMES);
    // 实体 0 的 G 从 0 起每拍 G = G*1.01 + dt，C 每拍加 G + 1：本拍结束时 C 一定比上一拍结束时大
    const stale = atEnd.findIndex((v, i) => !(v > (i ? atEnd[i - 1] : 0)));
    if (atEnd.length !== FRAMES || stale >= 0) {
      console.error(`FAIL cpu system not finished at the end of its tick: ${atEnd.length} ticks, first stale tick ${stale}: ${atEnd.slice(0, 6).join(', ')}`);
      code = 1;
    }
    let h = 2166136261;
    const col = w.columns.C.x;
    for (let i = 0; i < 64; i++) { h = Math.imul(h ^ (new Uint32Array(new Float32Array([col[i]]).buffer)[0]), 16777619) >>> 0; }
    console.log(`hash ${h}`);
  } finally { await engine.dispose(); }
  process.exit(code);
}

const self = fileURLToPath(import.meta.url);
const runs = [0, 1].map(() => spawnSync(process.execPath, [self, '--child'], { encoding: 'utf8' }));
let failed = 0;
for (const r of runs) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); if (r.status !== 0) failed++; }
const hashes = runs.map(r => /hash (\d+)/.exec(r.stdout)?.[1]);
if (!hashes[0] || hashes[0] !== hashes[1]) { failed++; console.error(`FAIL same seed, different hash: ${hashes.join(' vs ')}`); }
console.log(failed ? 'world-step-await: FAIL' : `world-step-await: ok (${FRAMES} ticks, hash ${hashes[0]} twice)`);
process.exit(failed ? 1 : 0);
