#!/usr/bin/env node
// pack.mjs follows `new URL('./x.js', import.meta.url)` like an import: pack examples/pack-worker-game (whose main.js only names its worker that way)
// and check that the worker script and the file it imports are in app/. Also pack examples/nav-game (the engine's nav module starts its navbuild worker the same way)
// and check buildWorker.js is in app/. Node only, no GPU.
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), out = join(root, 'out/pack-worker-check');
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

// Pack `game` and list the file names under app/
function packed(game, what) {
  const dir = join(out, game);
  const p = spawnSync(process.execPath, [join(root, 'tools/pack.mjs'), join(root, `examples/${game}/main.js`), '--out', dir, '--no-prewarm'], { encoding: 'utf8' });
  check(p.status === 0, `${what}: pack succeeded${p.status === 0 ? '' : `\n${p.stdout}\n${p.stderr}`}`);
  const found = new Set();
  if (p.status === 0) (function walk(d) { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(join(d, e.name)) : found.add(e.name); })(join(dir, 'app'));
  return found;
}
let found = packed('pack-worker-game', 'worker game');
check(found.has('worker.js'), 'worker script named by new URL(...) is in app/');
check(found.has('workerDep.js'), 'the worker script\'s own import is in app/');
found = packed('nav-game', 'nav game');
check(found.has('buildWorker.js'), 'the navmesh build worker (modules/nav/buildWorker.js) is in app/');
rmSync(out, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
