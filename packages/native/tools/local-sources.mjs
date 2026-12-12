// 本机已有的第三方源码：别的工作树（git worktree list）里 packages/native 下的同名路径。
// setup.mjs（复制 nvrhi / dxc / webview2 / streamline / three-examples）和 build.mjs（把 CMake FetchContent 的源码目录指过去）共用，
// 这样新工作树不必每次从 GitHub 重新下载（本机经常断线）。只复用"源码/下载物"，绝不复用 build 目录整体（CMake 缓存里是绝对路径）。
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { nativeRoot } from './native-modules.mjs';

/** 其它工作树的 packages/native（不含自己） */
export function siblingNativeRoots() {
  const out = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: nativeRoot, encoding: 'utf8' }).stdout || '';
  return [...out.matchAll(/^worktree (.+)$/gm)].map(m => join(m[1], 'packages/native')).filter(p => resolve(p) !== resolve(nativeRoot));
}

/** 在本目录和其它工作树里找 rel（相对 packages/native），且 sentinel 文件存在；找不到返回 null */
export function findLocal(rel, sentinel) {
  for (const root of [nativeRoot, ...siblingNativeRoots()]) {
    const p = join(root, rel);
    if (existsSync(join(p, sentinel))) return p;
  }
  return null;
}

/** CMake FetchContent 依赖：环境变量名 -> [build/_deps 下的目录, 哨兵文件]。名字要和 addon/CMakeLists.txt 读的 THREEDOG_DEP_* 一致 */
export const fetchContentDeps = {
  THREEDOG_DEP_SDL3: ['sdl3-src', 'CMakeLists.txt'],
  THREEDOG_DEP_DIRECTX_HEADERS: ['directx_headers-src', 'CMakeLists.txt'],
  THREEDOG_DEP_RTXMU: ['rtxmu-src', 'CMakeLists.txt'],
  THREEDOG_DEP_FFX: ['ffx_sdk-v1.1.4', 'PrebuiltSignedDLL/amd_fidelityfx_dx12.dll'],
};
