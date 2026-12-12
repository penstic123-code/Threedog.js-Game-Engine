#!/usr/bin/env node
// GI 自动铺的埋入计数（engine/render/heightField.js solidCount，经 giCover.js coverHeights 与 CoverRing）在 native 上：一块 1 m 厚板、3 m 地基加屋顶板、单片地形，
// 窗口整窗画一次、再往上一格只重画计数，每个格点每行的有符号面数 = 解析值。与浏览器两后端同一段代码（engine/tests/gi-volume/solidCountCheck.js）。
// 为什么在 native 里也测：加法混合（one + one，四个通道）、frontFacing、半精度回读的行距与格点纹素中心，三个后端各自可能坏。
await import('../src/register.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { solidCountCheck } = await import('../../engine/tests/gi-volume/solidCountCheck.js');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
const r = await solidCountCheck(renderer);
console.log(JSON.stringify(r));
check(r.wrong === 0 && r.buried === 64 && r.sheet > 0, `计数 = 解析值：${r.points} 个格点 x 行，错 ${r.wrong}（埋 ${r.buried}、单片地形上 ${r.sheet}）${r.firstWrong ? '，第一个错 ' + JSON.stringify(r.firstWrong) : ''}`);
check(r.wrongAfterMove === 0 && r.buriedAfterMove === 32 && r.solidOnlyDrawn, `往上一格只重画计数（${r.solidOnlyDrawn}）：错 ${r.wrongAfterMove}、埋 ${r.buriedAfterMove}`);
renderer.dispose();
if (failed) { console.error('FAIL solid count'); process.exit(1); }
console.log('ok   solid count');
process.exit(0);
