#!/usr/bin/env node
// The release path of an ordinary engine game, end to end: examples/pack-roundtrip-game imports `threedog`, the exported subpath threedog/grid and its generator kinds
// (virtual:threedog-gen) via the Native entry.
//   - release pack (GUI subsystem, prewarm run) twice into the same dist folder inside the game: the second pack must not take the first one's output as assets,
//     and no dev tooling ships (the dev server, the type checker, the browser driver: tools/pack.mjs DEV_ONLY),
//   - the packed folder is copied outside the repo (nothing can resolve from the checkout) and launched headless with --save, then again with --load,
//   - the save is on disk in --save-dir and the second launch reads back what the first one saved, on the native renderer (the adapter is named),
//   - the generator kind ran on the gen worker: the hook built virtual:threedog-gen from the packed game folder, on the main thread and in the worker.
// Needs build/ (pack takes the addon dlls from there).
import { spawnSync } from 'node:child_process';
import { cpSync, writeFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), source = join(root, 'examples/pack-roundtrip-game');
const away = mkdtempSync(join(tmpdir(), 'threedog-pack-roundtrip-'));
const game = join(away, 'source'), dist = join(game, 'dist/release');
cpSync(source, game, { recursive: true, filter: path => path !== join(source, 'dist') });
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
function tail(text = '') {
  const log = text.split('\n').filter(l => !l.startsWith('  ! ') && !/signed by NVIDIA/.test(l)).join('\n');
  return log.length > 2400 ? log.slice(0, 1200) + ' … ' + log.slice(-1200) : log;
}

function roundtrip() {
  const light = join(game, 'light');
  cpSync(join(root, '../engine/public/fixtures/lightmap/quads'), light, { recursive: true });
  const scratch = ['p0_0_0_b.local.static.ktx2', 'p0_0_0.sig', 'uv1/01234567_12345678_' + '0'.repeat(64) + '.bin'];
  for (const file of [...scratch, 'custom.ktx2', 'uv1/custom.bin']) writeFileSync(join(light, file), 'fixture');
  for (const n of [1, 2]) {
    const p = spawnSync(process.execPath, [join(root, 'tools/pack.mjs'), join(game, 'main.js'), '--out', dist], { encoding: 'utf8', maxBuffer: 1 << 26 });
    check(p.status === 0, `release pack ${n} into <game>/dist/release${p.status === 0 ? '' : `\n${tail(p.stderr || p.stdout)}`}`);
    if (p.status !== 0) return;
  }
  const shipped = join(dist, 'app', dirname(readFileSync(join(dist, 'app/entry.txt'), 'utf8')), 'light');
  check(scratch.every(file => !existsSync(join(shipped, file))) &&
    ['manifest.json', 'p0_0_0.local.static.ktx2', 'custom.ktx2', 'uv1/custom.bin'].every(file => existsSync(join(shipped, file))),
    'lightmap: only live bake outputs ship alongside custom files');
  const exes = (function walk(d) { return readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.exe') ? [e.name] : []); })(join(dist, 'app'));
  check(!exes.length, `the second pack did not ship the first one's output: ${exes.length} exe(s) under app/`);
  const devTools = ['vite', 'typescript', 'playwright'].filter(p => existsSync(join(dist, 'app/node_modules', p)));
  check(!devTools.length, `no dev tooling shipped${devTools.length ? `: ${devTools.join(', ')} under app/node_modules` : ''}`);

  cpSync(dist, join(away, 'game'), { recursive: true });
  const exe = join(away, 'game', readdirSync(dist).find(f => f.endsWith('.exe'))), saves = join(away, 'saves');
  rmSync(game, { recursive: true }); // only the extracted copy remains
  const launchOnce = mode => {
    const r = spawnSync(exe, ['--headless', '--no-rt', '--frames', '3', mode, '--save-dir', saves], { windowsHide: true, cwd: away, encoding: 'utf8', timeout: 180000 });
    const log = existsSync(join(away, 'game/launcher.log')) ? readFileSync(join(away, 'game/launcher.log'), 'utf8') : '';
    const line = log.match(/^roundtrip (\{.*\})$/m);
    check(r.status === 0 && !!line, `packed exe ${mode} outside the repo: status ${r.status}${line ? `, ${line[1]}` : `\n${tail(log)}`}`);
    return line ? JSON.parse(line[1]) : null;
  };
  const saved = launchOnce('--save');
  check(existsSync(join(saves, 'roundtrip.json')), `the save is on disk: ${join(saves, 'roundtrip.json')}`);
  const photo = join(saves, 'photo.png');
  check(existsSync(photo) && readFileSync(photo).readUInt32BE() === 0x89504e47, 'the shipped worker wrote the requested gameplay PNG');
  const loaded = launchOnce('--load');
  check(!!saved && !!loaded && saved.level === 7 && saved.height === 1.5 && loaded.level === saved.level && loaded.height === saved.height && loaded.slots.includes('roundtrip'),
    `the second launch loaded what the first saved: ${JSON.stringify(saved)} -> ${JSON.stringify(loaded)}`);
  check(typeof loaded?.adapter === 'string' && loaded.adapter.length > 0, `native renderer: ${loaded?.adapter}`);
  check(loaded?.gen?.points === 3 && loaded.gen.lane === 'workers' && loaded.gen.workers === 1, `generator kind from virtual:threedog-gen on the gen worker: ${JSON.stringify(loaded?.gen)}`);
}
try { roundtrip(); } finally {
  rmSync(away, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
