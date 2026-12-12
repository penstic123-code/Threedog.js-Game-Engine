// 三个原生模块的唯一清单：产物位置 + 源码目录。build.mjs 与 check-built.mjs 共用，别处不再另写一份。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const nativeRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export const modules = [
  { name: 'threedog_native', node: join(nativeRoot, 'build/threedog_native.node'), src: join(nativeRoot, 'addon'), cmd: join(nativeRoot, 'tools/build-addon.cmd'), symptom: 'beginFrame is not a function / 缺 queryAdapter' },
  { name: 'threedog_bc', node: join(nativeRoot, 'build-bc/threedog_bc.node'), src: join(nativeRoot, 'addon-bc'), cmd: join(nativeRoot, 'tools/build-addon-bc.cmd'), symptom: 'asset-bake-failed' },
  { name: 'data-addon', node: join(nativeRoot, 'build-data/data_core_native.node'), src: join(nativeRoot, 'src/data/addon'), cmd: join(nativeRoot, 'tools/build-addon-data.cmd'), symptom: 'syntax-gpu 段错误' },
];

/** 源码目录下 .cpp/.h/.hpp/CMakeLists.txt 的最新修改时间（毫秒） */
function newestSource(dir) {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { newest = Math.max(newest, newestSource(p)); continue; }
    if (/\.(cpp|h|hpp)$/.test(e.name) || e.name === 'CMakeLists.txt') newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

/** 返回有问题的模块列表：{ name, why }；空数组 = 全部新鲜 */
export function staleModules() {
  const bad = [];
  for (const m of modules) {
    if (!existsSync(m.node)) { bad.push({ name: m.name, why: `缺 ${m.node}（不编会出现：${m.symptom}）` }); continue; }
    if (statSync(m.node).mtimeMs < newestSource(m.src)) bad.push({ name: m.name, why: `比源码旧（${m.src}；不重编会出现：${m.symptom}）` });
  }
  return bad;
}
