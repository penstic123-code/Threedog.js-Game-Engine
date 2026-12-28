import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// In a release, keep relative imports intact, including when the game and the SDK live on different drives.
export function releaseLayout(files, runtimeDir) {
  // For an independent project using package imports, keep each tree's own
  // relative paths without reproducing the builder's desktop or user profile.
  if (runtimeDir) {
    const project = files.filter(f => !inside(runtimeDir, f));
    const base = project.length && releaseLayout(project).root;
    if (base && !inside(base, runtimeDir)) {
      return { path: f => inside(runtimeDir, f)
        ? join('runtime', relative(runtimeDir, f))
        : join('project', relative(base, f)) };
    }
  }
  let root = dirname(files[0]);
  for (const file of files) {
    while (!inside(root, file)) {
      if (dirname(root) === root) {
        if (files.some(f => !/^[a-z]:[\\/]/i.test(f))) throw Error('Cannot pack from multiple network shares');
        return { root: null, path: f => join(f[0].toUpperCase(), f.slice(3)) };
      }
      root = dirname(root);
    }
  }
  return { root, path: f => relative(root, f) };
}

function inside(root, file) {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

const marker = '.threedog-release.json';
const IGNORED_RUNTIME_LOGS = new Set([marker, 'launcher.log', 'crash.log']);
const RUNTIME_CACHES = new Map([
  ['pso-cache', /^lib-[0-9a-f]{16}\.pipelib$/],
  ['shader-cache', /^[0-9a-f]{32}\.dxil$/],
]);
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

/** Rename with short backoff retries for transient Windows AV / indexer directory locks. */
export function renameWithRetry(src, dst, { maxRetries = 6, baseMs = 50, renameFn = renameSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      if (!RETRY_CODES.has(err?.code) || attempt >= maxRetries) throw err;
      Atomics.wait(sleepBuf, 0, 0, baseMs * (1 << attempt));
    }
  }
}
export function checkOutput(dest, protectedPaths) {
  const invalid = reason => { throw Error(`Unsafe --out ${dest} (${reason}). Choose a new release directory.`); };
  if (dirname(dest) === dest || basename(dest).toLowerCase() === '.threedog') invalid('reserved');
  const dir = lstatSync(dest, { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory() || dir.isSymbolicLink()) invalid('not a plain directory');
  for (const p of protectedPaths) {
    if (inside(dest, resolve(p)) || inside(realpathSync(dest), realpathSync(p))) invalid('contains source');
  }
  if (!readdirSync(dest).length) return;
  let release;
  try { release = JSON.parse(readFileSync(join(dest, marker), 'utf8')); } catch { /* not an owned directory */ }
  if (release?.format !== 'threedog-release-1' || !Array.isArray(release.files) ||
      !existsSync(join(dest, 'app/entry.txt'))) invalid('not an engine release');
  return release;
}

// Preserve modified output (including user files added to a release). Never clean the destination in place.
function inventory(root, build) {
  const files = [];
  function visit(dir, cache) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    // Compare to an observed relative path. Never follow a path supplied by the old marker.
    const runtime = relative(root, dir) === build && build.startsWith('app' + sep)
      && entries.some(e => e.isFile() && e.name === 'threedog_native.node');
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isSymbolicLink()) throw Error(`Unexpected link in release: ${path}`);
      if (e.isDirectory()) {
        const generated = runtime && RUNTIME_CACHES.get(e.name);
        if (!generated) files.push([relative(root, path)]);
        visit(path, generated || null);
      } else {
        if (e.isFile() && ((dir === root && IGNORED_RUNTIME_LOGS.has(e.name)) || cache?.test(e.name))) continue;
        const s = lstatSync(path);
        files.push([relative(root, path), s.size, s.mtimeMs]);
      }
    }
  }
  visit(root);
  return files;
}

export function stageRelease(dest, protectedPaths, build) {
  checkOutput(dest, protectedPaths);
  const cache = join(dirname(dest), '.threedog');
  mkdirSync(cache, { recursive: true });
  if (lstatSync(cache).isSymbolicLink()) throw Error(`Cannot stage releases in linked directory ${cache}`);
  const temp = mkdtempSync(join(cache, 'publish-'));
  const path = join(temp, 'next'), old = join(temp, 'previous');
  let keep = false;
  function cleanup() {
    if (keep) return;
    try { rmSync(temp, { recursive: true, force: true }); }
    catch (error) { console.warn(`Cleanup of ${temp} failed: ${error.message}`); }
  }
  process.once('exit', cleanup);
  return {
    path, saves: join(temp, 'saves'),
    commit() {
      if (!existsSync(join(path, 'app/entry.txt'))) throw Error('Incomplete staged release');
      writeFileSync(join(path, marker), JSON.stringify({ format: 'threedog-release-1', build, files: inventory(path, build) }));
      const release = checkOutput(dest, protectedPaths);
      if (existsSync(dest)) {
        renameWithRetry(dest, old);
        keep = true;
      }
      try { renameWithRetry(path, dest); } catch (err) {
        if (keep) {
          try { renameWithRetry(old, dest); keep = false; }
          catch (restore) { throw new AggregateError([err, restore], `Release move failed. Recover previous version at ${old}`); }
        }
        throw err;
      }
      if (keep) {
        try { keep = JSON.stringify(inventory(old, release?.build)) !== JSON.stringify(release?.files ?? []); }
        catch { /* retain unrecognized data */ }
        if (keep) console.warn(`Modified previous output preserved at ${old}`);
      }
      process.off('exit', cleanup);
      cleanup();
    },
  };
}
