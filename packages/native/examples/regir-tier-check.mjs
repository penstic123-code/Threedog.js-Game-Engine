#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// ReGIR 网格跟着画质档走（manylights 4096 盏，超过 REGIR_MIN_LIGHTS，auto 会开）：最高档热身后一路降到 low 再升回来，每一档查
//   - describe().quality.regir：on 和每格槽数跟档位表一致（受显卡上限约束）；
//   - 当帧的 pass 表里有没有 regir.presample / regir.build（关掉时不录制）；
//   - 整个来回没有新的着色器编译（切档只改 uniform）；
//   - 网格槽缓冲在渲染图里的状态（native.debugWatchStates）：建格那次 dispatch 放成 UAV，紧接着的下一次调用放回 SRV（读它的 pass 都在后面），
//     同一次调用里没有先 UAV 后 SRV（引擎走堆索引，GPU 端校验看不到这类错，见 indirect-write-check.mjs）。
// 另查 regir: 'off' 时一帧都不建格。
await import('../src/register.js');
const { presetSettings } = await import('../src/quality.js');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { runFrames } = await import('../src/scripted.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build } = await import('../scene/manylights.js');
const { native } = await import('../src/addon.js');

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failed = true; };
const SLOTS = { low: 64, medium: 128, high: 256 };   // quality.js REGIR by the 'gfx.gi' level (the point has no 'ultra')
const setPreset = (q, name) => { q.settingsSource = () => presetSettings(name); q._apply(); };
let cur = 'high';

async function withGrid(regir, run) {
  const { scene, camera } = build({ lights: 4096 });
  const engine = standaloneQuality({ headless: true, lights: false, width: 640, height: 360, quality: { preset: 'auto', rt: true, regir, log: false, exposure: { ev100: exposureToEv100(1) } } });
  try {
    if (!await startRays(engine)) return false;
    engine.scene = scene; engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    await run(engine);
    return true;
  } finally { await engine.dispose(); }
}
const passNames = engine => (engine.renderer.frame.describe().passes || []).map(p => p.name);

const supported = await withGrid('auto', async engine => {
  const q = engine.quality;
  setPreset(q, cur);
  const bk = engine.renderer.backend;
  let compiles = 0;
  const cp = bk.createProgram.bind(bk);
  bk.createProgram = p => { compiles++; return cp(p); };
  await runFrames(engine, 40);   // warm-up: every pipeline of the best tier compiles here
  const base = compiles;

  const seen = [];
  const visit = async () => {
    await runFrames(engine, 3);
    const g = q.describe().regir, names = passNames(engine), want = Math.min(SLOTS[cur], SLOTS[q.caps.ceiling] ?? SLOTS.high);
    seen.push(cur);
    check(g.on === want > 0 && (g.on ? g.slots === want : g.slots === 0), `level ${cur}: grid ${g.on ? `on, ${g.slots} slots` : 'off'} (${g.why}); table says ${want || 'no grid'}`);
    const recorded = names.includes('regir.build') && names.includes('regir.presample');
    check(recorded === want > 0, `level ${cur}: build passes ${recorded ? '' : 'not '}in this frame's pass table`);
  };
  await visit();
  // the grid buffer's states within one frame at the best tier: the build writes it through its UAV, the readers load it through the SRV heap index
  const gpu = (await import('../src/raytracing.js')).describeRegir(bk);
  check(gpu.on && gpu.cellSize > 0 && gpu.coverage?.length === 3, `best tier grid: cell ${gpu.cellSize} m, covers ${gpu.coverage?.join(' x ')} m, ${gpu.cells} cells`);
  {
    const { getRegirBufferId } = await import('../src/raytracing.js');
    const id = getRegirBufferId(bk);
    native.debugWatchStates(id);
    await runFrames(engine, 1);
    const log = native.debugWatchStates(0);
    // one entry per draw / dispatch (empty = no state put on the buffer there). Before the build an S may come from an indirect-state refresh, as in
    // indirect-write-check's "one node" case; what must hold: one U (the build), the very next call puts S back, and no call puts two states
    const calls = log.split('|').slice(0, -1), u = calls.indexOf('U');
    const ok = u >= 0 && calls.lastIndexOf('U') === u && calls[u + 1] === 'S' && calls.every(c => c === '' || c === 'U' || c === 'S');
    check(ok, `grid buffer states in one frame: U at call ${u}, S at call ${u + 1}, ${calls.filter(c => c === 'S').length} S in all, ${calls.length} calls (${log.replace(/\|{4,}/g, '|..|')})`);
  }
  for (const p of ['medium', 'low', 'medium', 'high']) { cur = p; setPreset(q, p); await visit(); }
  check(compiles === base, `whole walk ${seen.join(' -> ')}: ${compiles - base} shader compiles after warm-up (want 0)`);
});

if (supported && !await withGrid('off', async off => {
  await runFrames(off, 5);
  const g = off.quality.describe().regir;
  check(!g.on && !passNames(off).some(n => n.startsWith('regir.')), `regir 'off': no grid, no build pass (${g.why})`);
})) throw new Error('lost ray support between checks');
process.exit(failed ? 1 : 0);
