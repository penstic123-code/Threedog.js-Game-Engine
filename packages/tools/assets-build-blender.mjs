// Optional dev-only wrapper for Blender (GPL-2.0-or-later):
//   threedog assets build-blender [-w game] [--dry] [--force] [--allow-missing] [--blender-bin <path>]
//
// GPL and runtime isolation boundary: Blender is NEVER bundled, linked, imported, or called at runtime
// by packages/engine, packages/native, or any game dist/. It runs strictly as a separate offline
// subprocess that exports .blend sources in art/blender/ into art/models/<name>.glb.
import { existsSync, readdirSync, readFileSync, mkdirSync, unlinkSync, statSync } from 'node:fs';
import { resolve, basename, extname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isValidGlbFile, conflictingSources } from './lib/model-export.mjs';
import { findExecutable } from './lib/proc.mjs';
import { publishTemp, writeAtomic } from './lib/atomic.mjs';

export const BLENDER_EXPORT_EXPR = [
  'import sys, bpy',
  "out = sys.argv[sys.argv.index('--') + 1]",
  "bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_extras=True, export_yup=True, export_apply=True)",
].join('; ');

export const BLENDER_INSTALL_HINT = [
  'Blender CLI is not installed (optional dev-only GPL-2.0-or-later subprocess; never bundled in engine/native/dist).',
  'Install options:',
  '  - Download installer: https://www.blender.org/download/',
  '  - Package managers:   winget install BlenderFoundation.Blender  |  brew install --cask blender',
  '  - Custom binary:      set THREEDOG_BLENDER_BIN=<path> or pass --blender-bin <path>',
  'Pass --allow-missing to skip without failing when Blender is not available.',
].join('\n');

/** Deterministic SHA-256 cache key combining .blend source bytes, Blender version, and export parameters. */
export function blenderSourceHash(sourceBytes, toolVersion = 'unknown', exportParams = BLENDER_EXPORT_EXPR) {
  const hash = createHash('sha256');
  for (const part of [String(exportParams), '\0', String(toolVersion), '\0', sourceBytes]) hash.update(part);
  return hash.digest('hex');
}

/** Build the headless Blender subprocess invocation { cmd, args } supporting native binaries and .js/.mjs scripts. */
export function buildBlenderCommand(bin, blendFile, outFile, extraArgs = []) {
  const scriptMode = /\.(mjs|cjs|js)$/i.test(bin);
  const cliArgs = [
    '--background',
    blendFile,
    '--python-exit-code',
    '1',
    '--python-expr',
    BLENDER_EXPORT_EXPR,
    ...extraArgs,
    '--',
    outFile,
  ];
  return scriptMode ? { cmd: process.execPath, args: [bin, ...cliArgs] } : { cmd: bin, args: cliArgs };
}

/** Locate a usable Blender CLI binary without downloading or installing anything automatically. */
export function findBlenderBin(opt = {}, env = process.env) {
  const configured = opt['blender-bin'] || env.THREEDOG_BLENDER_BIN;
  return findExecutable('blender', '--version', configured);
}

/** Run incremental offline Blender exports from <dir>/art/blender/*.blend to <dir>/art/models/<name>.glb. */
export async function runBuildBlender(dir, opt = {}) {
  const blenderDir = resolve(dir, 'art/blender');
  const modelsDir = resolve(dir, 'art/models');
  const metaDir = resolve(dir, '.threedog');
  const cacheFile = resolve(metaDir, 'blender-cache.json');
  const dryRun = Boolean(opt.dry);
  const forceAll = Boolean(opt.force);
  const allowMissing = Boolean(opt['allow-missing']);

  if (!existsSync(blenderDir)) {
    console.log(`✓ No art/blender/ folder in ${dir}: nothing to export.`);
    return 0;
  }
  const blendFiles = readdirSync(blenderDir).filter(f => /\.blend$/i.test(f)).sort();
  if (!blendFiles.length) {
    console.log(`✓ No .blend files in ${blenderDir}: nothing to export.`);
    return 0;
  }

  if (conflictingSources(dir, blendFiles, 'sculta', '.sculta')) return 1;
  const tool = findBlenderBin(opt);
  if (!tool || tool.missing) {
    if (tool?.missing) console.error(`✗ Configured Blender binary could not be executed: ${tool.explicit}`);
    console.error((allowMissing ? '! ' : '✗ ') + BLENDER_INSTALL_HINT);
    return allowMissing ? 0 : 1;
  }

  let cache = {};
  try { cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { cache = {}; }
  if (!dryRun) {
    mkdirSync(modelsDir, { recursive: true });
    mkdirSync(metaDir, { recursive: true });
  }

  let exported = 0;
  let unchanged = 0;
  let failed = 0;
  console.log(`${dryRun ? 'Dry run (nothing written): ' : ''}${blendFiles.length} .blend file(s) using ${tool.bin} (${tool.version})`);

  for (const file of blendFiles) {
    const stem = basename(file, extname(file));
    const srcPath = join(blenderDir, file);
    const outPath = join(modelsDir, `${stem}.glb`);
    const bytes = readFileSync(srcPath);
    const digest = blenderSourceHash(bytes, tool.version);
    if (!forceAll && cache[file] === digest && isValidGlbFile(outPath)) {
      console.log(`  unchanged  ${file} -> art/models/${stem}.glb`);
      unchanged++;
      continue;
    }
    if (dryRun) {
      console.log(`  would export  ${file} -> art/models/${stem}.glb`);
      exported++;
      continue;
    }
    const tmpPath = join(modelsDir, `.${stem}.tmp-${process.pid}.glb`);
    const { cmd, args } = buildBlenderCommand(tool.bin, srcPath, tmpPath);
    const startMs = Date.now();
    const res = spawnSync(cmd, args, {
      encoding: 'utf8',
      cwd: blenderDir,
      shell: false,
      timeout: 300000,
    });
    const valid = !res.error && res.status === 0 && isValidGlbFile(tmpPath);
    if (!valid) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
      const detail = res.error?.message
        || (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')
        || `exit ${res.status} (invalid or missing GLB output)`;
      console.error(`✗ ${file}: export failed (${detail}); existing art/models/${stem}.glb preserved`);
      failed++;
      continue;
    }
    try { publishTemp(tmpPath, outPath); }
    catch (moveErr) {
      console.error(`✗ ${file}: could not replace art/models/${stem}.glb (${moveErr.message})`);
      failed++;
      continue;
    }
    cache[file] = digest;
    exported++;
    console.log(`✓ ${file} -> art/models/${stem}.glb (${statSync(outPath).size} B, ${Date.now() - startMs} ms)`);
  }

  if (!dryRun) writeAtomic(cacheFile, JSON.stringify(cache, null, 2) + '\n');
  console.log(`\nBlender build: ${exported} exported, ${unchanged} unchanged, ${failed} failed`);
  return failed ? 1 : 0;
}
