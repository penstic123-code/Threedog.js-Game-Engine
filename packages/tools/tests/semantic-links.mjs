import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer } from '../how-answer.mjs';
import { shownDestinations, formatSemanticLines, querySemanticCandidates, selectSemanticCandidates, resolveSemanticHome, shouldQuerySemantic } from '../lib/semantic-how-adapter.mjs';

export const name = 'semantic links: deduplicate exact scoped schema and card destinations offline';

export async function run({ check }) {
  const shown = shownDestinations('--schema ecosystem.packages.@threedog/synth. --schema ecosystem.kits.@threedog/kits/rpg; --card live, recipes/scene.md');
  check('scoped package and kit names survive trailing punctuation', shown.has('native:ecosystem.packages.@threedog/synth') && shown.has('native:ecosystem.kits.@threedog/kits/rpg'));
  check('card and recipe destinations keep their own namespace', shown.size === 4 && shown.has('card:live') && shown.has('card:scene'));
  const refs = ['example:wet-road', 'recipe:recipes/16-world.md#21'].map(id => ({ id, ref: id.split(':')[1] }));
  const lines = formatSemanticLines(refs, null).join('\n');
  check('examples preview only, recipe links read a section', lines.includes('lib pull wet-road --examples --dry')
    && lines.includes('how --read recipes/16-world.md#21') && !lines.includes('--card'), lines);
  const roundTrip = shownDestinations(lines);
  const thresholds = { minScore: .62, minGap: .04, maxCandidates: 1 };
  const ranked = [{ ...refs[0], score: .8 }, { ...refs[1], score: .7 }];
  check('single candidate mode does not promote the runner-up', !selectSemanticCandidates(ranked, thresholds, new Set([refs[0].id])).candidates.length);
  const dialogue = [{ ...refs[1], title: 'Talk to a villager', score: .71 }];
  const browser = [{ ...refs[1], title: 'Browser WebGPU: place lights', score: .95 }];
  check('even a strong browser-only recipe is excluded on Native',
    !selectSemanticCandidates(browser, thresholds, new Set(), 'place lights').candidates.length);
  check('a shared noun alone cannot support a weak recipe lead',
    !selectSemanticCandidates(dialogue, thresholds, new Set(), 'give villagers a place to sleep').candidates.length);
  check('a corroborated recipe survives', selectSemanticCandidates(dialogue, thresholds, new Set(), 'talk to villagers').candidates.length === 1);
  check('only the shown section and example are suppressed', refs.every(r => roundTrip.has(r.id)) && !roundTrip.has('recipe:recipes/16-world.md#2'));
  const home = mkdtempSync(join(tmpdir(), 'td-stale-index-'));
  try {
    const configured = { env: { THREEDOG_SEMANTIC_HOME: home } };
    check('named exports skip semantic guesses, natural language remains eligible',
      !shouldQuerySemantic('inspectLayout', {}, configured) && shouldQuerySemantic('inspect the layout', {}, configured));
    const active = join(home, 'active.json');
    check('no user selection means no automatic worker', resolveSemanticHome({}, home) === null);
    writeFileSync(active, '{"version":"how-en-1"}');
    check('a selected offline component works without an environment variable',
      resolveSemanticHome({}, home) === join(home, 'how-en-1', 'component'));
    check('explicit component overrides local default', resolveSemanticHome({ THREEDOG_SEMANTIC_HOME: home }, home) === home);
    for (const value of ['off', './project', '']) {
      check('no fallback after an explicit off or invalid override', resolveSemanticHome({ THREEDOG_SEMANTIC_HOME: value }, home) === null);
    }
    for (const content of ['{', '{"version":"../game"}', '{"version":".."}', '{"version":"C:/game"}']) {
      writeFileSync(active, content);
      check('invalid selection never resolves game code', resolveSemanticHome({}, home) === null);
    }
    writeFileSync(join(home, 'manifest.json'), JSON.stringify({ formatVersion: 1, corpusDigest: 'old', catalogDigest: 'old' }));
    writeFileSync(join(home, 'rows.json'), '[]');
    writeFileSync(join(home, 'worker.mjs'), 'throw new Error("must not run");');
    const stale = await querySemanticCandidates('construct a cabin', {}, { env: { THREEDOG_SEMANTIC_HOME: home } });
    check('stale catalog rejected before worker launch', stale.reason === 'stale-index', stale.reason);
    const previous = process.env.THREEDOG_SEMANTIC_HOME;
    try {
      process.env.THREEDOG_SEMANTIC_HOME = home;
      const result = await answer(home, 'simulate distant NPCs', { platform: 'native' });
      check('a stale index leaves the local module reachable and gives an offline recovery step',
        result.data.semanticStatus === 'stale-index' && result.text.includes('--schema modules.world')
        && result.text.includes('how --card'), result.text);
    } finally {
      if (previous === undefined) delete process.env.THREEDOG_SEMANTIC_HOME;
      else process.env.THREEDOG_SEMANTIC_HOME = previous;
    }
    // The worker must stay available between requests but must not pin the caller's event loop.
    writeFileSync(join(home, 'worker.mjs'), `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin }))
        console.log(JSON.stringify({ id: JSON.parse(line).id, pid: process.pid }));
    `);
    const adapter = new URL('../lib/semantic-how-adapter.mjs', import.meta.url);
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { queryPooledWorker } from ${JSON.stringify(adapter.href)};
      const send = id => queryPooledWorker('worker.mjs', process.cwd(), { id }, 5000);
      const first = await send('first');
      const pair = await Promise.all([send('second'), send('third')]);
      if (!first.ok || !pair.every(r => r.ok && r.response.pid === first.response.pid)) throw Error('worker reuse');
      console.log('done');
    `], { cwd: home, encoding: 'utf8', timeout: 15000, windowsHide: true });
    check('pooled semantic queries reuse their worker and the idle client exits',
      probe.stdout?.trim() === 'done' && probe.status === 0, String(probe.error ?? probe.stderr));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
