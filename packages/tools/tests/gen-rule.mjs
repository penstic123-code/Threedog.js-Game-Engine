// Rule R84 on small texts and on a temporary game: a generator module (picture/gen/*.js) and the helpers it imports may not use Math.random, Date or performance;
// an import of three or of the engine runtime (threedog/gen-pure excepted) is refused too; the same code outside the gen modules is not this rule's business.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../paths.mjs';
import rule, { scanText } from '../rules/R84-gen-determinism.mjs';

export const name = 'rule R84: generator modules read only ctx (Math.random, Date, performance, three and engine runtime imports refused in gen modules and their helpers only)';

export function run({ check }) {
  const what = t => scanText(t).map(x => x.what).join();
  check('Math.random is refused', what('export default { name: "a", run: () => ({ v: Math.random() }) };') === 'Math.random');
  check('the clock is refused', what('const t = Date.now(); const p = performance.now(); const d = new Date();') === 'Date.now,performance.now,new Date()');
  check('ctx.rng is fine', !what('export default { name: "a", run: ctx => ({ v: ctx.rng(), w: ctx.rngFor("lot1")() }) };'));
  const dir = mkdtempSync(join(ROOT, '.threedog', 'zz-gen-rule-'));
  try {
    mkdirSync(join(dir, 'picture/gen'), { recursive: true }); mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'picture/gen/town.js'), "import { jitter } from '../../lib/jitter.js';\nexport default { name: 'town', run: ctx => ({ v: Math.random() + jitter() }) };\n");
    writeFileSync(join(dir, 'lib/jitter.js'), 'export const jitter = () => Date.now() % 7;\n');
    writeFileSync(join(dir, 'lib/viewy.js'), "import * as THREE from 'three';\nimport { mulberry32 } from 'threedog/gen-pure';\nimport { inventory } from '@threedog/kits/rpg';\nexport const v = () => new THREE.Vector3();\n");
    writeFileSync(join(dir, 'picture/gen/town.js'), "import { jitter } from '../../lib/jitter.js';\nimport { v } from '../../lib/viewy.js';\nimport { engine } from 'threedog';\nimport { presets } from '@threedog/kits';\nexport default { name: 'town', run: ctx => ({ v: Math.random() + jitter() }) };\n");
    writeFileSync(join(dir, 'lib/menu.js'), 'export const flicker = () => Math.random();   // not a gen module, not imported by one\n');
    const hits = rule.run({ dirs: [dir] }).map(h => `${h.file.split('/').slice(-2).join('/')}:${h.line}`);
    check('the gen module and the helper it imports are flagged', hits.includes('gen/town.js:5') && hits.includes('lib/jitter.js:1'), hits.join(', '));
    check('three, threedog and @threedog/kits imports are flagged, threedog/gen-pure is fine', hits.includes('lib/viewy.js:1') && !hits.includes('lib/viewy.js:2') && hits.includes('lib/viewy.js:3') && hits.includes('gen/town.js:3') && hits.includes('gen/town.js:4'), hits.join(', '));
    check('a file no gen module imports is left alone', !hits.some(h => h.includes('menu.js')), hits.join(', '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const left = rule.run().filter(r => r.level === 'error');
  check('no gen module in this repository breaks it', left.length === 0, left.map(r => `${r.file}:${r.line} ${r.msg}`).join('; '));
}
