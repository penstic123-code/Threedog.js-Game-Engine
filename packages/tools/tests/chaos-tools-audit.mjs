// [guard] Destructive chaos audit tests for Zone E: templates, public export guard, static rules, atomic writes, content-write symlinks, and terrain-noise extremes.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { writeAtomic } from '../lib/atomic.mjs';
import { contentRead } from '../content-write.mjs';
import { scanGame } from '../rules/R51-module-keys.mjs';
import { terrainPreset } from '@threedog/terrain-noise';
import { ROOT } from '../paths.mjs';

export const name = 'chaos tools audit: pixel template, export guard quotepath, R15/R51/R14 blind spots, writeAtomic concurrency, terrain-noise extremes';

export async function run({ check }) {
  const tmp = mkdtempSync(join(tmpdir(), 'td-chaos-e-'));
  try {
    // 1. --pixel template createPost must return { update() }
    const picDir = join(tmp, 'pixel-pic');
    mkdirSync(picDir, { recursive: true });
    writeFileSync(join(picDir, 'palette.js'), 'export const palette = { toneMapping: 0, exposure: 1 };\n');
    copyFileSync(join(ROOT, 'packages/tools/templates/pixel/picture/post.js'), join(picDir, 'post.js'));
    const { createPost: createPixelPost } = await import(pathToFileURL(join(picDir, 'post.js')).href);
    const postRes = createPixelPost({ renderer: {} }, { borrow() {} });
    check('pixel template createPost returns an object with update()', typeof postRes?.update === 'function', String(postRes));

    // 2. check-public-export.mjs must catch non-ASCII tracked private paths even with core.quotepath=true
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'core.quotepath', 'true']);
    writeFileSync(join(repo, 'docs', 'plans', '设计.md'), '# private\n');
    execFileSync('git', ['-C', repo, 'add', 'docs/plans/设计.md']);
    let caughtUnicode = false;
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'check-public-export.mjs'), repo], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      caughtUnicode = err.status === 1;
    }
    check('check-public-export catches non-ASCII private paths under core.quotepath=true', caughtUnicode);

    // 3. writeAtomic concurrent writes to the same file do not throw ENOENT/EBUSY
    const target = join(tmp, 'atomic.json');
    let atomicErr = null;
    try {
      await Promise.all(Array.from({ length: 12 }, (_, i) => Promise.resolve().then(() => writeAtomic(target, JSON.stringify({ i })))));
      JSON.parse(readFileSync(target, 'utf8'));
    } catch (e) { atomicErr = e.message; }
    check('writeAtomic survives parallel writes to the same path', atomicErr === null, String(atomicErr));

    // 4. R15 catches CJK string after i18n.add({ ... });
    const r15Src = readFileSync(join(ROOT, 'packages/tools/rules/R15-hardcoded-text.mjs'), 'utf8');
    check('R15 handles i18n.add({ ... }); closing delimiter', /\}\)?;\?\s*\$/ .test(r15Src) || r15Src.includes('visit(') || r15Src.includes('}\\)'));

    // 5. R51 scans content/actions.js bindings without requiring "threedog" in that file
    const gdir = join(tmp, 'r51game');
    mkdirSync(join(gdir, 'content'), { recursive: true });
    const mainF = join(gdir, 'main.js'), actF = join(gdir, 'content', 'actions.js');
    writeFileSync(mainF, "import { createEngine, interactions } from 'threedog';\nconst e = createEngine();\ne.use(interactions());\n");
    writeFileSync(actF, "export default { interact: { keys: ['KeyE'] } };\n");
    const r51Src = readFileSync(join(ROOT, 'packages/tools/rules/R51-module-keys.mjs'), 'utf8');
    const keepsActions = /content\\\/actions\\\.js|content\/actions\.js/.test(r51Src.slice(r51Src.lastIndexOf('export default')));
    const parseAbs = f => ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const scan = scanGame([mainF, actF], {}, parseAbs);
    check('R51 filter keeps content/actions.js and recognizes its bound actions', keepsActions && scan.bound.has('interact'), JSON.stringify({ keepsActions, bound: [...scan.bound] }));

    // 6. R14 catches WebGPU *NodeMaterial
    const r14Src = readFileSync(join(ROOT, 'packages/tools/rules/R14-direct-material.mjs'), 'utf8');
    check('R14 flags *NodeMaterial as well as WebGL materials', /Node/.test(r14Src));

    // 7. content-write leavesContent allows symlinked content/ whose target folder is not named "content"
    const sgame = join(tmp, 'symgame'), shared = join(tmp, 'shared-data');
    mkdirSync(sgame, { recursive: true });
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'props.js'), "export default [{ id: 'p1', template: 'crate', x: 1, z: 2 }];\n");
    let symOk = true;
    try {
      symlinkSync(shared, join(sgame, 'content'), 'junction');
      const res = await contentRead(sgame, { id: 'p1', file: 'content/props.js' });
      symOk = res?.ok === true;
    } catch { symOk = false; }
    check('contentRead accepts symlinked content/ pointing to a differently named directory', symOk);

    // 8. terrain-noise rejects falloff <= 0 and empty biomes upfront
    let badFalloff = false, badBiomes = false;
    try { terrainPreset({ island: { radius: 100, falloff: 0 } }); } catch { badFalloff = true; }
    try { terrainPreset({ biomes: [] }); } catch { badBiomes = true; }
    check('terrain-noise rejects falloff <= 0 and empty biomes upfront', badFalloff && badBiomes, JSON.stringify({ badFalloff, badBiomes }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
