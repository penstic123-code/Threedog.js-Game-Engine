// M4-5 release pack hardening & Task 2B pack-side verification:
// 1. Accurate DLL & 1:1 license selection (raster off vs fsr3 vs default auto), 0 heavy RT JS, 0 legacy brick GI JS, 0 pso-cache, 0 semantic-how
// 2. Writes M4-5 after manifest for direct diff vs M4-1 baseline
// 3. Read-only directory launch with empty shader-cache -> falls back to %LOCALAPPDATA%\threedog\shader-cache cleanly
// 4. Repeated pack after launcher.log creation leaves 0 stale previous/ backups
// 5. renameWithRetry recovers from transient EBUSY/EPERM AV locks
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { outputStat, writeAtomic } from '../../tools/lib/atomic.mjs';
import { renameWithRetry } from '../tools/packOutput.mjs';

const nativeRoot = resolve(import.meta.dirname, '..');
const { values: { zip: doZip, report } } = parseArgs({ options: { zip: { type: 'boolean' }, report: { type: 'string' } } });
if (report !== undefined) {
  assert.ok(doZip && report, '--report <new file> requires --zip');
  assert.ok(!outputStat(report), 'Choose a new --report file');
}
let afterSummary;
const nativeBin = join(nativeRoot, 'bin/threedog-native.mjs');
const packScript = join(nativeRoot, 'tools/pack.mjs');

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, {
  encoding: 'utf8',
  timeout: 360000,
  windowsHide: true,
  shell: false,
  ...opts,
});

const walk = (d, root = d, list = []) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p, root, list);
    else {
      const b = readFileSync(p);
      list.push({
        path: relative(root, p).replaceAll('\\', '/'),
        bytes: b.length,
        sha256: createHash('sha256').update(b).digest('hex').slice(0, 16),
      });
    }
  }
  return list;
};

// ---- 1. renameWithRetry backoff recovery ----
{
  let calls = 0;
  renameWithRetry('a', 'b', {
    maxRetries: 4,
    baseMs: 10,
    renameFn: () => {
      calls++;
      if (calls < 3) {
        const e = new Error('locked');
        e.code = calls === 1 ? 'EBUSY' : 'EPERM';
        throw e;
      }
    },
  });
  assert.equal(calls, 3, 'renameWithRetry must retry EBUSY/EPERM until success');
  console.log('ok   renameWithRetry recovers from transient EBUSY/EPERM locks');
}

const root = mkdtempSync(join(tmpdir(), '3dog-m4-5-'));
try {
  const game = join(root, 'game');
  assert.equal(run(process.execPath, [nativeBin, '--init', game], { cwd: root }).status, 0);

  // ---- 2. Pack default starter (auto upscaler, no frameGen, no RT) + M4-5 after manifest ----
  const outDefault = join(root, 'out-default');
  const rDef = run(process.execPath, [packScript, join(game, 'main.mjs'), '--out', outDefault, '--name', 'Starter', '--console'], { cwd: root });
  assert.equal(rDef.status, 0, `default pack failed:\n${rDef.stderr}\n${rDef.stdout}`);

  const zipDefault = join(root, 'Starter-default.zip');
  if (doZip) assert.equal(run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path "${outDefault}\\*" -DestinationPath "${zipDefault}" -Force`]).status, 0);

  const defFiles = walk(outDefault).sort((a, b) => a.path.localeCompare(b.path));
  const classify = p =>
    /Starter\.exe$/i.test(p) ? 'launcher-runtime' :
    /shader-cache|pso-cache|syscache/i.test(p) ? 'first-run-cache' :
    /sl\..*\.dll|nvngx_.*\.dll|amd_fidelityfx.*\.dll/i.test(p) ? 'vendor-upscaler-dll' :
    /threedog_native\.node|dxcompiler\.dll|dxil\.dll|WebView2Loader\.dll/i.test(p) ? 'core-native-bin' :
    /^licenses\/|THIRD-PARTY/i.test(p) ? 'licenses' :
    /rtGI|restir|regir|pathtrace|radianceCache|rrGuides|native-rt/i.test(p) ? 'heavy-rt-js' :
    /render\/gi/i.test(p) ? 'legacy-brick-gi-js' :
    'app-js-assets';

  const defSums = {};
  for (const f of defFiles) {
    f.category = classify(f.path);
    defSums[f.category] = (defSums[f.category] || 0) + f.bytes;
  }
  assert.equal(defFiles.filter(f => f.category === 'heavy-rt-js').length, 0, 'starter must ship 0 heavy RT JS files');
  assert.equal(defFiles.filter(f => f.category === 'legacy-brick-gi-js').length, 0, 'starter must ship 0 legacy brick GI JS files');
  assert.equal(defFiles.filter(f => /pso-cache/i.test(f.path)).length, 0, 'starter must ship 0 dev pso-cache files');
  assert.equal(defFiles.filter(f => /semantic-how/i.test(f.path)).length, 0, 'starter must ship 0 semantic-how files');
  assert.equal(defFiles.filter(f => /dlss_g|nvngx_dlssg|dlss_d|nvngx_dlssd/i.test(f.path)).length, 0, 'starter without frameGen/RT must drop FG and RR DLLs');

  // ---- 3. Pack pure raster starter (--upscaler off) ----
  const outRaster = join(root, 'out-raster');
  const rRas = run(process.execPath, [packScript, join(game, 'main.mjs'), '--out', outRaster, '--name', 'Starter', '--console', '--upscaler', 'off'], { cwd: root });
  assert.equal(rRas.status, 0, `raster-off pack failed:\n${rRas.stderr}\n${rRas.stdout}`);
  const zipRaster = join(root, 'Starter-raster.zip');
  if (doZip) assert.equal(run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path "${outRaster}\\*" -DestinationPath "${zipRaster}" -Force`]).status, 0);
  const rasFiles = walk(outRaster).sort((a, b) => a.path.localeCompare(b.path));
  const rasSums = {};
  for (const f of rasFiles) {
    f.category = classify(f.path);
    rasSums[f.category] = (rasSums[f.category] || 0) + f.bytes;
  }
  assert.equal(rasFiles.filter(f => f.category === 'vendor-upscaler-dll').length, 0, 'raster --upscaler off must ship 0 vendor DLLs');
  assert.equal(existsSync(join(outRaster, 'licenses/EULA-NVIDIA-terms-template.txt')), false, 'raster-off pack must not ship NVIDIA EULA');
  const rasLic = readFileSync(join(outRaster, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
  assert.doesNotMatch(rasLic, /NVIDIA Streamline|NVIDIA DLSS|AMD FidelityFX/i, 'raster-off licenses must match shipped DLLs 1:1');

  // ---- 4. Pack FSR3-only starter (--upscaler fsr3 --no-prewarm) ----
  const outFsr = join(root, 'out-fsr3');
  const rFsr = run(process.execPath, [packScript, join(game, 'main.mjs'), '--out', outFsr, '--name', 'Starter', '--console', '--upscaler', 'fsr3', '--no-prewarm'], { cwd: root });
  assert.equal(rFsr.status, 0, `fsr3 pack failed:\n${rFsr.stderr}\n${rFsr.stdout}`);
  const fsrDlls = walk(outFsr).filter(f => /sl\..*\.dll|nvngx_.*\.dll|amd_fidelityfx.*\.dll/i.test(f.path)).map(f => f.path.split('/').pop());
  assert.deepEqual(fsrDlls, ['amd_fidelityfx_dx12.dll'], `fsr3 pack must ship only amd_fidelityfx_dx12.dll, got ${JSON.stringify(fsrDlls)}`);
  const fsrLic = readFileSync(join(outFsr, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
  assert.match(fsrLic, /AMD FidelityFX/i);
  assert.doesNotMatch(fsrLic, /NVIDIA Streamline|NVIDIA DLSS/i);

  if (doZip) {
    afterSummary = {
      date: new Date().toISOString(),
      nodeVersion: process.version,
      defaultStarterAutoUpscaler: {
        totalFiles: defFiles.length,
        compressedZipBytes: statSync(zipDefault).size,
        totalUncompressedBytes: defFiles.reduce((a, f) => a + f.bytes, 0),
        launcherRuntimeFloorBytes: defSums['launcher-runtime'] || 0,
        breakdownBytes: defSums,
        heavyRtFiles: 0,
        legacyBrickGiFiles: 0,
        psoCacheFiles: 0,
        vendorDlls: defFiles.filter(f => f.category === 'vendor-upscaler-dll').map(f => ({ path: f.path.split('/').pop(), bytes: f.bytes })),
      },
      pureRasterStarter: {
        totalFiles: rasFiles.length,
        compressedZipBytes: statSync(zipRaster).size,
        totalUncompressedBytes: rasFiles.reduce((a, f) => a + f.bytes, 0),
        launcherRuntimeFloorBytes: rasSums['launcher-runtime'] || 0,
        breakdownBytes: rasSums,
        vendorDlls: [],
      },
      fsr3StarterVendorDlls: fsrDlls,
    };
  }
  console.log('ok   M4-5 accurate DLL/license selection & zero heavy-RT/brick-GI/pso-cache');

  // ---- 5. Read-only directory launch with empty shader-cache (falls back to %LOCALAPPDATA%\threedog\shader-cache) ----
  const roDir = outRaster;
  const buildDir = (function find(d) {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { const hit = find(p); if (hit) return hit; }
      else if (e.name === 'threedog_native.node') return d;
    }
    return null;
  })(join(roDir, 'app'));
  assert.ok(buildDir, 'packed buildDir with threedog_native.node must exist');
  rmSync(join(buildDir, 'shader-cache'), { recursive: true, force: true });
  rmSync(join(buildDir, 'pso-cache'), { recursive: true, force: true });

  const fakeLocalAppData = join(root, 'fake-localappdata');
  mkdirSync(fakeLocalAppData, { recursive: true });
  const whoami = run('whoami.exe', []).stdout.trim();
  // Deny creating files/subdirectories inside buildDir (WD,AD) while keeping read+execute intact (matches Program Files).
  const denyBuild = run('icacls.exe', [buildDir, '/deny', `${whoami}:(WD,AD)`]);
  assert.equal(denyBuild.status, 0, `icacls deny failed: ${denyBuild.stderr} ${denyBuild.stdout}`);
  try {
    const shotOut = join(root, 'ro-shot.png');
    const rRo = run(join(roDir, 'Starter.exe'), ['--headless', '--save-dir', join(root, 'saves'), '--no-rt', '--no-upscale', '--frames', '3', '--width', '128', '--height', '80', '--shot', shotOut], {
      cwd: root,
      env: { ...process.env, LOCALAPPDATA: fakeLocalAppData, THREEDOG_NATIVE_GUIDE: '0' },
    });
    assert.equal(rRo.status, 0, `read-only launch failed (err=${rRo.error?.message ?? 'none'}):\n${rRo.stderr}\n${rRo.stdout}`);
    assert.equal(existsSync(shotOut), true, 'read-only launch must render screenshot');
    const fbCache = join(fakeLocalAppData, 'threedog', 'shader-cache');
    assert.equal(existsSync(fbCache), true, 'read-only launch must fall back to %LOCALAPPDATA%\\threedog\\shader-cache');
    const fbCount = readdirSync(fbCache).filter(f => f.endsWith('.dxil')).length;
    assert.ok(fbCount > 0, `expected >0 dxil files in fallback cache, got ${fbCount}`);
    assert.equal(existsSync(join(buildDir, 'shader-cache')), false, 'read-only buildDir must remain untouched');
    console.log(`ok   M4-5 read-only launch succeeded (fallback shader-cache populated: ${fbCount} dxil files)`);
  } finally {
    run('icacls.exe', [buildDir, '/remove:d', whoami]);
  }

  // ---- 6. Repeated GUI pack after launcher.log creation leaves 0 stale previous/ backups ----
  const guiOut = join(root, 'out-gui');
  const stageCache = join(root, '.threedog');
  assert.equal(run(process.execPath, [packScript, join(game, 'main.mjs'), '--out', guiOut, '--name', 'StarterGui', '--upscaler', 'off'], { cwd: root }).status, 0);
  // Launch GUI exe once so it writes launcher.log inside guiOut
  assert.equal(run(join(guiOut, 'StarterGui.exe'), ['--headless', '--save-dir', join(root, 'saves'), '--no-rt', '--no-upscale', '--frames', '2'], { cwd: guiOut }).status, 0);
  assert.equal(existsSync(join(guiOut, 'launcher.log')), true, 'GUI launch must create launcher.log');
  // Pack again into same guiOut -> must NOT leave publish-*/previous
  assert.equal(run(process.execPath, [packScript, join(game, 'main.mjs'), '--out', guiOut, '--name', 'StarterGui', '--upscaler', 'off'], { cwd: root }).status, 0);
  const leftover = existsSync(stageCache) ? readdirSync(stageCache).filter(n => n.startsWith('publish-')) : [];
  assert.equal(leftover.length, 0, `repeated pack after launcher.log must leave 0 publish-* dirs, found: ${leftover.join(', ')}`);
  console.log('ok   M4-5 repeated GUI pack after launcher.log leaves 0 stale previous/ dirs');
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (afterSummary) {
  const data = JSON.stringify(afterSummary, null, 2);
  if (report) writeAtomic(report, data + '\n', undefined, { exclusive: true });
  else console.log(data);
}
console.log('PASS m4-5-pack-hardening-check (M4-5 & Task 2B pack-side)');
