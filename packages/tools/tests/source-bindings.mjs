import { join } from 'node:path';
import { ts, ROOT } from '../rules/_lib.mjs';
import { moduleLoaders } from '../rules/R02-unused-exports.mjs';
import { createDevHintSession } from '../lib/dev-hints.mjs';

export const name = 'R2 import helpers and dev hint parse snapshots';

export function run({ check }) {
  const source = ts.createSourceFile('tools.mjs', [
    "import { loadRepoModule as read } from './rules/_lib.mjs';",
    'const imp = file => import(file);',
    'async function getModule(file) { return await import(file); }',
    'const load = () => fetch(url);',
    'const launch = async () => ({ newPage() {} });',
  ].join('\n'), ts.ScriptTarget.Latest, true);
  check('only import wrappers and the shared loader alias provide module exports',
    [...moduleLoaders(source)].sort().join() === 'getModule,imp,read');
  const { inspectFile } = createDevHintSession({ projectDir: ROOT, env: {}, writeStderr() {} });
  const save = text => inspectFile(join(ROOT, 'game.js'), text).length;
  check('a broken save keeps the previous world-clock timer until valid code replaces it, once',
    ["engine.time.after(1, cb, {channel:'world'});", 'const broken =', 'setTimeout(cb, 1000);', 'setTimeout(cb, 1000);'].map(save).join() === '0,0,1,0');
}
