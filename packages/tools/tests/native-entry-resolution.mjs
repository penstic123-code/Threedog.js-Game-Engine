// Shared behavioral contract for Native entry discovery across packages/tools/lib/native-runner.mjs
// and packages/native/bin/run.mjs (no cross-package source import; locates run.mjs via findNativeRun).
// Covers: explicit file priority, main.js priority when both exist, main.mjs support, missing entry,
// and cwd no-arg vs explicit dir vs explicit file invocations.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, TOOLS } from '../paths.mjs';
import { findNativeRun, nativeRuntimeError, resolveNativeTarget } from '../lib/native-runner.mjs';

export const name = 'native-entry-resolution: native-runner and native bin/run resolve main.js, main.mjs, explicit files, and missing entries';
export const serial = true;

function spawnNode(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', shell: false, timeout: 60000 });
}

export async function run({ check }) {
  const runScript = findNativeRun();
  const rtErr = nativeRuntimeError(runScript);
  check('native run script and built addon available for entry execution checks', !rtErr && !!runScript, rtErr || String(runScript));
  if (rtErr || !runScript) return;

  const bin = join(TOOLS, 'bin', 'threedog.mjs');
  const tmp = mkdtempSync(join(tmpdir(), 'td-native-entry-'));
  const dirOnlyJs = join(tmp, 'only-js');
  const dirOnlyMjs = join(tmp, 'only-mjs');
  const dirBoth = join(tmp, 'both');
  const dirEmpty = join(tmp, 'empty');
  for (const d of [dirOnlyJs, dirOnlyMjs, dirBoth, dirEmpty]) mkdirSync(d, { recursive: true });

  // Zero-GPU entries: print unique marker and return without creating an engine so launch() exits 0 cleanly.
  writeFileSync(join(dirOnlyJs, 'main.js'), "console.log('ENTRY_MARKER=ONLY_JS');\n");
  writeFileSync(join(dirOnlyMjs, 'main.mjs'), "console.log('ENTRY_MARKER=ONLY_MJS');\n");
  writeFileSync(join(dirBoth, 'main.js'), "console.log('ENTRY_MARKER=BOTH_JS');\n");
  writeFileSync(join(dirBoth, 'main.mjs'), "console.log('ENTRY_MARKER=BOTH_MJS');\n");
  writeFileSync(join(dirBoth, 'custom.mjs'), "console.log('ENTRY_MARKER=EXPLICIT_CUSTOM_MJS');\n");

  const prevCwd = process.cwd();
  try {
    // 1. resolveNativeTarget cwd no-arg detection for only-js, only-mjs, and both
    for (const [label, dir] of [['only-js', dirOnlyJs], ['only-mjs', dirOnlyMjs], ['both', dirBoth]]) {
      process.chdir(dir);
      const resolved = resolveNativeTarget(undefined);
      check(`resolveNativeTarget(undefined) detects cwd for ${label}`,
        resolve(resolved || '') === resolve(dir),
        `expected=${resolve(dir)} got=${resolved}`);
    }
    process.chdir(prevCwd);

    // 2. Tools CLI (`threedog dev --native`) across cwd no-arg, explicit dir, explicit file, and missing entry
    const toolCases = [
      ['cwd no-arg only-js', ['dev', '--native'], dirOnlyJs, 0, 'ENTRY_MARKER=ONLY_JS'],
      ['cwd no-arg only-mjs', ['dev', '--native'], dirOnlyMjs, 0, 'ENTRY_MARKER=ONLY_MJS'],
      ['cwd no-arg both prefers main.js', ['dev', '--native'], dirBoth, 0, 'ENTRY_MARKER=BOTH_JS'],
      ['explicit dir only-js', ['dev', dirOnlyJs, '--native'], ROOT, 0, 'ENTRY_MARKER=ONLY_JS'],
      ['explicit dir only-mjs', ['dev', dirOnlyMjs, '--native'], ROOT, 0, 'ENTRY_MARKER=ONLY_MJS'],
      ['explicit dir both prefers main.js', ['dev', dirBoth, '--native'], ROOT, 0, 'ENTRY_MARKER=BOTH_JS'],
      ['explicit file both/main.mjs overrides main.js', ['dev', join(dirBoth, 'main.mjs'), '--native'], ROOT, 0, 'ENTRY_MARKER=BOTH_MJS'],
      ['explicit file both/custom.mjs', ['dev', join(dirBoth, 'custom.mjs'), '--native'], ROOT, 0, 'ENTRY_MARKER=EXPLICIT_CUSTOM_MJS'],
      ['explicit dir empty fails cleanly', ['dev', dirEmpty, '--native'], ROOT, 1, null],
    ];
    for (const [label, args, cwd, expectCode, expectMarker] of toolCases) {
      const r = spawnNode([bin, ...args], cwd);
      const out = (r.stdout || '') + '\n' + (r.stderr || '');
      const ok = r.status === expectCode && (expectMarker ? out.includes(expectMarker) : /Entry file not found/i.test(out));
      check(`threedog ${label}`, ok, `exit=${r.status} out=${out.trim().slice(0, 300)}`);
    }

    // 3. Native runtime CLI (`packages/native/bin/run.mjs`) explicit parameter contract
    const nativeCases = [
      ['explicit dir only-js', [dirOnlyJs], 0, 'ENTRY_MARKER=ONLY_JS'],
      ['explicit dir only-mjs', [dirOnlyMjs], 0, 'ENTRY_MARKER=ONLY_MJS'],
      ['explicit dir both prefers main.js', [dirBoth], 0, 'ENTRY_MARKER=BOTH_JS'],
      ['explicit file both/main.mjs overrides main.js', [join(dirBoth, 'main.mjs')], 0, 'ENTRY_MARKER=BOTH_MJS'],
      ['explicit file both/custom.mjs', [join(dirBoth, 'custom.mjs')], 0, 'ENTRY_MARKER=EXPLICIT_CUSTOM_MJS'],
      ['explicit dir empty fails', [dirEmpty], 1, null],
      ['no positional arg prints usage and fails', [], 1, 'Usage:'],
    ];
    for (const [label, args, expectCode, expectMarker] of nativeCases) {
      const r = spawnNode([runScript, ...args], ROOT);
      const out = (r.stdout || '') + '\n' + (r.stderr || '');
      const ok = r.status === expectCode && (expectMarker ? out.includes(expectMarker) : /Entry file not found/i.test(out));
      check(`bin/run.mjs ${label}`, ok, `exit=${r.status} out=${out.trim().slice(0, 300)}`);
    }
  } finally {
    process.chdir(prevCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
}
