// Content validation for the audio table of content (no browser): a throwaway game folder in the OS temp dir goes through checkGame.
// Guards (cannot be bypassed): a function anywhere in content audio and a sound written as a file path are errors, the same as models;
// a measure comparison outside gt / gte / lt / lte and an unknown volume key are errors; a rule playing an undefined sound warns.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkGame } from '../content-check.mjs';

export const name = 'content-check: audio in content (data only, sounds by asset name, measure comparisons)';

const FILES = {
  'main.js': '\n',
  'content/audio.js': `export default {
    sounds: { wind: {}, old: 'synth', door: '/sfx/door.ogg', hit: ['hit1', 'hit2'] },
    ambience: [
      { sound: 'wind', volume: { base: 0.05, add: { wind: 0.08 }, max: 0.5 } },
      { sound: 'wind', when: e => true },
      { sound: 'wind', when: { daylight: { above: 0.1 } }, volume: { base: 0.1, cap: 1 } },
      { sound: 'nope' },
      { when: { zone: 'cave' }, reverb: 0.7, filter: 1200, fade: 1.5 },
      { when: { zone: 'water' }, filter: { sfx: 500, ambience: 400 }, fade: 0.5 },
      { sound: 'wind', reverb: 0.5 },
      { when: { zone: 'bad' }, reverb: 1.5, filter: 20 },
      { when: { zone: 'bad2' }, filter: { sfx: 30000 } },
    ],
    music: { tracks: { day: 'music-day' }, rules: [{ track: 'day', when: { time: 'day' } }] },
    footsteps: { default: 'wind' },
  };\n`,
};

export async function run({ check }) {
  const dir = mkdtempSync(join(tmpdir(), 'threedog-audio-'));
  try {
    mkdirSync(join(dir, 'content'));
    for (const [f, src] of Object.entries(FILES)) writeFileSync(join(dir, f), src);
    const { errors, warnings } = await checkGame(dir);
    const has = re => errors.some(e => re.test(e)), all = [...errors, ...warnings].join('\n');
    check('[guard] a function in content audio is an error naming where', has(/audio\.js: audio\.ambience\.1\.when is a function/), all);
    check('[guard] a sound written as a file path is an error with the asset pack form', has(/audio\.sounds\.door names the file "\/sfx\/door\.ogg"/), all);
    check('a measure comparison outside gt / gte / lt / lte is an error', has(/when\.daylight of ambience rule #3/), all);
    check('an unknown volume key is an error', has(/volume of ambience rule #3 has an unknown key "cap"/), all);
    check('a rule playing a sound the table does not define warns', warnings.some(w => /ambience rule #4 plays "nope"/.test(w)), all);
    check("[guard] the old 'synth' rule is an error pointing at the manifest", has(/audio\.sounds\.old uses the old synth form/), all);
    check('spatial acoustic rules { when, reverb, filter, fade } without sound pass; mixing sound or bad ranges fail',
      !errors.some(e => /rule #5|rule #6/.test(e))
      && has(/ambience rule #7 sets reverb \/ filter and plays no sound/)
      && has(/reverb of ambience rule #8 must be a number 0-1/)
      && has(/filter of ambience rule #8 must be a cutoff frequency/)
      && has(/filter\.sfx of ambience rule #9 must be/), all);
    check('data-only rules, asset names and footsteps pass', errors.length === 9, errors.join('\n'));
    // [guard] R18-2: a malformed music rules table is one error naming the field, not a raw TypeError that ends the run
    writeFileSync(join(dir, 'content/audio.js'), 'export default { music: { rules: {} } };\n');
    const a2 = await checkGame(dir).catch(e => ({ errors: ['THREW ' + e.message] }));
    writeFileSync(join(dir, 'content/audio.js'), 'export default { music: { rules: [{ track: 5 }] } };\n');
    const a3 = await checkGame(dir).catch(e => ({ errors: ['THREW ' + e.message] }));
    check('[guard] music.rules that is not a list, or a track that is not a name, is an error and not a crash', a2.errors.some(e => /music.rules must be a list/.test(e)) && a3.errors.some(e => /track must be a track name/.test(e)), a2.errors.concat(a3.errors).join('\n'));
    writeFileSync(join(dir, 'content/audio.js'), "export default { sounds: 'bad', music: { tracks: { a: { stems: {} } } } };");
    writeFileSync(join(dir, 'content/dialogues.js'), "export default { chat: { nodes: { start: { text: 'hi', choices: {} }, other: {} } } };");
    const bad = (await checkGame(dir)).errors.join('\n');
    check('bad containers do not hide the next invalid field', ['audio.sounds', 'a.stems', 'choices of node start', 'node other'].every(s => bad.includes(s)), bad);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
