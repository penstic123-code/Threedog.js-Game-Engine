#!/usr/bin/env node
// 会话收尾要分清「开机代码」和「玩的过程」（session._phase）：第一个真的走了的固定步把 engine._played 写上，之后加的函数定时器算玩的过程，
// 新开一局时被清掉，不再被当成开机定时器放回来。_played 只有 core 的 _fixedStep 写，native 走的就是那一份主循环；这里在 native 主机上验证。
// 3.x 侧同一件事的网页版是 engine/tests/specs/session-scope.mjs。
import '../src/register.js';
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ tools: true, state: { files: false, restart: true }, title: 'native-phase', name: 'native-phase', width: 64, height: 64, headless: true, warp: true, draw: (s, c) => engine.renderer.render(s, c) });
try {
  await engine.start();
  check(engine.session._phase() === 'boot', `right after start() the phase is boot (${engine.session._phase()})`);
  engine.time.after(50, () => {});   // 开机代码里的定时器：新开一局时会放回来
  check(engine.session.describe().tracked === 0, 'a timer made in boot is not adopted by the session');
  const timers0 = engine.dev.counts().timers;

  await runFrames(engine, 3);
  check(engine.session._phase() === 'play', `after fixed steps ran on the native host the phase is play (${engine.session._phase()})`);

  engine.time.after(50, () => {});   // 玩的过程里的定时器：新开一局时应该清掉
  check(engine.session.describe().tracked === 1, 'a function timer made in play is adopted by the session');
  await engine.session.newGame();
  check(engine.dev.counts().timers - timers0 === 0 && engine.session.describe().tracked === 0, `a new game removes the play timer and keeps the boot one (timers ${engine.dev.counts().timers - timers0} above the boot count, tracked ${engine.session.describe().tracked})`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
