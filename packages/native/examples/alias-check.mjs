#!/usr/bin/env node
// 卧室里临时贴图别名必须生效且稳定：有临时贴图、稳态只重排一次、没有违例。
// 守的是这一类退化：乒乓历史缓冲（这帧写、下帧读，id 隔帧轮换）被当成临时贴图，签名每帧在两个值之间跳，
// 永远凑不够「连续两帧不变」，别名整个不生效（transients 0）。没有 GPU（只有 WARP）时跳过。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// 40 帧：签名要稳定几帧才重排，之后再多帧也不该再重排
const r = spawnSync(process.execPath, ['bin/shot.mjs', 'bedroom', 'out/alias-bedroom.png', '--quality', 'low', '--frames', '40', '--skip-warp'], { cwd: root, encoding: 'utf8' });
const out = (r.stdout || '') + (r.stderr || '');
if (r.status !== 0) { console.error(out); process.exit(1); }
if (/^skip:/m.test(out)) { console.log('skipped (no GPU adapter)'); process.exit(0); }
const m = /^memory: .*\((\d+) transient textures, mode (\w+), rebuilds (\d+), violations (\d+)\)/m.exec(out);
if (!m) { console.error(`没有别名：shot 没打印 memory 行（transients 为 0）。\n${out}`); process.exit(1); }
const [transients, mode, rebuilds, violations] = [+m[1], m[2], +m[3], +m[4]];
if (mode !== 'alias' || transients < 1 || rebuilds > 2 || violations !== 0) {
  console.error(`别名不稳定：mode ${mode}, transients ${transients}, rebuilds ${rebuilds}（40 帧里应不超过 2）, violations ${violations}（应为 0）`);
  process.exit(1);
}
console.log(`alias-check ok: ${transients} transient textures, rebuilds ${rebuilds}, violations ${violations}`);
