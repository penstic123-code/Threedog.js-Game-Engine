// Regression guard for packages/tools/apidoc.mjs --check:
// Verifies in an isolated temporary monorepo copy that drifting ONLY the generated table in
// packages/engine/docs/AI.md or packages/tools/templates/game/AGENTS.md makes --check fail
// naming the stale file, and restoring the file makes --check pass again.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../paths.mjs';
import { TABLES_BEGIN, TABLES_END, TABLE_BEGIN, TABLE_END } from '../apidoc/tables.mjs';

export const name = 'apidoc-check-guard: --check detects drift in AI.md and templates/game/AGENTS.md';
export const serial = true;

function linkDir(src, dst) {
  if (!existsSync(src)) return;
  symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
}

function makeIsolatedRepo() {
  const tmp = mkdtempSync(join(tmpdir(), 'td-apidoc-guard-'));
  cpSync(join(ROOT, 'package.json'), join(tmp, 'package.json'));
  linkDir(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));

  const pkgs = join(tmp, 'packages');
  mkdirSync(pkgs, { recursive: true });
  for (const addon of ['kits', 'post-effects', 'shaders', 'flora', 'arch', 'vfx', 'characters-ext', 'synth', 'terrain-noise']) {
    linkDir(join(ROOT, 'packages', addon), join(pkgs, addon));
  }

  // Copy tools as real files so project.mjs realpathSync resolves MONO to tmp.
  cpSync(join(ROOT, 'packages', 'tools'), join(pkgs, 'tools'), {
    recursive: true,
    filter: p => !p.includes('node_modules'),
  });

  // Copy engine metadata/docs and link code/types directories.
  const engSrc = join(ROOT, 'packages', 'engine');
  const engDst = join(pkgs, 'engine');
  mkdirSync(engDst, { recursive: true });
  for (const f of ['package.json', 'index.d.ts', 'index.js', 'core-entry.js', 'README.md', 'llms.txt']) {
    if (existsSync(join(engSrc, f))) cpSync(join(engSrc, f), join(engDst, f));
  }
  for (const d of ['core', 'modules', 'render', 'ui', 'types']) {
    linkDir(join(engSrc, d), join(engDst, d));
  }
  cpSync(join(engSrc, 'docs'), join(engDst, 'docs'), { recursive: true });
  return tmp;
}

function driftBetween(text, begin, end, marker) {
  const a = text.indexOf(begin), b = text.indexOf(end);
  if (a < 0 || b <= a) throw new Error(`Missing markers ${begin} .. ${end}`);
  return text.slice(0, b) + `\n| ${marker} | \`drifted\` | — |\n` + text.slice(b);
}

export async function run({ check }) {
  const tmp = makeIsolatedRepo();
  const runCheck = () => spawnSync(process.execPath, [join(tmp, 'packages', 'tools', 'apidoc.mjs'), '--check'], {
    cwd: tmp,
    encoding: 'utf8',
    shell: false,
    timeout: 60000,
  });
  try {
    const clean = runCheck();
    const cleanOut = (clean.stdout || '') + (clean.stderr || '');
    check('isolated copy passes apidoc --check before drift', clean.status === 0, cleanOut.slice(0, 400));

    const commands = join(tmp, 'packages', 'engine', 'docs', 'COMMANDS.md');
    const commandText = readFileSync(commands, 'utf8');
    writeFileSync(commands, commandText.replace(/(<!-- rows written by .*-->)/, '$1\nchanged').replace(/\r?\n/g, '\r\n'));
    const stale = runCheck();
    check('CRLF command table drift is detected', stale.status === 1 && (stale.stdout + stale.stderr).includes('COMMANDS.md'));
    writeFileSync(commands, commandText.replace('<!-- end of generated rows -->', ''));
    const missing = runCheck();
    check('missing command table markers cannot pass', missing.status !== 0 && missing.stderr.includes('markers'));
    writeFileSync(commands, commandText);

    // 1) Drift only packages/engine/docs/AI.md generated table (non-llms marker row)
    const aiPath = join(tmp, 'packages', 'engine', 'docs', 'AI.md');
    const aiOrig = readFileSync(aiPath, 'utf8');
    writeFileSync(aiPath, driftBetween(aiOrig, TABLES_BEGIN, TABLES_END, 'Drifted AI row'));
    const aiBad = runCheck();
    const aiOut = (aiBad.stdout || '') + (aiBad.stderr || '');
    check('apidoc --check fails and names AI.md when AI.md generated table drifts',
      aiBad.status !== 0 && /AI\.md/.test(aiOut),
      `status=${aiBad.status} out=${aiOut.slice(0, 400)}`);
    writeFileSync(aiPath, aiOrig);
    const aiFixed = runCheck();
    check('apidoc --check passes after restoring AI.md', aiFixed.status === 0, (aiFixed.stdout + aiFixed.stderr).slice(0, 300));

    // 2) Drift only packages/tools/templates/game/AGENTS.md generated table
    const tplPath = join(tmp, 'packages', 'tools', 'templates', 'game', 'AGENTS.md');
    const tplOrig = readFileSync(tplPath, 'utf8');
    writeFileSync(tplPath, driftBetween(tplOrig, TABLE_BEGIN, TABLE_END, 'Drifted template row'));
    const tplBad = runCheck();
    const tplOut = (tplBad.stdout || '') + (tplBad.stderr || '');
    check('apidoc --check fails and names templates/game/AGENTS.md when template table drifts',
      tplBad.status !== 0 && /templates[\\/]game[\\/]AGENTS\.md/.test(tplOut),
      `status=${tplBad.status} out=${tplOut.slice(0, 400)}`);
    writeFileSync(tplPath, tplOrig);
    const tplFixed = runCheck();
    check('apidoc --check passes after restoring templates/game/AGENTS.md', tplFixed.status === 0, (tplFixed.stdout + tplFixed.stderr).slice(0, 300));
    const write = (...options) => spawnSync(process.execPath, [...options, join(tmp, 'packages/tools/apidoc.mjs')], {
      cwd: tmp, encoding: 'utf8', timeout: 60000,
    });
    const readme = join(tmp, 'packages/engine/README.md'), original = readFileSync(readme);
    const aiDrift = driftBetween(aiOrig, TABLES_BEGIN, TABLES_END, 'Pending update');
    writeFileSync(aiPath, aiDrift);
    writeFileSync(readme, 'Missing headings');
    const invalid = write();
    check('README validation precedes publication', invalid.status === 1 && invalid.stderr.includes('Start here')
      && readFileSync(aiPath, 'utf8') === aiDrift, invalid.stderr);
    writeFileSync(readme, original);

    const dir = join(tmp, 'packages/engine/docs/api'), manual = join(dir, 'notes.md');
    writeFileSync(manual, 'hand-written');
    const conflict = write();
    check('an unowned page stops all writes', conflict.status === 1 && conflict.stderr.includes('notes.md')
      && readFileSync(manual, 'utf8') === 'hand-written' && readFileSync(aiPath, 'utf8') === aiDrift, conflict.stderr);
    rmSync(manual);
    const tplDrift = driftBetween(tplOrig, TABLE_BEGIN, TABLE_END, 'Pending template update');
    writeFileSync(tplPath, tplDrift);
    const hook = join(tmp, 'fail-publish.cjs');
    writeFileSync(hook, `
      const fs = require('node:fs'), rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(tplPath)}) throw Error('injected template failure');
        return rename(from, to);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const failed = write('--require', hook);
    check('publication failure restores the earlier AI table', failed.status === 1 && failed.stderr.includes('injected template failure')
      && readFileSync(aiPath, 'utf8') === aiDrift && readFileSync(tplPath, 'utf8') === tplDrift, failed.stderr);
    const obsolete = join(dir, 'removed.md');
    writeFileSync(obsolete, '<!-- Generated by apidoc.mjs: removed.md -->\n');
    const repaired = write();
    check('the complete run repairs both tables and removes owned stale output', repaired.status === 0 && !existsSync(obsolete)
      && readFileSync(aiPath, 'utf8') === aiOrig && readFileSync(tplPath, 'utf8') === tplOrig && runCheck().status === 0, repaired.stderr);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
