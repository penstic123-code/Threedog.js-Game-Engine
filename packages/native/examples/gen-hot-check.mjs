#!/usr/bin/env node
// Generator hot swap on the native host: a project helper and then a kind file are rewritten while the game runs (--dev); engine.hot swaps both, a cell is made again with the new code
// on the gen worker lane, and the kinds stay bundled.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const r = spawnSync(process.execPath, ['bin/run.mjs', 'examples/gen-hot-game', '--headless', '--dev', '--frames', '1'], { cwd: root, encoding: 'utf8', timeout: 120000 });
const out = (r.stdout || '') + (r.stderr || '');
const m = /^gen-hot-game points=(\S+) bundled=(\w+) lane=(\S+) swaps=(\w+)/m.exec(out);
if (r.status !== 0 || !m) { console.error(out); process.exit(1); }
const [, points, bundled, lane, swaps] = m;
if (points !== '4,6,7' || bundled !== 'true' || lane !== 'workers' || swaps !== 'yes') { console.error(`wrong hot swap result: ${m[0]}`); process.exit(1); }
console.log(`gen-hot-check ok: ${m[0]}`);
