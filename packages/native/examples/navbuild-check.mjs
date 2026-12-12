#!/usr/bin/env node
// The navbuild worker lane on the native host: a body size that first appears at run time, and a full obstacle pool growing, are cut in a worker_threads worker,
// so the main thread only imports the bytes. examples/nav-game runs once with workers and once with none (NAV_THREADS=0); held here:
//  - the lane really has a worker (else the gap below would measure the main-thread fallback and pass for the wrong reason)
//  - the longest main-thread gap stays under MAX_GAP_MS and is well below the same cut done on the main thread
//  - the worker's mesh gives the path a main-thread cut gives; the grown pool holds every obstacle and the plug closes the gap
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// What the main thread still pays with a worker is importing the finished mesh (about 20-30 ms for this level) and, after a growth, adding the obstacles again; a cut on it is 400-1000 ms.
const MAX_GAP_MS = 60, MIN_RATIO = 4;
let failed = false;
const check = (ok, what, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) { failed = true; if (detail) console.log(detail); } };

function run(threads) {
  const r = spawnSync(process.execPath, ['bin/run.mjs', 'examples/nav-game', '--headless', '--frames', '0'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...(threads === undefined ? {} : { NAV_THREADS: String(threads) }) } });
  const out = (r.stdout || '') + (r.stderr || ''), m = /^nav-game (\{.*\})$/m.exec(out);
  if (r.status !== 0 || !m) { console.error(out); process.exit(1); }
  return JSON.parse(m[1]);
}
const w = run(), z = run(0), J = JSON.stringify({ w, z });
console.log(`navbuild: new size gap ${w.size.gapMs} ms (worker) vs ${z.size.gapMs} ms (main thread); pool doubling gap ${w.grow.gapMs} ms vs ${z.grow.gapMs} ms; path in ${w.size.frames} frames; workers ${w.workers}`);

check(w.workers >= 1, 'the navbuild lane has a worker thread on native', J);
check(z.workers === 0, 'with threads off the lane has none (the control run cuts on the main thread)', J);
check(w.size.gapMs <= MAX_GAP_MS && w.size.gapMs * MIN_RATIO <= z.size.gapMs, `a size first asked for at run time: main-thread gap <= ${MAX_GAP_MS} ms and at most 1/${MIN_RATIO} of the main-thread cut`, J);
check(w.size.syncBefore === 'notReady' && w.syncAfter === 'ok' && w.size.status === 'ok' && w.size.frames > 1, 'the mesh is pending first (sync findPath says notReady), the path comes some frames later', J);
check(w.size.path === z.size.path && z.size.status === 'ok' && JSON.parse(w.size.path).some(p => p[0] < -5), 'the worker\'s mesh gives the same path as a main-thread cut, through the narrow gap', J);
check(w.lateBuilds === 1 && w.meshesAtLoad === 1, 'a size built at run time is one late build', J);
check(w.grow.cap0 === 1024 && w.grow.cap >= 2048 && w.grow.obstacles === 1204 && w.grow.versionMoved, 'the pool doubled past 1024 colliders and holds all of them (1200 posts, the plug, the three wall pieces)', J);
check(w.grow.plugged === 'noPath' && z.grow.plugged === 'noPath', 'the plug added after the growth closes the gap, with and without a worker', J);
check(w.grow.gapMs <= MAX_GAP_MS && w.grow.gapMs * MIN_RATIO <= z.grow.gapMs, `the frame that overflows the pool: main-thread gap <= ${MAX_GAP_MS} ms and at most 1/${MIN_RATIO} of the main-thread cut`, J);
process.exit(failed ? 1 : 0);
