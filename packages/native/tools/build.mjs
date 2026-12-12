// npm run build：准备依赖 -> 依次编三个原生模块（增量交给 cmake/ninja）。
import { existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, parse } from 'node:path';
import { nativeRoot, modules } from './native-modules.mjs';
import { findLocal, fetchContentDeps } from './local-sources.mjs';

const SDK_VER = '10.0.26100.0';
const sdkOk = d => existsSync(join(d, 'cpp/c/Include', SDK_VER, 'um/d3d12.h'));

/** 从 dir 往上找 native-toolchain/winsdk（约定：仓库上级目录） */
function findUp(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const c = join(d, 'native-toolchain/winsdk');
    if (sdkOk(c)) return c;
    if (d === parse(d).root) return null;
  }
}

function resolveWinSdk() {
  if (process.env.THREEDOG_WINSDK) {
    if (!sdkOk(process.env.THREEDOG_WINSDK)) fail(`THREEDOG_WINSDK=${process.env.THREEDOG_WINSDK} 里没有 Windows SDK ${SDK_VER}（找不到 cpp/c/Include/${SDK_VER}/um/d3d12.h）。改对路径，或删掉这个变量让脚本自己找。`);
    return;
  }
  // 工作树在主仓库旁边，所以从本目录和主工作树（git worktree list 第一个）两处往上找
  let found = findUp(nativeRoot);
  if (!found) {
    const wt = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: nativeRoot, encoding: 'utf8' });
    const main = /^worktree (.+)$/m.exec(wt.stdout || '')?.[1];
    if (main) found = findUp(main);
  }
  if (found) { process.env.THREEDOG_WINSDK = found; console.log(`[build] THREEDOG_WINSDK=${found}`); return; }
  // 机器上装了完整 Windows SDK 就不需要它（vcvars 自带）
  const kits = 'C:/Program Files (x86)/Windows Kits/10/Include';
  if (existsSync(kits) && readdirSync(kits).some(v => existsSync(join(kits, v, 'um/d3d12.h')))) return;
  fail(`找不到 Windows SDK。修法二选一：\n  1. 把 NuGet 的 Microsoft.Windows.SDK.CPP 解到 <仓库上级>\\native-toolchain\\winsdk（含 cpp\\c\\Include\\${SDK_VER}），脚本会自动找；\n  2. 设环境变量 THREEDOG_WINSDK 指向这个目录。\n（脚本不会自己去网上下载。）`);
}

function fail(msg) { console.error(`[build] ${msg}`); process.exit(1); }

resolveWinSdk();
const setup = spawnSync(process.execPath, [join(nativeRoot, 'tools/setup.mjs')], { stdio: 'inherit' });
if (setup.status !== 0) process.exit(setup.status ?? 1);

// CMake FetchContent / FFX 下载改用本机已有源码：环境变量交给 addon/CMakeLists.txt，找不到就留空让 CMake 照常下载
for (const [env, [dir, sentinel]] of Object.entries(fetchContentDeps)) {
  const p = findLocal(`build/_deps/${dir}`, sentinel);
  if (p) { process.env[env] = p.replaceAll('\\', '/'); console.log(`[build] ${env}=${p}`); }
}

for (const m of modules) {
  console.log(`\n[build] ${m.name}`);
  // 上次配置中途失败会留下 CMakeCache.txt 却没有 build.ninja：cmake-js 见缓存就跳过配置、直接 ninja 报错；删掉缓存让它重新配置
  const bdir = dirname(m.node);
  if (existsSync(join(bdir, 'CMakeCache.txt')) && !existsSync(join(bdir, 'build.ninja'))) rmSync(join(bdir, 'CMakeCache.txt'));
  const r = spawnSync('cmd.exe', ['/c', m.cmd], { stdio: 'inherit' });
  if (r.status !== 0) fail(`${m.name} 编译失败（${m.cmd}），看上面的编译器输出。`);
  // ninja 判定无事可做时不改输出文件；但 git checkout/merge 会刷新源码时间，check-built 按时间比会误报"比源码旧"。编译成功就把输出时间记为现在
  if (existsSync(m.node)) { const now = new Date(); utimesSync(m.node, now, now); }
}
console.log('\n[build] 三个原生模块都是最新的。');
