// A recipe example the docs mark as copyable passes the engine's own `threedog check` in a project made by `threedog init` (no browser).
// Why: an AI copies a recipe as it is. The first-run report found a recipe example (`world.add(…, { initial: true })`) that `check` then rejected, and
// recipe-blocks.mjs only parses the blocks, it never runs the game rules (R33 …) or the content check on them.
// The mark: the line `<!-- copy -->` (or `<!-- copy <group> -->`) right above a ```js block; blocks of one group are one project (two sets on one page: two groups). The block's first line names its file (`// content/props.js: …`, `// game/pier.js`);
// a block with no such line is written to game/doc-<n>.js. The fences stay ```js, so every other reader of the recipes (R13, how, the doc-run specs) treats them as before.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ROOT, TOOLS, ENGINE } from '../paths.mjs';

export const name = 'recipe copy check: the blocks marked <!-- copy --> pass threedog check in a fresh threedog init project';

/** The blocks marked `<!-- copy -->` / `<!-- copy group -->` of a markdown text: [{ line, group, code }] */
export function copyBlocks(text) {
  const L = text.split('\n'), out = [];
  for (let i = 0; i < L.length - 1; i++) {
    const mark = /^<!-- copy(?: (\w+))? -->$/.exec(L[i].trim());
    if (!mark || !/^```js\s*$/.test(L[i + 1])) continue;
    const end = L.findIndex((l, k) => k > i + 1 && /^```\s*$/.test(l));
    out.push({ line: i + 3, group: mark[1] ?? '', code: L.slice(i + 2, end).join('\n') });
  }
  return out;
}

/** Where a block goes and what is written: the file its first line names, else game/doc-<n>.js */
export function fileOf(block, n) {
  const file = /^\/\/\s*([\w./-]+\.js)\b/.exec(block.code)?.[1] ?? `game/doc-${n}.js`;
  return { file, text: `${block.code}\n` };
}

export async function run({ check }) {
  const dir = join(ENGINE, 'docs', 'recipes'), pages = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
    const groups = new Map();
    for (const b of copyBlocks(readFileSync(join(dir, f), 'utf8'))) groups.set(b.group, [...(groups.get(b.group) ?? []), b]);
    for (const [g, blocks] of groups) pages.push({ f: g ? `${f} (${g})` : f, blocks });
  }
  // a game/ block is a system that main.js must call: the page has to show the call, or a copy is never run
  const unwired = pages.flatMap(({ f, blocks }) => blocks.filter(b => /^\/\/ game\//.test(b.code)).map(b => /export function (\w+)/.exec(b.code)?.[1] ?? '?')
    .filter(fn => !new RegExp(`(?<!function )${fn}\\(engine\\)`).test(readFileSync(join(dir, f.split(' ')[0]), 'utf8'))).map(fn => `${f}: ${fn}`));
  check('every game/ block exports a function and its page shows the main.js call `name(engine)`', !unwired.length, unwired.join(', '));
  check('some recipe blocks are marked <!-- copy -->', pages.length > 0, String(pages.length));
  // a canary: the marker reader finds a marked block and not an unmarked one, and the check below does reject a bad one
  check('the marker reader finds only the marked block',
    copyBlocks('<!-- copy -->\n```js\nlet a;\n```\n```js\nlet b;\n```\n<!-- copy g -->\n```js\nlet c;\n```').map(b => `${b.group}:${b.code}`).join() === ':let a;,g:let c;');

  const home = mkdtempSync(join(tmpdir(), 'threedog-home-'));   // init registers the game in the hub list under THREEDOG_HOME
  const cli = (cwd, ...args) => spawnSync(process.execPath, [join(TOOLS, 'bin', 'threedog.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, THREEDOG_HOME: home } });
  const made = [];
  try {
    // canaries: blocks that must fail, so a pass above means something (the R33 error of the first-run report; a pickup naming an item only code defines)
    const canaries = [
      { f: 'canary initial', want: /initial: true/, blocks: [{ line: 1, code: "// game/bad.js\nexport function f(engine) { engine.world.add({ id: 'x', kind: 'x' }, { initial: true }); }" }] },
      { f: 'canary bare engine', want: /engine/, blocks: [{ line: 1, code: "// game/bare.js\nengine.vars.set('a', 1);" }] },
      { f: 'canary code-only item', want: /content\/items\.js/, blocks: [{ line: 1, code: "// game/lamp.js\nexport function f(engine) { engine.inventory.define('lamp', { name: 'Lamp' }); }" },
        { line: 2, code: "// content/pickups.js\nexport default [{ id: 'lamp-1', item: 'lamp', x: 0, z: 3 }];" }, { line: 3, code: "// content/index.js\nimport pickups from './pickups.js';\nexport default { pickups };" }] },
    ];
    const projects = [...pages.map(p => ({ ...p, want: null })), ...canaries];
    for (const p of projects) {
      const game = mkdtempSync(join(tmpdir(), 'threedog-copy-')); made.push(game);
      const init = cli(game, 'init', '.');
      check(`${p.f}: init makes the project`, init.status === 0, init.stderr.slice(-300));
      symlinkSync(join(ROOT, 'node_modules'), join(game, 'node_modules'), 'junction');   // the engine and three the way an npm install would link them
      p.blocks.forEach((b, i) => { const { file, text } = fileOf(b, i + 1); mkdirSync(dirname(join(game, file)), { recursive: true }); writeFileSync(join(game, file), text); });
      const r = cli(game, 'check'), out = r.stdout + r.stderr, bad = out.split('\n').filter(l => l.includes('✗'));
      if (p.want) check(`[guard] ${p.f}: check rejects it and says how to fix it`, r.status !== 0 && p.want.test(out), out.slice(-300));
      else check(`${p.f}: check finds no ✗ in the project with its marked blocks`, r.status === 0 && !bad.length, bad.slice(0, 6).join(' | ') || out.slice(-300));
    }
  } finally {
    for (const d of [...made, home]) { try { rmdirSync(join(d, 'node_modules')); } catch {} rmSync(d, { recursive: true, force: true }); }
  }
}
