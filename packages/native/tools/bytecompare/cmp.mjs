import { readFileSync, readdirSync } from 'node:fs';
const [a, b] = process.argv.slice(2);
const files = new Set([...readdirSync(a), ...readdirSync(b)]);
let bad = 0;
if (!files.size) throw new Error('No captures to compare');
for (const f of files) { let x, y; try { x = readFileSync(a + '/' + f); y = readFileSync(b + '/' + f); } catch { console.log(f, 'MISSING'); bad++; continue; }
  const same = x.length > 0 && x.equals(y); if (!same) bad++; console.log(f, same ? 'identical' : 'DIFFERENT', x.length, y.length); }
console.log(bad ? 'FAIL ' + bad : 'ALL IDENTICAL');
if (bad) process.exitCode = 1;
