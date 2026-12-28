#!/usr/bin/env node
// Packaging of node-web-audio-api: pack examples/audio-pack-game, then
//   - only this platform's .node is in the package (the npm package carries 7 per-platform binaries, 46 MB; pack.mjs keeps the one that matches),
//   - THIRD-PARTY-LICENSES.txt carries the Rust dependency list with the MPL-2.0 text and the symphonia source address,
//   - the packed exe (no Node on the PATH needed) loads that .node from the package folder and plays a tone (none sink).
// Needs build/ (pack takes the addon dlls from there); run from a checkout that has built the addon.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempProject } from './fixtures/tempProject.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(tempProject('3dog-pack-audio-'), 'dist');
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

const p = spawnSync(process.execPath, [join(root, 'tools/pack.mjs'), join(root, 'examples/audio-pack-game/main.js'), '--out', out, '--no-prewarm', '--console'], { encoding: 'utf8' });
check(p.status === 0, `pack succeeded${p.status === 0 ? '' : `\n${p.stdout}\n${p.stderr}`}`);
if (p.status === 0) {
  const dir = (function find(d) { for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) { if (e.name === 'node-web-audio-api') return f; const r = find(f); if (r) return r; } } return null; })(join(out, 'app'));
  const nodes = dir ? readdirSync(dir).filter(f => f.endsWith('.node')) : [];
  check(nodes.length === 1 && nodes[0].includes(`${process.platform}-${process.arch}`), `one .node in the package: ${nodes.join(', ') || '(none)'}`);
  const lic = readFileSync(join(out, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
  check(/symphonia-core 0\.\d+\.\d+\s+\[Mozilla Public License 2\.0\]/.test(lic) && lic.includes('Mozilla Public License Version 2.0') && lic.includes('https://github.com/pdeljanov/Symphonia'),
    'THIRD-PARTY-LICENSES.txt has symphonia, the MPL-2.0 text and the source address');
  const exe = readdirSync(out).find(f => f.endsWith('.exe'));
  const r = spawnSync(join(out, exe), [], { cwd: out, encoding: 'utf8', timeout: 60000 });
  check(r.status === 0 && /rms 0\.\d+/.test(r.stdout), `packed exe plays and exits by itself: status ${r.status}, ${r.stdout.trim()}${r.stderr ? ` ${r.stderr.trim().slice(0, 300)}` : ''}`);
}
process.exit(failed ? 1 : 0);
