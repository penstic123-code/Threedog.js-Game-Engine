// Optional dev-only wrapper for Sculta (wrong-nebula/sculta, GPL-3.0-or-later):
//   threedog assets build-sculta [-w game] [--dry] [--force] [--allow-missing] [--sculta-bin <path>] [--gallery]
//
// GPL isolation boundary: Sculta is NEVER bundled, linked, imported, or called at runtime
// by packages/engine, packages/native, or any game dist/. It runs strictly as a separate
// offline subprocess that exports .sculta sources in art/sculta/ into art/models/<name>.glb.
import { existsSync, readdirSync, readFileSync, mkdirSync, unlinkSync, statSync } from 'node:fs';
import { resolve, basename, extname, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isValidGlbFile, conflictingSources } from './lib/model-export.mjs';
import { publishTemp, writeAtomic } from './lib/atomic.mjs';
import { TOOLS } from './paths.mjs';

export { isValidGlbFile };
const DEFAULT_GALLERY_MODES = 'albedo,normal,roughness,metalness,ao,silhouette';

export const SCULTA_INSTALL_HINT = [
  'Sculta CLI is not installed (optional dev-only GPL-3.0-or-later subprocess; never bundled in engine/native/dist).',
  'Install options:',
  '  - Native Rust CLI:  cargo install --git https://github.com/wrong-nebula/sculta  (provides `sculta`)',
  '  - Node wrapper CLI: npm i -g sculta-3d  (or use `npx -y sculta-3d`)',
  '  - Custom binary:    set THREEDOG_SCULTA_BIN=<path> or pass --sculta-bin <path>',
  'Pass --allow-missing to skip without failing when no Sculta CLI is available.',
].join('\n');

/** Deterministic SHA-256 cache key combining .sculta source bytes, tool version, and export flags. */
export function scultaSourceHash(sourceBytes, toolVersion = 'unknown', mode = 'eval --strict') {
  return createHash('sha256')
    .update(mode)
    .update('\0')
    .update(String(toolVersion))
    .update('\0')
    .update(sourceBytes)
    .digest('hex');
}

/** Build the subprocess invocation { cmd, args } supporting native binaries and .js/.mjs CLI scripts. */
export function buildScultaCommand(bin, outFile, extraArgs = []) {
  const isScript = /\.(mjs|cjs|js)$/i.test(bin);
  const args = ['eval', '--strict', '--out', outFile, ...extraArgs];
  return isScript ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}

function resolveNpmCmdTarget(bin) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(bin) || !existsSync(bin)) return null;
  try {
    const text = readFileSync(bin, 'utf8');
    const match = text.match(/%dp0%[\\/]([^"\r\n]+\.(?:mjs|cjs|js))/i);
    if (!match) return null;
    const target = resolve(dirname(bin), match[1]);
    return existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

function probeBinary(bin) {
  const resolvedBin = resolveNpmCmdTarget(bin) || bin;
  const isScript = /\.(mjs|cjs|js)$/i.test(resolvedBin);
  if ((resolvedBin.includes('/') || resolvedBin.includes('\\') || isScript) && !existsSync(resolvedBin)) return null;
  const cmd = isScript ? process.execPath : resolvedBin;
  const args = isScript ? [resolvedBin, '--version'] : ['--version'];
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: 15000 });
  if (r.error || r.status !== 0) return null;
  const version = (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
  return { bin: resolvedBin, version, isScript };
}

/** Locate a usable Sculta CLI binary without installing or downloading anything automatically. */
export function findScultaBin(opt = {}, env = process.env) {
  const explicit = opt['sculta-bin'] || env.THREEDOG_SCULTA_BIN;
  if (explicit) {
    const resolved = resolve(String(explicit));
    const found = probeBinary(existsSync(resolved) ? resolved : String(explicit));
    if (found) return found;
    return { missing: true, explicit: String(explicit) };
  }
  const candidates = ['sculta', 'sculta-3d'];
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  for (const name of candidates) {
    const w = spawnSync(lookup, [name], { encoding: 'utf8', shell: false, timeout: 10000 });
    if (w.status === 0 && w.stdout.trim()) {
      for (const line of w.stdout.trim().split(/\r?\n/)) {
        const found = probeBinary(line.trim());
        if (found) return found;
      }
    }
    const direct = probeBinary(name);
    if (direct) return direct;
  }
  return null;
}

/** Run incremental offline Sculta builds from <dir>/art/sculta/*.sculta to <dir>/art/models/<name>.glb. */
export async function runBuildSculta(dir, opt = {}) {
  const srcDir = resolve(dir, 'art/sculta');
  const outDir = resolve(dir, 'art/models');
  const stateDir = resolve(dir, '.threedog');
  const cachePath = resolve(stateDir, 'sculta-cache.json');
  const dry = !!opt.dry;
  const force = !!opt.force;
  const allowMissing = !!opt['allow-missing'];
  const runGallery = !!opt.gallery;

  if (!existsSync(srcDir)) {
    console.log(`✓ No art/sculta/ folder in ${dir}: nothing to build.`);
    return 0;
  }
  const files = readdirSync(srcDir).filter(f => /\.sculta$/i.test(f)).sort();
  if (!files.length) {
    console.log(`✓ No .sculta files in ${srcDir}: nothing to build.`);
    return 0;
  }

  if (conflictingSources(dir, files, 'blender', '.blend')) return 1;
  const tool = findScultaBin(opt);
  if (!tool || tool.missing) {
    if (tool?.missing) console.error(`✗ Configured Sculta binary could not be executed: ${tool.explicit}`);
    console.error((allowMissing ? '! ' : '✗ ') + SCULTA_INSTALL_HINT);
    return allowMissing ? 0 : 1;
  }

  let cache = {};
  try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch {}
  if (!dry) { mkdirSync(outDir, { recursive: true }); mkdirSync(stateDir, { recursive: true }); }

  let built = 0, skipped = 0, failed = 0;
  const builtNames = [];
  console.log(`${dry ? 'Dry run (nothing written): ' : ''}${files.length} .sculta file(s) using ${tool.bin} (${tool.version})`);

  for (const f of files) {
    const name = basename(f, extname(f));
    const src = join(srcDir, f);
    const out = join(outDir, `${name}.glb`);
    const bytes = readFileSync(src);
    const hash = scultaSourceHash(bytes, tool.version);
    const upToDate = !force && cache[f] === hash && isValidGlbFile(out);
    if (upToDate) {
      console.log(`  unchanged  ${f} -> art/models/${name}.glb`);
      skipped++;
      continue;
    }
    if (dry) {
      console.log(`  would build  ${f} -> art/models/${name}.glb`);
      built++;
      builtNames.push(name);
      continue;
    }
    const tmpOut = join(outDir, `.${name}.tmp-${process.pid}.glb`);
    const { cmd, args } = buildScultaCommand(tool.bin, tmpOut);
    const t0 = Date.now();
    const res = spawnSync(cmd, args, {
      input: bytes,
      encoding: 'utf8',
      cwd: srcDir,
      shell: false,
      timeout: 120000,
    });
    const ok = !res.error && res.status === 0 && isValidGlbFile(tmpOut);
    if (!ok) {
      try { if (existsSync(tmpOut)) unlinkSync(tmpOut); } catch {}
      const reason = res.error?.message || (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ') || `exit ${res.status} (invalid or missing GLB output)`;
      console.error(`✗ ${f}: build failed (${reason}); existing art/models/${name}.glb preserved`);
      failed++;
      continue;
    }
    try { publishTemp(tmpOut, out); }
    catch (e) {
      console.error(`✗ ${f}: could not replace art/models/${name}.glb (${e.message})`);
      failed++;
      continue;
    }
    cache[f] = hash;
    built++;
    builtNames.push(name);
    console.log(`✓ ${f} -> art/models/${name}.glb (${statSync(out).size} B, ${Date.now() - t0} ms)`);
  }

  if (!dry) writeAtomic(cachePath, JSON.stringify(cache, null, 2) + '\n');
  console.log(`\nSculta build: ${built} built, ${skipped} unchanged, ${failed} failed`);

  if (!dry && !failed && runGallery && builtNames.length) {
    const galleryScript = resolve(TOOLS, 'gallery.mjs');
    console.log(`Running gallery shots for: ${builtNames.join(', ')}`);
    const g = spawnSync(process.execPath, [galleryScript, '-w', dir, '--shots', '--only', builtNames.join(','), '--mode', DEFAULT_GALLERY_MODES], {
      stdio: 'inherit',
      shell: false,
    });
    if (g.status !== 0) {
      console.error(`✗ gallery --shots failed with exit ${g.status}`);
      return g.status ?? 1;
    }
  }
  return failed ? 1 : 0;
}
