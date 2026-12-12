// gen/keys.json of a build (vite-threedog-cache.js genKeys): every generator file has its code hash (the file and the project files it imports); changing one generator or a helper it
// imports changes that kind's hash and no other; `code` (the other sources) does not move for it.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../paths.mjs';
import threedogCache, { keyMaker, genKeys } from '../vite/vite-threedog-cache.js';

export const name = 'gen keys.json: a changed generator (or a helper it imports) changes only its own kind hash, and not the hash of the other sources';

export async function run({ check }) {
  const dir = mkdtempSync(join(ROOT, 'zz-gen-keys-'));   // not under a skipped folder (.threedog): the hash only follows imports it would also follow in a game
  try {
    const g = join(dir, 'picture/gen');
    mkdirSync(g, { recursive: true });
    const w = (f, s) => writeFileSync(join(g, f), s);
    w('helper.js', 'export const h = () => 1;\n');
    w('a.js', "import { h } from './helper.js';\nexport default { name: 'a', cell: 64, run: () => ({ v: h() }) };\n");
    w('b.js', "export default { name: 'b', cell: 64, run: () => ({ v: 2 }) };\n");
    writeFileSync(join(dir, 'main.js'), 'export {};\n');
    const keys = () => genKeys(dir, keyMaker(dir), ['picture/gen']);
    const k0 = keys(), at = k => Object.fromEntries(Object.entries(k.kinds).map(([f, h]) => [f.split('/').pop(), h]));
    check('every kind file has a code hash', Object.keys(at(k0)).sort().join() === 'a.js,b.js,helper.js'  /* a helper beside the kinds is listed too, as the virtual module lists it */ && Object.values(k0.kinds).every(h => /^[0-9a-f]{40}$/.test(h)), JSON.stringify(k0));
    w('b.js', "export default { name: 'b', cell: 64, run: () => ({ v: 3 }) };\n");
    const k1 = keys();
    check('b changed: only b moved, and not the other sources', at(k1)['b.js'] !== at(k0)['b.js'] && at(k1)['a.js'] === at(k0)['a.js'] && k1.code === k0.code, JSON.stringify([at(k0), at(k1)]));
    w('helper.js', 'export const h = () => 9;\n');
    const k2 = keys();
    check('a helper a imports changed: a moved (the imported file is hashed), b did not', at(k2)['a.js'] !== at(k1)['a.js'] && at(k2)['b.js'] === at(k1)['b.js'], JSON.stringify([at(k1), at(k2)]));
    // a file a kind reads as an input: its content hash is in `files`, and a swapped file changes that hash and nothing else
    mkdirSync(join(dir, 'public/tex'), { recursive: true });
    writeFileSync(join(dir, 'public/tex/a.png'), 'one'); writeFileSync(join(dir, 'public/tex/b.png'), 'two');
    w('skin.js', "export default { name: 'skin', cell: 64, inputs: { t: { file: 'tex/a.png' }, u: { file: 'tex/b.png' } }, run: () => ({}) };\n");
    const f0 = keys().files;
    writeFileSync(join(dir, 'public/tex/a.png'), 'changed');
    const f1 = keys().files;
    check('file inputs are listed with a content hash', /^[0-9a-f]{40}$/.test(f0['tex/a.png']) && /^[0-9a-f]{40}$/.test(f0['tex/b.png']), JSON.stringify(f0));
    check('a swapped file changes its own hash only', f1['tex/a.png'] !== f0['tex/a.png'] && f1['tex/b.png'] === f0['tex/b.png'], JSON.stringify([f0, f1]));
    rmSync(join(g, 'skin.js'));
    // a game that gives threedogGen its own folders gets its keys.json from the same folders
    mkdirSync(join(dir, 'kinds'), { recursive: true });
    writeFileSync(join(dir, 'kinds/c.js'), "export default { name: 'c', run: () => ({}) };\n");
    const plugin = threedogCache({ gen: ['kinds'] }), emitted = [];
    plugin.configResolved({ root: dir, base: '/', command: 'build' });
    plugin.generateBundle.call({ emitFile: o => emitted.push(o) });
    const keysFile = emitted.find(o => o.fileName === 'gen/keys.json');
    check('threedogCache({ gen }) lists the kinds of the folders it is given', !!keysFile && Object.keys(JSON.parse(keysFile.source).kinds).join().endsWith('c.js'), JSON.stringify(emitted.map(o => o.fileName)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
