#!/usr/bin/env node
// Maintainer script, not part of `npm test`: the worst-1% frame bench for docs/plans/done/2026-12-08-robustness-review.md #6 and #8, on REAL WebGPU
// (real-webgpu.mjs opens packages/engine/tests/spike-bench/ in system Chrome; one page per scenario).
//   node packages/tools/spike-bench.mjs [scenario...]    scenarios: cold prepared quality save1k save10k save50k save200k sky skyjump (default: all)
// Prints one JSON line per scenario (raw numbers) from the page; frame numbers are engine.dev.budget's own dt and cpuMs (see the page header).
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const all = ['cold', 'prepared', 'quality', 'save1k', 'save10k', 'save50k', 'save200k', 'sky', 'skyjump'];
const want = process.argv.slice(2).length ? process.argv.slice(2) : all;
const url = s => s.startsWith('save') ? `/tests/spike-bench/index.html?s=save&n=${{ '1k': 1000, '10k': 10000, '50k': 50000, '200k': 200000 }[s.slice(4)]}` : `/tests/spike-bench/index.html?s=${s}`;
const evalFile = join(mkdtempSync(join(tmpdir(), 'spike-bench-')), 'eval.js');
writeFileSync(evalFile, 'window.bench.run()');
// one scenario per run: the build is kept after the first (--no-build), so a scenario never inherits another's warm pipelines (a new page = a new device)
want.forEach((s, i) => {
  const r = spawnSync(process.execPath, [join(here, 'real-webgpu.mjs'), `--urls=${url(s)}`, `--eval=${evalFile}`, ...(i ? ['--no-build'] : [])], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = (r.stdout.match(/^\s*eval: (.*)$/m) || [])[1];
  console.log(`== ${s}  (exit ${r.status})`);
  console.log(line ?? r.stdout + r.stderr);
  console.log(r.stdout.split('\n').filter(l => /^(PASS|FAIL)|adapter=/.test(l.trim())).join('\n'));
});
