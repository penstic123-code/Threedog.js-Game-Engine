// threedog bake: two bake lists exporting one model name must stop the bake before any generator runs, naming both sources (the page itself needs a browser).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOLS } from '../paths.mjs';
import { assertUniqueBakeNames, bakeFiles, keepBakeFile } from '../bake-names.js';
import { checkModelOutputs, modelDraft } from '../assets-lod.mjs';
import { publishBakes } from '../lib/bake-output.mjs';

export const name = 'bake: a model name exported by two bake lists is refused with both sources named';

export async function run({ check }) {
  let err = '';
  try { assertUniqueBakeNames([{ name: 'oak', from: 'a/bake.js' }, { name: 'rock', from: 'a/bake.js' }, { name: 'oak', from: 'b/bake.js' }]); } catch (e) { err = e.message; }
  check('the same name in two lists is an error that names both files', /"oak"/.test(err) && err.includes('a/bake.js') && err.includes('b/bake.js'), err);
  let ok = true;
  try { assertUniqueBakeNames([{ name: 'oak', from: 'a/bake.js' }, { name: 'pine', from: 'b/bake.js' }]); } catch { ok = false; }
  check('the bake page runs the check before generating anything', /assertUniqueBakeNames\(items\)/.test(readFileSync(join(TOOLS, 'bake-page.js'), 'utf8')));
  check('[guard] different names in different lists pass', ok);
  const hand = { source: 'file' };
  check('an existing hand model is protected when either the new list or the old index marks it', keepBakeFile(hand, { exists: true })
    && keepBakeFile({}, { exists: true, ...hand }) && !keepBakeFile(hand, { exists: false }));
  const plan = names => bakeFiles({}, names.map(name => ({ name, status: 'baked' })));
  check('different names sharing a stem get different files', plan(['Oak', 'oak']).get('oak').file === 'oak-2.glb');
  let clash;
  try { checkModelOutputs(TOOLS, [['hand', { file: 'Oak.lod1.glb' }]], plan(['oak'])); } catch (e) { clash = e.message; }
  check('baking a level cannot take an existing hand model', /hand.*oak\.lod1\.glb/.test(clash), clash);
  const dir = mkdtempSync(join(tmpdir(), 'threedog-bake-'));
  const file = 'oak.glb', level = 'oak.lod1.glb';
  try {
    const first = modelDraft(dir, file);
    writeFileSync(first.path, 'main');
    writeFileSync(join(first.dir, level), 'auto');
    const old = { file, lods: [level], hashes: first.prepare([level]) };
    first.publish(); first.close();
    writeFileSync(join(dir, level), 'hand');
    const next = modelDraft(dir, file, old);
    writeFileSync(next.path, 'redo');
    let refused;
    try { next.prepare(); } catch (e) { refused = e.message; }
    next.close();
    check('retiring an edited level is refused before replacing either file', refused?.includes(level)
      && readFileSync(join(dir, file), 'utf8') === 'main' && readFileSync(join(dir, level), 'utf8') === 'hand', refused);
    writeFileSync(join(dir, level), 'auto');
    const manifest = join(dir, 'index.json'), pine = join(dir, 'pine.glb'), before = JSON.stringify({ oak: old });
    writeFileSync(manifest, before);
    function commit(signature) {
      const draft = modelDraft(dir, 'pine.glb');
      try {
        writeFileSync(draft.path, 'new');
        const index = { oak: old, pine: { file: 'pine.glb', hashes: draft.prepare() } };
        publishBakes([draft], index, manifest, { path: signature, seen: new Set(['pine']), hash: 'key' });
      } finally { draft.close(); }
    }
    let failed;
    try { commit(dir); } catch (e) { failed = e.message; }
    check('a late signature failure restores the previous manifest, model and level and removes all new models',
      failed && !existsSync(pine) && readFileSync(manifest, 'utf8') === before && readFileSync(join(dir, file), 'utf8') === 'main'
      && readFileSync(join(dir, level), 'utf8') === 'auto', failed);
    const signature = join(dir, 'sig');
    commit(signature);
    check('a successful bake publishes a matching manifest and signature and retires unedited assets',
      readFileSync(signature, 'utf8') === 'key:pine' && JSON.parse(readFileSync(manifest, 'utf8')).pine.file === 'pine.glb'
      && readFileSync(pine, 'utf8') === 'new' && !existsSync(join(dir, file)) && !existsSync(join(dir, level)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
