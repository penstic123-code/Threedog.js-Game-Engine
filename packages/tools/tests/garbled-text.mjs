// Text a game writes that lost its characters is a warning of `threedog check`: U+FFFD, or "???" inside a string.
// Why: the first-run report wrote Chinese labels through Windows PowerShell, they became '????', and nothing in check noticed (it passes structure, not what a player reads).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { garbledText } from '../content-check.mjs';

export const name = 'check: text that lost its characters (U+FFFD, "???" in a string) is warned, a comment or a real question is not';

export function run({ check }) {
  const dir = mkdtempSync(join(tmpdir(), 'td-garbled-'));
  try {
    mkdirSync(join(dir, 'game'));
    writeFileSync(join(dir, 'main.js'), "export const a = { label: '????' };\nexport const b = 'Open?';\n// what is ???\n");
    writeFileSync(join(dir, 'game', 'ui.js'), "toast(e, '\uFFFD\uFFFD');\nconst ok = '你好，山谷';\nconst why = `${'?'}`;\n");
    const found = garbledText(dir).map(s => s.replaceAll('\\', '/'));
    check('the "????" label and the U+FFFD text are found with file and line',
      found.length === 2 && found.some(s => /main\.js:1: .*"\?\?\?"/.test(s)) && found.some(s => /game\/ui\.js:1: .*U\+FFFD/.test(s)), found.join(' | '));
    check('it says how to fix it', found.every(s => /UTF-8/.test(s)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
