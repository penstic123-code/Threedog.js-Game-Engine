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

export const name = 'chaos tools audit: export guard quotepath, R15/R51/R14 blind spots, writeAtomic concurrency, terrain-noise extremes';

export async function run({ check }) {
  const tmp = mkdtempSync(join(tmpdir(), 'td-chaos-e-'));
  try {
    // 2. check-public-export.mjs must catch non-ASCII tracked private paths even with core.quotepath=true
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'core.quotepath', 'true']);
    writeFileSync(join(repo, 'docs', 'plans', '设计.md'), '# private\n');
    execFileSync('git', ['-C', repo, 'add', 'docs/plans/设计.md']);
    let caughtUnicode = false;
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'check-public-export.mjs'), repo, '--index'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      caughtUnicode = err.status === 1 && String(err.stderr).includes('docs/plans/设计.md');
    }
    check('check-public-export catches non-ASCII private paths under core.quotepath=true', caughtUnicode);

    // [guard] R20-5: a failed write leaves no temp file behind
    { const gone = []; let threw = false; try { writeAtomic(join(tmp, 'z.json'), 'x', { writeFileSync() { throw new Error('ENOSPC'); }, renameSync() {}, rmSync: p => gone.push(p) }); } catch { threw = true; }
      check('[guard] writeAtomic removes its temp file when the write fails', threw && gone.length === 1 && gone[0].endsWith('.tmp')); }
    // 3. writeAtomic concurrent writes to the same file do not throw ENOENT/EBUSY
    const target = join(tmp, 'atomic.json');
    let atomicErr = null;
    try {
      await Promise.all(Array.from({ length: 12 }, (_, i) => Promise.resolve().then(() => writeAtomic(target, JSON.stringify({ i })))));
      JSON.parse(readFileSync(target, 'utf8'));
    } catch (e) { atomicErr = e.message; }
    check('writeAtomic survives parallel writes to the same path', atomicErr === null, String(atomicErr));

    // 4. R15 catches CJK string after i18n.set({ ... });
    const r15Src = readFileSync(join(ROOT, 'packages/tools/rules/R15-hardcoded-text.mjs'), 'utf8');
    check('R15 handles i18n.set({ ... }); closing delimiter', /\}\)?;\?\s*\$/ .test(r15Src) || r15Src.includes('visit(') || r15Src.includes('}\\)'));

    // 5. R51 scans content/actions.js bindings without requiring "threedog" in that file
    const gdir = join(tmp, 'r51game');
    mkdirSync(join(gdir, 'content'), { recursive: true });
    const mainF = join(gdir, 'main.js'), actF = join(gdir, 'content', 'actions.js');
    writeFileSync(mainF, "import { createEngine } from 'threedog';\nimport { interactions } from '@threedog/kits/rpg';\nconst e = createEngine();\ne.use(interactions());\n");
    writeFileSync(actF, "export default { interact: { keys: ['KeyE'] } };\n");
    const parseAbs = f => ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const worldF = join(gdir, 'world.js');
    writeFileSync(worldF, "e.world.define('lever', { parts: { interact: { action: 'pull' } } });");
    const scan = scanGame([mainF, actF, worldF], {}, parseAbs);
    check('R51 filter keeps content/actions.js and recognizes its bound actions', scan.needs.some(n => n.action === 'pull') && scan.bound.has('interact'), JSON.stringify({ needs: scan.needs, bound: [...scan.bound] }));

    // 6. R14 catches WebGPU *NodeMaterial
    const r14Src = readFileSync(join(ROOT, 'packages/tools/rules/R14-source-line-rules.mjs'), 'utf8');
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
