// 新工作树准备：补齐 gitignore 掉的依赖。npm run setup（含 three-examples，给 scoreboard 用）；build.mjs 调它时不带 --examples。
// 来源：先复用别的工作树里已有的（local-sources.mjs），没有再下载。node_modules 走 npm install，DXC / WebView2 / Streamline / three-examples 走各自 fetch 脚本（官方源）。
import { existsSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, basename } from 'node:path';
import { nativeRoot } from './native-modules.mjs';
import { siblingNativeRoots } from './local-sources.mjs';

const withExamples = process.argv.includes('--examples');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(step, cmd, args, cwd, hint) {
  console.log(`[setup] ${step}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: cmd.endsWith('.cmd') });
  if (r.status !== 0) {
    console.error(`\n[setup] 失败：${step}。${hint}`);
    process.exit(1);
  }
}

/** 大件先从别的工作树复制（本地秒完成，也躲开下载断线）；sentinel 存在才算已有。复制后 fetch 脚本仍会校验版本，不对就照常下载。 */
function copyFromSiblingWorktree(rel, sentinel) {
  if (existsSync(join(nativeRoot, rel, sentinel))) return;
  for (const root of siblingNativeRoots()) {
    const from = join(root, rel);
    if (!existsSync(join(from, sentinel))) continue;
    console.log(`[setup] 从已有工作树复制 ${rel}（来自 ${root}）`);
    // 不带 .git：nvrhi 在源工作树里是子模块，.git 是指向别处的文件
    cpSync(from, join(nativeRoot, rel), { recursive: true, filter: f => basename(f) !== '.git' });
    return;
  }
}

const netHint = '多半是下载断了：重试一次；需要代理就先设 HTTPS_PROXY。';
// 仓库根的 workspace 依赖（playwright、sharp 等）：npm test 的 compare 步骤要用
const repoRoot = join(nativeRoot, '../..');
if (!existsSync(join(repoRoot, 'node_modules/playwright'))) run('仓库根: npm install（workspace 依赖）', npm, ['install'], repoRoot, netHint);
if (!existsSync(join(nativeRoot, 'node_modules/cmake-js'))) run('packages/native: npm install', npm, ['install', '--workspaces=false'], nativeRoot, netHint);
copyFromSiblingWorktree('thirdparty/nvrhi', 'CMakeLists.txt');
copyFromSiblingWorktree('build/dxc', 'build/native/bin/x64/dxcompiler.dll');
copyFromSiblingWorktree('build/webview2', 'build/native/x64/WebView2Loader.dll');
run('DXC（NuGet）', process.execPath, ['tools/fetch-dxc.mjs'], nativeRoot, netHint);
run('WebView2（NuGet）', process.execPath, ['tools/fetch-webview2.mjs'], nativeRoot, netHint);
copyFromSiblingWorktree('thirdparty/nvidia/streamline', 'include/sl.h');
run('NVIDIA Streamline（官方 GitHub release）', process.execPath, ['tools/fetch-nvidia.mjs'], nativeRoot, netHint);
if (withExamples) copyFromSiblingWorktree('thirdparty/three-examples', 'package.json');
if (withExamples) run('three.js 官方 examples（scoreboard 用）', process.execPath, ['tools/fetch-three-examples.mjs'], nativeRoot, `${netHint}（GitHub API 有匿名限流，等一会儿再试）`);

// Optional acceleration for source checkouts. Distribution builds can still use loose Three modules.
if (process.env.THREEDOG_NO_THREE_BUNDLE !== '1') {
  const bundle = spawnSync(process.execPath, ['tools/build-three-bundle.mjs'], { cwd: nativeRoot, stdio: 'inherit' });
  if (bundle.status !== 0) console.warn('[setup] Three bundle unavailable. Check the build output before benchmarking.');
}
