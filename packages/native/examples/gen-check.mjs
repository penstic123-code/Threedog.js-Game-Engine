#!/usr/bin/env node
// engine.gen runs on the native host: virtual:threedog-gen resolves to picture/gen (with code hashes), a kind runs on the gen worker lane and gives the same output twice.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const r = spawnSync(process.execPath, ['bin/run.mjs', 'examples/gen-game', '--headless', '--frames', '3'], { cwd: root, encoding: 'utf8' });
const out = (r.stdout || '') + (r.stderr || '');
const m = /^gen-game kinds=(\S*) cell=(-?\d+),(-?\d+) points=(\d+) same=(\w+) bundled=(\w+) lane=(\S+)/m.exec(out);
if (r.status !== 0 || !m) { console.error(out); process.exit(1); }
const [, kinds, cx, cz, points, same, bundled, lane] = m;
if (kinds !== 'tiles' || cx !== '1' || cz !== '-2' || points !== '4' || same !== 'true' || bundled !== 'true') { console.error(`wrong gen result: ${m[0]}`); process.exit(1); }
console.log(`gen-check ok: ${m[0]}`);
