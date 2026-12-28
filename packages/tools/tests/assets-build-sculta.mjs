// Unit tests for `threedog assets build-sculta` (dev-only external CLI wrapper, GPL-3.0-or-later isolated):
// missing-binary message and --allow-missing, empty/missing art/sculta/, cold build -> warm SHA-256 skip ->
// source edit rebuild -> failed build preserving prior valid GLB, --dry, and a GPL isolation scan over engine/native.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { runBuildSculta, findScultaBin, scultaSourceHash, isValidGlbFile, SCULTA_INSTALL_HINT } from '../assets-build-sculta.mjs';
import { spawnSync } from 'node:child_process';
import { ENGINE, ROOT, TOOLS } from '../paths.mjs';

export const name = 'assets build-sculta: missing hint, SHA-256 incremental cache, atomic failure safety, GPL isolation';

const sha = buf => createHash('sha256').update(buf).digest('hex');

function scanForSculta(dir, hits = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.threedog' || entry.name === 'docs' || entry.name === 'tests' || entry.name === 'examples') continue;
    // Native benchmark inventories list every tool by name. Only ignore generated
    // JSON reports here, keeping all executable sources and manifests in scope.
    if (entry.name.endsWith('.json') && entry.name !== 'package.json' &&
        (dir === resolve(ROOT, 'packages/native/out') || dir.startsWith(resolve(ROOT, 'packages/native/out') + sep))) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) scanForSculta(full, hits);
    else if (/\.(m?js|cjs|ts|json|rs|toml)$/i.test(entry.name)) {
      const text = readFileSync(full, 'utf8');
      if (/\bsculta\b/i.test(text)) hits.push(full);
    }
  }
  return hits;
}

export async function run({ check }) {
  const tmp = mkdtempSync(join(tmpdir(), 'threedog-sculta-test-'));
  try {
    // 1. Missing or empty art/sculta/ always exits 0 without requiring Sculta installed
    check('missing art/sculta/ exits 0', await runBuildSculta(tmp, {}) === 0);
    mkdirSync(join(tmp, 'art/sculta'), { recursive: true });
    check('empty art/sculta/ exits 0', await runBuildSculta(tmp, {}) === 0);

    // 2. Write a sample .sculta source and test missing binary handling
    const scultaFile = join(tmp, 'art/sculta/crate.sculta');
    writeFileSync(scultaFile, 'box(1, 1, 1)\n', 'utf8');
    const missing = findScultaBin({ 'sculta-bin': join(tmp, 'no-such-sculta.exe') });
    check('explicit missing binary is reported as missing', missing?.missing === true);
    check('install hint names GPL isolation and install options', /GPL-3\.0-or-later/.test(SCULTA_INSTALL_HINT) && /cargo install/.test(SCULTA_INSTALL_HINT) && /THREEDOG_SCULTA_BIN/.test(SCULTA_INSTALL_HINT));
    check('missing explicit binary exits 1 by default', await runBuildSculta(tmp, { 'sculta-bin': join(tmp, 'no-such-sculta.exe') }) === 1);
    check('missing explicit binary exits 0 with --allow-missing', await runBuildSculta(tmp, { 'sculta-bin': join(tmp, 'no-such-sculta.exe'), 'allow-missing': true }) === 0);

    // 3. Mock CLI script (supports --version and eval --strict --out <file>)
    const countFile = join(tmp, 'calls.txt');
    const mockBin = join(tmp, 'mock-sculta.mjs');
    writeFileSync(mockBin, `
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('sculta-mock 1.0.0'); process.exit(0); }
if (args[0] === 'eval') {
  const outIdx = args.indexOf('--out');
  const out = args[outIdx + 1];
  const src = readFileSync(0, 'utf8');
  appendFileSync(${JSON.stringify(countFile)}, 'call\\n');
  if (src.includes('FAIL_NOW')) { console.error('syntax error: FAIL_NOW'); process.exit(2); }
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

    // --dry writes nothing and does not invoke eval
    check('--dry exits 0 without writing GLB', await runBuildSculta(tmp, { 'sculta-bin': mockBin, dry: true }) === 0 && !existsSync(join(tmp, 'art/models/crate.glb')) && callCount() === 0);

    // Cold build
    const outGlb = join(tmp, 'art/models/crate.glb');
    check('cold build exits 0 and writes valid GLB', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 0 && isValidGlbFile(outGlb) && callCount() === 1);
    const hash1 = sha(readFileSync(outGlb));

    // Warm incremental skip (unchanged source + version)
    check('warm build skips unchanged source (0 extra calls)', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 0 && callCount() === 1);

    // Pure hash sensitivity check
    check('scultaSourceHash changes with source or version', scultaSourceHash('a', '1.0') !== scultaSourceHash('b', '1.0') && scultaSourceHash('a', '1.0') !== scultaSourceHash('a', '2.0'));

    // Source edit triggers rebuild
    writeFileSync(scultaFile, 'box(2, 1, 1) // WIDE\n', 'utf8');
    check('edited .sculta triggers rebuild with new GLB bytes', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 0 && callCount() === 2 && sha(readFileSync(outGlb)) !== hash1);
    const hash2 = sha(readFileSync(outGlb));

    // Failed build preserves prior valid GLB byte-for-byte
    writeFileSync(scultaFile, 'FAIL_NOW\n', 'utf8');
    check('failed build exits 1 and preserves prior valid GLB', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 1 && sha(readFileSync(outGlb)) === hash2);

    writeFileSync(scultaFile, 'TRUNCATED');
    check('a truncated GLB is rejected even after exit 0', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 1 && sha(readFileSync(outGlb)) === hash2);
    mkdirSync(join(tmp,'art/blender'));
    writeFileSync(join(tmp,'art/blender/Crate.blend'),'');
    check('different sources cannot overwrite the same model', await runBuildSculta(tmp, { 'sculta-bin': mockBin }) === 1 && sha(readFileSync(outGlb)) === hash2);
    rmSync(join(tmp,'art/blender/Crate.blend'));

    // --force rebuilds even when cache matches (after restoring valid source)
    writeFileSync(scultaFile, 'box(2, 1, 1) // WIDE\n', 'utf8');
    const beforeForce = callCount();
    check('--force rebuilds even unchanged source', await runBuildSculta(tmp, { 'sculta-bin': mockBin, force: true }) === 0 && callCount() === beforeForce + 1);

    // Sanity check valid GLB helper rejects plain text
    const bad = join(tmp, 'bad.glb');
    writeFileSync(bad, 'not a glb file at all', 'utf8');
    check('isValidGlbFile accepts mock GLB and rejects plain text', isValidGlbFile(outGlb) && !isValidGlbFile(bad));

    // The Native starter has no npm dependencies. Running in it must not select packages/engine.
    const standalone = join(tmp, 'standalone project');
    mkdirSync(join(standalone, 'art/sculta'), { recursive: true });
    writeFileSync(join(standalone, 'package.json'), JSON.stringify({ scripts: { start: 'node ../threedog-native.mjs main.mjs' } }));
    writeFileSync(join(standalone, 'main.mjs'), '');
    writeFileSync(join(standalone, 'art/sculta/test.sculta'), 'box(1,1,1)');
    const result = spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), 'assets', 'build-sculta', '--sculta-bin', mockBin], { cwd: standalone, encoding: 'utf8' });
    check('standalone Native exports in the game', result.status === 0 && isValidGlbFile(join(standalone, 'art/models/test.glb')), result.stderr + result.stdout);

    // 4. GPL isolation guard: neither packages/engine nor packages/native may reference sculta in code or deps
    const engineHits = scanForSculta(ENGINE);
    const nativeDir = resolve(ROOT, 'packages/native');
    const nativeHits = existsSync(nativeDir) ? scanForSculta(nativeDir) : [];
    check('[guard] GPL isolation: packages/engine and packages/native contain 0 references to sculta', !engineHits.length && !nativeHits.length, JSON.stringify({ engineHits, nativeHits }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
