#!/usr/bin/env node
// 脚本化跑法（runFrames，bin/run.mjs 与各检查脚本用）自己不会因为游戏里抛错而 throw：错误走 core 的 reportError，记进 engine.dev.error 并冻结玩法。
// 所以 runFrames 在结束时必须检查 dev.error 并抛出，否则 npm test 会把出错的运行当成通过。这里构造一个 onFixed 里抛错的跑法，要求它抛。
import '../src/register.js';
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const quiet = [console.error, console.warn];

const engine = createEngine({ title: 'run-error', name: 'run-error', width: 64, height: 64, headless: true, warp: true, draw: (s, c) => engine.renderer.render(s, c) });
try {
  await engine.start();
  await runFrames(engine, 2);
  check(true, 'a clean run does not throw');
  console.error = console.warn = () => {};   // the engine prints the dev error it records
  let thrown = null;
  try { await runFrames(engine, 3, { update: () => { throw new Error('boom in onFixed'); } }); } catch (e) { thrown = e; }
  [console.error, console.warn] = quiet;
  check(thrown && /boom in onFixed/.test(thrown.message), `a throw in onFixed makes runFrames throw (${thrown?.message ?? 'did not throw'})`);
} finally { [console.error, console.warn] = quiet; await engine.dispose(); }
process.exit(failed ? 1 : 0);
