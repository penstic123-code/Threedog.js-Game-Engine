#!/usr/bin/env node
// native 跑的是 core 的主循环（core/engine/loop.js），不是自己抄的一份：同一个小游戏在 native 上实时跑 2 秒，
// engine.onRender 的钩子、模块的 afterRender 钩子都被调用，describe().perf 有帧数据，姿态插值的 stepBlend 在 (0,1) 之间变过，
// 固定步数跟真实时间走（不是每帧一步），host.poll / present 每帧一次。无头加 warp 就够：无头引擎的实时循环由 resume 启动。
import '../src/register.js';
const { createEngine } = await import('../src/engine.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ title: 'loop-parity', name: 'loop-parity', width: 64, height: 64, headless: true, tools: true, warp: true, draw: (s, c) => engine.renderer.render(s, c) });
try {
  await engine.start();
  let onRender = 0, afterRender = 0, frames = 0, polls = 0, presents = 0;
  engine.onRender(() => { onRender++; });
  await engine.use({ name: 'parity', type: 'rules', afterRender: () => { afterRender++; } });
  const blends = new Set();
  engine.onFrame(() => { frames++; blends.add(engine.time.stepBlend); });
  const host = engine.host, poll = host.poll, present = host.present;
  host.poll = () => { polls++; return poll(); };
  host.present = () => { presents++; return present(); };

  const tick0 = engine.time.tick, t0 = performance.now();
  engine._tools.resume();   // a headless engine does not run live until a tool lets it
  await new Promise(r => setTimeout(r, 2000));
  const seconds = (performance.now() - t0) / 1000, steps = engine.time.tick - tick0;
  engine.dev.halt('parity-done');

  check(onRender > 10 && onRender === afterRender, `engine.onRender and the afterRender hooks run on the live loop (${onRender} / ${afterRender})`);
  check(frames === onRender, `a frame hook cycle per drawn frame (${frames} frames, ${onRender} draws)`);
  check(polls >= frames && presents >= 1 && presents <= frames, `host.poll every frame cycle (${polls}) and present on drawn frames (${presents})`);
  check(Math.abs(steps - seconds * 60) < 0.2 * seconds * 60, `fixed steps follow real time: ${steps} steps in ${seconds.toFixed(2)} s`);
  check([...blends].some(b => b > 0 && b < 1), `stepBlend moves between fixed steps (${blends.size} distinct values)`);
  const perf = engine.describe().perf;
  check(perf && engine.dev.fps > 0, `describe().perf and dev.fps see the live frames (fps ${engine.dev.fps.toFixed(1)})`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
