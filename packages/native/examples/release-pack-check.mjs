#!/usr/bin/env node
// A release pack (the default: GUI subsystem, prewarm run) of examples/cube-game:
//   - pack exits 0, which now includes the prewarm run of the packed exe (a file the import trace missed fails it: pack.mjs stops on a failed prewarm),
//   - the prewarm filled the addon's shader-cache next to the packed build,
//   - the exe's PE subsystem is WINDOWS_GUI (2),
//   - the packed exe runs headless by itself and its output lands in launcher.log (no console on a GUI exe).
// Needs build/ (pack takes the addon dlls from there).
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = tempProject('3dog-pack-release-'), out = join(work, 'dist');
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

const p = spawnSync(process.execPath, [join(root, 'tools/pack.mjs'), join(root, 'examples/cube-game/main.js'), '--out', out], { encoding: 'utf8', maxBuffer: 1 << 26 });
check(p.status === 0, `release pack (with prewarm) succeeded${p.status === 0 ? '' : `\n${(p.stderr || '').split('\n').filter(l => !l.startsWith('  ! ')).join('\n').slice(0, 2000)}`}`);
if (p.status === 0) {
  const cacheDir = (function find(d) { for (const e of readdirSync(d, { withFileTypes: true })) { if (!e.isDirectory()) continue; const f = join(d, e.name); if (e.name === 'shader-cache') return f; const r = find(f); if (r) return r; } return null; })(join(out, 'app'));
  const cached = cacheDir ? readdirSync(cacheDir).length : 0;
  check(cached > 0, `prewarm filled the shader cache: ${cached} shader(s)`);
  const exe = join(out, readdirSync(out).find(f => f.endsWith('.exe')));
  // Subsystem field: PE header offset (at 0x3c) + 4 (signature) + 20 (file header) + 68 into the optional header (same in PE32 and PE32+)
  const fd = openSync(exe, 'r'), peAt = Buffer.alloc(4), b = Buffer.alloc(2);
  readSync(fd, peAt, 0, 4, 0x3c);
  readSync(fd, b, 0, 2, peAt.readUInt32LE(0) + 24 + 68);
  closeSync(fd);
  check(b.readUInt16LE(0) === 2, `PE subsystem is WINDOWS_GUI (2): ${b.readUInt16LE(0)}`);
  const r = spawnSync(exe, ['--headless', '--frames', '30', '--save-dir', join(work, 'saves')], { cwd: out, encoding: 'utf8', timeout: 120000 });
  const log = existsSync(join(out, 'launcher.log')) ? readFileSync(join(out, 'launcher.log'), 'utf8') : '';
  check(r.status === 0 && /final pos=/.test(log), `packed exe runs and writes launcher.log: status ${r.status}, log ${JSON.stringify(log.trim().split('\n').pop()?.slice(0, 200) ?? '')}`);
}
process.exit(failed ? 1 : 0);
