// R84 生成器模块只读 ctx → error。只扫 engine.gen 的种类模块：virtual:threedog-gen 列出的文件（每个工作区的 picture/gen/*.js，genModules 与插件同一份清单）
// 以及它们相对 import 的项目文件（帮手）。别处的代码不归这条管（R4 管引擎里的实时与随机）。
// 为什么：实例的输出按 key 缓存、跨线程比哈希、存档里的改动挂在生成器给的稳定 id 上；生成器里一个 Math.random / Date / performance.now，
// 同一个 key 每次就得出不同的东西，缓存和 verify 都失去意义，存档改动会挂错。随机用 ctx.rng() / ctx.rngFor(id)，时间不该进生成器。
// 也不许 import three 和引擎运行时（'threedog' 入口、引擎内部文件）：生成器在 worker 里跑，入口会把 three 和画面带进去；纯帮手走 'threedog/gen-pure'（genPure.js）。
// 不设标记放行：生成器里没有「只影响画面」的随机，画面抖动属于主线程的画面代码。
import { ts, parse, visit, lineOf, resolveImport, fileImports, isEngineCode } from './_lib.mjs';
import { rel, workspaces, gameDirs } from '../paths.mjs';
import { genModules } from '../vite/vite-threedog-cache.js';

const FIX = 'a generator reads only ctx: randomness from ctx.rng() or ctx.rngFor(stableId) (seeded per instance), no clock, no globals; anything it needs comes in as an input or a param';

const IMPORT_FIX = "import only your own files and 'threedog/gen-pure'; what a generator needs from the world comes in through ctx and inputs: { x: { file } } / { model }";

/** 一段源码里的违规：[{ line, what }]（单测用） */
export function scanSource(sf) {
  const out = [];
  visit(sf, n => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const o = n.expression.text, p = n.name.text;
      if (o === 'Math' && p === 'random') out.push({ line: lineOf(n), what: 'Math.random' });
      else if (o === 'performance') out.push({ line: lineOf(n), what: `performance.${p}` });
      else if (o === 'Date') out.push({ line: lineOf(n), what: `Date.${p}` });
    } else if ((ts.isNewExpression(n) || ts.isCallExpression(n)) && ts.isIdentifier(n.expression) && n.expression.text === 'Date') out.push({ line: lineOf(n), what: ts.isNewExpression(n) ? 'new Date()' : 'Date()' });
  });
  return out;
}
export const scanText = (text, file = 'gen.js') => scanSource(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));

const PURE = 'threedog/gen-pure';
/** The imports of one file a generator may not have: three, and the engine's runtime (the entry, its subpaths, @threedog/kits, relative paths into engine code) except threedog/gen-pure. [{ line, what }] */
export function importHits(f) {
  const out = [];
  for (const { spec, line } of fileImports(f)) {
    if (spec === 'three' || spec.startsWith('three/')) { out.push({ line, what: `import of ${spec} (three)` }); continue; }
    if (spec === PURE) continue;
    const r = spec.startsWith('.') || spec.startsWith('threedog') ? resolveImport(f, spec) : null;
    if (spec === 'threedog' || spec.startsWith('threedog/') || spec === '@threedog/kits' || spec.startsWith('@threedog/kits/') || (r && isEngineCode(r) && !/modules\/gen\/genPure\.js$/.test(r))) out.push({ line, what: `import of ${spec} (engine runtime)` });
  }
  return out;
}

/** The gen modules of these workspace folders and the project files they import (paths relative to the repo), engine files left out */
export function genFiles(dirs = [...new Set([...workspaces(), ...gameDirs()])]) {
  const seen = new Set(), todo = dirs.flatMap(d => genModules(d)).map(rel);
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f) || isEngineCode(f)) continue;
    seen.add(f);
    for (const { spec } of fileImports(f)) {
      if (!spec.startsWith('.') && !spec.startsWith('/')) continue;
      const r = resolveImport(f, spec);
      if (r && !isEngineCode(r)) todo.push(r);
    }
  }
  return [...seen].sort();
}

export default {
  id: 'R84', title: 'Procedural generator modules read only ctx (no Math.random, clock, Date, three or engine runtime import)',
  run({ dirs } = {}) {   // dirs: tests point it at a temporary game; check passes { scope } and scans every workspace
    const out = [];
    for (const f of genFiles(dirs)) {
      for (const hit of scanSource(parse(f)))
        out.push({ level: 'error', file: f, line: hit.line, msg: `generator code uses ${hit.what}: the same instance key would give a different output`, fix: FIX });
      for (const hit of importHits(f))
        out.push({ level: 'error', file: f, line: hit.line, msg: `generator code has an ${hit.what}: it runs in a worker without the engine or three.js`, fix: IMPORT_FIX });
    }
    return out;
  },
};
