// Detection: R56 a test item that fails a check when a measured time is too LONG, and is not `serial: true`. Warning.
// Why: items run side by side (npm test --jobs), and a page measured beside other pages reads several times too high (COMMANDS.md); a pass/fail
// verdict on such a number fails on a busy machine and passes on a quiet one. `serial: true` runs the item alone. (The runner retries a failed
// item alone once, which hides the flake but costs a run each time.)
// What counts: inside run() source, a check(...) call (its label, the first string, is ignored) holding `<` / `<=` against a timing name (ms,
//   fooMs, perStep, frameTime; not `elapsed`, too often game time) on one side, or `>` / `>=` with it on the right. A lower bound (`ms >= 20`) passes when slower,
//   a plain `>= 0` / `> 0` only says "was measured": neither is judged. Helpers defined outside run() are not seen.
// Known limits: text match, not data flow (a time copied into a name that is not timing-like is missed); a deliberately relative verdict
//   (`a.ms < b.ms * 3`, both measured under the same load) is still reported: put `serial: true` on it anyway, or ignore the line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { P, rel } from './_lib.mjs';
import { workspaceSpecs, timingVerdict } from '../lib/specs.mjs';

export default {
  id: 'R56', title: 'A test item that judges by a measured time runs with serial: true', game: true,
  async run() {
    const out = [];
    for (const dir of P.workspaces()) {
      const items = await workspaceSpecs(dir, []);   // a file that does not load is the test runner's error, not this rule's
      for (const { spec, file } of items) {
        if (spec.serial) continue;
        const why = timingVerdict(String(spec.run));
        if (!why) continue;
        const path = join(dir, 'tests', 'specs', file), line = readFileSync(path, 'utf8').split(/\r?\n/).findIndex(l => l.includes(spec.name.slice(0, 40))) + 1;
        out.push({ level: /** @type {const} */ ('warn'), file: rel(path), line: line || 1, msg: `"${spec.name.slice(0, 50)}" fails on a measured time (${why}) but runs beside other pages`, fix: 'add serial: true to the item (a time read beside other pages comes out several times too high)' });
      }
    }
    return out;
  },
};
