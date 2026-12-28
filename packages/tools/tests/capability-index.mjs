// Capability index and discoverability tests (Batch 20):
// verifies Engine choices summary in GAMEMAP.md across game/blank/2d/legacy projects, line/codepoint limits,
// deterministic regeneration, stale detection, brief directory bounds, template entry hints, and full option parity.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metadata } from 'threedog/metadata';
import { ENGINE, TOOLS } from '../paths.mjs';
import { copyTemplates } from '../lib/scaffold.mjs';
import { capabilityCards } from '../how-browse.mjs';
import { buildIndex, renderIndex, renderBrief, INDEX_MAX_LINES, INDEX_MAX_CODEPOINTS, BRIEF_MAX_CODEPOINTS } from '../capability-index.mjs';
import { gameMap } from '../gamemap.mjs';

export const name = 'capability index: GAMEMAP Engine choices summary, template entry hints, brief bounds, and option parity';

const codePoints = s => [...String(s)].length;

export async function run({ check }) {
  const docs = join(ENGINE, 'docs');
  const cards = capabilityCards(docs, metadata);
  const entries = cards.map(c => c.entry);

  // 1. renderIndex bounds, constraints-first ordering, determinism, no absolute paths.
  const idx = buildIndex(entries, {
    packages: ['threedog', '@threedog/kits'],
    calls: ['world', 'terrain', 'vegetation'],
    modulesMeta: metadata.modules,
  });
  const text1 = renderIndex(idx);
  const text2 = renderIndex(idx);
  const lines = text1.split('\n');
  check('renderIndex is deterministic and respects 24-line / 1600-codepoint caps',
    text1 === text2 && lines.length <= INDEX_MAX_LINES && codePoints(text1) <= INDEX_MAX_CODEPOINTS,
    `lines=${lines.length}, cp=${codePoints(text1)}`);
  const limitLine = lines.findIndex(l => l.startsWith('- Limit:'));
  const lookupLine = lines.findIndex(l => l.startsWith('- Lookup:'));
  check('renderIndex places constraints before lookup examples', limitLine >= 0 && lookupLine > limitLine, text1);
  check('renderIndex omits absolute filesystem paths', !/[A-Za-z]:[\\/]|\/Users\/|\/home\//.test(text1), text1);

  // 2. renderBrief bounds and deduplicated public package catalog (task-agnostic).
  const briefA = renderBrief(entries);
  const briefB = renderBrief(entries);
  check('renderBrief stays within 900 Unicode code points and is deterministic',
    briefA === briefB && codePoints(briefA) <= BRIEF_MAX_CODEPOINTS,
    `cp=${codePoints(briefA)}`);
  check('renderBrief groups by public package and lists dual factories once',
    briefA.includes('threedog:') && briefA.includes('@threedog/kits/open-world:') && briefA.includes('vegetation*') && !briefA.includes('vegetationDraw'),
    briefA);

  // 3. Template main.js entry hints (game, blank, 2d) before first import.
  const templateExpect = [
    ['game', 'vegetation'],
    ['blank', 'input'],
    ['2d', 'time'],
  ];
  for (const [tpl, exampleId] of templateExpect) {
    const src = readFileSync(join(TOOLS, 'templates', tpl, 'main.js'), 'utf8');
    const importPos = src.indexOf('import ');
    const head = src.slice(0, importPos);
    check(`template ${tpl}/main.js carries 2-line GAMEMAP + how --card ${exampleId} hint before first import`,
      head.includes('Engine choices and active modules: GAMEMAP.md') && head.includes(`npx threedog how --card ${exampleId}`),
      head);
  }

  // 4. GAMEMAP Engine choices summary across game, blank, 2d, and a custom legacy project; repeat generation stable.
  const tmp = mkdtempSync(join(tmpdir(), 'cap-index-'));
  try {
    const cases = [
      ['game', dir => copyTemplates(dir, { name: 'g-std' })],
      ['blank', dir => copyTemplates(dir, { name: 'g-blank', blank: true })],
      ['2d', dir => copyTemplates(dir, { name: 'g-2d', twoD: true })],
      ['legacy', dir => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'g-legacy', type: 'module', dependencies: { three: '0.187.0', threedog: '^4.0.0' } }));
        writeFileSync(join(dir, 'main.js'), "import * as THREE from 'three';\nimport { createEngine } from 'threedog';\nconst engine = createEngine({ picture: false });\n");
      }],
    ];
    for (const [label, setup] of cases) {
      const dir = join(tmp, label);
      setup(dir);
      const r1 = await gameMap(dir, {});
      const r2 = await gameMap(dir, {});
      check(`${label}: GAMEMAP includes ## Engine choices and is stable across repeated runs`,
        !r1.error && r1.content === r2.content && r1.content.includes('## Engine choices'),
        r1.error ?? 'mismatch');
      // Stale detection: mutating package/main changes the generated Engine choices section.
      if (label === 'legacy') {
        writeFileSync(join(dir, 'main.js'), "import { createEngine, world } from 'threedog';\nconst engine = createEngine({ picture: false });\nengine.use(world());\n");
        const r3 = await gameMap(dir, {});
        check('legacy: stale GAMEMAP detected when mounted module call changes', r3.content !== r1.content && r3.content.includes('world()'));
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 5. All module factories: optionKeys exactly equals metadata.modules[id].params keys, no threedog/metadata import leak.
  const mismatches = [];
  for (const c of cards.filter(x => x.kind === 'module')) {
    const paramKeys = Object.keys(metadata.modules[c.id].params ?? {});
    if (JSON.stringify(c.entry.optionKeys) !== JSON.stringify(paramKeys)) mismatches.push(c.id);
    if (c.install.includes('threedog/metadata')) mismatches.push(`${c.id}:metadata-leak`);
  }
  check('all module factories have exact optionKeys === params parity and clean package imports', !mismatches.length, mismatches.join(', '));
}
