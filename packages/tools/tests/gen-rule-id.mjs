// Rule R85: a generator module may not compare, floor or round the result of a transcendental function (the last digit differs between JS engines, and an id or a choice decided there
// would differ between browsers); the same call that only sets a position, a tagged threshold, and code outside the gen modules are left alone.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../paths.mjs';
import rule, { scanText } from '../rules/R85-gen-id-thresholds.mjs';

export const name = 'rule R85: generator modules take no transcendental-function thresholds (Math.sin/pow/log... compared or floored), a tagged one and a position pass';

export function run({ check }) {
  const n = t => scanText(t).length;
  check('a comparison on Math.sin is refused', n('export default { run: ctx => ({ lot: Math.sin(ctx.cell.x0) > 0.3 }) };') === 1);
  check('a const set from Math.pow and compared later is refused', n('const d = Math.pow(x, 1.5);\nif (d < 4) {}') === 1);
  check('Math.floor of a log and the ** operator are refused', n('const k = Math.floor(Math.log2(x) * 2);\nconst b = x ** 2 >= y;') === 2);
  check('a const set from another tainted const is followed', n('const a = Math.sin(x);\nconst b = a * 2;\nif (b > 1) {}') === 1);
  check('a transcendental value that only sets a position is fine', n('const y = Math.sin(x) * 5;\nout.push(y, Math.sqrt(z), Math.floor(x / 4) > 2);') === 0);
  check('position names do not pollute property accesses, loops, blocks or other functions',
    !n('function pos(){ const x = Math.cos(a); return x; } function count(){ for(let x=0;x<4;x++){} } if(lot.x<10){} Math.floor(pos.x);')
    && !n('const x=Math.sin(a); { const x=1; if (x<4){} } function f(x){ return Math.floor(x); }'));
  check('a shadowed name does not clear the outer binding', n('const x=Math.sin(a); { const x=1; if(x<4){} } if(x<3){}') === 1);
  const dir = mkdtempSync(join(ROOT, '.threedog', 'zz-gen-rule-id-'));
  try {
    mkdirSync(join(dir, 'picture/gen'), { recursive: true }); mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'picture/gen/town.js'), "import { s } from '../../lib/shape.js';\nexport default { name: 'town', run: ctx => ({ door: Math.cos(ctx.seed) > 0 }) };\n");
    writeFileSync(join(dir, 'lib/shape.js'), 'export const s = x => Math.exp(x) < 3;\nexport const t = x => Math.exp(x) < 3;   // float-ok: a size rounding\n');
    writeFileSync(join(dir, 'lib/menu.js'), 'export const f = x => Math.sin(x) > 0;   // not a gen module, not imported by one\n');
    const hits = rule.run({ dirs: [dir] }).map(h => `${h.file.split('/').slice(-2).join('/')}:${h.line}`);
    check('the gen module and its helper are flagged, the tagged line and the menu are not', hits.join() === 'gen/town.js:2,lib/shape.js:1' || (hits.length === 2 && hits.includes('gen/town.js:2') && hits.includes('lib/shape.js:1')), hits.join(', '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const left = rule.run().filter(r => r.level === 'error');
  check('no gen module in this repository breaks it', left.length === 0, left.map(r => `${r.file}:${r.line} ${r.msg}`).join('; '));
}
