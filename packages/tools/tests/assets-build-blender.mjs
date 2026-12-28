// Unit tests for `threedog assets build-blender` (dev-only external CLI wrapper, GPL-2.0-or-later isolated):
// missing-binary message and --allow-missing, empty/missing art/blender/, cold build -> warm SHA-256 skip ->
// source edit rebuild -> failed build preserving prior valid GLB, --dry, --force, and runtime/GPL isolation.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  runBuildBlender,
  findBlenderBin,
  blenderSourceHash,
  buildBlenderCommand,
  BLENDER_INSTALL_HINT,
} from '../assets-build-blender.mjs';
import { isValidGlbFile } from '../assets-build-sculta.mjs';
import { ENGINE, ROOT, TOOLS } from '../paths.mjs';

export const name = 'assets build-blender: missing hint, SHA-256 incremental cache, atomic failure safety, runtime isolation';

function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }

function scanBlenderRuntimeIsolation(dir, hits = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'out', '.threedog', 'docs', 'tests', 'examples', 'tools'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) scanBlenderRuntimeIsolation(full, hits);
    else if (entry.name === 'package.json') {
      const pkg = JSON.parse(readFileSync(full, 'utf8'));
      const depNames = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
      if (depNames.some(d => /blender|sculta|ffmpeg/i.test(d))) hits.push(full);
    } else if (/\.(m?js|cjs|ts)$/i.test(entry.name)) {
      const text = readFileSync(full, 'utf8');
      if (/assets-build-blender|THREEDOG_BLENDER_BIN|\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\([^)]*blender/i.test(text)) hits.push(full);
    }
  }
  return hits;
}

export async function run({ check }) {
  const tmp = mkdtempSync(join(tmpdir(), 'threedog-blender-test-'));
  try {
    // 1. Missing or empty art/blender/ always exits 0 without requiring Blender installed
    check('missing art/blender/ exits 0', await runBuildBlender(tmp, {}) === 0);
    mkdirSync(join(tmp, 'art/blender'), { recursive: true });
    check('empty art/blender/ exits 0', await runBuildBlender(tmp, {}) === 0);

    // 2. Write a sample .blend source and test missing binary handling
    const blendFile = join(tmp, 'art/blender/tavern.blend');
    writeFileSync(blendFile, 'BLENDER-v306-MOCK-V1\n', 'utf8');
    const missingBin = join(tmp, 'no-such-blender.exe');
    const missing = findBlenderBin({ 'blender-bin': missingBin });
    check('explicit missing binary is reported as missing', missing?.missing === true);
    check(
      'install hint names GPL isolation, download/install options, and THREEDOG_BLENDER_BIN',
      /GPL/i.test(BLENDER_INSTALL_HINT)
      && /blender\.org/i.test(BLENDER_INSTALL_HINT)
      && /THREEDOG_BLENDER_BIN/.test(BLENDER_INSTALL_HINT)
      && /--allow-missing/.test(BLENDER_INSTALL_HINT)
    );
    check('missing explicit binary exits 1 by default', await runBuildBlender(tmp, { 'blender-bin': missingBin }) === 1);
    check('missing explicit binary exits 0 with --allow-missing', await runBuildBlender(tmp, { 'blender-bin': missingBin, 'allow-missing': true }) === 0);

    // 3. Command builder check (native binary vs .mjs mock script)
    const nativeCmd = buildBlenderCommand('blender', blendFile, join(tmp, 'out.glb'));
    check(
      'buildBlenderCommand builds headless --background --python-expr invocation',
      nativeCmd.cmd === 'blender'
      && nativeCmd.args.includes('--background')
      && nativeCmd.args.includes(blendFile)
      && nativeCmd.args.includes('--python-expr')
      && nativeCmd.args.includes('--')
      && nativeCmd.args[nativeCmd.args.length - 1] === join(tmp, 'out.glb')
    );

    // 4. Mock Blender CLI script (supports --version and --background <file> --python-expr ... -- <out>)
    const countFile = join(tmp, 'calls.txt');
    const mockBin = join(tmp, 'mock-blender.mjs');
    writeFileSync(mockBin, `
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Blender 4.2.0-mock'); process.exit(0); }
const bgIdx = args.indexOf('--background');
const sepIdx = args.indexOf('--');
if (bgIdx >= 0 && sepIdx >= 0 && args[sepIdx + 1]) {
  const src = readFileSync(args[bgIdx + 1], 'utf8');
  const out = args[sepIdx + 1];
  appendFileSync(${JSON.stringify(countFile)}, 'call\\n');
  if (src.includes('FAIL_NOW')) { console.error('python export error: FAIL_NOW'); process.exit(2); }
  const json=JSON.stringify({asset:{version:'2.0',generator:src}});
  const chunk=Buffer.from(json.padEnd(Math.ceil(Buffer.byteLength(json)/4)*4 - Buffer.byteLength(json) + json.length));
  const b=Buffer.alloc(20+chunk.length);
  b.writeUInt32LE(0x46546c67);b.writeUInt32LE(2,4);b.writeUInt32LE(b.length,8);
  b.writeUInt32LE(chunk.length,12);b.writeUInt32LE(0x4e4f534a,16);
  chunk.copy(b,20);
  writeFileSync(out, src.includes('TRUNCATED') ? b.subarray(0,20) : b);
  process.exit(0);
}
process.exit(1);
`, 'utf8');
    const callCount = () => existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;

    // --dry writes nothing and does not invoke Blender export
    check('--dry exits 0 without writing GLB', await runBuildBlender(tmp, { 'blender-bin': mockBin, dry: true }) === 0 && !existsSync(join(tmp, 'art/models/tavern.glb')) && callCount() === 0);

    // Cold build
    const outGlb = join(tmp, 'art/models/tavern.glb');
    check('cold build exits 0 and writes valid GLB', await runBuildBlender(tmp, { 'blender-bin': mockBin }) === 0 && isValidGlbFile(outGlb) && callCount() === 1);
    const hash1 = sha(readFileSync(outGlb));

    // Warm incremental skip (unchanged source + version)
    check('warm build skips unchanged .blend (0 extra calls)', await runBuildBlender(tmp, { 'blender-bin': mockBin }) === 0 && callCount() === 1);

    // Pure hash sensitivity check
    check(
      'blenderSourceHash changes with source, version, or export params',
      blenderSourceHash('a', '4.2', 'expr1') !== blenderSourceHash('b', '4.2', 'expr1')
      && blenderSourceHash('a', '4.2', 'expr1') !== blenderSourceHash('a', '4.3', 'expr1')
      && blenderSourceHash('a', '4.2', 'expr1') !== blenderSourceHash('a', '4.2', 'expr2')
    );

    // Source edit triggers rebuild
    writeFileSync(blendFile, 'BLENDER-v306-MOCK-V2-EDITED\n', 'utf8');
    check('edited .blend triggers rebuild with new GLB bytes', await runBuildBlender(tmp, { 'blender-bin': mockBin }) === 0 && callCount() === 2 && sha(readFileSync(outGlb)) !== hash1);
    const hash2 = sha(readFileSync(outGlb));

    // Failed build preserves prior valid GLB byte-for-byte and leaves no temp file
    writeFileSync(blendFile, 'FAIL_NOW\n', 'utf8');
    const failCode = await runBuildBlender(tmp, { 'blender-bin': mockBin });
    const leftovers = readdirSync(join(tmp, 'art/models')).filter(f => f.includes('.tmp-'));
    check('failed build exits 1, preserves prior valid GLB, and leaves no temp files', failCode === 1 && sha(readFileSync(outGlb)) === hash2 && leftovers.length === 0, JSON.stringify({ failCode, leftovers }));

    // --force rebuilds even when cache matches (after restoring valid source)
    writeFileSync(blendFile, 'BLENDER-v306-MOCK-V2-EDITED\n', 'utf8');
    const beforeForce = callCount();
    check('--force rebuilds even unchanged source', await runBuildBlender(tmp, { 'blender-bin': mockBin, force: true }) === 0 && callCount() === beforeForce + 1);

    // 4b. End-to-end CLI routing via bin/threedog.mjs (help, build-blender execution, conflicting option rejection)
    const cliBin = join(TOOLS, 'bin/threedog.mjs');
    const helpRes = spawnSync(process.execPath, [cliBin, 'assets', '--help'], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets --help documents build-blender and --blender-bin', helpRes.status === 0 && /build-blender/.test(helpRes.stdout) && /--blender-bin/.test(helpRes.stdout));
    const cliRun = spawnSync(process.execPath, [cliBin, 'assets', 'build-blender', '--blender-bin', mockBin], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets build-blender routes through CLI and exits 0', cliRun.status === 0 && /art\/blender|Blender build:/.test(cliRun.stdout), (cliRun.stdout + cliRun.stderr).slice(0, 200));
    const cliConflict = spawnSync(process.execPath, [cliBin, 'assets', 'build-blender', '--json'], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets build-blender rejects incompatible --json flag', cliConflict.status === 1 && /build-blender/.test(cliConflict.stderr));

    // 5. Runtime / GPL isolation guard: neither packages/engine nor packages/native may depend on or invoke Blender
    const engineHits = scanBlenderRuntimeIsolation(ENGINE);
    const nativeDir = resolve(ROOT, 'packages/native');
    const nativeHits = existsSync(nativeDir) ? scanBlenderRuntimeIsolation(nativeDir) : [];
    check('[guard] GPL & runtime isolation: packages/engine and packages/native contain 0 blender deps or subprocess calls', !engineHits.length && !nativeHits.length, JSON.stringify({ engineHits, nativeHits }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  check('temporary directory cleaned up with 0 residue', !existsSync(tmp));
}
