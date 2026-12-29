// vite build 产物里 gen worker 能加载生成器模块：virtual:threedog-gen 在页面和 worker 两个打包里都能解析（worker 打包只看 worker.plugins），
// 生成器 import 的帮手文件也被打进去。做法：在临时游戏里 build，把产出的 genWorker 块在 Node 里当 worker 跑一次（假 self），看回复里有帮手给的值。
// 为什么要这条：裸 new URL('x.js', import.meta.url) 在 build 里被当静态资源原样拷出，它自己的 import 不会被打包，发行版 worker 里会加载失败。
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, ENGINE, viteOptions } from '../paths.mjs';

export const name = 'gen build: the built gen worker loads the generator modules of virtual:threedog-gen and the helpers they import';

const slash = p => p.replace(/\\/g, '/');

export async function run({ check }) {
  const dir = mkdtempSync(join(ROOT, '.threedog', 'zz-gen-build-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><script type="module" src="./main.js"></script>\n');
    // the page side: the module that owns the gen lane (its create() is the literal new Worker(new URL('./genWorker.js', import.meta.url)))
    writeFileSync(join(dir, 'main.js'), `import { Gen } from ${JSON.stringify(slash(join(ENGINE, 'modules/gen/Gen.js')))};\nimport gens from 'virtual:threedog-gen';\nconsole.log(Object.keys(gens), Gen.name);\n`);
    mkdirSync(join(dir, 'picture/gen'), { recursive: true });
    writeFileSync(join(dir, 'picture/gen/streets.js'), "export const streetTag = () => 'helper-streets-7';\n");
    writeFileSync(join(dir, 'picture/gen/district.js'), "import { streetTag } from './streets.js';\nexport default { name: 'district', cell: 64, run: ctx => ({ tag: streetTag(), x0: ctx.cell.x0, r: ctx.rng() }) };\n");
    const { build, createLogger } = await import('vite');
    const warnings = [], customLogger = createLogger('warn');
    customLogger.warn = customLogger.warnOnce = msg => warnings.push(String(msg));
    const out = join(dir, 'dist');
    let err = '';
    try { await build(await viteOptions(dir, { logLevel: 'warn', customLogger, build: { outDir: out, emptyOutDir: true, minify: false } })); } catch (e) { err = String(e).replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 4).join(' | '); }
    check('the game with a gen kind builds', !err, err);
    if (err) return;
    check('named-only helpers cause no missing default export warnings in either bundle',
      !warnings.some(s => s.includes('IMPORT_IS_UNDEFINED') || /default.*streets\.js/.test(s)), warnings.join('\n'));
    const assets = join(out, 'assets'), worker = readdirSync(assets).find(f => /^genWorker.*\.js$/.test(f));
    check('the build has a gen worker chunk', !!worker, readdirSync(assets).join(', '));
    if (!worker) return;
    // run the chunk as a worker would: a fake self, one task. package.json type module so its .js siblings load as ES modules
    writeFileSync(join(out, 'package.json'), '{ "type": "module" }\n');
    const replies = [], had = globalThis.self;
    globalThis.self = { postMessage: m => replies.push(m) };
    try {
      await import(pathToFileURL(join(assets, worker)).href);
      check('the chunk started serving (serve set onmessage)', typeof globalThis.self.onmessage === 'function');
      globalThis.self.onmessage({ data: { id: 1, data: { type: 'run', kind: 'district', cell: [2, 0], size: 64, seed: 5, lod: 0, params: {}, inputs: {}, edits: null } } });
      for (let i = 0; i < 20 && !replies.length; i++) await new Promise(r => setTimeout(r, 5));
      const r = replies.find(m => m.id === 1);
      check('the worker ran the generator with its imported helper', r?.data?.out?.tag === 'helper-streets-7' && r.data.out.x0 === 128 && /^[0-9a-f]{16}$/.test(r.data.outHash), JSON.stringify(r));
    } finally { if (had === undefined) delete globalThis.self; else globalThis.self = had; }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
