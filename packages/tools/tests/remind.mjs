// Reminders (lib/remind.mjs): the one exit for what a tool volunteers. Guards: a reminder never changes the verdict, the budget holds, core-invariant takes priority over optional-preset, and the two classes count on their own lines.
// Fixture: a throwaway game under games/ with 7 reminders and no error (5 "core-invariant", 2 "optional-preset"), removed afterwards.
// Run: threedog test "remind"
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GAMES, TOOLS } from '../paths.mjs';
import { remind, BUDGET, OPTIONAL_PRESETS } from '../lib/remind.mjs';
import { scanText } from '../rules/R40-bypass-hints.mjs';
import { leaveGames } from './fixtures/games-dir.mjs';

export const name = 'remind: budget, two counted classes, a reminder never fails check';

const CLI = join(TOOLS, 'bin', 'threedog.mjs');
const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
const it = (kind, n) => ({ kind, file: 'a.js', line: n, message: `saw ${kind} ${n}`, short: OPTIONAL_PRESETS.has(kind) ? `optional preset: engine.${kind} (skip if custom)` : `use engine.${kind}` });
// one line of code per 8 lines: R40 keeps one finding per kind per 7 lines
const spaced = lines => lines.map(l => `${l}\n${'// -\n'.repeat(7)}`).join('');

export async function run({ check }) {
  // 5 optional-preset items must not crowd out 2 core-invariant items
  const items = [it('inventory', 1), it('quests', 2), it('dialogue', 3), it('hud', 4), it('post', 5), it('timers', 6), it('random', 7)];
  const r = remind(items);
  const listed = r.lines.filter(l => l.startsWith('!'));
  check('a check lists at most its budget, the rest is counted', listed.length === BUDGET.check && r.hidden === 2 && r.lines.some(l => /…2 more/.test(l)), r.lines.join(' | '));
  check('"core-invariant" takes the slots first so L1 invariants are never crowded out', listed[0].includes('timers') && listed[1].includes('random'), listed.join(' | '));
  check('each class has its own count line', r.lines.includes('  core-invariant: 2 (2 listed)') && r.lines.includes('  optional-preset: 5 (3 listed)'), r.lines.join(' | '));
  check('a shot gets one line (core-invariant first)', remind(items, { where: 'shot' }).lines.filter(l => l.startsWith('!')).length === 1 && remind(items, { where: 'shot' }).lines[0].includes('timers'));
  check('a reminder line is one line: what was seen, then where to look', listed[0] === '! a.js:6  saw timers 6 → use engine.timers', listed[0]);
  const invWarn = scanText('const inventory = [];\nif (inventory.length >= MAX_ITEMS) inventory.push(1);\n')[0];
  const timerWarn = scanText('setInterval(tick, 1000);\n')[0];
  check('R40 words optional-preset neutrally and keeps core-invariant imperative',
    /^optional preset: .* \(skip if custom\) · off: \/\/ hint-off\(inventory\)/.test(invWarn?.short ?? '') && /^use engine\.time/.test(timerWarn?.short ?? ''),
    `${invWarn?.short} | ${timerWarn?.short}`);

  const dir = join(GAMES, 'zz-remind');
  const hadGames = existsSync(GAMES);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@threedog/zz-remind', private: true, type: 'module', dependencies: { threedog: '*' } }, null, 2) + '\n');
    writeFileSync(join(dir, 'index.html'), '<!doctype html><canvas id="c"></canvas><script type="module" src="./main.js"></script>\n');
    writeFileSync(join(dir, 'main.js'), "// Remind fixture: seven reminders (5 core-invariant, 2 optional-preset), no error\nimport { createEngine } from 'threedog';\n\ncreateEngine({ canvas: document.querySelector('canvas') });\n" + spaced([
      'const quests = [];',
      'const MAX_ITEMS = 10, inventory = []; if (inventory.length >= MAX_ITEMS) inventory.push(1);',
      "localStorage.setItem('progress-a', JSON.stringify({}));",
      'setInterval(() => {}, 1000);', 'setInterval(() => {}, 1000);', 'const a = Math.random() < 0.5;', 'setTimeout(() => {}, 900);']));
    cli('map', '-w', 'games/zz-remind');
    const out = cli('check', '-w', 'games/zz-remind');
    const text = out.out;
    check('[guard] 7 reminders and 0 errors: check passes with exit 0 and says how many', out.code === 0 && /check games\/zz-remind: passed, 7 reminders/.test(text), text.split(/\r?\n/).slice(-6).join(' | '));
    check('[guard] only the budget is listed, the other two are counted', text.split(/\r?\n/).filter(l => l.startsWith('!') && /main\.js/.test(l)).length === BUDGET.check && /…2 more/.test(text), text.slice(-700));
    check('both classes have a count line in the check output and core-invariant fills the budget first', /core-invariant: 5 \(5 listed\)/.test(text) && /optional-preset: 2 \(0 listed\)/.test(text), text.slice(-700));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(TOOLS, '..', '..', '.threedog', 'tsconfig.games-zz-remind.json'), { force: true });
    leaveGames(hadGames);
  }
}
