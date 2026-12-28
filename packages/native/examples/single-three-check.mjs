#!/usr/bin/env node
// native 进程里 three 只有一份（src 那份）。
// 为什么：src/register.js 装的解析钩子（three-src-hooks.mjs）把 'three'、'three/webgpu'、'three/tsl' 指到 three/src，native 的节点构建器
// （HLSLNodeBuilder 等）直接用 three/src 的类。可 ESM 先把入口的整张静态 import 图解析完才开始执行任何模块，register() 那时还没跑：
// 入口里写在 register.js 后面的静态 import 若一路摸到 three，拿到的就是打包版 three.tsl.js —— 第二份 TSL，有自己的"当前栈"。
// 后果（R3 第 2 步，12-09）：旧查看器静态 import 了 rtNodes.js → 打包版 three/tsl 和 LightProbeGridNode 插件先进了缓存，烘焙时 three 放进场景的
// 反弹网格用这份插件建节点，If() 在打包版里找不到栈，别墅 515 个材质编译失败、整张黑。
// 规矩：import register.js 的入口，其余静态 import 的传递闭包里不许出现 three / three/*；要用就在 register.js 之后 await import()。
// 依赖图静态扫描。再核对示例的公开导入，不调用游戏入口或创建 GPU 设备。
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkspace } from '../src/three-src-hooks.mjs';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const SKIP = new Set(['node_modules', 'out', 'thirdparty', 'build', 'build-bc', 'build-data', 'addon', 'addon-bc']);
const files = [];
const walk = d => { for (const n of readdirSync(d)) { if (SKIP.has(n)) continue; const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.m?js$/.test(n)) files.push(p); } };
for (const d of ['bin', 'examples', 'tools', 'src', 'scene']) if (existsSync(join(ROOT, d))) walk(join(ROOT, d));

// 顶层静态 import / re-export（动态 import() 不算：它在 register 之后才解析）
// The browser harness embeds another program in a template literal.
const cache = new Map(), named = [];
const hostEntry = /^threedog-native(?:\/core)?$/;

function specifiers(f) {
  if (!cache.has(f)) {
    const file = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    if (f.startsWith(join(ROOT, 'examples') + sep)) {
      for (const s of file.statements) {
        if (!ts.isImportDeclaration(s)) continue;
        const pkg = s.moduleSpecifier.text;
        if (!/^(?:threedog(?:-native)?(?:$|\/)|@threedog\/)/.test(pkg)) continue;
        const clause = s.importClause;
        const names = (clause?.namedBindings?.elements ?? []).map(n => (n.propertyName ?? n.name).text);
        if (clause?.name) names.push('default');
        named.push({ f, pkg, names });
      }
    }
    cache.set(f, file.statements.filter(s => ts.isImportDeclaration(s) || ts.isExportDeclaration(s))
      .flatMap(s => s.moduleSpecifier ? [s.moduleSpecifier.text] : []));
  }
  return cache.get(f);
}
const isRegister = s => /(^|\/)register\.js$/.test(s);
const target = (from, s) => {
  if (s.startsWith('.')) { const p = resolve(dirname(from), s); return existsSync(p) ? p : null; }
  const ws = resolveWorkspace(s);   // threedog/*、@threedog/* 按钩子同样的规则落到工作区目录
  return ws ? fileURLToPath(ws) : null;
};
/** 从 f 出发的静态闭包里第一条摸到 three 的路径，没有则 null */
function reachThree(f, seen) {
  if (seen.has(f)) return null; seen.add(f);
  for (const s of specifiers(f)) {
    if (isRegister(s)) continue;
    if (s === 'three' || s.startsWith('three/')) return [s];
    const t = target(f, s);
    const r = t && reachThree(t, seen);
    if (r) return [relative(ROOT, t), ...r];
  }
  return null;
}

let entries = 0, preloaded = 0;
const bad = [];
for (const f of files) {
  const deps = specifiers(f);
  if (!deps.some(s => isRegister(s) || hostEntry.test(s) || s === 'threedog-native/register')) continue;
  // A virtual generator entry requires bin/run or the packed loader. Both preload register before loading the game.
  if (deps.includes('virtual:threedog-gen')) { preloaded++; continue; }
  entries++;
  const r = reachThree(f, new Set());
  if (r) bad.push(`${relative(ROOT, f)} -> ${r.join(' -> ')}`);
}
for (const b of bad) console.log('  static path to three before the hook:', b);
console.log(`${bad.length ? 'FAIL' : 'ok'}  single-three: ${entries} direct Native entries, ${preloaded} require the launcher, ${bad.length} reach three before it runs`);
// A moved export is a launch error even when the Three.js instance is correct.
await import('threedog-native/register');
const missing = [];
for (const { f, pkg, names } of named) {
  try {
    const api = await import(pkg);
    for (const n of names) if (!Object.hasOwn(api, n)) missing.push([relative(ROOT, f), pkg, n]);
  } catch (error) { missing.push([relative(ROOT, f), pkg, error.message]); }
}
for (const err of missing) console.error('  invalid example import:', ...err);
console.log(`${named.length} public imports in examples, ${missing.length} invalid`);
process.exit(bad.length || missing.length ? 1 : 0);
