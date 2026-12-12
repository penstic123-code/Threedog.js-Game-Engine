import { readFileSync, readdirSync } from 'node:fs';
const [a, b] = process.argv.slice(2);
let bad = 0;
for (const f of readdirSync(a)) { let x, y; try { x = readFileSync(a + '/' + f); y = readFileSync(b + '/' + f); } catch { console.log(f, 'MISSING'); bad++; continue; }
  const same = x.length === y.length && x.equals(y); if (!same) bad++; console.log(f, same ? 'identical' : 'DIFFERENT', x.length, y.length); }
console.log(bad ? 'FAIL ' + bad : 'ALL IDENTICAL');
